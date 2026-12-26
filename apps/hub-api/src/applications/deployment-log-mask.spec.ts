import { maskDeploymentRow, maskDeploymentText, maskSecretAssignments, storedDeploymentText } from "./deployment-log-mask";
import { MASK } from "./log-mask";

describe("values assigned to secret-looking names", () => {
  it.each([
    ["DB_PASSWORD=old-rotated-one", `DB_PASSWORD=${MASK}`],
    ["password: hunter2", `password: ${MASK}`],
    ['{"apiKey":"abc123","port":80}', `{"apiKey":${MASK},"port":80}`],
    ["docker build --build-arg NPM_TOKEN=npm_abc --build-arg NODE_ENV=production .", `docker build --build-arg NPM_TOKEN=${MASK} --build-arg NODE_ENV=production .`],
    ["login --password s3cr3t --user bob", `login --password ${MASK} --user bob`],
    ["Authorization: Basic dXNlcjpwYXNz", `Authorization: Basic ${MASK}`],
    ["//registry.example.com/:_authToken=abc.def", `//registry.example.com/:_authToken=${MASK}`],
    ['export SECRET_KEY_BASE="a b c"', `export SECRET_KEY_BASE=${MASK}`],
    ["signingKey := xyz", `signingKey := ${MASK}`],
  ])("%s", (input, expected) => {
    expect(maskSecretAssignments(input)).toBe(expected);
  });

  it("leaves ordinary lines, variable references and already hidden values alone", () => {
    const text = `Step 1/4 : FROM node:22\nPORT=3000 compass=north\nTOKEN=\${TOKEN} PASSWORD=${MASK}\ncat x | docker login --password-stdin registry.example.com\nsee https://example.com/a`;
    expect(maskSecretAssignments(text)).toBe(text);
  });
});

describe("a deployment log on its way into the database", () => {
  const value = "sk_live_0123456789abcdef";

  it("loses the values the app was started with, URL credentials and private keys", () => {
    const out = storedDeploymentText(`\u001b[32musing\u001b[0m ${value}\npostgres://app:pw1@db/x\n-----BEGIN PRIVATE KEY-----\nMIIBVgIBADANBg\n-----END PRIVATE KEY-----\nTUGRA_ROLLOUT: healthy`, [value]);
    expect(out).toBe(`using ${MASK}\npostgres://app:${MASK}@db/x\n${MASK}\nTUGRA_ROLLOUT: healthy`);
  });

  it("keeps a line that is only named like a secret, and the colours of a log with nothing to hide", () => {
    const text = "\u001b[31mERR\u001b[0m token: expected a string\ndone";
    expect(storedDeploymentText(text, [value])).toBe(text);
  });

  it("goes by the names when the values cannot be read", () => {
    expect(storedDeploymentText("DB_PASSWORD=old-one\nok", null)).toBe(`DB_PASSWORD=${MASK}\nok`);
  });
});

describe("a deployment log", () => {
  const value = "sk_live_0123456789abcdef";

  it("hides known values, URL credentials, a token used as a URL user and private key blocks", () => {
    const out = maskDeploymentText(`using ${value}\ngit clone https://ghp_abcdefgh1234@git.example.com/a.git\npostgres://app:pw1@db/x\n-----BEGIN PRIVATE KEY-----\nMIIBVgIBADANBg\n-----END PRIVATE KEY-----\ndone`, [value]);
    expect(out).toBe(`using ${MASK}\ngit clone https://${MASK}@git.example.com/a.git\npostgres://app:${MASK}@db/x\n${MASK}\ndone`);
  });

  it("hides the first part of a value the stored log was cut inside", () => {
    const head = "x".repeat(64_990);
    const out = maskDeploymentText(`${head}\nkey is ${value.slice(0, 14)}`, [value]);
    expect(out.endsWith(`\nkey is ${MASK}`)).toBe(true);
    expect(out).not.toContain("sk_live_");
    const drawn = maskDeploymentText(`${head}\nkey is ${value.slice(0, 5)}\u001b[1m${value.slice(5, 14)}\u001b[3`, [value]);
    expect(drawn.endsWith(`\nkey is ${MASK}`)).toBe(true);
    expect(maskDeploymentText(`${head}\nkey is \u001b[3${value} end`, [value]).endsWith(`\nkey is ${MASK} end`)).toBe(true);
  });

  it("drops the half line before the agent's truncation mark", () => {
    expect(maskDeploymentText("ok\nkey is sk_li\n…(truncated)", [value])).toBe("ok\n…(truncated)");
  });

  it("masks every free-text field of a row and keeps ids, codes and dates", () => {
    const at = new Date(1);
    const row = { id: value, status: "FAILED", logs: value, commitMessage: `fix ${value}`, idempotencyKey: value, createdAt: at, exitCode: 1, someNewField: value, configChanges: [{ field: "composeFile", kind: "changed", before: `x: ${value}`, after: "command: --requirepass gone-since" }, { field: "domain", kind: "changed", before: `x: ${value}`, after: "new.example.com" }] };
    expect(maskDeploymentRow(row, [value])).toEqual({ ...row, logs: MASK, commitMessage: `fix ${MASK}`, idempotencyKey: MASK, someNewField: MASK, configChanges: [{ field: "composeFile", kind: "changed", before: MASK, after: MASK }, { field: "domain", kind: "changed", before: `x: ${MASK}`, after: "new.example.com" }] });
  });
});
