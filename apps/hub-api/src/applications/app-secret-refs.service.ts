import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { createHash } from "node:crypto";
import type { Application, SecretProvider, SecretRef } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { loadProjectCtx } from "../common/resource-project";
import { EnvMetaCorruptError, parseEnvMeta } from "../common/env-flags";
import { ENV_KEY_RE, isLinkEnvKeyAllowed, isSafeEnvValue } from "../common/env-key";
import { SecretStoresService, isSecretStoreKind, type SecretStoreReader } from "../secret-providers/secret-stores.service";
import type { CreateSecretRefInput, SecretPathFieldsInput } from "../secret-providers/dto";

/** Limits of ONE whole-path binding: how many fields, and the utf8 bytes of their names and values together. */
export const PATH_MAX_FIELDS = 100;
export const PATH_MAX_BYTES = 64 * 1024;

/** What a deploy would do with one field of a whole path, as far as its name tells. */
export interface SecretPathField {
  field: string;
  envVar: string;
  // ok = injected · invalid = not an allowed name (fails the deploy) · single = a single binding of that name wins
  // · database = a linked database uses the name (fails the deploy)
  status: "ok" | "invalid" | "single" | "database";
}

type BoundRef = SecretRef & { provider: SecretProvider | null };

/** One secret ref as returned by the read API — the env var + where it is located, NEVER the fetched value.
 *  A provider the caller can't otherwise see is still named here (it is the app's own binding). */
export interface SecretRefView {
  refId: string;
  // a whole path shows "<prefix>*" here
  envVar: string;
  providerId: string;
  providerName: string;
  kind: string;
  remoteKey: string;
  // true when the app's plain env ALSO sets this key: the fetched secret OVERRIDES it at deploy (secrets are
  // highest precedence), so the UI can warn that the literal is dead. (NOT "shadowedBy": unlike a db-link,
  // the secret wins, not the app-env value.)
  overridesAppEnv: boolean;
  createdAt: string;
  // present on a whole-path binding only
  wholePath?: boolean;
  prefix?: string;
}

/**
 * App<->external-secret bindings: attach an external secret store value to an app so it is fetched and
 * injected into the app's runtime env at deploy time (recomputed fresh each deploy), without ever storing
 * the value in Tugra. HashiCorp Vault (KV v2) and Infisical are read hub-side — no agent-protocol change. The fetched
 * values take the HIGHEST env precedence (an external managed secret wins over a possibly-stale literal in
 * the app's plain env); a ref that cannot be fetched FAILS the deploy loudly rather than deploying without it.
 */
@Injectable()
export class AppSecretRefsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    private readonly stores: SecretStoresService,
  ) {}

  // ---- deploy-time resolution ----------------------------------------------

  /**
   * Env fetched from this app's secret refs, computed FRESH on every deploy. A single ref contributes one
   * variable under its `envVar`; a whole-path ref one per field of the secret. A provider that is gone or in
   * another team, an unsupported kind, a fetch that fails or a field that cannot be injected FAILS the deploy
   * with a non-secret message — never a silent empty value. The returned values are transient and are never
   * persisted back onto the app.
   *
   * Same name twice: a single ref wins over a path field; two paths, or a path and a database link, fail.
   */
  async resolveSecretEnv(app: Application): Promise<Record<string, string>> {
    const out: Record<string, string> = Object.create(null) as Record<string, string>;
    if (app.isPreview) return out; // a preview is a throwaway clone and carries no refs of its own (v1)

    const refs = await this.prisma.secretRef.findMany({
      where: { appId: app.id },
      orderBy: { createdAt: "asc" },
      include: { provider: true },
    });
    if (refs.length === 0) return out;

    // one reader per store and deploy: a store that signs in does so once
    const readers = new Map<string, SecretStoreReader>();
    const reader = (p: SecretProvider): SecretStoreReader => {
      const known = readers.get(p.id) ?? this.reader(p);
      readers.set(p.id, known);
      return known;
    };
    for (const ref of refs.filter((r) => r.pathPrefix == null)) {
      const provider = this.usableProvider(app, ref);
      out[ref.envVar] = await this.fetchValue(provider, reader, ref.remoteKey, ref.envVar);
    }
    const paths = refs.filter((r) => r.pathPrefix != null);
    if (paths.length > 0) await this.resolvePaths(app, paths, out, reader);
    return out;
  }

  /** Add the fields of every whole-path ref to `out`, which already holds the single refs. */
  private async resolvePaths(app: Application, refs: BoundRef[], out: Record<string, string>, reader: (p: SecretProvider) => SecretStoreReader): Promise<void> {
    const singles = new Set(Object.keys(out));
    const linked = await this.linkedEnvVars(app.id);
    const from = new Map<string, string>(); // env var -> the path that gave it
    for (const ref of refs) {
      const prefix = ref.pathPrefix ?? "";
      const label = `${prefix}* (whole path "${ref.remoteKey}")`;
      const provider = this.usableProvider(app, { ...ref, envVar: label });
      const fields = await this.readFields(provider, reader, ref.remoteKey, label);
      const fail = (field: string, why: string): never => {
        throw new BadRequestException(`could not resolve ${label} from secret provider "${provider.name}": field ${JSON.stringify(field.slice(0, 80))} ${why}`);
      };
      for (const [field, raw] of fields) {
        const name = prefix + field;
        if (singles.has(name)) continue; // the explicit binding wins; this field is not injected
        if (!isLinkEnvKeyAllowed(name)) fail(field, "is not an allowed env var name (letters, digits and _, not a reserved name)");
        const other = from.get(name);
        if (other !== undefined) fail(field, `gives ${name}, which the whole path "${other}" also gives`);
        if (linked.has(name)) fail(field, `gives ${name}, which a database link already uses`);
        if (raw === null) fail(field, "has no value");
        if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") fail(field, "is not a scalar value");
        const value = String(raw);
        if (!isSafeEnvValue(value)) fail(field, "contains a newline or control character and cannot be injected as an env var");
        from.set(name, ref.remoteKey);
        out[name] = value;
      }
    }
  }

  /** The fields of one secret, sorted by name, within the per-path limits. */
  private async readFields(provider: SecretProvider, reader: (p: SecretProvider) => SecretStoreReader, remoteKey: string, label: string): Promise<[string, unknown][]> {
    const refuse = (why: string): never => {
      throw new BadRequestException(`could not resolve ${label} from secret provider "${provider.name}": ${why}`);
    };
    if (!isSecretStoreKind(provider.kind)) refuse(`unsupported secret provider kind "${provider.kind}"`);
    let data: Record<string, unknown> = {};
    try {
      data = await reader(provider).fields(remoteKey);
    } catch (e) {
      refuse(e instanceof Error ? e.message : "unknown error"); // the client's errors are secret-free
    }
    const fields = Object.entries(data).sort(([a], [b]) => (a < b ? -1 : 1));
    if (fields.length > PATH_MAX_FIELDS) refuse(`the secret has ${fields.length} fields, at most ${PATH_MAX_FIELDS} can be injected`);
    const bytes = fields.reduce((n, [k, v]) => n + Buffer.byteLength(k, "utf8") + Buffer.byteLength(String(typeof v === "object" ? "" : v), "utf8"), 0);
    if (bytes > PATH_MAX_BYTES) refuse(`the secret is over ${PATH_MAX_BYTES / 1024} KiB`);
    return fields;
  }

  private usableProvider(app: Application, ref: BoundRef): SecretProvider {
    const provider = ref.provider;
    if (!provider) throw new BadRequestException(`secret provider for ${ref.envVar} no longer exists — remove the binding`);
    if (provider.teamId !== app.teamId) throw new BadRequestException(`secret provider for ${ref.envVar} is not in this app's team — remove the binding`);
    return provider;
  }

  private async linkedEnvVars(appId: string): Promise<Set<string>> {
    const links = await this.prisma.appDatabaseLink.findMany({ where: { appId }, select: { envVar: true } });
    return new Set(links.map((l) => l.envVar));
  }

  private reader(provider: SecretProvider): SecretStoreReader {
    if (!isSecretStoreKind(provider.kind)) throw new BadRequestException(`unsupported secret provider kind "${provider.kind}"`);
    return this.stores.reader(provider.kind, provider.address, this.crypto.decrypt(provider.tokenEnc));
  }

  private async fetchValue(provider: SecretProvider, reader: (p: SecretProvider) => SecretStoreReader, remoteKey: string, envVar: string): Promise<string> {
    const { kind, name: providerName } = provider;
    if (!isSecretStoreKind(kind)) throw new BadRequestException(`cannot resolve ${envVar}: unsupported secret provider kind "${kind}"`);
    let value: string;
    try {
      value = await reader(provider).one(remoteKey);
    } catch (e) {
      // The client's errors are already secret-free (address + locator only); re-wrap with the env var +
      // provider so the deploy log says WHICH binding failed, never the value or the token.
      const detail = e instanceof Error ? e.message : "unknown error";
      throw new BadRequestException(`could not resolve ${envVar} from secret provider "${providerName}": ${detail}`);
    }
    // The env-file is KEY=VALUE lines joined by "\n", so a newline/CR/NUL in a fetched value would inject a
    // second env var (e.g. a Vault field "x\nPATH=/evil"). User-supplied env is held to isSafeEnvValue; a
    // fetched secret bypasses that DTO guard, so enforce the SAME boundary here. The value is never echoed.
    if (!isSafeEnvValue(value)) {
      throw new BadRequestException(`the secret for ${envVar} (provider "${providerName}") contains a newline or control character and cannot be injected as an env var`);
    }
    return value;
  }

  // ---- read ----------------------------------------------------------------

  /** This app's secret refs for the config card. No secret values; the locator (remoteKey) is not a secret. */
  async list(userId: string, appId: string): Promise<SecretRefView[]> {
    const app = await this.requireAppRead(userId, appId);
    const refs = await this.prisma.secretRef.findMany({
      where: { appId },
      orderBy: { createdAt: "asc" },
      include: { provider: true },
    });
    if (refs.length === 0) return [];
    const appKeys = this.appEnvKeys(app);
    return refs.map((ref) => this.view(ref, ref.provider, appKeys));
  }

  private view(ref: SecretRef, provider: SecretProvider | null, appKeys: Set<string>): SecretRefView {
    const whole = ref.pathPrefix != null;
    return {
      refId: ref.id,
      envVar: whole ? `${ref.pathPrefix}*` : ref.envVar,
      providerId: ref.providerId,
      providerName: provider?.name ?? "(removed)",
      kind: provider?.kind ?? "unknown",
      remoteKey: ref.remoteKey,
      overridesAppEnv: !whole && appKeys.has(ref.envVar), // a path's names are only known when it is read
      createdAt: ref.createdAt.toISOString(),
      ...(whole ? { wholePath: true, prefix: ref.pathPrefix as string } : {}),
    };
  }

  // ---- mutate --------------------------------------------------------------

  /**
   * Bind an external secret to an app: one field as `envVar`, or with `wholePath` every field of a secret.
   * Requires apps:config + resource access on the app AND the `integrations` permission on the provider's team
   * (using a secret store is gated like managing it). The provider must be in the app's team — a miss is 404,
   * not 403, so a caller can't probe other teams' ids. The env var name follows the link-injection policy, and
   * a locator is format-checked up front so a malformed binding fails here, not at deploy. The store is
   * not read here, except with `onlyIfSame`: then the binding is made only when the store holds the value the app uses today, so the
   * next deploy changes nothing (an app that was taken over while running).
   */
  async create(userId: string, appId: string, input: CreateSecretRefInput): Promise<SecretRefView> {
    const app = await this.requireBindableApp(userId, appId);
    const provider = await this.bindableProvider(userId, app, input.providerId); // whose it is comes before what is wrong with the rest
    const whole = input.wholePath === true;
    const prefix = input.prefix ?? "";

    if (whole) {
      if (input.envVar !== undefined) throw new BadRequestException("a whole path takes its names from the secret's fields: leave envVar out (use prefix)");
      this.assertPrefix(prefix);
    } else {
      if (input.prefix) throw new BadRequestException("a prefix applies to a whole path only");
      if (input.envVar === undefined || !isLinkEnvKeyAllowed(input.envVar)) {
        throw new BadRequestException(`invalid env var name: ${JSON.stringify(input.envVar ?? "")}`);
      }
    }

    // Fail fast on a malformed locator.
    const remoteKey = this.locator(provider, input.remoteKey, whole);

    // For a path the stored name only keeps (app, prefix, path) unique; the space keeps it apart from any variable.
    const envVar = whole ? `${prefix}* ${createHash("sha256").update(remoteKey).digest("hex").slice(0, 16)}` : (input.envVar as string);
    const shown = whole ? `${prefix}*` : envVar;
    if (await this.prisma.secretRef.findUnique({ where: { appId_envVar: { appId, envVar } } })) {
      throw new ConflictException(whole ? "this path is already bound with this prefix" : `env var ${envVar} is already bound to a secret`);
    }
    // A secret ref outranks a database link of the same name at deploy (highest precedence), so refuse to
    // bind one over an existing db-link env var rather than silently overriding the injected connection URI.
    // A path's names are unknown here: the deploy refuses them.
    if (!whole && (await this.prisma.appDatabaseLink.findUnique({ where: { appId_envVar: { appId, envVar } } }))) {
      throw new ConflictException(`env var ${envVar} is already used by a database link — unlink it first`);
    }

    if (input.onlyIfSame) {
      if (whole) throw new BadRequestException("onlyIfSame applies to one variable, not to a whole path");
      this.assertRunTimeOnly(app, envVar);
      const now = await this.valueInUse(app, envVar);
      if (now === undefined) throw new ConflictException(`the app has no value of its own for ${envVar} to compare with`);
      const stored = await this.fetchValue(provider, (p) => this.reader(p), remoteKey, envVar);
      await this.audit.log({ actor: userId, action: "app.secret_ref.compare", target: appId, meta: { providerId: provider.id, envVar, kind: provider.kind, same: stored === now } });
      if (stored !== now) throw new ConflictException({ statusCode: 409, message: `the store holds another value for ${envVar} than the app uses now: nothing was bound`, code: "secret_ref.value_differs" });
    }

    const created = await this.prisma.secretRef.create({
      data: { appId, providerId: provider.id, envVar, remoteKey, createdBy: userId, ...(whole ? { pathPrefix: prefix } : {}) },
      include: { provider: true },
    });
    await this.audit.log({
      actor: userId,
      action: "app.secret_ref.create",
      target: appId,
      meta: { providerId: provider.id, envVar: shown, kind: provider.kind }, // locator/value never logged
    });
    return this.view(created, provider, this.appEnvKeys(app));
  }

  /**
   * The names a whole-path binding would inject, read from the store now. Same gates as create(), so it opens no
   * path a binding plus a deploy would not. Field names only: no value leaves this method.
   */
  async fields(userId: string, appId: string, input: SecretPathFieldsInput): Promise<{ fields: SecretPathField[] }> {
    const app = await this.requireBindableApp(userId, appId);
    const prefix = input.prefix ?? "";
    this.assertPrefix(prefix);
    const provider = await this.bindableProvider(userId, app, input.providerId);
    const remoteKey = this.locator(provider, input.remoteKey, true);
    await this.audit.log({ actor: userId, action: "app.secret_ref.fields", target: appId, meta: { providerId: provider.id, kind: provider.kind } });
    const read = await this.readFields(provider, (p) => this.reader(p), remoteKey, `${prefix}*`);
    const refs = await this.prisma.secretRef.findMany({ where: { appId } });
    const singles = new Set(refs.filter((r) => r.pathPrefix == null).map((r) => r.envVar));
    const linked = await this.linkedEnvVars(appId);
    return {
      fields: read.map(([field]) => {
        const envVar = prefix + field;
        const status = singles.has(envVar) ? "single" : !isLinkEnvKeyAllowed(envVar) ? "invalid" : linked.has(envVar) ? "database" : "ok";
        return { field, envVar, status };
      }),
    };
  }

  /** Remove a secret binding. apps:config + resource access on the app; a foreign refId is 404. */
  async remove(userId: string, appId: string, refId: string): Promise<void> {
    await this.requireAppConfig(userId, appId);
    const ref = await this.prisma.secretRef.findFirst({ where: { id: refId, appId } });
    if (!ref) throw new NotFoundException("secret binding not found");
    await this.prisma.secretRef.delete({ where: { id: ref.id } });
    const envVar = ref.pathPrefix != null ? `${ref.pathPrefix}*` : ref.envVar;
    await this.audit.log({ actor: userId, action: "app.secret_ref.delete", target: appId, meta: { providerId: ref.providerId, envVar } });
  }

  // ---- helpers -------------------------------------------------------------

  private async requireBindableApp(userId: string, appId: string): Promise<Application> {
    const app = await this.requireAppConfig(userId, appId);
    if (app.isPreview) throw new BadRequestException("preview apps can't bind secrets directly");
    return app;
  }

  // Same-team lookup only — a cross-team / unknown id is 404 (no existence oracle).
  private async bindableProvider(userId: string, app: Application, providerId: string): Promise<SecretProvider> {
    const provider = await this.prisma.secretProvider.findFirst({ where: { id: providerId, teamId: app.teamId } });
    if (!provider) throw new NotFoundException("secret provider not found");
    await this.access.requirePermission(userId, provider.teamId, "integrations");
    return provider;
  }

  private assertPrefix(prefix: string): void {
    if (prefix && (!ENV_KEY_RE.test(prefix) || !isLinkEnvKeyAllowed(`${prefix}X`))) {
      throw new BadRequestException(`invalid prefix: ${JSON.stringify(prefix)} (letters, digits and _, not starting a reserved name)`);
    }
  }

  // The parsers throw a SecretStoreError (not an HttpException): map it to a 400 rather than a 500.
  private locator(provider: SecretProvider, remoteKey: string, whole: boolean): string {
    if (!isSecretStoreKind(provider.kind)) throw new BadRequestException(`unsupported secret provider kind "${provider.kind}"`);
    try {
      return this.stores.locator(provider.kind, remoteKey, whole);
    } catch (e) {
      throw new BadRequestException(e instanceof Error ? e.message : "invalid secret locator");
    }
  }

  /** A deploy refuses a stored value for a variable the image is built with: binding one would stop the next deploy instead of changing nothing. */
  private assertRunTimeOnly(app: Application, envVar: string): void {
    if (!app.envMetaEnc) return;
    let flags;
    try {
      flags = parseEnvMeta(this.crypto.decrypt(app.envMetaEnc))[envVar];
    } catch (e) {
      if (e instanceof EnvMetaCorruptError) throw new ConflictException("the variable flags of this app cannot be read: save its variables again first");
      throw e;
    }
    if (flags?.buildTime || flags?.runtime === false) {
      throw new ConflictException({ statusCode: 409, message: `${envVar} is used while the image is built, and a build cannot read a secret store: nothing was bound`, code: "secret_ref.build_time" });
    }
  }

  /** The value the app runs with today: a field of a bound whole path comes before the app's own env, as at deploy. Undefined when it has none. */
  private async valueInUse(app: Application, envVar: string): Promise<string | undefined> {
    const paths = (await this.prisma.secretRef.findMany({ where: { appId: app.id, pathPrefix: { not: null } }, orderBy: { createdAt: "asc" }, include: { provider: true } })).filter((r) => r.pathPrefix != null && envVar.startsWith(r.pathPrefix));
    if (paths.length > 0) {
      const out: Record<string, string> = Object.create(null) as Record<string, string>;
      await this.resolvePaths(app, paths, out, (p) => this.reader(p));
      if (out[envVar] !== undefined) return out[envVar];
    }
    const own = this.appEnv(app);
    return Object.hasOwn(own, envVar) ? own[envVar] : undefined;
  }

  private appEnv(app: Application): Record<string, string> {
    if (!app.envEnc) return {};
    try {
      return JSON.parse(this.crypto.decrypt(app.envEnc)) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private appEnvKeys(app: Application): Set<string> {
    return new Set(Object.keys(this.appEnv(app)));
  }

  private async requireAppConfig(userId: string, appId: string): Promise<Application> {
    const app = await this.loadApp(appId);
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    await this.access.requireResourceAccess(userId, app.teamId, {
      resourceId: app.id,
      resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId),
    });
    return app;
  }

  private async requireAppRead(userId: string, appId: string): Promise<Application> {
    const app = await this.loadApp(appId);
    await this.access.requireResourceAccess(userId, app.teamId, {
      resourceId: app.id,
      resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId),
    });
    return app;
  }

  private async loadApp(appId: string): Promise<Application> {
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    if (!app) throw new NotFoundException("application not found");
    return app;
  }
}
