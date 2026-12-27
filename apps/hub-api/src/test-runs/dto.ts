import { z } from "zod";

export const RUN_STATES = ["QUEUED", "STARTING", "RUNNING", "CLEANING", "FINISHED"] as const;
export const RUN_RESULTS = ["PASSED", "FAILED", "TIMED_OUT", "CANCELLED", "ERROR"] as const;
/** Why a run waits. */
export const WAIT_REASONS = ["engine_off", "no_worker", "wrong_platform", "too_large", "quarantined", "offline", "agent_outdated", "not_granted", "hosts_apps", "server_busy", "no_room", "waiting_turn"] as const;
/** Why a run has no verdict of its own (ERROR), or what a FAILED one ran into. */
export const END_REASONS = [
  "no_docker", "no_limits", "image_missing", "image_volumes", "revision_mismatch", "start_failed", "out_of_memory", "container_lost", "worker_lost", "worker_removed",
  "shard_unreported", "shard_mismatch",
] as const;
export type RunState = (typeof RUN_STATES)[number];
export type RunResult = (typeof RUN_RESULTS)[number];
export type WaitReason = (typeof WAIT_REASONS)[number];
export type EndReason = (typeof END_REASONS)[number];

/** The systems a profile can ask for. A worker carries its system as a label, so another kind of worker needs no new model. */
export const TEST_OS = ["linux"] as const;
export const TEST_ARCH = ["amd64", "arm64"] as const;
export type TestOs = (typeof TEST_OS)[number];
export type TestArch = (typeof TEST_ARCH)[number];
const OsSchema = z.enum(TEST_OS);
const ArchSchema = z.enum(TEST_ARCH);

export const PRIORITIES = { interactive: 0, gate: 1, background: 2 } as const;
const PrioritySchema = z.enum(["interactive", "gate", "background"]);
export type PriorityName = z.infer<typeof PrioritySchema>;
export const priorityName = (n: number): PriorityName => (n <= 0 ? "interactive" : n === 1 ? "gate" : "background");

const id = z.string().min(1).max(64);
/** A repository without tag or digest: a run brings the digest, so what ran is always known exactly. */
const imageRepository = z.string().max(255).regex(/^[a-z0-9]([a-z0-9._-]*[a-z0-9])?(:\d{1,5})?(\/[a-z0-9]([a-z0-9._-]*[a-z0-9])?)*$/, "an image repository without a tag or digest, e.g. ghcr.io/acme/app-tests");
// eslint-disable-next-line no-control-regex
const word = z.string().max(4096).regex(/^[^\u0000]*$/, "must not hold a NUL character");
const limits = {
  cpuMilli: z.number().int().min(100).max(256_000),
  memMb: z.number().int().min(64).max(1_048_576),
  scratchMb: z.number().int().min(16).max(1_048_576),
  pids: z.number().int().min(16).max(32_768),
  timeoutSec: z.number().int().min(10).max(21_600),
};

export const MAX_SHARDS = 16;
/** A part of a split run gets one more word than the profile's command, and the agent takes 64 words and 16 KiB in all. */
export const roomForShardWord = (command: string[]): boolean => command.length <= 63 && Buffer.byteLength(JSON.stringify(command)) <= 8_000;
export const NO_ROOM_FOR_SHARD_WORD = "a run in parts needs a command of at most 63 words and 8,000 bytes";

export const SaveTestProfileSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    projectId: id.nullable().default(null),
    image: imageRepository,
    os: OsSchema.default("linux"),
    /** The processor the image is built for; null: any. */
    arch: ArchSchema.nullable().default(null),
    /** The program and its arguments, word by word. There is no shell unless the first word is one. */
    command: z.array(word).min(1).max(64).refine((c) => c[0].length > 0, "the first word is the program").refine((c) => JSON.stringify(c).length <= 16_000, "the command is too long"),
    ...limits,
    scratchMb: limits.scratchMb.default(256),
    pids: limits.pids.default(512),
    timeoutSec: limits.timeoutSec.default(1800),
    priority: PrioritySchema.default("gate"),
    /** Into how many parts a run is split, each on whatever server has room. Left out: 1 for a new profile, unchanged for an existing one. */
    shards: z.number().int().min(1).max(MAX_SHARDS).optional(),
  })
  .strict()
  .refine((p) => p.scratchMb <= p.memMb, { path: ["scratchMb"], message: "scratch space is part of the memory limit and cannot be larger" })
  .refine((p) => (p.shards ?? 1) === 1 || roomForShardWord(p.command), { path: ["command"], message: NO_ROOM_FOR_SHARD_WORD });
export type SaveTestProfileInput = z.infer<typeof SaveTestProfileSchema>;

export const CreateTestProfileSchema = SaveTestProfileSchema.safeExtend({ teamId: id });
export type CreateTestProfileInput = z.infer<typeof CreateTestProfileSchema>;

export const TestProfileViewSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  projectId: z.string().nullable(),
  name: z.string(),
  image: z.string(),
  os: OsSchema,
  arch: ArchSchema.nullable(),
  command: z.array(z.string()),
  cpuMilli: z.number().int(),
  memMb: z.number().int(),
  scratchMb: z.number().int(),
  pids: z.number().int(),
  timeoutSec: z.number().int(),
  priority: PrioritySchema,
  shards: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TestProfileView = z.infer<typeof TestProfileViewSchema>;

export const PlanTestRunSchema = z
  .object({
    profileId: id,
    commit: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "the full commit id"),
    digest: z.string().regex(/^sha256:[0-9a-f]{64}$/, "the digest of the image to run, sha256:..."),
  })
  .strict();
export type PlanTestRunInput = z.infer<typeof PlanTestRunSchema>;

export const SubmitTestRunSchema = PlanTestRunSchema.extend({
  /** The same key with the same inputs is the same run, however often it is sent. */
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:/-]{8,200}$/, "8 to 200 letters, digits or . _ : / -"),
}).strict();
export type SubmitTestRunInput = z.infer<typeof SubmitTestRunSchema>;

export const CancelTestRunSchema = z.object({ reason: z.string().trim().max(200).optional() }).strict();
export type CancelTestRunInput = z.infer<typeof CancelTestRunSchema>;

export const ListTestRunsSchema = z
  .object({
    teamId: id.optional(),
    profileId: id.optional(),
    state: z.enum(["active", "finished"]).optional(),
    cursor: id.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(30),
  })
  .strict();
export type ListTestRunsInput = z.infer<typeof ListTestRunsSchema>;

const ResultSchema = z.enum(RUN_RESULTS);
const WaitReasonSchema = z.enum(WAIT_REASONS);

export const TestPlanViewSchema = z.object({
  enabled: z.boolean(),
  profileId: z.string(),
  profileName: z.string(),
  image: z.string(),
  commit: z.string(),
  command: z.array(z.string()),
  cpuMilli: z.number().int(),
  memMb: z.number().int(),
  timeoutSec: z.number().int(),
  priority: PrioritySchema,
  /** Null: it would start now. */
  wait: WaitReasonSchema.nullable(),
  queuedAhead: z.number().int(),
  workers: z.array(z.object({ serverId: z.string(), name: z.string(), wait: WaitReasonSchema.nullable() })),
  /** How long the last runs of this profile took; null while there is none to go by. */
  history: z.object({ runs: z.number().int(), medianSec: z.number(), p95Sec: z.number() }).nullable(),
  /** The last verdict on exactly these inputs, if there is one. It is information: nothing is skipped because of it. */
  previous: z.object({ id: z.string(), result: ResultSchema, endedAt: z.string() }).nullable(),
});
export type TestPlanView = z.infer<typeof TestPlanViewSchema>;

/** One part of a split run: it waits, runs and is cleaned up like a run of its own. */
const TestRunPartSchema = z.object({
  /** From 0. */
  index: z.number().int(),
  state: z.enum(RUN_STATES),
  result: ResultSchema.nullable(),
  reason: z.enum([...WAIT_REASONS, ...END_REASONS]).nullable(),
  attempt: z.number().int(),
  serverName: z.string().nullable(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
});

export const TestRunViewSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  projectId: z.string().nullable(),
  profileId: z.string().nullable(),
  profileName: z.string(),
  commit: z.string(),
  image: z.string(),
  /** Does the image itself name the commit it was built from? Null: it names none, so the commit is only what the caller said. */
  revisionMatch: z.boolean().nullable(),
  state: z.enum(RUN_STATES),
  /** The verdict of the test. It can be there while `state` is still CLEANING. */
  result: ResultSchema.nullable(),
  reason: z.enum([...WAIT_REASONS, ...END_REASONS]).nullable(),
  /** What it waited for and how long, longest first; kept after it started. */
  waits: z.array(z.object({ reason: WaitReasonSchema, seconds: z.number() })),
  os: OsSchema,
  arch: ArchSchema.nullable(),
  priority: PrioritySchema,
  attempt: z.number().int(),
  exitCode: z.number().int().nullable(),
  cancelRequested: z.boolean(),
  /** How many parts it was split into; 1: it was not. A split run has no server of its own, its parts do. */
  shards: z.number().int(),
  requestedBy: z.string(),
  serverId: z.string().nullable(),
  serverName: z.string().nullable(),
  cpuMilli: z.number().int(),
  memMb: z.number().int(),
  timeoutSec: z.number().int(),
  cpuSec: z.number().nullable(),
  memPeakMb: z.number().nullable(),
  /** `verified`: the worker was asked what is left of the run, and the answer was nothing. */
  cleanup: z.enum(["none", "pending", "unverified", "verified"]),
  canCancel: z.boolean(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  /** Of a split run, in their order. They are not runs of the list. */
  parts: z.array(TestRunPartSchema).optional(),
});
export type TestRunView = z.infer<typeof TestRunViewSchema>;
export const SubmittedTestRunSchema = TestRunViewSchema.extend({ /** The key was already used for these inputs: this is that run. */ duplicate: z.boolean() });
export type SubmittedTestRunView = z.infer<typeof SubmittedTestRunSchema>;
export const TestRunListSchema = z.object({ enabled: z.boolean(), runs: z.array(TestRunViewSchema), nextCursor: z.string().nullable() });
export type TestRunListView = z.infer<typeof TestRunListSchema>;

export const TestResultsViewSchema = z.object({
  id: z.string(),
  commit: z.string(),
  image: z.string(),
  revisionMatch: z.boolean().nullable(),
  state: z.enum(RUN_STATES),
  result: ResultSchema.nullable(),
  reason: z.enum([...WAIT_REASONS, ...END_REASONS]).nullable(),
  exitCode: z.number().int().nullable(),
  /** The end of what the test printed, credentials masked. Empty until it ended. */
  output: z.string(),
  command: z.array(z.string()),
  attempts: z.array(
    z.object({
      /** Which part of a split run it was, from 1; null: the run was not split. */
      shard: z.number().int().nullable(),
      attempt: z.number().int(),
      serverId: z.string(),
      acquiredAt: z.string(),
      releasedAt: z.string().nullable(),
      receipt: z.object({ containers: z.number().int(), volumes: z.number().int(), networks: z.number().int(), at: z.string() }).nullable(),
    }),
  ),
});
export type TestResultsView = z.infer<typeof TestResultsViewSchema>;

export const SaveTestWorkerSchema = z
  .object({
    enabled: z.boolean().default(true),
    cpuMilli: limits.cpuMilli,
    memMb: limits.memMb,
    maxRuns: z.number().int().min(1).max(64).default(1),
    /** Left out or false: the server is for tests only. It must hold no app, database or other running container, and none can be put there. */
    besideApps: z.boolean().default(false),
  })
  .strict();
export type SaveTestWorkerInput = z.infer<typeof SaveTestWorkerSchema>;

export const TestWorkerViewSchema = z.object({
  serverId: z.string(),
  serverName: z.string(),
  teamId: z.string(),
  enabled: z.boolean(),
  cpuMilli: z.number().int(),
  memMb: z.number().int(),
  maxRuns: z.number().int(),
  besideApps: z.boolean(),
  os: OsSchema,
  /** As the server reported it; null while it is not known. */
  arch: ArchSchema.nullable(),
  usedCpuMilli: z.number().int(),
  usedMemMb: z.number().int(),
  runs: z.number().int(),
  /** Null: it takes runs. */
  wait: WaitReasonSchema.nullable(),
  quarantinedAt: z.string().nullable(),
});
export type TestWorkerView = z.infer<typeof TestWorkerViewSchema>;

export const TestEngineSettingsSchema = z.object({ enabled: z.boolean() });
export const UpdateTestEngineSettingsSchema = z.object({ enabled: z.boolean() }).strict();
export type UpdateTestEngineSettingsInput = z.infer<typeof UpdateTestEngineSettingsSchema>;
