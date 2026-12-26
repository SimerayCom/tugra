import type { PrismaService } from "../../src/prisma/prisma.service";

/**
 * Waits for something the test expects, instead of for a time in which it should have happened: a fixed pause is too short on a busy runner
 * and wasted on a fast one. The limit only decides when to give up, and the error then says what never came.
 */
export async function until(what: string, holds: () => boolean | Promise<boolean>, limitMs = 8000): Promise<void> {
  for (const end = Date.now() + limitMs; !(await holds()); await new Promise((r) => setTimeout(r, 25))) {
    if (Date.now() > end) throw new Error(`still waiting after ${limitMs} ms: ${what}`);
  }
}

/** The mock agent has been sent a command that contains `needle`. */
export const waitForCommand = (commands: string[], needle: string): Promise<void> =>
  until(`a command containing ${JSON.stringify(needle)}`, () => commands.join("\n").includes(needle));

/** The app has at least `least` deployments and none is queued or running: each has its final status, and its commands were answered. */
export const deploysEnded = (prisma: PrismaService, appId: string, least = 1): Promise<void> =>
  until(`${least} ended deployment(s) of ${appId}`, async () => {
    const rows = await prisma.deployment.findMany({ where: { appId }, select: { status: true } });
    return rows.length >= least && rows.every((d) => d.status !== "QUEUED" && d.status !== "RUNNING");
  });
