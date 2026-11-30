import { COOLIFY_IMPORT_APPLY_CLASSES, COOLIFY_IMPORT_PUSH_CLASSES, type AgentPlanAdditions, type CoolifySecretClass } from "@tugra/shared";
import { ConflictException, ForbiddenException, HttpException } from "@nestjs/common";
import type { ForeignApp, ForeignFleet, ServiceBundle } from "../foreign-fleet";
import type { DiscoverOptions, FetchedDbCredentials, FetchedSecrets, ImportSourceCapabilities, SourceAppExtras, SourcePushCredentials } from "../import-source";
import type { RawSettings, SettingsSection } from "../settings/settings-types";
import { CoolifySource } from "./coolify.source";
import { coolifyDeployLogText, DEPLOY_LOGS_PER_APP, type SourceDeployment } from "./coolify-map";
import { AgentSensitiveClient, type AgentCoolifyClient } from "./agent-coolify.client";
import { NO_OVERLAY, type AgentSecretStore, type SecretOverlay } from "./agent-secrets";

/** The classes an apply reads: environment values, shared variables (they expand into env values), compose/Dockerfile/label/config text and engine config. */
export const APPLY_CLASSES: readonly CoolifySecretClass[] = COOLIFY_IMPORT_APPLY_CLASSES;
/** The opt-in classes an apply also reads when the owner allowed them: the deploy key an SSH repository already trusts. */
export const PUSH_CLASSES: readonly CoolifySecretClass[] = COOLIFY_IMPORT_PUSH_CLASSES;
/** The classes the settings import reads. `notification` is opt-in and is simply absent when the owner did not consent to it. */
export const SETTINGS_CLASSES: Record<SettingsSection, readonly CoolifySecretClass[]> = {
  notifications: ["notification"],
  sharedVariables: ["shared_env"],
  storages: ["s3"],
  backups: [],
  scheduledTasks: ["task_command"],
  serverSettings: [],
  tags: [],
  members: [],
};
const PLAN_TEXT = new Set(["docker_compose_raw"]);

/** The stable code the agent read put on its failure (agent_offline, not_read_only, unreadable, ...), so the connect screen can say which one it was. Only a plain code shape is passed on. */
function failureCode(e: unknown): string | undefined {
  if (!(e instanceof HttpException)) return undefined;
  const body = e.getResponse();
  const code = body && typeof body === "object" ? (body as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[a-z][a-z_]{1,39}$/.test(code) ? code : undefined;
}

/**
 * The Coolify source read through the agent on the Coolify host. It is the API-token source with a different client, so the fleet,
 * the plan and the plan hash come out of the very same code. It adds the facts only the agent read knows (the Coolify team of each
 * project, the schema version, secret counts) as the plan's additive, hash-excluded block.
 *
 * With a secret store (the import session's own run) it is also as complete as the token path at apply time: every method that a
 * `read:sensitive` token answers (env values, service variables and files, Dockerfile, labels, engine config, settings) is answered
 * from a second view of the same snapshot whose values are the opened secrets. A value the agent could not open is absent, so the
 * item that needs it is the item held back by the same checks the token path has.
 */
export class AgentCoolifySource extends CoolifySource {
  private readonly sensitive: CoolifySource;
  private readonly overlay: SecretOverlay;

  constructor(
    private readonly agentClient: AgentCoolifyClient,
    private readonly store?: AgentSecretStore,
  ) {
    super(agentClient);
    this.overlay = store ?? NO_OVERLAY;
    this.sensitive = new CoolifySource(new AgentSensitiveClient(agentClient, this.overlay));
    if (store) agentClient.planOverlay = store.onlyFields(PLAN_TEXT);
  }

  override capabilities(): ImportSourceCapabilities {
    return { apiRead: true, sshRead: false, dbDataDump: false, volumeRead: false };
  }

  /** Reachable = the agent answered and the read confirmed a read-only, REPEATABLE READ session. */
  override async verify(): Promise<{ ok: boolean; version?: string; detail?: string; code?: string }> {
    try {
      const view = await this.agentClient.agentView();
      const version = view.versionText();
      return version ? { ok: true, version } : { ok: true };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : "verification failed", ...(failureCode(e) ? { code: failureCode(e) } : {}) };
    }
  }

  override async discover(opts?: DiscoverOptions): Promise<ForeignFleet> {
    // The compose text of apps and services is part of what the plan needs: read when the owner consented (otherwise the plan says so).
    // Only that text: not the variables, not the Dockerfiles, labels or config files of the whole Coolify. A preview of some stacks reads those stacks only.
    await this.ensureComposeText(opts?.stacks);
    const [fleet, view, valuesAllowed, gateAllowed] = await Promise.all([super.discover(), this.agentClient.agentView(), this.envValuesAllowed(), this.classAllowed("basic_auth")]);
    return {
      ...fleet,
      apps: fleet.apps.map((a) => withAgentBasicAuth(withAgentEnvReport(a, valuesAllowed), gateAllowed)),
      warnings: [...fleet.warnings.map(agentWarning), ...view.warnings],
      ...(fleet.scopedWarnings ? { scopedWarnings: fleet.scopedWarnings.map((w) => ({ ...w, text: agentWarning(w.text) })) } : {}),
    };
  }

  /** The agent path reads the password through the sealed store: the consent class decides (see withAgentBasicAuth), not the row. */
  protected override gateReadableOnRow(): boolean {
    return true;
  }

  /** Does the owner's consent for THIS import session cover the variable values? A cheap grant lookup, nothing is read. */
  private async envValuesAllowed(): Promise<boolean> {
    return this.store ? (await this.store.consentedClasses()).includes("env") : false;
  }

  /** Does the owner's consent for THIS import session cover this class? */
  private async classAllowed(cls: CoolifySecretClass): Promise<boolean> {
    return this.store ? (await this.store.consentedClasses()).includes(cls) : false;
  }

  /** The block the plan carries on top of the API-path plan. */
  async agentPlan(): Promise<AgentPlanAdditions> {
    const view = await this.agentClient.agentView();
    const unreadable = this.store?.unreadable() ?? [];
    const consented = this.store ? await this.store.consentedClasses() : [];
    return {
      agentRead: view.meta,
      ...(view.teams.length ? { teams: view.teams } : {}),
      ...(unreadable.length ? { unreadable } : {}),
      // Classes only: whether the owner's consent for THIS session stands, so the screen can say so after a reload.
      ...(consented.length ? { secretsConsent: { classes: consented } } : {}),
    };
  }

  /** The Coolify servers of the read with their addresses (the same facts the host match needs): one cheap read, no secret. */
  async sourceServers(): Promise<Array<{ ref: string; address: string | null; controlPlane: boolean }>> {
    const rows = await this.agentClient.get<Array<{ uuid?: unknown; ip?: unknown; is_coolify_host?: unknown }>>("/servers");
    return rows.flatMap((r) => (typeof r.uuid === "string" ? [{ ref: r.uuid, address: typeof r.ip === "string" ? r.ip : null, controlPlane: r.is_coolify_host === true }] : []));
  }

  override async currentTeam(): Promise<string | undefined> {
    return (await this.agentClient.agentView()).currentTeam?.name;
  }

  /**
   * The apply is about to start: the owner's consent for THIS import session must be standing, or nothing is created. Reads again from
   * scratch (the plan's values are not reused for an apply).
   */
  async beginApply(): Promise<void> {
    if (!this.store) throw consentRequired();
    if ((await this.store.consentedClasses()).length === 0) throw consentRequired();
    await this.assertVariablesReadable(); // before anything is created
    this.store.reset();
  }

  /**
   * Variables are only read through an agent that can tell the rows of two owners apart. Coolify's clone copies a variable's uuid, so by uuid
   * alone one app's value can stand for another's: when the inventory shows such a uuid and the agent only knows uuid refs, the variables are
   * not read at all (409 `env_agent_update_required`) and nothing is guessed.
   */
  private async assertVariablesReadable(): Promise<void> {
    if ((await this.agentClient.agentView()).envRefsAmbiguous()) throw envAgentUpdateRequired();
  }

  /** The apply is over: forget what was read and, unless a guided run still needs it, end the owner's consent for this session. */
  async finishApply(opts?: { keepConsent?: boolean }): Promise<void> {
    if (opts?.keepConsent) this.store?.reset();
    else await this.store?.finish();
  }

  // ── the sensitive reads, from the opened values ──────────────────────────────────────────────────

  override async fetchSecrets(ref: string): Promise<FetchedSecrets> {
    await this.ensure(APPLY_CLASSES);
    return this.sensitive.fetchSecrets(ref);
  }

  override async fetchServiceBundle(ref: string): Promise<ServiceBundle | undefined> {
    await this.ensure(APPLY_CLASSES);
    return this.sensitive.fetchServiceBundle(ref);
  }

  /**
   * The preview's bundle of one service stack: the names of its variables and config files, no value. Built from what the read already
   * says (a variable or file that has content), so it makes no sealed request and needs no consent. Everything that has a value counts as
   * resolved, which is what the card shows; the real values are read at apply time.
   */
  async fetchServiceBundleNames(ref: string): Promise<ServiceBundle | undefined> {
    const view = await this.agentClient.agentView();
    return new CoolifySource(new AgentSensitiveClient(this.agentClient, view.presence())).fetchServiceBundle(ref);
  }

  override async fetchDbConfigFile(ref: string, engine?: string): Promise<string | undefined> {
    await this.ensure(APPLY_CLASSES);
    return this.sensitive.fetchDbConfigFile(ref, engine);
  }

  /** The database's real login from the opened, consented values: the sealed password columns and (Redis family) the database's own env rows. */
  override async fetchDbCredentials(ref: string): Promise<FetchedDbCredentials | undefined> {
    await this.ensure(APPLY_CLASSES);
    return this.sensitive.fetchDbCredentials(ref);
  }

  /** The gate of a basic-auth app: its password comes from the sealed read (class `basic_auth`); absent when the consent does not cover it. */
  override async fetchBasicAuthCredentials(ref: string): Promise<Array<{ user: string; password: string }> | undefined> {
    await this.ensure(APPLY_CLASSES);
    return this.sensitive.fetchBasicAuthCredentials(ref);
  }

  /**
   * What the app's repository already trusts: the manual push webhook secret (read with the basic-auth password, class `basic_auth`) and,
   * when the owner opted in (`deploy_key`), the deploy key Coolify clones it with. The key is asked for on its own, so a consent without it
   * (or an agent that cannot open it) only means a new key is made; it never fails the apply.
   */
  override async fetchPushCredentials(ref: string): Promise<SourcePushCredentials | undefined> {
    await this.ensure(APPLY_CLASSES);
    const base = await this.sensitive.fetchPushCredentials(ref);
    let deployKey: string | undefined;
    const keyRef = (await this.agentClient.agentView()).deployKeyRefOf(ref);
    if (keyRef && this.store) {
      const got = await this.ensure(PUSH_CLASSES).catch(() => ({}) as Record<string, string>);
      if (got.deploy_key === "loaded" || got.deploy_key === "incomplete") deployKey = this.overlay.get(keyRef, "private_key") || undefined;
    }
    return base || deployKey ? { ...(base ?? {}), ...(deployKey ? { deployKey } : {}) } : undefined;
  }

  /**
   * The app's past deployments (from the read) with the build logs of the newest {@link DEPLOY_LOGS_PER_APP}: the log is read only when the
   * owner allowed reading values for this import (Coolify itself shows a log only to a token that may read sensitive fields). A log that
   * could not be read leaves its deployment in the history and says why, never silently.
   */
  override async fetchDeployHistory(ref: string): Promise<SourceDeployment[]> {
    // the read's own rows never carry a log: what is said about it is decided here
    const rows = (await super.fetchDeployHistory(ref)).map(({ logMissing: _none, ...r }) => r);
    const newest = rows.slice(0, DEPLOY_LOGS_PER_APP);
    if (!newest.length) return rows;
    const mark = (why: NonNullable<SourceDeployment["logMissing"]>): SourceDeployment[] => rows.map((r, i) => (i < newest.length ? { ...r, logMissing: why } : r));
    if (!(await this.envValuesAllowed())) return mark("no_consent");
    let logs: Map<string, string | null>;
    try {
      logs = await this.agentClient.deployLogs(newest.map((r) => r.ref));
    } catch {
      return mark("unread");
    }
    return rows.map((r, i) => {
      if (i >= newest.length) return r;
      const raw = logs.get(r.ref);
      if (raw === null) return { ...r, logMissing: "too_large" as const };
      if (raw === undefined) return r;
      const text = coolifyDeployLogText(raw);
      return text ? { ...r, log: text.text, ...(text.cut ? { logCut: true } : {}) } : r;
    });
  }

  override async fetchAppExtras(ref: string): Promise<SourceAppExtras | undefined> {
    await this.ensure(APPLY_CLASSES);
    return this.sensitive.fetchAppExtras(ref);
  }

  override async readSettings(only?: ReadonlySet<SettingsSection>): Promise<RawSettings> {
    const wanted = new Set<CoolifySecretClass>();
    for (const [section, classes] of Object.entries(SETTINGS_CLASSES) as Array<[SettingsSection, readonly CoolifySecretClass[]]>) {
      if (!only || only.has(section)) for (const c of classes) wanted.add(c);
    }
    const outcome = await this.ensure([...wanted]);
    const raw = await this.sensitive.readSettings(only);
    // Without the consent a task's command is unknown: the section is refused, never half-read with empty commands. A Coolify that has no
    // task with a command at all has nothing to refuse: the section is read (empty), so a move is not stopped for a consent it does not need.
    if (wanted.has("task_command") && outcome.task_command !== "loaded" && raw.scheduledTasks.ok) {
      const view = await this.agentClient.agentView();
      if ((view.meta.secretCounts?.task_command ?? 1) > 0) return { ...raw, scheduledTasks: { ok: false, reason: "forbidden" } };
    }
    return raw;
  }

  /** The compose text the plan reads (see {@link AgentView.planRefs}), for every compose-based app and service, or for these stacks (service uuids) only. */
  private async ensureComposeText(stacks?: ReadonlySet<string>): Promise<void> {
    if (!this.store) return;
    const view = await this.agentClient.agentView();
    await this.store.ensure(["service_compose"], () => view.planRefs(stacks ?? null));
  }

  private async ensure(classes: readonly CoolifySecretClass[]): Promise<Record<string, string>> {
    if (!this.store || classes.length === 0) return {};
    const view = await this.agentClient.agentView();
    if (classes.some((c) => c === "env" || c === "shared_env")) await this.assertVariablesReadable();
    return this.store.ensure(classes, () => view.secretRefs());
  }
}

/**
 * The base discover reads every app's variables through the plain client, which never carries a value (like a token without
 * `read:sensitive`), so its report calls every app "the API token cannot read values". That is the wrong diagnosis on this path, which has
 * no token, and values are not part of the plan (they are read at apply time, from the owner's consent, one session read).
 *  - Consent for the values stands: they WILL be carried. Only what is known without a value stays unresolved (LOCKED and Coolify's own
 *    magic variables); "no value in the plan" is not a missing value. A value the apply cannot open is held back per key by the apply's checks.
 *  - No consent: the report says the consent is what is missing (`awaitingConsent`), not a token.
 */
function withAgentEnvReport(app: ForeignApp, valuesAllowed: boolean): ForeignApp {
  const r = app.envReport;
  if (!r || !r.tokenReadOnly) return app;
  if (!valuesAllowed) return { ...app, envReport: { ...r, tokenReadOnly: false, awaitingConsent: true } };
  return { ...app, envReport: { ...r, tokenReadOnly: false, unresolved: r.unresolved.filter((u) => u.reason === "LOCKED" || u.reason === "MAGIC") } };
}

/**
 * A gated app (HTTP basic auth) is carried with its gate: the password is read from the sealed store, which needs the consent class
 * `basic_auth`. Without it the gate cannot be carried and the plan holds the app back, because the moved app would be open to everyone.
 */
function withAgentBasicAuth(app: ForeignApp, gateAllowed: boolean): ForeignApp {
  if (!app.basicAuth || gateAllowed) return app;
  return { ...app, basicAuth: { ...app.basicAuth, unreadable: true } };
}

function consentRequired(): ForbiddenException {
  return new ForbiddenException({ statusCode: 403, code: "consent_required", message: "allow reading secret values for this import first" });
}

function envAgentUpdateRequired(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    code: "env_agent_update_required",
    message: "Some variables in this Coolify share one id (a cloned app keeps its original's), and the agent on the Coolify host cannot tell their owners apart. Update the agent on the Coolify host, then try again.",
  });
}

/** A token path tells the user to use a `read:sensitive` token; on the agent path the same text is read by the sealed secret step. */
function agentWarning(w: string): string {
  return w.replace(/needs a read:sensitive token to fetch its compose file before import/, "has its compose file read by the sealed secret step (not read yet)");
}
