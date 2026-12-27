import * as readline from "node:readline";

export interface Asker {
  ask: (question: string) => Promise<string>;
  interactive: boolean;
}

/** The question goes to stderr, so that `--json` output stays clean. */
const TERMINAL: Asker = {
  get interactive() {
    return !!process.stdin.isTTY;
  },
  ask: (question) =>
    new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
      let answered = false;
      rl.question(question, (answer) => {
        answered = true;
        rl.close();
        resolve(answer);
      });
      rl.on("close", () => (answered ? undefined : resolve(""))); // Ctrl+D or Ctrl+C is a no
    }),
};

/** Say what is about to happen, then go on only with a typed "yes" or `--yes`. Without a terminal there is nobody to ask, so it refuses. */
export async function confirmed(plan: string[], opts: { yes?: boolean; json?: boolean }, asker: Asker = TERMINAL): Promise<void> {
  // who is asked has to see the plan, also when the output goes to a file
  const asks = !opts.yes && asker.interactive;
  const out = opts.json || (asks && !process.stdout.isTTY) ? process.stderr : process.stdout;
  for (const l of plan) out.write(`${l}\n`);
  if (opts.yes) return;
  if (!asker.interactive) throw new Error("nothing was started: run this in a terminal to confirm it, or pass --yes");
  if ((await asker.ask('Type "yes" to go on: ')).trim().toLowerCase() !== "yes") throw new Error("not confirmed, nothing was started");
}
