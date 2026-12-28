/** The platforms whose own project file can be read. A `.env` file only adds values. */
export const PLATFORM_FORMATS = ["render", "fly", "heroku", "railway", "zeabur", "dokku", "dotenv"] as const;
export type PlatformFormat = (typeof PLATFORM_FORMATS)[number];

/** Why something in the file did not become a setting. The web translates `platformFile.note.<code>`. */
export const NOTE_LEVELS = {
  unknown_field: "warn", // a name this reader does not know
  not_carried: "warn", // known, but Tugra has no such setting
  invalid_value: "warn", // the value is not one Tugra accepts
  platform_only: "info", // region, plan, colour: it means something only on that platform
  domain_later: "info", // the address is added after DNS points here
  volume_data: "warn", // the disk is created empty
  cron_alone: "warn", // a scheduled job with no app of its own to run in
  task_variable: "warn", // a scheduled job names a variable that the app it runs in does not have
  secrets_elsewhere: "info", // the platform keeps the secret values outside this file
  registry_login: "warn", // the image needs a login
  buildpacks: "warn",
  replicas: "warn",
  extra_port: "warn",
  config_files: "warn",
  environment_overrides: "warn",
  code_file: "warn", // the settings are a program; it is never run
  dotenv_unused: "warn", // a variable of the .env file that no app names
  dotenv_shared: "warn", // several apps that have nothing to do with each other name it
  processes: "warn", // process types other than web
  scaled_to_zero: "warn", // it does not run there
  docker_options: "warn",
  builder_unknown: "warn", // the platform never built it, or in a way there is no counterpart for
  service_plugin: "warn", // a database that a plugin of the platform runs
  report_failed: "warn", // a question the platform did not answer
  too_many: "warn",
} as const;
export type NoteCode = keyof typeof NOTE_LEVELS;

/** A field NAME and a code, never the value: a file like this often holds secrets. */
export interface FileNote {
  field: string;
  code: NoteCode;
}

/** Why a variable named in the file has no value. The web translates `platformFile.missing.<reason>`. */
export const MISSING_REASONS = ["no_value", "database_part", "database_second", "service_reference", "generated_elsewhere", "invalid_name"] as const;
export type MissingReason = (typeof MISSING_REASONS)[number];

export interface FileVariable {
  value: string;
  /** Made here because the file asks for a generated value: the ids of the generated secrets it holds. */
  secrets?: string[];
}

export type AppRole = "web" | "private" | "worker" | "static";

/** One app as the file describes it, before it is checked against what Tugra accepts. */
export interface FileApp {
  ref: string;
  name: string;
  role: AppRole;
  /** Set for an image app; otherwise the app is built from a repository. */
  image?: string;
  repository?: string;
  branch?: string;
  baseDirectory?: string;
  build: "NIXPACKS" | "RAILPACK" | "DOCKERFILE" | "STATIC" | "HEROKU";
  dockerfilePath?: string;
  dockerTarget?: string;
  buildCommand?: string;
  startCommand?: string;
  /** How `startCommand` reaches a container that is not built by Nixpacks: after the image's entrypoint, or in its place. */
  startAs?: "command" | "entrypoint";
  /** The process of a buildpack image this app runs (`worker`). */
  process?: string;
  outputDir?: string;
  releaseCommand?: string;
  port?: number;
  health?: { path?: string; scheme?: string; method?: string; interval?: number; timeout?: number; retries?: number; startPeriod?: number };
  variables: Map<string, FileVariable>;
  missing: Map<string, MissingReason>;
  /** Variables that take the address of a database of the same file. */
  databases: Array<{ key: string; ref: string }>;
  volumes: Array<{ name: string; path: string }>;
  tasks: Array<{ name: string; schedule: string; command: string }>;
  domains: string[];
  watchPaths: string[];
  memoryMb?: number;
  cpus?: number;
  autoDeploy?: boolean;
  restart?: { policy: string; maxRetries?: number };
  stopGraceSec?: number;
  drainSec?: number;
}

export type FileEngine = "POSTGRES" | "MYSQL" | "MONGO" | "REDIS";

export interface FileDatabase {
  ref: string;
  name: string;
  engine: FileEngine;
  version?: string;
}

export interface FileFleet {
  apps: FileApp[];
  databases: FileDatabase[];
}

export function newApp(ref: string, name: string, role: AppRole): FileApp {
  return { ref, name, role, build: "NIXPACKS", variables: new Map(), missing: new Map(), databases: [], volumes: [], tasks: [], domains: [], watchPaths: [] };
}

/** Checked before anything is multiplied: every process of an app gets all of its variables. */
export const MAX_APPS = 50;
export const MAX_VARIABLES = 2_000;

/** What a reader gets besides its file. */
export interface ReadContext {
  /** The text of a second file of the same platform (Heroku's Procfile next to app.json). */
  companion?: string;
  /** A random value; the same id gives the same value within one read. */
  secret: (id: string) => string;
}
