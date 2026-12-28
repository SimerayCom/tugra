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
