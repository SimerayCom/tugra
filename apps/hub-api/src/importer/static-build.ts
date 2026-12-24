/**
 * The build command of an imported static site. Nixpacks and Railpack find the build by themselves; Tugra's static build runs one command, alone,
 * in a fresh copy of the repository. So the command an import writes says what they would have done: install the dependencies, then build.
 */

/**
 * What they do before a build command when no install command is set: the lock file's own tool installs the dependencies. Corepack picks the
 * version the project names (`packageManager`); without one it must take the version it was tested with, not the newest, which may need a newer
 * Node than the build image has.
 */
const NODE_INSTALL =
  "export COREPACK_DEFAULT_TO_LATEST=0 && if [ -f pnpm-lock.yaml ]; then corepack enable && pnpm install --frozen-lockfile; " +
  "elif [ -f yarn.lock ]; then corepack enable && yarn install --frozen-lockfile; " +
  "elif [ -f package-lock.json ]; then npm ci; elif [ -f package.json ]; then npm install; fi";

/** What they build when no build command is set: the `build` script of package.json, when there is one. */
const NODE_BUILD = "if [ -f package.json ]; then npm run build --if-present; fi";

/** Whether a command installs the project's dependencies itself (a global tool, `-g`, is not that). */
const installs = (cmd: string): boolean =>
  cmd.split(/&&|\|\||[;|\n]/).some((c) => /\b(?:npm\s+(?:ci|i|install)|(?:pnpm|yarn|bun)\s+(?:i|install))\b/.test(c) && !/\s(?:-g|--global)(?:\s|$)/.test(c));

/** The one command: the source's own install and build command where it has them, what its builder would find where it has not. */
export function staticBuildCommand(install?: string | null, build?: string | null): string {
  // a list of its own must not lose its tail to the `&&`, nor a comment take what follows it
  const one = (c: string) => (c.includes("#") ? `sh -c '${c.replace(/'/g, "'\\''")}'` : /[;|&\n]/.test(c) ? `(${c})` : c);
  const own = { install: install?.trim(), build: build?.trim() };
  const run = own.build ? (own.install || !installs(own.build) ? one(own.build) : own.build) : own.install ? one(NODE_BUILD) : NODE_BUILD;
  const all = own.install ? `${one(own.install)} && ${run}` : own.build && installs(own.build) ? run : `${NODE_INSTALL} && ${run}`;
  // the build image has no pnpm, and only Yarn 1: corepack brings the one the project names
  const named = `${own.install ?? ""} ${own.build ?? ""}`;
  return /\b(?:pnpm|yarn)\b/.test(named) && !/\bcorepack\b/.test(named) ? `export COREPACK_DEFAULT_TO_LATEST=0 && corepack enable && ${all}` : all;
}
