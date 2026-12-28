import { createHmac } from "node:crypto";
import { isIPv6 } from "node:net";

/**
 * Hides what identifies a person in free text: e-mail addresses, phone numbers, public IP addresses, card numbers, IBANs and sign-in tokens.
 * What only looks like one stays readable: a card number and an IBAN must have the right check digits, a package `name@1.2.3` is no address,
 * and an address of a private network names a machine, not a person. The secrets of an app are hidden elsewhere, by whoever knows them.
 */
const EMAIL = /(?<![\p{L}\p{N}._+'-]|:\/\/)(?!git@)(?:[\p{L}\p{N}._+'-]|%2[Bb7DdEe]|%5[Ff]){1,64}(?:@|%40)(?!\dx\.|\d+\.\d)(?:[\p{L}\p{N}-]{1,63}\.){1,8}(?!(?:service|socket|timer|mount|target|slice|scope)(?!\p{L}))\p{L}{2,24}(?![\p{L}\p{N}-])/gu;
const JWT = /(?<![\w-])eyJ[\w-]{8,}(?:\.[\w-]*){0,4}/g;
/** Not the version of a product: `Chrome/120.0.0.0`, `Version: "1.2.3.4"`. */
const IPV4 = /(?<![\w.]|\b[A-Z]\w{0,20}\/|\b[Vv]er(?:sion)?["']?[ :=]{1,2}["']?)\d{1,3}(?:\.\d{1,3}){3}(?!\w|\.\d)/g;
/** Also behind a name, as in `addr:2a00:…`; the name has a letter that no such address has. */
const IPV6 = /(?:(?<![\w:.])|(?<=[g-z_][a-f]{0,3}:))[0-9a-f:]{6,39}(?![\w:])/gi;
const IBAN = /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?(?![A-Za-z0-9])/g;
const CARD = /(?<![\w.-])\d(?:[ -]?\d){12,18}(?![\w-])/g;
/** With a country code, the Turkish form, and the three-three-four form of North America. `500 1048576` and `0.5321234567` are none. */
const PHONES: readonly RegExp[] = [
  /(?:(?<![\w.+-])(?:\+|00(?=[1-9]\d{0,2}[ -]))|%2[Bb])[1-9]\d{0,2}(?:[ .-]?\(?\d{1,4}\)?){2,6}(?!\w)/g,
  /(?<![\w.+-])(?:0[ -]?\(?[2-58]\d{2}\)?|\([2-58]\d{2}\))[ .-]?\d{3}[ .-]?\d{2}[ .-]?\d{2}(?![\w-])/g,
  /(?<![\w.+/-])5\d{2}[ .-]\d{3}[ .-]\d{2}[ .-]\d{2}(?![\w-])/g,
  /(?<![\w.+/-])(?:1[ .-])?(?:\([2-9]\d{2}\) ?|[2-9]\d{2}(?:[.-]| (?=\d{3}-)))\d{3}[.-]\d{4}(?![\w-])/g,
];

const CARD_ISSUER = /^(?:4(?:\d{12}|\d{15}|\d{18})|5[1-5]\d{14}|2[2-7]\d{14}|3[47]\d{13}|3[0689]\d{12}|35\d{14}|6(?:011|4\d\d|5\d\d)\d{12}|62\d{14,17}|9792\d{12})$/;
function isCard(text: string): boolean {
  const digits = text.replace(/\D/g, "");
  if (!CARD_ISSUER.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const d = Number(digits[digits.length - 1 - i]);
    sum += i % 2 ? (d > 4 ? d * 2 - 9 : d * 2) : d;
  }
  return sum % 10 === 0;
}

function isIban(text: string): boolean {
  const s = text.replace(/ /g, "");
  if (s.length < 15 || s.length > 34 || !/^[A-Z]{2}\d{2}/.test(s)) return false;
  let rest = 0;
  for (const c of s.slice(4) + s.slice(0, 4)) rest = Number(`${rest}${parseInt(c, 36)}`) % 97;
  return rest === 1;
}

/** The part of a run of groups that is one: a security code or another number may stand right before or behind it. */
function within(run: string, valid: (part: string) => boolean, name: string): string {
  const parts = run.split(/([ -])/);
  for (let from = 0; from < parts.length; from += 2)
    for (let to = parts.length; to > from; to -= 2) if (valid(parts.slice(from, to).join(""))) return parts.slice(0, from).join("") + name + within(parts.slice(to).join(""), valid, name);
  return run;
}

/** An address anybody can be reached at. Those of a private network, the machine itself or a mask are left as they are. */
function isPublicV4(ip: string): boolean {
  const o = ip.split(".").map(Number);
  if (o.some((n) => n > 255)) return false;
  const [a, b, c, d] = o as [number, number, number, number];
  if (b + c + d === 0) return false; // `13.0.0.0` is a version
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168));
}
const isPublicV6 = (ip: string): boolean => /\d/.test(ip) && ip.split(":").filter(Boolean).length > 2 && isIPv6(ip) && !/^f[cdef]/i.test(ip);

/** What a cut left of an address, a token or a number: nobody can check it any more, so it goes. `…` is what the cut leaves behind. */
const CUT: readonly [RegExp, string][] = [
  [/(?:[\p{L}\p{N}._+'-]|%2[Bb7DdEe]|%5[Ff]){1,64}(?:@|%40)[\p{L}\p{N}.-]{0,100}…$/u, "[email]…"],
  [/(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){1,8} ?[A-Z0-9]{0,3}…$/, "[iban]…"],
  [/(?<![\w.])\+?\d(?:[ .-]?\d){6,18}…$/, "[number]…"],
];

const MAYBE = /@|%40|\d{2}|:[0-9a-f]*:|eyJ/i;

export function hidePersonal(text: string): string {
  if (!MAYBE.test(text)) return text;
  let out = text.replace(JWT, "[token]").replace(EMAIL, "[email]");
  if (out.endsWith("…")) for (const [pattern, name] of CUT) out = out.replace(pattern, name);
  if (!/\d/.test(out)) return out;
  out = out
    .replace(IBAN, (s) => within(s, isIban, "[iban]"))
    .replace(CARD, (s) => within(s, isCard, "[card]"))
    .replace(IPV4, (s) => (isPublicV4(s) ? "[ip]" : s))
    .replace(IPV6, (s) => (isPublicV6(s) ? "[ip]" : s));
  for (const phone of PHONES) out = out.replace(phone, (s) => (/^\D*(?:\d\D*){8,15}$/.test(s) ? "[phone]" : s));
  return out;
}

/** The folder of somebody's computer carries their name. Only Windows has blanks in it. */
export const hideHome = (text: string): string => text.replace(/(\\Users\\)[^\\/\n'":]{1,64}(?=\\)/gi, "$1~").replace(/((?:^|[\\/])(?:Users|home)[\\/])[^\\/\s'":]{1,64}/g, "$1~");

/**
 * Somebody as a number that says nothing about them: enough to count people and to find what one person left, useless without the key. Each
 * source has a key of its own, so the same person cannot be followed from one source to another.
 */
export const personKey = (secret: string, id: string): string => createHmac("sha256", secret).update(id.trim()).digest("base64url").slice(0, 22);
