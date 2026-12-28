import { z } from "zod";
import { guardedRecord } from "../common/zod-record";
import { VOLUME_NAME_RE } from "./migration-volume";
import { ImportMappingDocSchema, SecretBindingsSchema } from "./import-mapping";
import { ImportServerMapSchema } from "./server-map";

/**
 * The REMOTE (copy-mode) source PaaS kinds the importer can connect to over an API with a stored session.
 * `local-docker` is deliberately NOT here — it adopts live containers in place and has no session/token.
 * The importer service, the apply executor and the MCP import tools derive their source-dispatch from this
 * one list. A new kind is added here AND as an explicit literal entry in the unions below (discriminatedUnion
 * needs literal discriminators) + its adapter in ImportSourceFactory.
 */
export const REMOTE_SOURCE_KINDS = ["coolify", "dokploy", "caprover", "portainer"] as const;
export type RemoteSourceKind = (typeof REMOTE_SOURCE_KINDS)[number];
/** The kinds a guided migration run can be created for (its steps are written for these two; CapRover and Portainer imports run from the wizard). */
export const RUN_SOURCE_KINDS = ["coolify", "dokploy"] as const;
export const isRemoteSourceKind = (k: string | undefined | null): k is RemoteSourceKind =>
  !!k && (REMOTE_SOURCE_KINDS as readonly string[]).includes(k);

/** Connect an external source PaaS (store an encrypted, short-lived session). Coolify (Bearer) or Dokploy
 *  (x-api-key) carry their key in `token`. CapRover has no API key: `token` is the dashboard password, which is
 *  exchanged for a login token right away and never stored (the session keeps only that token). */
export const ImportConnectSchema = z.object({
  sourceKind: z.enum(REMOTE_SOURCE_KINDS),
  teamId: z.string().min(1),
  baseUrl: z.string().url().max(2048),
  token: z.string().min(1).max(4096),
  /** Optional label for the source team/token (a Coolify token is team-scoped, so 8 teams = 8 sessions). It keys
   *  the persisted mapping profile; never sent to the source. */
  scopeLabel: z.string().regex(/^[a-z0-9._-]{1,64}$/).optional(),
});
export type ImportConnectInput = z.infer<typeof ImportConnectSchema>;

/**
 * Connect Coolify THROUGH THE AGENT on the Coolify host (Coolify hub takeover): no token and no URL. The session reads Coolify's own
 * database over that server's agent, which needs the server's own opt-in (the existing "Read this Coolify" consent) and an
 * owner/admin of its team. `sourceKind` stays "coolify"; the session's transport is "agent".
 */
export const ImportConnectAgentSchema = z.object({
  sourceKind: z.literal("coolify"),
  teamId: z.string().min(1),
  /** The Tugra server whose agent runs on the Coolify host. */
  serverId: z.string().min(1),
  scopeLabel: z.string().regex(/^[a-z0-9._-]{1,64}$/).optional(),
  /** The Coolify team whose settings (notifications, shared variables, tags, members) the session reads. Needed only when several Coolify teams have projects. */
  sourceTeamRef: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional(),
});
export type ImportConnectAgentInput = z.infer<typeof ImportConnectAgentSchema>;

/**
 * The owner's own answer to "is this Coolify server the same machine as that Tugra server" for an agent session. `serverId` is the
 * Tugra server the owner says it is, or null for "this is not the same server"; `reset` takes the answer back. Ids only.
 */
export const ImportHostLinkSchema = z.object({
  coolifyServerUuid: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  serverId: z.string().min(1).max(60).nullable(),
  reset: z.boolean().optional(),
});
export type ImportHostLinkInput = z.infer<typeof ImportHostLinkSchema>;

/**
 * The owner's mapping of Coolify teams to Tugra teams for an agent session. One entry per Coolify team the owner decided about:
 * `teamId` is the Tugra team it moves into, or null for "leave this Coolify team out". The whole map is replaced on each save.
 */
export const ImportTeamMapSchema = z.object({
  teams: z
    .array(z.object({ sourceTeamRef: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/), teamId: z.string().min(1).max(60).nullable() }))
    .min(1)
    .max(100),
});
export type ImportTeamMapInput = z.infer<typeof ImportTeamMapSchema>;

/** The one-line connection test shown as soon as the token is pasted: the same credentials as connect, nothing is stored. */
export const ImportTestSchema = ImportConnectSchema.omit({ scopeLabel: true });
export type ImportTestInput = z.infer<typeof ImportTestSchema>;

/** Per-database data mode (`volume` = physical copy of a PostgreSQL data directory). Bounded; keys are database itemRefs. */
export const ImportDbDataModesSchema = guardedRecord(z.string().min(1).max(256), z.literal("volume")).refine((r) => Object.keys(r).length <= 500, "too many entries");

/** Request body for the dry-run import plan: a local server to adopt, or a connected remote session. */
export const ImportPlanRequestSchema = z.discriminatedUnion("sourceKind", [
  z.object({ sourceKind: z.literal("local-docker"), serverId: z.string().min(1) }),
  z.object({ sourceKind: z.literal("coolify"), sessionId: z.string().min(1), dbDataModes: ImportDbDataModesSchema.optional() }),
  z.object({ sourceKind: z.literal("dokploy"), sessionId: z.string().min(1), dbDataModes: ImportDbDataModesSchema.optional() }),
  z.object({ sourceKind: z.literal("caprover"), sessionId: z.string().min(1), dbDataModes: ImportDbDataModesSchema.optional() }),
  z.object({ sourceKind: z.literal("portainer"), sessionId: z.string().min(1), dbDataModes: ImportDbDataModesSchema.optional() }),
]);
export type ImportPlanRequestInput = z.infer<typeof ImportPlanRequestSchema>;

/** Apply a previously-previewed plan. `planHash` binds the apply to the exact plan the caller reviewed:
 *  the server re-plans and refuses (409) if the source changed since. local-docker adopts in place; a remote
 *  source (coolify/dokploy/caprover/portainer) COPIES each app onto `targetServerId` (a fresh Tugra server/cluster). */
const planHash = z.string().regex(/^[a-f0-9]{32}$/, "invalid planHash");
/** Operator acknowledgement of an ACKABLE plan blocker (`app.env.unresolved` / `app.env.key.invalid`): "create the
 *  app WITHOUT those variables". Outside planHash (the apply still re-plans and compares the hash exactly). An
 *  omitted `itemRef` acknowledges every item carrying that code. `app.env.tokenReadOnly` and every other blocker
 *  can never be acknowledged — the enum is the allow-list. */
export const ImportAckSchema = z.object({
  code: z.enum(["app.env.unresolved", "app.env.key.invalid"]),
  itemRef: z.string().min(1).max(300).optional(),
});
export type ImportAck = z.infer<typeof ImportAckSchema>;

// ── Service import choices (Coolify services → stopped Tugra COMPOSE apps) ─────────────────────────────────────────
const SVC_NAME = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/, "invalid compose service name");
const HOSTNAME = z
  .string()
  .max(253)
  .regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/, "invalid hostname (lowercase, dotted)");
/** A pinned image reference supplied for one compose service (from the source probe, or typed by the operator). The
 *  transform additionally refuses a pin whose repository differs from the service's own image. */
export const IMAGE_REF_RE = /^(?:[A-Za-z0-9][A-Za-z0-9.-]{0,100}:[0-9]{1,5}\/)?[A-Za-z0-9][A-Za-z0-9._/-]{0,200}(:[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?(@sha256:[a-f0-9]{64})?$/;
/** Per-service operator choices. Keys of `serviceChoices` are plan itemRefs. NOT part of the planHash. Everything here can
 *  only NARROW or rename what the importer does: it can never keep a member the safety gate rejects. */
export const ServiceChoiceSchema = z
  .object({
    skip: z.boolean().optional(),
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$/).optional(),
    environmentId: z.string().min(1).optional(),
    targetServerId: z.string().min(1).optional(),
    serviceDomains: z.array(z.object({ service: SVC_NAME, hostname: HOSTNAME, port: z.number().int().min(1).max(65535) }).strict()).max(20).optional(),
    hostnameMap: guardedRecord(HOSTNAME, HOSTNAME).optional(),
    volumes: guardedRecord(
        z.string().regex(VOLUME_NAME_RE),
        z
          .object({
            policy: z.enum(["copy", "empty", "skip"]),
            owner: z.object({ uid: z.number().int().min(0).max(65535), gid: z.number().int().min(0).max(65535) }).strict().optional(),
          })
          .strict(),
      )
      .optional(),
    dropMembers: z.array(SVC_NAME).max(32).optional(), // can only widen the dropped set
    pinImages: z.boolean().optional(), // default true when a pin exists
    pins: guardedRecord(SVC_NAME, z.string().regex(IMAGE_REF_RE)).optional(), // service key -> image ref
    privateNetwork: z.boolean().optional(), // default true for an internal-only single-service stack
    hold: z.boolean().optional(), // default true for cloudflared only
    secrets: SecretBindingsSchema.optional(), // variables the stack's compose uses, read from a connected secret store at each deploy
  })
  .strict();
export type ServiceChoice = z.infer<typeof ServiceChoiceSchema>;
export const ServiceChoicesSchema = guardedRecord(z.string().min(1).max(256), ServiceChoiceSchema).refine((r) => Object.keys(r).length <= 64, "at most 64 service choices");

/** The exact image an app or a database is created with, by plan itemRef: `repo:tag@sha256:...` (the image the source runs). NOT part of the
 *  planHash. A pin of another repository than the item's own is ignored (an app's image) or refused (a database that names one). */
export const ImagePinsSchema = guardedRecord(z.string().regex(/^(app|database):[\x21-\x7e]{1,280}$/, "invalid item ref"), z.string().regex(IMAGE_REF_RE).max(300)).refine((r) => Object.keys(r).length <= 2000, "too many image pins");

const mappingHash = z.string().regex(/^[a-f0-9]{32}$/, "invalid mappingHash");
/** The editable-mapping fields of a remote apply. `mapping` and `mappingHash` travel together (refined below). */
const remoteMappingFields = {
  mapping: ImportMappingDocSchema.optional(),
  mappingHash: mappingHash.optional(),
  reconcile: z.boolean().optional(),
  ignoreStoredMapping: z.boolean().optional(),
  saveMapping: z.boolean().optional(),
};
const remoteApplyFields = {
  sessionId: z.string().min(1),
  targetServerId: z.string().min(1),
  environmentId: z.string().min(1).optional(),
  planHash,
  acks: z.array(ImportAckSchema).max(2000).optional(),
  serviceChoices: ServiceChoicesSchema.optional(),
  /** Exact images of apps and databases (plan itemRef to `repo:tag@sha256:...`); the members of a stack are pinned in `serviceChoices[].pins`. */
  imagePins: ImagePinsSchema.optional(),
  ...remoteMappingFields,
  dbDataModes: ImportDbDataModesSchema.optional(),
  /** Multi-host placement: source server ref to Tugra server id (same team as `targetServerId`, which stays the default for
   *  every source server not listed). Outside planHash (placement is not part of the source plan); it binds the mappingHash. */
  serverMap: ImportServerMapSchema.optional(),
};
export const ImportApplySchema = z
  .discriminatedUnion("sourceKind", [
    z.object({ sourceKind: z.literal("local-docker"), serverId: z.string().min(1), planHash }),
    z.object({ sourceKind: z.literal("coolify"), ...remoteApplyFields }),
    z.object({ sourceKind: z.literal("dokploy"), ...remoteApplyFields }),
    z.object({ sourceKind: z.literal("caprover"), ...remoteApplyFields }),
    z.object({ sourceKind: z.literal("portainer"), ...remoteApplyFields }),
  ])
  .superRefine((v, ctx) => {
    if (v.sourceKind === "local-docker") return;
    if ((v.mapping !== undefined) !== (v.mappingHash !== undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [v.mapping === undefined ? "mapping" : "mappingHash"], message: "mapping and mappingHash must be sent together" });
    }
  });
export type ImportApplyInput = z.infer<typeof ImportApplySchema>;

/** Preview what the service import would do (pure transform against the live source), per service, with NO secret value
 *  or file content in the response. `choices` are the same per-service choices apply takes, keyed by plan itemRef. */
export const ImportServicesPreviewSchema = z.object({
  sessionId: z.string().min(1),
  sourceKind: z.enum(REMOTE_SOURCE_KINDS).optional(),
  choices: ServiceChoicesSchema.optional(),
  /** Only these service stacks (plan itemRefs) are read and answered; absent = every stack of the source. The first step's scope: a stack nobody is moving is not read. */
  itemRefs: z.array(z.string().min(1).max(400)).max(5000).optional(),
});
export type ImportServicesPreviewInput = z.infer<typeof ImportServicesPreviewSchema>;

/** Confirm body for the env-remap apply. `confirmToken` is the planHash the operator reviewed in the
 *  preview (a sha256 hex digest, 64 chars — distinct from the 32-char import planHash); the apply re-plans
 *  and refuses (409) if it no longer matches, so a stale diff is never written. */
export const ImportRemapEnvSchema = z.object({
  confirmToken: z.string().regex(/^[a-f0-9]{64}$/, "invalid confirmToken"),
});
export type ImportRemapEnvInput = z.infer<typeof ImportRemapEnvSchema>;

/** Body of `POST /import/git-links`: resolve, for the target server's team, how each imported git app would be linked. */
export const ImportGitLinksSchema = z.object({
  sessionId: z.string().min(1),
  targetServerId: z.string().min(1),
});
export type ImportGitLinksInput = z.infer<typeof ImportGitLinksSchema>;

/** Body of `POST /import/operations/:opId/git-links/relink`: optional per-app picks for ambiguous rows. */
export const ImportGitRelinkSchema = z.object({
  choices: guardedRecord(z.string().min(1).max(300), z.string().min(1).max(100)).optional(),
});
export type ImportGitRelinkInput = z.infer<typeof ImportGitRelinkSchema>;

/** Resolve a mapping against a fresh plan + a target server: the authoritative preview (effective names, placement,
 *  conflicts) bound to a `mappingHash`. Read-only — it creates nothing. */
export const ImportMappingResolveSchema = z.object({
  sessionId: z.string().min(1),
  sourceKind: z.enum(REMOTE_SOURCE_KINDS),
  planHash,
  targetServerId: z.string().min(1),
  environmentId: z.string().min(1).optional(),
  reconcile: z.boolean().optional(),
  /** The same per-database data modes the plan was made with — the resolve re-plans with them so its planHash matches. */
  dbDataModes: ImportDbDataModesSchema.optional(),
  /** The operator's risk acks from the plan step — the preview then treats an acked item as runnable, like apply. */
  acks: z.array(ImportAckSchema).max(2000).optional(),
  /** Multi-host placement the apply will use: it changes where items land, so it binds the mappingHash. */
  serverMap: ImportServerMapSchema.optional(),
  mapping: ImportMappingDocSchema,
});
export type ImportMappingResolveInput = z.infer<typeof ImportMappingResolveSchema>;

/** Save the per-source mapping profile (SHAPE-validated only, so a file can be saved offline). */
export const ImportMappingPutSchema = z.object({
  mapping: ImportMappingDocSchema,
  label: z.string().max(120).optional(),
  expectedVersion: z.number().int().min(1).optional(),
});
export type ImportMappingPutInput = z.infer<typeof ImportMappingPutSchema>;
