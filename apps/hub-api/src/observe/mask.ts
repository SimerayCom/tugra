import { isSecretName, maskCutValue, maskDeploymentText } from "../applications/deployment-log-mask";
import { MASK, MIN_MASKED_LENGTH, plainLogText } from "../applications/log-mask";
import { hidePersonal } from "../errors/core/privacy";
import type { Attrs, LogRecord, MetricRecord, SpanRecord } from "./otlp";

/**
 * Hides secrets before anything is stored: the values the app was started with, credentials in addresses, bearer tokens, private keys, and
 * whatever a name says is one (`password=…`, a `cookie` or `authorization` header). Personal data goes too (errors/core/privacy.ts): e-mail and
 * public IP addresses, phone and card numbers, IBANs.
 */
export interface Mask {
  (text: string): string;
  /** A service name stays as it is unless it carries a secret or personal data itself: it is how the data is found. */
  service: (name: string) => string;
}

/** `values`: what the app was started with; null when it could not be read. `records`: what is about to be masked, all of it. */
export function maskFor(records: readonly unknown[], values: readonly string[] | null): Mask {
  // an app can have thousands of remembered values and a request tens of thousands of strings: only the values that occur are looked for in each
  const all = [...new Set(strings(records))].join("\n");
  const plain = plainLogText(all);
  const near = (values ?? []).filter((v) => all.includes(v.slice(0, MIN_MASKED_LENGTH)) || plain.includes(v.slice(0, MIN_MASKED_LENGTH)));
  const hide = (text: string): string => {
    // a text that was cut may end inside a value, which is then not recognised as a whole
    const whole = text.endsWith("…") ? maskCutValue(text.slice(0, -1), near).replace(CUT_CREDENTIAL, `$1${MASK}`) + "…" : text;
    return hidePersonal(maskDeploymentText(whole, near));
  };
  // the points of a metric repeat its name, spans that of their route
  return Object.assign(remember(hide), { service: remember(hideService) });
}
const CUT_CREDENTIAL = /(:\/\/[^\s:/@]*:)[^\s/@]*$/;

function remember(hide: (text: string) => string, max = Infinity): (text: string) => string {
  const done = new Map<string, string>();
  return (text) => {
    let out = done.get(text);
    if (out === undefined) {
      if (done.size >= max) done.clear();
      done.set(text, (out = hide(text)));
    }
    return out;
  };
}

/** `auth:api`, `token-service:8080`, `key/worker:v2`: a name with a part, a port or a version behind it. `password:letmein` is none. */
const PLAIN_SERVICE = /^(?!.*(?:passw(?:or)?d|passphrase|secret|api[_.-]?key):)[\p{L}\p{N}_./-]+(?::(?:[\p{L}_.-]+|v?\d{1,5}(?:\.\d{1,5}){0,3}))?$/iu;
/** Goes by the form alone: the values the app was started with hold the name of the service itself (`OTEL_SERVICE_NAME`). */
function hideService(name: string): string {
  if (PLAIN_SERVICE.test(name)) return hidePersonal(name);
  const whole = name.endsWith("…") ? `${name.slice(0, -1).replace(CUT_CREDENTIAL, `$1${MASK}`)}…` : name;
  return hidePersonal(maskDeploymentText(whole, []));
}

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (v !== null && typeof v === "object") for (const x of Object.values(v)) strings(x, out);
  return out;
}

const hiddenName = (key: string): boolean => isSecretName(key) || /cookie/i.test(key);

/** Names that hold a word like `token` and say how many, how long or until when: `gen_ai.usage.input_tokens`, `password.length`, `token.expires_at`. */
const COUNTED = /tokens(?:$|[_.-])|[_.-](?:count|usage)(?:$|[_.-])|[_.-](?:total|limit|length|size|used|remaining|attempts|retries|age|ttl|ms|seconds|bytes|expiry|expiration|expires(?:[_.-](?:in|at))?)$/i;
const COUNTED_CAMEL = /(?:Count|Total|Limit|Length|Size|Usage|Used|Remaining|Attempts|Retries|Age|Ttl|TTL|Ms|Seconds|Bytes|Expiry|Expiration|Expires(?:In|At)?)$/;
/** Is this number or yes/no the secret its name speaks of? `user.password` is, a number of tokens is not. */
const secretScalar = (key: string, v: number | boolean): boolean => hiddenName(key) && (typeof v === "boolean" || !(COUNTED.test(key) || COUNTED_CAMEL.test(key)));

function maskAttrs(a: Attrs, mask: Mask): Attrs {
  return Object.fromEntries(Object.entries(a).map(([k, v]) => [k, typeof v !== "string" ? (secretScalar(k, v) ? MASK : v) : v === "" ? v : hiddenName(k) ? MASK : mask(v)]));
}

export function maskSpan(s: SpanRecord, mask: Mask): SpanRecord {
  return {
    ...s,
    s: mask.service(s.s),
    n: mask(s.n),
    ...(s.m ? { m: mask(s.m) } : {}),
    ...(s.a ? { a: maskAttrs(s.a, mask) } : {}),
    ...(s.ev ? { ev: s.ev.map((e) => ({ ...e, n: mask(e.n), ...(e.a ? { a: maskAttrs(e.a, mask) } : {}) })) } : {}),
  };
}
export function maskLog(l: LogRecord, mask: Mask): LogRecord {
  return { ...l, s: mask.service(l.s), m: mask(l.m), ...(l.a ? { a: maskAttrs(l.a, mask) } : {}) };
}
/** A metric keeps no attributes, only a digest of them. */
export const maskMetric = (m: MetricRecord, mask: Mask): MetricRecord => ({ ...m, s: mask.service(m.s), n: mask(m.n), ...(m.u ? { u: mask(m.u) } : {}) });

/**
 * For records that were stored before service names, units, and numbers and yes/no values with a secret's name were hidden: hides just these.
 * The rest was hidden when it was stored; a value the hub no longer knows by now cannot be found in it. `values` as in maskFor.
 */
export function storedMask(values: readonly string[] | null): <T extends SpanRecord | LogRecord | MetricRecord>(r: T) => T {
  const service = remember(hideService, 2_000);
  const unit = remember((u) => maskFor([u], values)(u), 2_000);
  const scalars = (a: Attrs): Attrs => {
    let out = a;
    for (const [k, v] of Object.entries(a)) {
      if (typeof v === "string" || !secretScalar(k, v)) continue;
      if (out === a) out = { ...a };
      out[k] = MASK;
    }
    return out;
  };
  return (r) => {
    const { s, u, a, ev } = r as { s: string; u?: string; a?: Attrs; ev?: SpanRecord["ev"] };
    return {
      ...r,
      s: service(s),
      ...(u ? { u: unit(u) } : {}),
      ...(a ? { a: scalars(a) } : {}),
      ...(ev ? { ev: ev.map((e) => (e.a ? { ...e, a: scalars(e.a) } : e)) } : {}),
    };
  };
}
