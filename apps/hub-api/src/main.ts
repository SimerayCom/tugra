import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { configureApp } from "./app-config";
import { setupOpenApi } from "./openapi/openapi";
import {
  cloudflareClientIpMiddleware,
  cloudflareProxyEnabled,
  parseCloudflareExtraCidrs,
  parseTrustedProxyCidrs,
  strictProxyTrust,
  trustProxyEnabled,
  trustProxyFn,
} from "./common/observed-ip";
import { applyTransferTimeouts } from "./common/http-timeouts";
import { securityHeadersMiddleware } from "./common/security-headers";
import { largeJsonBody } from "./common/large-json";
import { Connections } from "./ha/drain";
import { haConfig } from "./ha/ha-config";
import { PgLeaseStore } from "./ha/hub-lease.store";
import { leaderFence } from "./ha/leader-fence";
import { HubCopy } from "./ha/run-hub";

/** How long requests may still run when one of several copies stops (docker gives a container 10 s in all). */
const STOP_GRACE_MS = 5_000;

/** Build the app and everything around it. `solo` = the hub runs alone; otherwise HubCopy decides when it starts and stops. */
async function createHub(solo: boolean) {
  // rawBody is needed to verify HMAC webhook signatures over the exact payload bytes.
  const app = await NestFactory.create(AppModule, { rawBody: true, ...(solo ? {} : { abortOnError: false }) });
  // SIGTERM/SIGINT run the modules' destroy hooks (buffered telemetry and heartbeat times are flushed to the DB, queues close).
  if (solo) app.enableShutdownHooks();
  else
    app.use((_req: unknown, _res: unknown, next: () => void) => {
      if (leaderFence.open()) next(); // a paused copy that wakes up must not answer: another one may run the hub
    });
  // nosniff / no framing / no referrer on every hub response (also reachable on the raw hub port).
  app.use(securityHeadersMiddleware);
  // A monitoring backup can be a few hundred kB: allow 4 MB of JSON for the Uptime Kuma import routes only.
  app.use(largeJsonBody("/api/v1/monitors/import/kuma/", 4 * 1024 * 1024));
  // The project files of another platform (a template with its texts can pass 100 kB).
  app.use(largeJsonBody("/api/v1/import/platform-file/", 2 * 1024 * 1024));
  // A project's settings as a file, with the texts in it.
  app.use(largeJsonBody("/api/v1/project-file/", 2 * 1024 * 1024));
  (app.getHttpAdapter().getInstance() as { disable(k: string): void }).disable("x-powered-by");
  // Behind the Next proxy / a reverse proxy the TCP peer is the proxy, so per-IP throttling would bucket every
  // browser user together. Only when the operator declares a proxy (HUB_TRUSTED_PROXY=true) trust exactly ONE
  // hop (req.ip = rightmost X-Forwarded-For entry, same rule as the PAT guard / agent gateway); never blanket-trust.
  // The hop is honored only when the TCP peer is itself a private/loopback/docker peer (or listed in
  // HUB_TRUSTED_PROXY_CIDRS), so a direct public hit on a raw published port cannot forge X-Forwarded-For.
  if (trustProxyEnabled()) {
    (app.getHttpAdapter().getInstance() as { set(k: string, v: unknown): void }).set("trust proxy", trustProxyFn);
    const cidrs = parseTrustedProxyCidrs();
    // eslint-disable-next-line no-console
    console.log(
      `HUB_TRUSTED_PROXY=true: X-Forwarded-For honored only from private/loopback/docker peers (+HUB_TRUSTED_PROXY_CIDRS=${cidrs.length ? cidrs.join(",") : "none"})${strictProxyTrust() ? " strict=true (only HUB_TRUSTED_PROXY_CIDRS peers are trusted)" : ""}; direct public peers use the socket IP`,
    );
    if (cloudflareProxyEnabled()) {
      // Express derives req.ip (throttling, request logs) from X-Forwarded-For alone, which behind Cloudflare is the
      // edge: replace it with the verified CF-Connecting-IP (see cloudflareClientIpMiddleware) before anything reads it.
      app.use(cloudflareClientIpMiddleware);
      // eslint-disable-next-line no-console
      console.log(
        `HUB_TRUSTED_PROXY_CLOUDFLARE=true: CF-Connecting-IP honored only when the observed hop is a published Cloudflare edge range (+${parseCloudflareExtraCidrs().length} extra); any other source keeps its own address`,
      );
    }
  }
  configureApp(app); // /api/v1 prefix (+ webhook/oauth/health/version exemptions)
  // Mount Swagger UI (/api/docs) + the JSON contract (/api/v1/openapi.json) after the prefix is applied.
  setupOpenApi(app);
  // Expose the custom response headers so browser (cross-origin) clients can read them; origin/credentials
  // behaviour is unchanged (bare defaults). Covers pagination + the existing per-PAT rate-limit headers.
  app.enableCors({
    exposedHeaders: [
      "X-Total-Count",
      "X-Limit",
      "X-Next-Cursor",
      "X-RateLimit-Limit",
      "X-RateLimit-Remaining",
      "X-RateLimit-Reset",
      "Retry-After",
      "WWW-Authenticate", // MCP OAuth discovery challenge
      "X-Tugra-Audit-Truncated", // the Pro audit export flags a capped result here (readable cross-origin)
    ],
  });
  // File uploads/downloads can take minutes: don't let Node's 300 s request timeout cut a large body mid-stream.
  applyTransferTimeouts(app.getHttpServer());
  return app;
}

async function bootstrap() {
  const port = process.env.HUB_PORT ? Number(process.env.HUB_PORT) : 3000;
  const ha = haConfig();
  if (!ha) {
    const app = await createHub(true);
    await app.listen(port);
    // eslint-disable-next-line no-console
    console.log(`Tugra hub-api listening on :${port}`);
    return;
  }
  const copy = new HubCopy({
    ha,
    hubPort: port,
    store: PgLeaseStore.connect(),
    start: async () => {
      const app = await createHub(false);
      const connections = new Connections(app.getHttpServer());
      await app.init();
      return {
        listen: (p) => app.listen(p),
        close: async () => void (await Promise.all([app.close(), connections.end(STOP_GRACE_MS)])),
        take: (socket) => void app.getHttpServer().emit("connection", socket),
      };
    },
    exit: (code) => process.exit(code),
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void copy.stop());
  await copy.run();
}

void bootstrap();
