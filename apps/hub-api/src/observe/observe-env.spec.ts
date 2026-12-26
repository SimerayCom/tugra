import { observeEnv, secretValuesOf } from "./observe-env";

describe("secretValuesOf", () => {
  it("hides the token, with and without its header, but not the hub's address and the protocol", () => {
    const env = { PASSWORD: "hunter2hunter2", OTEL_EXPORTER_OTLP_ENDPOINT: "https://hub.example.com/webhooks/otlp", OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf", OTEL_EXPORTER_OTLP_HEADERS: "x-tugra-token=tok" };
    expect(secretValuesOf(env)).toEqual(["hunter2hunter2", "x-tugra-token=tok", "tok"]);
  });
  it("leaves the values of an app that sends elsewhere as they were", () => {
    expect(secretValuesOf({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://key@other.example", OTEL_EXPORTER_OTLP_HEADERS: "api-key=abc" })).toEqual(["https://key@other.example", "api-key=abc"]);
  });
});

describe("observeEnv", () => {
  const before = process.env.HUB_PUBLIC_URL;
  beforeEach(() => {
    process.env.HUB_PUBLIC_URL = "https://hub.example.com/";
  });
  afterAll(() => {
    if (before === undefined) delete process.env.HUB_PUBLIC_URL;
    else process.env.HUB_PUBLIC_URL = before;
  });
  const crypto = { decrypt: (s: string) => s.replace("enc:", "") };
  const prisma = (row: unknown) => ({ appObserve: { findUnique: jest.fn().mockResolvedValue(row) } }) as never;

  it("tells the app where to send and with which token", async () => {
    expect(await observeEnv(prisma({ enabled: true, tokenEnc: "enc:tok" }), crypto, "a", { PORT: "3000" })).toEqual({
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://hub.example.com/webhooks/otlp",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
      OTEL_EXPORTER_OTLP_HEADERS: "x-tugra-token=tok",
    });
  });

  it("adds nothing when the app sends elsewhere: the token must not go there", async () => {
    expect(await observeEnv(prisma({ enabled: true, tokenEnc: "enc:tok" }), crypto, "a", { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://other" })).toEqual({});
  });

  it("adds nothing when collecting is off or was never on, and without a public address", async () => {
    expect(await observeEnv(prisma(null), crypto, "a", {})).toEqual({});
    expect(await observeEnv(prisma({ enabled: false, tokenEnc: "enc:tok" }), crypto, "a", {})).toEqual({});
    process.env.HUB_PUBLIC_URL = "";
    expect(await observeEnv(prisma({ enabled: true, tokenEnc: "enc:tok" }), crypto, "a", {})).toEqual({});
  });

  it("never stops a deploy", async () => {
    const broken = { appObserve: { findUnique: jest.fn().mockRejectedValue(new Error("db")) } } as never;
    expect(await observeEnv(broken, crypto, "a", {})).toEqual({});
  });
});
