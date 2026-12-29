/** For specs: a prisma stub on whose servers nothing runs and no cleanup holds anything. Adds only what is missing; returns the same object. */
export function onIdleServer<T extends object>(prisma: T): T {
  const p = prisma as Record<string, unknown> & { server?: object };
  p.server = Object.assign({ updateMany: async () => ({ count: 1 }) }, p.server);
  p.deployment ??= { count: async () => 0 };
  p.appMove ??= { findMany: async () => [] };
  p.projectMove ??= { findMany: async () => [] };
  p.$queryRaw ??= async () => [{ held: null }];
  p.$executeRaw ??= async () => 1;
  p.$transaction ??= (fn: (tx: unknown) => unknown) => fn(p);
  return prisma;
}
