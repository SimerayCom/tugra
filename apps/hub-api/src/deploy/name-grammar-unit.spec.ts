import { dockerFlagNameUse, DockerOptionSyntaxError, parseNetworkOpt } from "./docker-run-names";
import { canonicalName, isPlainName, showName, tenantNameProblem } from "./reserved-names";

// The plain-name grammar itself (reserved-names.ts) and what each docker flag carries (docker-run-names.ts). The gate-level cases, which
// also run against the code before the grammar, are in name-grammar.spec.ts.

const NEL = "\u0085";
const NBSP = "\u00a0";
const ZWSP = "\u200b";
const BOM = "\ufeff";
const RLO = "\u202e";
const IDOT = "\u0130"; // İ: Go lowercases it to "i", JavaScript to "i̇"
const KELVIN = "\u212a"; // K: lowercases to "k" in both
const LONG_S = "\u017f"; // ſ
const FW_T = "\uff54"; // fullwidth t

describe("the plain-name grammar", () => {
  it.each([
    ["web", null],
    ["Web-1.internal", null],
    ["_svc", null],
    ["a".repeat(255), null],
    ["tugra-proxy", "reserved"],
    ["TUGRA-Proxy", "reserved"],
    ["tugra-proxy.", "reserved"],
    ["tugra_db_x", "reserved"],
    ["tugra-proxy.example.com", "reserved"],
    [`al${IDOT}as`, "not-plain"],
    [`${NEL}tugra-proxy`, "not-plain"],
    [`tugra-proxy${NEL}`, "not-plain"],
    [`tugra-proxy${NBSP}`, "not-plain"],
    [`${BOM}tugra-proxy`, "not-plain"],
    [`tugra${ZWSP}-proxy`, "not-plain"],
    [`${RLO}yxorp-argut`, "not-plain"],
    [`${FW_T}ugra-proxy`, "not-plain"],
    [`tugra-pro${KELVIN}y`, "not-plain"],
    [` tugra-proxy`, "not-plain"],
    ["tugra-proxy ", "not-plain"],
    ["\ttugra-proxy", "not-plain"],
    ["", "not-plain"],
    [".tugra-proxy", "not-plain"],
    ["-x", "not-plain"],
    ["a".repeat(256), "not-plain"],
    ["db:alias", "not-plain"],
    ["/c1/tugra-proxy", "not-plain"],
    ["${H}", "not-plain"],
  ])("%j -> %s", (name, want) => {
    expect(tenantNameProblem(name)).toBe(want);
  });
  it("reads a number or a boolean as its text (compose-go does), and refuses any other value", () => {
    expect(tenantNameProblem(8080)).toBeNull();
    expect(tenantNameProblem(true)).toBeNull();
    expect(tenantNameProblem({})).toBe("not-plain");
    expect(tenantNameProblem(null)).toBe("not-plain");
    expect(isPlainName(["web"])).toBe(false);
  });
  it("compares in one canonical form", () => {
    expect(canonicalName("TUGRA-Proxy..")).toBe("tugra-proxy");
  });
  it("shows a refused value without its invisible characters", () => {
    expect(showName(`al${IDOT}as${NEL}`)).toBe("al<U+0130>as<U+0085>");
  });
});

describe("what each docker flag carries", () => {
  it("names what each flag carries", () => {
    expect(dockerFlagNameUse("--network", "container:abc")).toEqual({ answers: [], plain: ["abc"] });
    expect(dockerFlagNameUse("--link", "db:database")).toEqual({ answers: ["db", "database"], plain: [] });
    // Docker's `/name:/container/alias` form is not re-implemented: its halves are not plain names, so the gate refuses it
    expect(dockerFlagNameUse("--link", "/x:/c1/tugra-proxy")).toEqual({ answers: ["/x", "/c1/tugra-proxy"], plain: [] });
    expect(() => dockerFlagNameUse("--link", "a:b:c")).toThrow(DockerOptionSyntaxError);
    expect(dockerFlagNameUse("--add-host", "myhost:::1")).toEqual({ answers: [], plain: ["myhost"] });
    expect(dockerFlagNameUse("--add-host", "myhost=10.0.0.1")).toEqual({ answers: [], plain: ["myhost"] });
    expect(dockerFlagNameUse("--dns-search", ".")).toEqual({ answers: [], plain: [] });
    expect(dockerFlagNameUse("--memory", "1g")).toBeNull();
  });
});

describe("--network fields are read with Go's CSV rules before the grammar sees them", () => {
  it("a quote inside an unquoted field is an error, as in Go's encoding/csv (not left to the name grammar)", () => {
    expect(() => parseNetworkOpt('name=n,alias=a"b')).toThrow(/bare "/);
    expect(() => parseNetworkOpt('name=n"x,alias=a')).toThrow(/bare "/);
  });
});
