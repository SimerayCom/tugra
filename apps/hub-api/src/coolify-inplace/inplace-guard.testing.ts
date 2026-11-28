/**
 * For the "nothing of Coolify's is ever removed" specs: the only removals a takeover script may hold are of Tugra's OWN containers (the guard
 * and a volume pin), each behind a check of its Tugra label. Those are taken out of the text here, and only when that check is in the same
 * script; anything else that removes stays for the spec to find.
 */
export function ownRemovals(script: string): string {
  let s = script;
  if (s.includes(`[ "$old" = 'coolify-guard' ]`) || s.includes(`[ "$role" = 'coolify-guard' ]`)) s = s.replace(/docker rm -f tugra-coolify-guard/g, "");
  if (s.includes(`[ "$have" = "volume-pin|$1" ]`)) s = s.replace(/docker rm "\$2"/g, "");
  return s;
}
