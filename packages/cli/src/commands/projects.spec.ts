import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { setProfile } from "../config";
import { register } from "./projects";

let dir: string;
let out: string[];
let asked: string[];
const origFetch = globalThis.fetch;
const origTty = process.stdout.isTTY;
const yaml = "# The settings of a project\nversion: 1\nproject:\n  name: \u0085shop\n";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tugra-cli-"));
  process.env.XDG_CONFIG_HOME = dir;
  setProfile("default", { hub: "https://h", token: "tugra_pat_x" });
  out = [];
  asked = [];
  jest.spyOn(process.stdout, "write").mockImplementation((s) => (out.push(String(s)), true));
  jest.spyOn(process.stderr, "write").mockImplementation(() => true);
  globalThis.fetch = jest.fn(async (url: string | URL | Request) => {
    asked.push(String(url));
    return new Response(JSON.stringify({ fileName: "tugra.yaml", yaml }), { status: 200 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.XDG_CONFIG_HOME;
  globalThis.fetch = origFetch;
  process.stdout.isTTY = origTty;
  jest.restoreAllMocks();
});

const run = async (...args: string[]) => {
  const p = new Command();
  register(p);
  await p.parseAsync(["node", "tugra", "projects", "export", ...args]);
};

describe("projects export", () => {
  it("pipes the file byte for byte", async () => {
    process.stdout.isTTY = false;
    await run("p/1");
    expect(asked).toEqual(["https://h/api/v1/projects/p%2F1/export"]);
    expect(out.join("")).toBe(yaml);
  });

  it("shows it in a terminal without control characters", async () => {
    process.stdout.isTTY = true;
    await run("p1");
    expect(out.join("")).toBe(yaml.replace("\u0085", ""));
  });

  it("writes it to a file and prints nothing of it", async () => {
    const file = path.join(dir, "tugra.yaml");
    await run("p1", "-o", file);
    expect(fs.readFileSync(file, "utf8")).toBe(yaml);
    expect(out).toEqual([]);
  });

  it("--json answers as the API does", async () => {
    await run("p1", "--json");
    expect(JSON.parse(out.join(""))).toEqual({ fileName: "tugra.yaml", yaml });
  });
});

describe("projects apply", () => {
  const plan = {
    fingerprint: "f1", changes: true, fileProject: "shop",
    items: [
      { kind: "app", environment: "production", name: "web", action: "change", changes: [{ path: "limits.memoryMb", from: null, to: "512" }], notes: [{ code: "fixed", path: "server" }], kept: [], needs: [{ kind: "variable", name: "A" }, { kind: "variable", name: "B" }] },
      { kind: "app", environment: "production", name: "same", action: "none", changes: [], notes: [], kept: [], needs: [] },
    ],
    onlyHere: [{ ref: "app:a2", kind: "app", environment: "production", name: "old", app: null }],
  };
  const done = { complete: true, deleted: [], items: [{ kind: "app", environment: "production", name: "web", id: "a1", status: "changed", written: ["limits.memoryMb"], problems: [], warnings: [] }] };
  let sent: { url: string; body: Record<string, unknown> }[];
  const answer = (p: object, r: object = done) => {
    sent = [];
    globalThis.fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(String(url).endsWith("/plan") ? p : r), { status: 200 });
    }) as unknown as typeof fetch;
  };
  const apply = async (...args: string[]) => {
    const file = path.join(dir, "tugra.yaml");
    fs.writeFileSync(file, yaml);
    const p = new Command();
    register(p);
    await p.parseAsync(["node", "tugra", "projects", "apply", "p1", file, ...args]);
  };
  const origIn = process.stdin.isTTY;
  beforeEach(() => {
    process.stdin.isTTY = false;
    answer(plan);
  });
  afterEach(() => {
    process.stdin.isTTY = origIn;
    process.exitCode = undefined;
  });

  it("--plan shows the differences, writes nothing and says so with its exit code", async () => {
    await apply("--plan");
    expect(sent.map((s) => s.url)).toEqual(["https://h/api/v1/project-file/plan"]);
    expect(out.join("").split("\n").slice(0, 5)).toEqual([
      "~ change app production/web",
      "    limits.memoryMb: not set -> 512",
      "    not applied: server, this is not changed on something that exists already",
      "    variables without a value: A, B",
      "  not in the file, stays: app production/old (app:a2)",
    ]);
    expect(process.exitCode).toBe(2);
  });

  it("refuses without a terminal and without --yes", async () => {
    await expect(apply()).rejects.toThrow("--yes");
    expect(sent).toHaveLength(1);
  });

  it("--yes writes exactly what was compared, and deletes nothing by itself", async () => {
    await apply("--yes");
    expect(sent[1]).toEqual({ url: "https://h/api/v1/project-file/apply", body: { projectId: "p1", file: yaml, fingerprint: "f1", delete: [] } });
    expect(out.join("")).toContain("changed: app production/web");
    expect(process.exitCode).toBeUndefined();
  });

  it("deletes only what is named, and says it in the plan", async () => {
    await apply("--yes", "--delete", "app:a2");
    expect(out.join("")).toContain("- DELETE app production/old (its volumes are kept)");
    expect(sent[1].body.delete).toEqual(["app:a2"]);
  });

  it("a ref that is not on the list stops it", async () => {
    await expect(apply("--yes", "--delete", "app:a1")).rejects.toThrow("nothing was changed");
    expect(sent).toHaveLength(1);
  });

  it("a part that was refused is an exit code of its own", async () => {
    answer(plan, { ...done, complete: false, items: [{ ...done.items[0], problems: [{ paths: ["limits.memoryMb"], error: "too much" }] }] });
    await apply("--yes");
    expect(out.join("")).toContain("limits.memoryMb: too much");
    expect(process.exitCode).toBe(1);
  });

  it("what the file has and nothing can be done about is a difference too", async () => {
    const blocked = { ...plan.items[0], action: "blocked", changes: [], needs: [], notes: [{ code: "server_unknown", path: "server" }] };
    answer({ ...plan, changes: false, items: [blocked], onlyHere: [] });
    await apply("--plan");
    expect(out.join("")).toContain("! cannot create app production/web");
    expect(process.exitCode).toBe(2);
  });

  it("does nothing when there is no difference", async () => {
    answer({ ...plan, changes: false, items: [], onlyHere: [] });
    await apply();
    expect([sent.length, out.join("")]).toEqual([1, "There is nothing to write.\n"]);
  });
});
