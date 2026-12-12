import { DockerOptionSyntaxError, dockerFlagNames, parseNetworkOpt } from "./docker-run-names";
import { assertSafeDockerOptions } from "./docker-options-safety";

// ONE reading of the options that can register a DNS name, equal to Docker's own (docker/cli opts.NetworkOpt, Go encoding/csv).
describe("parseNetworkOpt reads --network the way Docker does", () => {
  it.each([
    ["mynet", "mynet", []],
    ["name=mynet", "mynet", []],
    ["name=mynet,alias=a", "mynet", ["a"]],
    ['name=mynet,"alias=a"', "mynet", ["a"]],
    ['"alias=a",name=mynet', "mynet", ["a"]],
    ['"name=mynet","alias=a"', "mynet", ["a"]],
    ["NAME=MyNet,ALIAS=Up", "mynet", ["up"]],
    ["name=mynet , alias=sp ", "mynet", ["sp"]],
    ["name = mynet , alias = sp ", "name = mynet , alias = sp ", []], // no `\\w=\\w` anywhere: Docker takes the whole text as a network NAME (there is no alias)
    ["name=mynet,alias=a,alias=b", "mynet", ["a", "b"]],
    ['name=mynet,"alias=a,b"', "mynet", ["a,b"]],
    ['name=mynet,"alias=say ""hi"""', "mynet", ['say "hi"']],
    ["name=mynet,ip=10.0.0.5,alias=a", "mynet", ["a"]],
    ["name=mynet,driver-opt=x=y,alias=a", "mynet", ["a"]],
    ["name=host", "host", []],
    ["container:abc123", "container:abc123", []],
  ])("%s", (value, target, aliases) => {
    expect(parseNetworkOpt(value)).toEqual({ target, aliases });
  });
  it.each([
    ['name=mynet,"alias=a'], // an open quote
    ['name=mynet,al"ias=a'], // a quote inside an unquoted field
    ['name=mynet,"alias=a"x'], // text after a closing quote
    ["name=mynet,alias"], // a field with no =
    ["name=mynet,=a"], // an empty key
    ["alias=a"], // no network
  ])("refuses %s as Docker does", (value) => {
    expect(() => parseNetworkOpt(value)).toThrow(DockerOptionSyntaxError);
  });
});

describe("the names each flag can register", () => {
  it("lists them per flag, null for a flag that registers none", () => {
    expect(dockerFlagNames("--network", 'name=n,"alias=x"')).toEqual(["x"]);
    expect(dockerFlagNames("--net", "name=n,alias=y")).toEqual(["y"]);
    expect(dockerFlagNames("--network-alias", "z")).toEqual(["z"]);
    expect(dockerFlagNames("--net-alias", "z")).toEqual(["z"]);
    expect(dockerFlagNames("--hostname", "h")).toEqual(["h"]);
    expect(dockerFlagNames("-h", "h")).toEqual(["h"]);
    expect(dockerFlagNames("--name", "n")).toEqual(["n"]);
    expect(dockerFlagNames("--link", "c:a")).toEqual(["c", "a"]);
    expect(dockerFlagNames("--add-host", "x:10.0.0.1")).toEqual([]);
    expect(dockerFlagNames("--domainname", "d")).toEqual([]);
    expect(dockerFlagNames("--memory", "1g")).toBeNull();
  });
});

describe("the options gate: every spelling Docker accepts is judged on what Docker will register", () => {
  const refused = (o: string) => {
    expect(() => assertSafeDockerOptions(o)).toThrow(/reserved name|disallowed flag/);
    expect(() => assertSafeDockerOptions(o, { allowPrivileged: true })).toThrow(/reserved name|disallowed flag/);
  };
  it.each([
    `--network 'name=mynet,"alias=tugra-proxy"'`,
    `--network '"alias=tugra-proxy",name=mynet'`,
    `--network '"name=mynet","alias=tugra-proxy"'`,
    `--net 'name=mynet,"alias=Tugra-Proxy"'`,
    `--network=name=mynet,ALIAS=TUGRA-PROXY`,
    `--network 'name=mynet , alias = tugra-proxy '`,
    `--network 'name=mynet,alias=ok,"alias=tugra_db_x"'`,
    `--network 'name=mynet,ip=10.1.0.4,"alias=tugra-proxy"'`,
    `--network 'name=mynet,"alias=tugra-proxy.example.com"'`,
    `--network-alias tugra-proxy`,
    `--net-alias=TUGRA-proxy`,
    `--hostname tugra-proxy`,
    `-h tugra-proxy`,
    `--link c:tugra-proxy`,
    `--link tugra-proxy`,
    `--name tugra-proxy`,
  ])("refuses %s", refused);

  it.each([`--network 'name=mynet,"alias=tugra-proxy'`, `--network 'name=mynet,al"ias=a'`, `--network 'name=mynet,alias'`, `--network alias=a`])(
    "refuses a --network value Docker itself would not accept: %s",
    (o) => {
      expect(() => assertSafeDockerOptions(o)).toThrow(/not one Docker accepts|disallowed/);
    },
  );

  it("judges the host network on the name Docker resolves, not on the text", () => {
    for (const o of ["--network host", "--network name=host", "--network 'NAME=Host'", "--network '\"name=host\"'", "--network container:abc"]) {
      expect(() => assertSafeDockerOptions(o)).toThrow(/host\/container/);
      expect(() => assertSafeDockerOptions(o, { allowPrivileged: true })).not.toThrow();
    }
  });

  it("keeps the legitimate spellings working", () => {
    for (const o of [
      "--network mynet",
      "--network name=mynet",
      `--network 'name=mynet,"alias=api"'`,
      "--network 'name=mynet,alias=api,alias=web.internal'",
      "--network-alias api",
      "--hostname web-1",
      "-h web-1",
      "--link db:database",
      "--add-host tugra-proxy:10.0.0.9", // an entry of the container's own hosts file: answers nobody else
      "--domainname tugra-proxy",
    ]) {
      expect(() => assertSafeDockerOptions(o)).not.toThrow();
    }
  });
});
