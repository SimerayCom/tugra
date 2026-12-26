import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * Splits the cases of one slow file over several spec files, so that workers share them: `<name>.1of4.spec.ts` runs cases 1, 5, 9, ...
 * The part comes from the spec's own file name. A missing sibling is an error, so no case can get lost.
 */
export function takePart(): void {
  const file = expect.getState().testPath as string;
  const m = /^(.*)\.(\d+)of(\d+)\.spec\.ts$/.exec(basename(file));
  if (!m) throw new Error(`${file}: the name must end in .<part>of<parts>.spec.ts`);
  const part = Number(m[2]);
  const parts = Number(m[3]);
  for (let i = 1; i <= parts; i++) {
    if (!existsSync(join(dirname(file), `${m[1]}.${i}of${parts}.spec.ts`))) throw new Error(`part ${i} of ${parts} of ${m[1]} is missing`);
  }
  let n = 0;
  const mineNow = () => n++ % parts === part - 1;
  const real = globalThis.it;
  type Add = (name: string, fn?: jest.ProvidesCallback, timeout?: number) => void;
  const counted = (add: Add): Add => (name, fn, timeout) => {
    if (mineNow()) add(name, fn, timeout);
  };
  // every row of a table counts as a case
  const each = (table: readonly unknown[]) => {
    const rows = table.filter(mineNow);
    return (...rest: unknown[]) => {
      if (rows.length) (real.each(rows as unknown[]) as unknown as (...r: unknown[]) => void)(...rest);
    };
  };
  globalThis.it = Object.assign(counted(real as Add), real, { skip: counted(real.skip as Add), each }) as unknown as jest.It;
}
