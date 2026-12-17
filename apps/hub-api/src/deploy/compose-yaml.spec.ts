import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { composeHookPlan } from "./compose-hooks";
import { evaluateComposePolicy } from "./compose-safety";
import { redactResolvedCompose } from "./compose-preview";
import { MAX_RENDERED_COMPOSE_BYTES } from "./compose-render";
import { composeServiceNames } from "./compose-script";
import { parseComposeYaml } from "./compose-yaml";

const outcome = (f: () => unknown): unknown => {
  try {
    return { value: f() };
  } catch {
    return "refused";
  }
};

/** CPU time of this process, so that a busy machine does not decide the result. */
const cpuMs = (f: () => unknown): number => {
  const from = process.cpuUsage();
  f();
  const used = process.cpuUsage(from);
  return (used.user + used.system) / 1000;
};

/** One service with as many environment entries as fit below `limit` bytes. */
const widest = (limit: number): string => {
  const lines = ["services:", "  web:", "    image: nginx", "    environment:"];
  let size = lines.join("\n").length;
  for (let i = 0; ; i++) {
    const line = `      K${i}: v`;
    size += line.length + 1;
    if (size > limit) return lines.join("\n");
    lines.push(line);
  }
};

describe("parseComposeYaml", () => {
  it.each([
    ["a plain stack", "services:\n  web:\n    image: nginx\n    ports: ['80:80']\n"],
    ["a merge key", "x-a: &a {restart: always, image: one}\nservices:\n  web:\n    <<: *a\n    image: two\n"],
    ["a list of merges", "x-a: &a {p: 1}\nx-b: &b {q: 2}\nservices:\n  web:\n    <<: [*a, *b]\n"],
    ["an empty text", ""],
    ["only a comment", "# nothing\n"],
    ["a scalar", "hello"],
    ["a list", "- a\n- b\n"],
    ["a null and an empty key", "a:\n? \n: b\n"],
    ["a repeated key in a block map", "services:\n  web: {image: a}\n  web: {image: b}\n"],
    ["a repeated key in a flow map", "services: {web: {image: a, image: b}}\n"],
    ["a repeated key in a map inside a list", "a:\n  - b: 1\n    b: 2\n"],
    ["a repeated key written in two ways", "a: 1\n\"a\": 2\n"],
    ["a repeated key inside a map used as a key", "? {a: 1, a: 2}\n: b\n"],
    ["a number and the same text", "1: a\n\"1\": b\n"],
    ["two merge keys", "x: &x {p: 1}\ny:\n  <<: *x\n  <<: *x\n"],
    ["broken text", "services: [\n"],
    ["an alias without an anchor", "a: *nope\n"],
    ["two documents", "a: 1\n---\nb: 2\n"],
    ["aliases that multiply", `a: &a [x,x,x,x,x,x,x,x,x]\n${"bcdefghi".split("").map((c, i) => `${c}: &${c} [${Array(9).fill(`*${"abcdefgh"[i]}`).join(",")}]`).join("\n")}\n`],
  ])("gives the library's own answer for %s", (_name, text) => {
    expect(outcome(() => parseComposeYaml(text))).toEqual(outcome(() => parse(text, { merge: true })));
  });

  it("refuses a repeated key", () => {
    expect(() => parseComposeYaml("services:\n  web:\n    privileged: true\n    privileged: false\n")).toThrow("Map keys must be unique");
  });

  it("takes the widest stack the hub accepts through the deploy check in a time that grows with its size, not with its square", () => {
    const check = (yaml: string) => () => {
      evaluateComposePolicy(yaml, { gitCloneRoot: "/data/x", project: "tugra-x", hubNetworks: [] });
      composeServiceNames(yaml);
      composeHookPlan({} as Parameters<typeof composeHookPlan>[0], yaml);
      redactResolvedCompose(yaml, []);
    };
    const large = widest(MAX_RENDERED_COMPOSE_BYTES);
    expect(large.length).toBeGreaterThan(MAX_RENDERED_COMPOSE_BYTES - 32);
    const small = widest(MAX_RENDERED_COMPOSE_BYTES / 8);
    check(small)(); // warm up, so that the small stack is not the one that pays for the compiler
    // eight times the size: about 8 times the work when it is linear, towards 64 times when every key is compared with all earlier ones
    // the best of three on both sides: one garbage collection in a worker that has run many files must not decide the result
    const best = (yaml: string) => Math.min(...[1, 2, 3].map(() => cpuMs(check(yaml))));
    expect(best(large) / best(small)).toBeLessThan(20);
  }, 240_000);

  it("does not let the library compare every key with all earlier ones", () => {
    const seen = jest.spyOn(Array.prototype, "some");
    try {
      parseComposeYaml("a: 1\nb: 2\n");
      const own = seen.mock.contexts.filter((c) => Array.isArray(c) && c.some((x) => x && typeof x === "object" && "key" in x)).length;
      expect(own).toBe(0);
      parse("a: 1\nb: 2\n", { merge: true }); // what the check above looks for, seen in the library's own parse
      expect(seen.mock.contexts.filter((c) => Array.isArray(c) && c.some((x) => x && typeof x === "object" && "key" in x)).length).toBeGreaterThan(0);
    } finally {
      seen.mockRestore();
    }
  });

  it("keeps the limit that bounds how long one deploy can hold the hub", () => {
    expect(MAX_RENDERED_COMPOSE_BYTES).toBe(512 * 1024);
  });

  it("is the only YAML reader of the deploy code", () => {
    const readers = readdirSync(__dirname)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".spec.ts") && f !== "compose-yaml.ts")
      .filter((f) => /import[^;]*(\bparse\w*\b|\*)[^;]*from ["']yaml["']|import\s+\w+[^;]*from ["']yaml["']|(require|import)\(["']yaml["']\)/.test(readFileSync(join(__dirname, f), "utf8")));
    expect(readers).toEqual([]);
  });
});
