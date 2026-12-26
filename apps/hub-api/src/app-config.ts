import { INestApplication, RequestMethod } from "@nestjs/common";
import { jobPingBody } from "./monitors/job-ping-body";
import { otlpBody } from "./observe/otlp-body";

/**
 * Apply the runtime routing config shared by the real bootstrap (main.ts) AND route-level tests.
 *
 * Every REST controller is served under `/api/v1` so the public API is versioned. A fixed set of routes
 * is EXEMPT and stays at its bare path because an external party calls it at a URL that cannot change:
 *  - `webhooks/*`            — external git providers and scheduled jobs call `HUB_PUBLIC_URL/webhooks/...`.
 *  - `auth/oauth/github(/callback)` — the redirect URI is registered in the GitHub OAuth app.
 *  - `auth/oidc(/callback)`  — the redirect URI is registered at the OIDC identity provider.
 *  - `health`, `version`     — infra/monitoring probes.
 *  - `install/agent.sh`, `install/migrator.sh` — the `curl | sh` agent + one-click-migrator bootstraps run
 *    against fixed, un-versioned URLs (migrator.sh's URL is minted into the paste-command, so it cannot move).
 *
 * The agent/terminal WebSocket upgrades (`/agent`, `/terminal`) are raw `ws` servers, NOT Nest routes, so
 * the global prefix does not touch them (no exclusion needed or possible).
 */
export function configureApp(app: INestApplication): void {
  app.use(jobPingBody); // a job may send its whole output with a ping: keep the end of it, never refuse it for its size
  app.use(otlpBody); // OpenTelemetry data: the route checks the sender before it reads the body
  app.setGlobalPrefix("api/v1", {
    exclude: [
      { path: "health", method: RequestMethod.GET },
      { path: "version", method: RequestMethod.GET },
      { path: "install/agent.sh", method: RequestMethod.GET },
      { path: "install/migrator.sh", method: RequestMethod.GET },
      { path: "webhooks/deploy/:token", method: RequestMethod.POST },
      { path: "webhooks/github/:sourceId", method: RequestMethod.POST },
      // a scheduled job's ping (monitors/job-ping.controller.ts)
      { path: "webhooks/heartbeat/:token", method: RequestMethod.GET },
      { path: "webhooks/heartbeat/:token", method: RequestMethod.POST },
      { path: "webhooks/heartbeat/:token/fail", method: RequestMethod.GET },
      { path: "webhooks/heartbeat/:token/fail", method: RequestMethod.POST },
      { path: "webhooks/otlp/v1/:signal", method: RequestMethod.POST }, // OpenTelemetry data of the apps
      { path: "auth/oauth/github", method: RequestMethod.GET }, // OAuth start
      { path: "auth/oauth/github/callback", method: RequestMethod.GET },
      { path: "auth/oidc", method: RequestMethod.GET }, // OIDC sign-in start
      { path: "auth/oidc/callback", method: RequestMethod.GET },
      // MCP OAuth discovery documents live at the origin root (RFC 8414 / RFC 9728).
      { path: ".well-known/oauth-protected-resource", method: RequestMethod.GET },
      { path: ".well-known/oauth-protected-resource/api/v1/mcp", method: RequestMethod.GET },
      { path: ".well-known/oauth-authorization-server", method: RequestMethod.GET },
    ],
  });
}
