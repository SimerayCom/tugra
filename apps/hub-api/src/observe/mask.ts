import { isSecretName, maskCutValue, maskDeploymentText } from "../applications/deployment-log-mask";
import { MASK, MIN_MASKED_LENGTH, plainLogText } from "../applications/log-mask";
import { hidePersonal } from "../errors/core/privacy";
import type { Attrs, LogRecord, MetricRecord, SpanRecord } from "./otlp";

/**
 * Hides secrets before anything is stored: the values the app was started with, credentials in addresses, bearer tokens, private keys, and
 * whatever a name says is one (`password=…`, a `cookie` or `authorization` header). Personal data goes too (errors/core/privacy.ts): e-mail and
 * public IP addresses, phone and card numbers, IBANs. A service name stays: it is how the data is found.
 */
export type Mask = (text: string) => string;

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
  const done = new Map<string, string>();
  return (text) => {
    let out = done.get(text);
    if (out === undefined) done.set(text, (out = hide(text)));
    return out;
  };
}
const CUT_CREDENTIAL = /(:\/\/[^\s:/@]*:)[^\s/@]*$/;

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (v !== null && typeof v === "object") for (const x of Object.values(v)) strings(x, out);
  return out;
}

const hiddenName = (key: string): boolean => isSecretName(key) || /cookie/i.test(key);

function maskAttrs(a: Attrs, mask: Mask): Attrs {
  return Object.fromEntries(Object.entries(a).map(([k, v]) => [k, typeof v !== "string" || v === "" ? v : hiddenName(k) ? MASK : mask(v)]));
}

export function maskSpan(s: SpanRecord, mask: Mask): SpanRecord {
  return {
    ...s,
    n: mask(s.n),
    ...(s.m ? { m: mask(s.m) } : {}),
    ...(s.a ? { a: maskAttrs(s.a, mask) } : {}),
    ...(s.ev ? { ev: s.ev.map((e) => ({ ...e, n: mask(e.n), ...(e.a ? { a: maskAttrs(e.a, mask) } : {}) })) } : {}),
  };
}
export function maskLog(l: LogRecord, mask: Mask): LogRecord {
  return { ...l, m: mask(l.m), ...(l.a ? { a: maskAttrs(l.a, mask) } : {}) };
}
/** A metric keeps no attributes, only a digest of them. */
export const maskMetric = (m: MetricRecord, mask: Mask): MetricRecord => ({ ...m, n: mask(m.n) });
