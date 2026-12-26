import { compare, compile, parse, Places, summarize, typesOf } from "./functions";

const at = (text: string) => parse(compile(text, "a.ts"));
/** "all": every test that loaded the file; otherwise the functions whose tests are concerned. */
const change = (from: string, to: string): "all" | string[] => {
  const d = compare(summarize(at(from)), at(to));
  return d.load ? "all" : [...d.functions].sort();
};
const CLASS = `import { Db } from "./db";
export class Users {
  constructor(private readonly db: Db) {}
  find(id: string) { return this.db.get(id); }
  all() { return this.db.list().map((u) => u.id); }
}`;

describe("a change inside a function", () => {
  it("concerns only that function", () => {
    expect(change(CLASS, CLASS.replace("get(id)", "get(id + 1)"))).toEqual(["/Users.find"]);
    expect(change(CLASS, CLASS.replace("u.id", "u.name"))).toEqual(["/Users.all/~"]);
  });
  it("types, comments and layout are no change", () => {
    expect(change(CLASS, CLASS.replace("id: string", "id: string | undefined").replace("{ return this.db.get", "{\n    // looks it up\n    return this.db.get"))).toEqual([]);
  });
  it("a default value and the word async belong to the function", () => {
    expect(change("export function f(a = 1) { return a; }", "export function f(a = 2) { return a; }")).toEqual(["/f"]);
    expect(change("export function f() { return 1; }", "export async function f() { return 1; }")).toEqual(["/f"]);
  });
  it("a function inside another one is told apart, and one more of them changes the outer one", () => {
    const f = "export const f = (l: number[]) => { const g = () => 1; return l.map((x) => x + g()); };";
    expect(change(f, f.replace("=> 1", "=> 2"))).toEqual(["/f/g"]);
    expect(change(f, f.replace("return", "const h = () => 3; return"))).toEqual(["/f"]);
  });
});

describe("a change that every test loading the file can see", () => {
  it.each([
    ["a constant", "const K = 1; export const f = () => K;", "const K = 2; export const f = () => K;"],
    ["an import that is used", 'import { a } from "./a"; export const f = () => a;', 'import { a } from "./b"; export const f = () => a;'],
    ["a decorator", "@d(1) export class A { m() {} }", "@d(2) export class A { m() {} }"],
    ["a class field", "export class A { x = 1; m() {} }", "export class A { x = 2; m() {} }"],
    ["a parent class", "export class A extends B { m() {} }", "export class A extends C { m() {} }"],
    ["an accessor that appears", "export class A { constructor() {} }", "export class A { constructor() {} get x() { return 1; } }"],
    ["a constructor that appears", "export class A { m() {} }", "export class A { constructor() { go(); } m() {} }"],
    ["a static method that appears", "export class A { constructor() {} }", "export class A { constructor() {} static make() {} }"],
    ["a computed method that appears", "export class A { constructor() {} }", "export class A { constructor() {} [Symbol.iterator]() {} }"],
    ["an export that is gone", "export const f = () => 1; export function g() {}", "export const f = () => 1; function g() {}"],
    ["an export that means something else", "function a() {} function b() {} export { a as x };", "function a() {} function b() {} export { b as x };"],
    ["a new function that takes the place of a global", "export const f = () => fetch('x');", "export const f = () => fetch('x'); function fetch(u: string) { return u; }"],
    ["a function that goes away while code that runs on load still names it", "function a() { return 1; } export const f = [a];", "export const f = [a];"],
    ["a second function of the same name", "export function f() { return 1; }", "export function f() { return 1; } function f() { return 2; }"],
    ["a method of a class without a constructor", "export class A { m() {} }", "export class A { m() {} onModuleInit() { go(); } }"],
  ])("%s", (_, from, to) => expect(change(from, to)).toBe("all"));
});

describe("a function that appears or goes away", () => {
  it("a new helper concerns only the function that calls it", () => {
    expect(change("export function f() { return 1; } export function g() { return 2; }", "export function f() { return h(); } export function g() { return 2; } function h() { return 1; }")).toEqual(["/f"]);
  });
  it("a new method concerns every test that made an instance: a framework or a parent class finds it by name", () => {
    const d = change(CLASS, CLASS.replace("  all()", "  onModuleInit() { this.all(); }\n  all()"));
    expect(d).toEqual(["/Users.all", "/Users.constructor", "/Users.find"]);
  });
  it("so does a method that goes away", () => {
    expect(change(CLASS.replace("  all()", "  close() {}\n  all()"), CLASS)).toContain("/Users.constructor");
  });
  it("a new method of an object is a change of what holds the object", () => {
    expect(change("export function f() { return { a() {} }; }", "export function f() { return { a() {}, then() {} }; }")).toEqual(["/f"]);
  });
});

describe("typesOf", () => {
  const same = (a: string, b: string): boolean => typesOf(a, "a.ts") === typesOf(b, "a.ts");
  it.each([
    ["a comment", "export type A = 1;", "/** one */\nexport type A = 1; // 1"],
    ["the body of a function that says what it returns", "export function f(): number { return 1; }", "export function f(): number { const a = 2; return a; }"],
    ["the body of such an arrow function", "export const f = (): number => 1;", "export const f = (): number => 2;"],
    ["the body of a constructor", "class A { constructor(readonly a: string) {} }", "class A { constructor(readonly a: string) { go(); } }"],
  ])("%s tells other files nothing", (_, a, b) => expect(same(a, b)).toBe(true));
  it.each([
    ["a type", 'export type A = "a";', "export type A = 1;"],
    ["a parameter", "export function f(a: string): void {}", "export function f(a: number): void {}"],
    ["what a constructor takes", "class A { constructor(readonly a: string) {} }", "class A { constructor(readonly a: number) {} }"],
    ["the body of a function whose type follows from it", "export function f() { return 1; }", 'export function f() { return "1"; }'],
    ["such a function as an argument of a decorator", "class A { @p({ type: () => X }) x: X; }", "class A { @p({ type: () => Y }) x: X; }"],
  ])("%s does", (_, a, b) => expect(same(a, b)).toBe(false));
});

describe("Places", () => {
  const js = "const a = () => 1;\nclass B {\n  x = 5;\n  m() { return [1].map((q) => q); }\n}\n";
  const places = new Places(parse(js).units);
  const keys = (l: [number, number][]) => l.map(([s, e]) => places.key(s, e));
  const place = (text: string): [number, number] => [js.indexOf(text), js.indexOf(text) + text.length];
  it("finds a function by its place, also when the start is counted another way", () => {
    expect(keys([place("() => 1"), place("(q) => q")])).toEqual(["/a", "/B.m/~"]);
    const [s, e] = place("m() { return [1].map((q) => q); }");
    expect(keys([[s + 1, e]])).toEqual(["/B.m"]);
  });
  it("a place that is no function counts for the function around it", () => {
    expect(keys([place("[1]")])).toEqual(["/B.m"]);
    expect(keys([place("x = 5")])).toEqual([null]); // runs on load, where any change counts for everybody
  });
});
