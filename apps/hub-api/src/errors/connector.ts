import type { Kind, RawSample } from "./core/sample";
import type { Status } from "./core/state";

/**
 * What a service that collects errors has to look like for them to be taken over from it (connectors/). It groups by itself: its group is
 * ours, under its id, and is never grouped again.
 */
export interface ExternalGroup {
  /** The id the service gives it. */
  id: string;
  kind: Kind;
  title: string;
  /** One line about it: the message, or where it happened. */
  detail: string;
  /** What the service itself says about it. */
  state: Status;
  /** Its page at the service. */
  link: string | null;
  firstAt: number | null;
  lastAt: number | null;
  firstRelease: string | null;
  lastRelease: string | null;
  /** How often on each day (`YYYY-MM-DD`), as far as the service knows by now: a later answer replaces an earlier one. */
  days: { day: string; count: number; people: number }[];
  /** Where one example of it can be read; see ConnectorSession.samples. */
  sample: string | null;
}

export const CONNECTOR_ERRORS = ["config", "auth", "permission", "disabled", "notFound", "quota", "network", "format"] as const;
export type ConnectorErrorCode = (typeof CONNECTOR_ERRORS)[number];

/** Says what went wrong in words of our own. What the service answered is never part of it: an answer can repeat the key. */
export class ConnectorError extends Error {
  constructor(
    readonly code: ConnectorErrorCode,
    message: string,
    /** The service asked to be left alone for this long. */
    readonly waitMs: number | null = null,
  ) {
    super(message);
  }
}

/** What is needed to ask the service. Both parts are what `Connector.account` made of what somebody typed. */
export interface Account {
  /** The app at the service. Shown to people. */
  app: string;
  /** Secret. */
  key: string;
}

export interface ConnectorSession {
  /** The groups that had errors in `[from, to)`, unix milliseconds; page by page. `more`: there were others than could be read. */
  groups(from: number, to: number): AsyncGenerator<{ groups: ExternalGroup[]; more: boolean }>;
  /** Examples by ExternalGroup.sample; null for one that is gone, or that says nothing that can be shown. One that could not be read this time is left out. */
  samples(refs: readonly string[]): Promise<Map<string, RawSample | null>>;
  /** Requests so far, the sign-in included. */
  readonly calls: number;
}

export interface Connector {
  readonly kind: string;
  /** How far back the service can be asked. */
  readonly historyDays: number;
  /** Checks what somebody typed and keeps only what is needed of it. Throws a ConnectorError of the kind `config`. */
  account(typed: Account): Account;
  /** `maxCalls`: how many requests it may make altogether. When they are used up, `groups` ends with `more` and `samples` with what it has. */
  open(account: Account, maxCalls: number): ConnectorSession;
}
