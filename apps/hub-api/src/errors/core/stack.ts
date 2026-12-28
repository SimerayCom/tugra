/**
 * A stack trace as text, taken apart: who threw what, and through which functions. Reads the traces of Node, Python, Java and Kotlin, Swift
 * and Dart. Text it does not know gives no frames, and the error is then told apart by its type and message (fingerprint.ts).
 */
export interface Frame {
  /** The function, with its class where the language says so. May be empty. */
  fn: string;
  file: string;
  line?: number;
  /** Code of the app itself, not of a library or of the language. */
  app: boolean;
}

/** One thrown error. The one that was reported comes first, then what caused it. */
export interface Thrown {
  type: string;
  message: string;
  frames: Frame[]; // where it was thrown comes first
}

const MAX_TEXT = 64 * 1024;
const MAX_LINE = 1_000;
const MAX_LINES = 2_000;
const MAX_FRAMES = 100;
/** Up to here a function that calls itself is shown every time. */
const REPEATED_FRAMES = 20;
const MAX_THROWN = 5;
const MAX_MESSAGE = 1_000;
const MAX_TYPE = 200;

const num = (s: string | undefined): number | undefined => (s === undefined ? undefined : Number(s));
const frame = (fn: string, file: string, line: string | undefined, app: boolean): Frame => ({ fn: fn.trim(), file: file.trim(), ...(line === undefined ? {} : { line: num(line) }), app });

/** `Type: message`, `Type` or only a message. */
const TYPE = /^(?:Uncaught |Unhandled exception: |Exception in thread "[^"]{0,200}" )?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(?: \[[A-Z0-9_]+\])?(?::\s?(.*))?$/;
const ENDS_LIKE_TYPE = /(?:Error|Exception|Failure|Throwable|Interrupt|Exit|Fault)$/;
function head(line: string): { type: string; message: string } {
  const m = TYPE.exec(line.trim());
  // a sentence that happens to hold a colon is a message: a type has no blank and starts like a name; without a message it says so itself, or has a package
  if (m && (m[2] !== undefined || ENDS_LIKE_TYPE.test(m[1]!) || m[1]!.includes("."))) return { type: m[1]!.slice(0, MAX_TYPE), message: (m[2] ?? "").slice(0, MAX_MESSAGE) };
  return { type: "", message: line.trim().slice(0, MAX_MESSAGE) };
}

// ---- Node ----

const NODE_PLACE = /^(.*?)(?::(\d+))?(?::(\d+))?$/;
const NODE_LIB = /(?:^|\/)node_modules\/|^node:|^internal\/|^native$|^<anonymous>$|^eval at |^$/;
/** `at fn (file:1:2)`, `at async fn (file:1:2)`, `at file:1:2`. A folder may have parentheses in its name, so the first ` (` counts. */
function nodeFrame(line: string): Frame | null {
  const at = /^\s*at (.+?)(?: \{)?$/.exec(line)?.[1];
  if (!at) return null;
  const open = at.endsWith(")") ? at.indexOf(" (") : -1;
  const m = NODE_PLACE.exec(open < 0 ? at.replace(/^async /, "") : at.slice(open + 2, -1))!;
  // `at least two` in a message is no frame
  if (m[2] === undefined && !/^(?:native|<anonymous>)$/.test(m[1]!)) return null;
  return frame(open < 0 ? "" : at.slice(0, open), m[1]!, m[2], !NODE_LIB.test(m[1]!.replace(/\\/g, "/")));
}

// ---- Java, Kotlin ----

const JAVA_AT = /^\s*at (?:[\w.@-]*\/{1,2})?([\w.$<>/-]{1,400})\(([^()]{0,300})\)/;
const JAVA_PLACE = /^(?:[^:]+\.(?:java|kt|kts|scala|groovy|clj)|SourceFile|Unknown Source|Native Method|r8-map-id-[\w-]+|Unknown)(?::(\d+))?$/;
const JAVA_LIB = /^(?:java|javax|jdk|sun|com\.sun|kotlin|kotlinx|scala|groovy|android|androidx|dalvik|libcore|com\.android|com\.google\.android|jakarta|org\.(?:springframework|apache|hibernate|eclipse|junit|slf4j|jboss)|io\.(?:netty|micronaut|quarkus|reactivex)|reactor|okhttp3|retrofit2)\./;
function javaFrame(line: string): Frame | null {
  const m = JAVA_AT.exec(line);
  const place = m && JAVA_PLACE.exec(m[2]!);
  if (!m || !place) return null;
  return frame(m[1]!, m[2]!.replace(/:\d+$/, ""), place[1], !JAVA_LIB.test(m[1]!));
}

// ---- Python ----

const PY_AT = /^\s*File "([^"]{1,500})", line (\d+)(?:, in (.{1,300}))?$/;
const PY_LIB = /(?:^|\/)(?:site-packages|dist-packages)\/|\/lib\/python\d|^<frozen |^<string>$/;
function pythonFrame(line: string): Frame | null {
  const m = PY_AT.exec(line);
  return m && frame(m[3] ?? "", m[1]!, m[2], !PY_LIB.test(m[1]!.replace(/\\/g, "/")));
}

// ---- Dart ----

const DART_AT = /^\s*#\d+\s+(.{1,400}?) \(([^()]{1,500}?)(?::(\d+))?(?::(\d+))?\)$/;
const DART_LIB = /^dart:|^package:(?:flutter|flutter_test|test_api|async|stream_transform|bloc|flutter_bloc|provider|riverpod|flutter_riverpod|dio|http)\//;
function dartFrame(line: string): Frame | null {
  const m = DART_AT.exec(line);
  return m && frame(m[1]!, m[2]!, m[3], !DART_LIB.test(m[2]!));
}

// ---- Swift ----

/** `3   Shop   0x0000000104a3c1b0 Cart.total() + 132 (Cart.swift:41)`, as Apple writes it. */
const APPLE_AT = /^\s*\d+\s+(\S.{0,100}?)\s+0x[0-9a-fA-F]+\s+(.{1,500}?)(?: \+ \d+)?(?: \(([^():]{1,300}):(\d+)\))?$/;
/** `3 [ra] 0x000055d0c1 total() + 44 in Shop at /src/Sources/Cart.swift:41:9`, as Swift itself writes it on a server. */
const SWIFT_AT = /^\s*\d+\s+(?:\[[^\]]{1,20}\]\s+)*0x[0-9a-fA-F]+\s+(.{1,500}?)(?: \+ \d+)? in (\S{1,200})(?: at (.{1,400}?):(\d+)(?::\d+)?)?$/;
const APPLE_LIB = /^(?:UIKit(?:Core)?|SwiftUI(?:Core)?|Foundation|CoreFoundation|CoreData|CFNetwork|QuartzCore|GraphicsServices|AppKit|WebKit|Combine|Network|Security|dyld.*|lib[A-Za-z_].*|\?\?\?)$/;
const swiftSystem = (file: string): boolean => /^\/(?:usr|home\/build-user|Applications\/Xcode)/.test(file);
function swiftFrame(line: string): Frame | null {
  const s = SWIFT_AT.exec(line);
  if (s) return frame(s[1]!, s[3] ?? s[2]!, s[4], !APPLE_LIB.test(s[2]!) && !swiftSystem(s[3] ?? ""));
  const a = APPLE_AT.exec(line);
  return a && frame(a[2]!, a[3] ?? a[1]!, a[4], !APPLE_LIB.test(a[1]!));
}

const READERS = { java: javaFrame, python: pythonFrame, dart: dartFrame, swift: swiftFrame, node: nodeFrame } as const;
type Language = keyof typeof READERS;

/** The language of the first line that is a frame. Java is asked before Node: both write `at …`, and only Java names a source file that way. */
function languageOf(lines: readonly string[]): Language | null {
  for (const line of lines) for (const language of Object.keys(READERS) as Language[]) if (READERS[language](line)) return language;
  return null;
}

const CAUSED = /^\s*Caused by: (.*)$/;
const NODE_CAUSE = /^\s*(?:\{ ?)?\[cause\]: (.*)$/;
const PY_START = /^\s*Traceback \(most recent call last\):$/;
const APPLE_REASON = /Terminating app due to uncaught exception '([^']{1,200})', reason: '(.{0,1000}?)'?$/;
const SWIFT_FATAL = /(?:^|: )Fatal error: (.*)$/;

/** The errors of a stack trace, the reported one first. Empty when the text is no stack trace of a known kind. */
export function parseStack(text: string): Thrown[] {
  const lines = text
    .slice(0, MAX_TEXT)
    .split(/\r?\n/, MAX_LINES)
    .map((l) => (l.length > MAX_LINE ? l.slice(0, MAX_LINE) : l));
  const language = languageOf(lines);
  if (!language) return [];
  return language === "python" ? python(lines) : forward(lines, language);
}

const NO_HEAD = /^\s*(?:Thread \d+|Last Exception Backtrace|Crash:|Backtrace)/;
const begin = (line: string): Thrown => ({ ...head(line), frames: [] });

/** A recursion can fill any limit: from some depth on, only frames that were not there yet are kept, so that the way into it is not lost. */
function bounded(frames: readonly Frame[]): Frame[] {
  const seen = new Set<string>();
  const out: Frame[] = [];
  for (const f of frames) {
    if (out.length >= MAX_FRAMES) break;
    const key = `${f.fn}\n${f.file}\n${f.line}`;
    if (out.length < REPEATED_FRAMES || !seen.has(key)) out.push(f);
    seen.add(key);
  }
  return out;
}

/** Traces that begin with the error and go from where it was thrown outwards; a cause follows with frames of its own. */
function forward(lines: readonly string[], language: Exclude<Language, "python">): Thrown[] {
  const read = READERS[language];
  const out: Thrown[] = [];
  let suppressed = false;
  for (const line of lines) {
    // what was suppressed is another error, with causes of its own: all of it is indented
    if (language === "java" && /^\s+Suppressed: /.test(line)) suppressed = true;
    if (suppressed && /^\s/.test(line)) continue;
    suppressed = false;
    const cause = CAUSED.exec(line) ?? (language === "node" ? NODE_CAUSE.exec(line) : null);
    if (cause) {
      if (out.length >= MAX_THROWN) break;
      out.push(begin(cause[1]!));
      continue;
    }
    const current = out.at(-1);
    const f = read(line);
    if (f) {
      if (!current) out.push({ type: "", message: "", frames: [f] });
      else current.frames.push(f);
      continue;
    }
    if (current?.frames.length || !line.trim()) continue; // `... 12 more`, a source line, an empty line
    const apple = language === "swift" ? APPLE_REASON.exec(line) : null;
    const fatal = language === "swift" ? SWIFT_FATAL.exec(line) : null;
    if (apple) out.splice(0, out.length, { type: apple[1]!, message: apple[2]!, frames: [] });
    else if (fatal) out.splice(0, out.length, { type: "Fatal error", message: fatal[1]!.slice(0, MAX_MESSAGE), frames: [] });
    else if (!current && !NO_HEAD.test(line)) out.push(begin(line));
    // what was logged before the trace: the line that names an error is the one that counts
    else if (current && language !== "swift" && !ENDS_LIKE_TYPE.test(current.type) && ENDS_LIKE_TYPE.test(head(line).type)) out[out.length - 1] = begin(line);
    // the message has more than one line
    else if (current && language !== "swift") current.message = `${current.message}\n${line.trim()}`.slice(0, MAX_MESSAGE);
  }
  return out.map((t) => ({ ...t, frames: bounded(t.frames) }));
}

/** Python writes the newest call last and the reported error last: both are turned round. */
function python(lines: readonly string[]): Thrown[] {
  const out: Thrown[] = [];
  let frames: Frame[] | null = null;
  for (const line of lines) {
    if (PY_START.test(line)) {
      frames = [];
      continue;
    }
    const f = pythonFrame(line);
    if (f) {
      (frames ??= []).push(f);
      continue;
    }
    // the source line of a frame is indented; the error itself is not
    if (frames?.length && line.trim() && !/^\s/.test(line)) {
      out.push({ ...pythonHead(line), frames: frames.reverse() });
      frames = null;
    }
  }
  if (frames?.length) out.push({ type: "", message: "", frames: frames.reverse() }); // cut before the last line
  return out.reverse().slice(0, MAX_THROWN).map((t) => ({ ...t, frames: bounded(t.frames) }));
}
/** Whatever stands there is the type: `KeyError: 'id'`, but also `requests.exceptions.Timeout`. */
function pythonHead(line: string): { type: string; message: string } {
  const m = /^([A-Za-z_][\w.]*)(?:: ?(.*))?$/.exec(line.trim());
  return m ? { type: m[1]!.slice(0, MAX_TYPE), message: (m[2] ?? "").slice(0, MAX_MESSAGE) } : head(line);
}
