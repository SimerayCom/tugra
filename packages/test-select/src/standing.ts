/** What can matter to a test without the test ever opening it: a database made up beforehand, automatic mocks, the packages as they are installed. */
import { sha } from "./util";
import type { Tree } from "./tree";

const FOLDER = /^((?:.*\/)?(?:migrations?|migrate|drizzle|alembic))\/(.+)$/i;
/** A folder of that name holds database changes when something in it is SQL or numbered by order or date; a page or a package can have the name too. */
const CHANGE = /\.sql$|(?:^|\/)[vV]?\d{3,}[^/]*/;
const SCHEMA = /\.prisma$|(?:^|\/)(?:schema|structure)\.(?:sql|rb)$/;
/** What a package manager writes down about what it has installed. The lock file only says what should be there. */
const INSTALLED = [".pnpm/lock.yaml", ".package-lock.json", ".yarn-state.yml", ".yarn-integrity"];

/** Values that stand for such things, by the name a reason is made from. `dirs`: the folder of the suite and those above it. `isTest` tells test files, which speak for themselves. */
export function standing(tree: Tree, dirs: readonly string[], isTest: (path: string) => boolean): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  const folders = new Map<string, string[]>();
  const mocks: string[] = [];
  for (const f of tree.files.keys()) {
    if (/(?:^|\/)__mocks__\//.test(f)) mocks.push(f);
    if (isTest(f)) continue;
    const m = FOLDER.exec(f);
    if (m) folders.set(m[1], [...(folders.get(m[1]) ?? []), f]);
    else if (SCHEMA.test(f)) out[`database ${f}`] = tree.files.get(f)!;
  }
  for (const [dir, files] of folders)
    if (files.some((f) => CHANGE.test(f.slice(dir.length + 1)))) out[`database ${dir}`] = sha(files.sort().map((f) => `${f} ${tree.files.get(f)}`).join("\n"));
    else for (const f of files) if (SCHEMA.test(f)) out[`database ${f}`] = tree.files.get(f)!;
  // Jest puts such a file in the place of an installed package without being asked; its content is known from the tests that load it
  if (mocks.length) out.mocks = sha(mocks.sort().join("\n"));
  for (const d of dirs)
    for (const name of INSTALLED) {
      const f = `${d ? `${d}/` : ""}node_modules/${name}`;
      const v = tree.value(`f:${f}`);
      if (v !== null) out[`installed ${f}`] = v;
    }
  return out;
}
