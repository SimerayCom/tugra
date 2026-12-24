/**
 * A template's own shell line must not have a value of the app written into its text: the value is put in before the shell reads the line.
 * Applied to the text that is sent to the server only. The catalog, the stored file and the snapshots a rollback uses keep the template's own
 * text, which is what the template's exceptions are tied to (template-provenance.ts); installed apps get this with their next deploy.
 */
export function templateShellValues(compose: string): string {
  // wireguard-easy: the container has the same value as `_PASSWORD`
  if (!/\b_PASSWORD(=|: *)['"]?\$\{PASSWORD_ADMIN\}/.test(compose)) return compose;
  return compose.replace(/eval (\\?")wgpw ('{1,2})\$\{PASSWORD_ADMIN\}\2 > \/pass-hash\1/g, (_m, q: string) => `wgpw ${q}$$_PASSWORD${q} > /pass-hash`);
}
