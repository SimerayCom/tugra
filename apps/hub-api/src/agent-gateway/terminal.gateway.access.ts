/**
 * Tells the web terminal that someone's access may have changed, so it checks the open sessions right away instead of at
 * the next heartbeat. A plain module-level listener set: the services that change access need no dependency on the gateway
 * (which itself depends on some of them). It only asks for a new check; the gateway decides what stays open.
 */
export interface TerminalAccessChange {
  userId?: string;
  tokenId?: string;
}

type Listener = (change: TerminalAccessChange) => void;

const listeners = new Set<Listener>();

export function onTerminalAccessChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** No field set: check every open session (a change that can touch many members, e.g. a role edit). */
export function terminalAccessChanged(change: TerminalAccessChange = {}): void {
  for (const listener of listeners) listener(change);
}
