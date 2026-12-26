import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

/**
 * One stored file: JSON lines, gzipped, and encrypted when its destination is (AES-256-GCM with a key derived from the destination's own
 * backup key, so whoever holds that key can still open the file without this hub).
 */
const zip = promisify(gzip);
const unzip = promisify(gunzip);
const MAGIC = Buffer.from("TGO1");
const IV = 12;
const TAG = 16;
/** What one file may unpack to; the writer stays far below it. */
export const MAX_UNPACKED = 32 * 1024 * 1024;

const keyOf = (passphrase: string): Buffer => Buffer.from(hkdfSync("sha256", Buffer.from(passphrase, "utf8"), Buffer.alloc(0), "tugra-observe-v1", 32));

export async function pack(lines: readonly string[], passphrase: string | null): Promise<Buffer> {
  const data = await zip(Buffer.from(`${lines.join("\n")}\n`, "utf8"));
  if (passphrase === null) return data;
  const iv = randomBytes(IV);
  const cipher = createCipheriv("aes-256-gcm", keyOf(passphrase), iv);
  return Buffer.concat([MAGIC, iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}

export async function unpack(file: Buffer, passphrase: string | null): Promise<string[]> {
  let data = file;
  if (file.subarray(0, MAGIC.length).equals(MAGIC)) {
    if (passphrase === null) throw new Error("the file is encrypted and its destination has no key");
    const at = MAGIC.length + IV;
    const decipher = createDecipheriv("aes-256-gcm", keyOf(passphrase), file.subarray(MAGIC.length, at), { authTagLength: TAG });
    decipher.setAuthTag(file.subarray(file.length - TAG));
    data = Buffer.concat([decipher.update(file.subarray(at, file.length - TAG)), decipher.final()]);
  }
  const text = (await unzip(data, { maxOutputLength: MAX_UNPACKED })).toString("utf8");
  return text.split("\n").filter(Boolean);
}
