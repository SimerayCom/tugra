/**
 * Compares two versions of a source file function by function, on the JavaScript that really runs (types and comments gone).
 *
 * A test that loaded a file but never ran the function that changed cannot see the change. Everything outside a function body runs when
 * the file is loaded, so a difference there concerns every test that loaded it.
 */
import * as ts from "typescript";
import { sha } from "./util";

const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.CommonJS,
  jsx: ts.JsxEmit.ReactJSX,
  experimentalDecorators: true,
  emitDecoratorMetadata: true,
  esModuleInterop: true,
  removeComments: true,
  isolatedModules: true,
};
export const compile = (text: string, file: string): string => ts.transpileModule(text, { compilerOptions: OPTIONS, fileName: file }).outputText;

/**
 * What the compiler can tell other files about this one: everything but comments and the bodies of functions that say themselves what
 * they return. With full type information (decorator metadata, above all) this reaches the JavaScript of files that import it.
 */
export function typesOf(text: string, file: string): string {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const says = (n: ts.Node): boolean => isFn(n) && (n.type !== undefined || ts.isConstructorDeclaration(n) || ts.isSetAccessor(n));
  const done = ts.transform(sf, [
    (context) => (root) => {
      const visit = (n: ts.Node): ts.Node => (n.parent && n === (n.parent as Partial<Fn>).body && says(n.parent) ? ts.factory.createBlock([]) : ts.visitEachChild(n, visit, context));
      return ts.visitEachChild(root, visit, context);
    },
  ]);
  const out = ts.createPrinter({ removeComments: true }).printFile(done.transformed[0]);
  done.dispose();
  return out;
}

interface Unit {
  key: string;
  start: number;
  end: number;
  /** Its text without the functions inside it. */
  own: string;
}
interface Parsed {
  units: Unit[];
  /** What runs when the file is loaded, without the functions and methods that can only be reached by name. */
  load: string;
  /** Lines that only publish a name: `exports.a = a;`. */
  exports: string[];
  /** Named functions at the top of the file, and methods of its classes, that `load` leaves out. */
  named: { key: string; name: string; owner: string | null }[];
  /** Classes at the top of the file: whether the constructor is written out, so that running it is seen. */
  owners: Record<string, boolean>;
}

type Fn = ts.FunctionLikeDeclaration & { body: ts.Node };
const isFn = (n: ts.Node): n is Fn => ts.isFunctionLike(n) && !!(n as ts.FunctionLikeDeclaration).body;
const EXPORT = /(?:exports\.[\w$]+ = )+void 0;|exports\.([\w$]+) = ([\w$]+);/g;

export function parse(js: string): Parsed {
  const sf = ts.createSourceFile("x.js", js, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const units: Unit[] = [];
  const named: Parsed["named"] = [];
  const owners: Parsed["owners"] = {};

  const nameOf = (n: Fn): string => {
    if (ts.isConstructorDeclaration(n)) return "constructor";
    const kind = ts.isGetAccessor(n) ? "get " : ts.isSetAccessor(n) ? "set " : "";
    if (n.name) return kind + n.name.getText(sf);
    const p = n.parent;
    return (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.initializer === n ? p.name.getText(sf) : "";
  };
  /** The class at the top of the file a method belongs to, when nothing but its name leads to the method. */
  const ownerOf = (n: Fn): string | null => {
    const c = n.parent;
    if (!ts.isMethodDeclaration(n) || !ts.isIdentifier(n.name) || !ts.isClassLike(c) || ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)) return null;
    const holder = ts.isVariableDeclaration(c.parent) ? c.parent.parent.parent.parent : c.parent;
    return holder === sf ? classKey(c) : null;
  };
  const classKey = (c: ts.ClassLikeDeclaration): string => c.name?.text ?? (ts.isVariableDeclaration(c.parent) ? c.parent.name.getText(sf) : "class");

  const walk = (node: ts.Node, key: string): string => {
    const start = node === sf ? 0 : node.getStart(sf);
    const end = node === sf ? sf.end : node.end;
    const used = new Map<string, number>();
    let own = "";
    let at = start;
    const visit = (n: ts.Node, cls: string): void => {
      if (n !== node && isFn(n)) {
        const name = nameOf(n);
        const base = cls + (name || "~");
        const count = used.get(base) ?? 0;
        used.set(base, count + 1);
        const child = `${key}/${base}${count ? `#${count}` : ""}`;
        const owner = ownerOf(n);
        // a second function of the same name replaces the first, so it stays visible in the text around it
        const byName = count === 0 && (owner !== null || (ts.isFunctionDeclaration(n) && n.parent === sf && !!name));
        own += js.slice(at, n.getStart(sf)) + (byName ? " " : `\u0192${name} `);
        at = n.end;
        if (byName) named.push({ key: child, name, owner });
        walk(n, child);
        return;
      }
      if (ts.isClassLike(n)) {
        const c = classKey(n);
        if (node === sf) owners[c] = n.members.some((m) => ts.isConstructorDeclaration(m) && !!m.body);
        ts.forEachChild(n, (m) => visit(m, `${c}.`));
      } else ts.forEachChild(n, (m) => visit(m, ts.isObjectLiteralExpression(n) ? "" : cls));
    };
    ts.forEachChild(node, (m) => visit(m, ""));
    own = (own + js.slice(at, end)).replace(/\s+/g, " ");
    if (node !== sf) units.push({ key, start, end, own });
    return own;
  };
  const top = walk(sf, "");
  const exports: string[] = [];
  const load = top.replace(EXPORT, (_, to?: string, from?: string) => {
    if (to) exports.push(`${to}=${from}`);
    return " ";
  });
  return { units, load: load.replace(/\s+/g, " "), exports: exports.sort(), named, owners };
}

/** What is kept of a recorded version: enough to compare it with a later one without its text. */
export interface Summary {
  load: string;
  exports: string[];
  units: Record<string, string>;
  owners: Record<string, boolean>;
  methods: Record<string, string>;
}
const short = (s: string): string => sha(s).slice(0, 12);
export const summarize = (p: Parsed): Summary => ({
  load: short(p.load),
  exports: p.exports,
  units: Object.fromEntries(p.units.map((u) => [u.key, short(u.own)])),
  owners: p.owners,
  methods: Object.fromEntries(p.named.filter((n) => n.owner !== null).map((n) => [n.key, n.owner!])),
});

export interface Difference {
  /** Set when every test that loaded the file is concerned. */
  load?: string;
  /** Functions of the recorded version that are gone or read differently, or that a new method can change the meaning of. */
  functions: Set<string>;
}

/** What separates a recorded version from the present one. */
export function compare(old: Summary, now: Parsed): Difference {
  const next = summarize(now);
  const functions = new Set<string>();
  if (old.load !== next.load) return { load: "code that runs on load", functions };
  const gone = old.exports.find((e) => !next.exports.includes(e));
  if (gone) return { load: `export ${gone}`, functions };
  for (const [k, h] of Object.entries(old.units)) if (next.units[k] !== h) functions.add(k);

  /** A method that appears or goes away can be found by name on any instance: by a framework, or in place of an inherited one. */
  const instance = (cls: string): string | null => {
    if (!old.owners[cls]) return `a method of ${cls}, which has no constructor of its own`;
    for (const k of Object.keys(old.units)) if (k.startsWith(`/${cls}.`) && !k.slice(cls.length + 2).includes("/")) functions.add(k);
    return null;
  };
  /** A name that unchanged code uses means something else when a function of that name appears or goes away. */
  const stillUsed = (name: string): boolean => {
    const word = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$&")}(?![\\w$])`);
    return word.test(now.load) || now.units.some((u) => u.key !== `/${name}` && old.units[u.key] === next.units[u.key] && word.test(u.own));
  };
  for (const n of now.named) {
    if (old.units[n.key] !== undefined) continue;
    if (n.owner !== null) {
      const load = instance(n.owner);
      if (load) return { load, functions };
      continue;
    }
    if (stillUsed(n.name)) return { load: `the name ${n.name}`, functions };
  }
  for (const k of Object.keys(old.units)) {
    const name = /^\/([\w$]+)$/.exec(k)?.[1];
    if (name && next.units[k] === undefined && stillUsed(name)) return { load: `the name ${name}`, functions };
  }
  for (const [k, cls] of Object.entries(old.methods)) {
    if (next.units[k] !== undefined) continue;
    const load = instance(cls);
    if (load) return { load, functions };
  }
  return { functions };
}

/** Finds the functions at places V8 reports in one compiled text. */
export class Places {
  private readonly byEnd = new Map<number, Unit[]>();
  private readonly found = new Map<string, string | null>();
  constructor(private readonly units: readonly Unit[]) {
    for (const u of units) {
      const l = this.byEnd.get(u.end);
      if (l) l.push(u);
      else this.byEnd.set(u.end, [u]);
    }
  }
  /** A place that is no function of its own (a field's initial value) counts for the function around it; null: code that runs on load. */
  key(start: number, end: number): string | null {
    const place = `${start}:${end}`;
    let key = this.found.get(place);
    if (key === undefined) {
      let hit = this.byEnd.get(end)?.reduce((a, b) => (Math.abs(b.start - start) < Math.abs(a.start - start) ? b : a));
      if (!hit) for (const u of this.units) if (u.start <= start && u.end >= end && (!hit || u.end - u.start < hit.end - hit.start)) hit = u;
      this.found.set(place, (key = hit?.key ?? null));
    }
    return key;
  }
}
