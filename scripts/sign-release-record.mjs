#!/usr/bin/env node
// Release-time runner: the permanent signed record of ONE release, from the versions.json sign-manifest.mjs just wrote.
// Run AFTER `pnpm --filter @tugra/hub-api build` and sign-manifest.mjs. All format/verification logic lives in the
// jest-tested apps/hub-api/src/update/release-record.ts; this script only does I/O, and writes nothing that the real
// verifier would not accept.
//
//   UPDATE_SIGNING_KEY=<base64 32-byte seed> node scripts/sign-release-record.mjs \
//     --version 0.2.0 --channel stable --commit <40-hex> --versions out/versions.json --out-dir out
//
// Writes <out-dir>/releases/<version>/{RELEASE.json,RELEASE.json.sig}. The publish step copies that directory to gh-pages
// only when the version has none yet: the first record of a release is the one that stays.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  RELEASE_RECORD_NAME,
  RELEASE_RECORD_SIG_NAME,
  buildReleaseRecord,
  signReleaseRecord,
  verifyReleaseRecord,
} from "../apps/hub-api/dist/update/release-record.js";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      out[argv[i].slice(2)] = argv[i + 1];
      i++;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const seedB64 = process.env.UPDATE_SIGNING_KEY;
if (!seedB64) {
  console.error("sign-release-record: UPDATE_SIGNING_KEY env is required (base64 32-byte ed25519 seed)");
  process.exit(1);
}
for (const k of ["version", "channel", "commit", "versions", "out-dir"]) {
  if (!args[k]) {
    console.error(`sign-release-record: --${k} is required`);
    process.exit(1);
  }
}

try {
  const manifest = JSON.parse(await readFile(resolve(args.versions), "utf8"));
  const entry = manifest?.tugra?.[args.channel];
  if (!entry || entry.version !== args.version) throw new Error(`versions.json has no ${args.channel} entry for ${args.version}`);
  const record = buildReleaseRecord(entry, args.channel, args.commit);
  const { body, sig, publicKeyB64 } = signReleaseRecord(record, seedB64);
  verifyReleaseRecord(body, sig, publicKeyB64, args.version); // self-verify with the consumer's own check
  const dir = join(resolve(args["out-dir"]), "releases", args.version);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, RELEASE_RECORD_NAME), body);
  await writeFile(join(dir, RELEASE_RECORD_SIG_NAME), sig + "\n");
  console.log(`sign-release-record: wrote ${RELEASE_RECORD_NAME}(.sig) for ${args.version} to ${dir}`);
} catch (e) {
  console.error(`sign-release-record: refusing to publish — ${e.message}`);
  process.exit(1);
}
