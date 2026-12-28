import { AsyncLocalStorage } from "node:async_hooks";

/** The header a client sends with a long request to be able to follow it: an id of its own making (a UUID). */
export const RUN_KEY_HEADER = "x-run-key";
export const RUN_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Per-request store of that id. A plain singleton (not a DI provider), like auditContext, so the interceptor and the service share it. */
export const runContext = new AsyncLocalStorage<{ key: string } | undefined>();
