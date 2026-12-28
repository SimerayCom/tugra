/** For specs of the backup alerts: Redis in memory (no TTL), and the notifications of a team whose channels can be named and can refuse. */
export function fakeRedis() {
  const m = new Map<string, string>();
  return {
    m,
    get: jest.fn(async (k: string) => m.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => void m.set(k, v)),
    del: jest.fn(async (...ks: string[]) => void ks.forEach((k) => m.delete(k))),
    acquireLease: jest.fn(async (k: string, token: string) => (m.has(k) ? false : (m.set(k, token), true))),
    releaseLease: jest.fn(async (k: string, token: string) => m.get(k) === token && m.delete(k)),
    compareAndSet: jest.fn(async (k: string, expected: string | null, next: string) => (m.get(k) ?? null) === expected && !!m.set(k, next)),
    compareAndDelete: jest.fn(async (k: string, expected: string) => m.get(k) === expected && m.delete(k)),
  };
}

/** `fireForEvent` sees every alert, however it was fired; `got` is which channel got which event. */
export function fakeChannels(channels: string[] = ["c1"]) {
  const world = { channels, refusing: [] as string[], got: [] as string[] };
  const fireForEvent = jest.fn().mockResolvedValue(undefined);
  const fireForEventFailed = jest.fn(async (team: string, event: string, ctx: unknown, opts: { only?: string[] } = {}) => {
    await fireForEvent(team, event, ctx);
    const to = world.channels.filter((c) => !opts.only || opts.only.includes(c));
    world.got.push(...to.filter((c) => !world.refusing.includes(c)).map((c) => `${c}:${event}`));
    return to.filter((c) => world.refusing.includes(c));
  });
  return { world, fireForEvent, notifications: { fireForEvent, fireForEventFailed, subscribed: jest.fn(async () => [...world.channels]) } };
}
