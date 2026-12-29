import { ServiceUnavailableException } from "@nestjs/common";
import { AiService } from "./ai.service";
import { ConfigService } from "@nestjs/config";

function make(values: Record<string, string | undefined>) {
  const config = { get: (k: string) => values[k] } as unknown as ConfigService;
  return new AiService(config);
}

const ctx = { appName: "web", status: "FAILED", exitCode: 1 };

describe("AiService", () => {
  it("is not configured without an API key", () => {
    expect(make({}).configured()).toBe(false);
    expect(make({ ANTHROPIC_API_KEY: "sk" }).configured()).toBe(true);
  });

  it("throws 503 when it is not configured, before anything is sent", async () => {
    const fetchMock = jest.fn();
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    expect(() => make({}).prepare("logs", ctx)).toThrow(ServiceUnavailableException);
    await expect(make({}).analyze({ model: "m", prompt: "p" })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prepares a request without sending it, and names who would get it", () => {
    const fetchMock = jest.fn();
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    const r = make({ ANTHROPIC_API_KEY: "sk-ant-x", ANTHROPIC_MODEL: "claude-sonnet-4-6" }).prepare("boom: exit 1", ctx);
    expect(r).toMatchObject({ provider: "Anthropic", model: "claude-sonnet-4-6", text: "boom: exit 1", cut: false });
    expect(r.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(r.prompt).toContain(r.text);
    expect(JSON.stringify(r)).not.toContain("sk-ant-x");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the digest stands for everything that is sent: the log, the model and the facts around the log", () => {
    const of = (logs = "boom", over: Partial<typeof ctx> = {}, model?: string) => make({ ANTHROPIC_API_KEY: "sk", ANTHROPIC_MODEL: model }).prepare(logs, { ...ctx, ...over }).digest;
    expect(of()).toBe(of());
    const others = [of("boom "), of("boom", {}, "another-model"), of("boom", { appName: "api" }), of("boom", { status: "CANCELLED" }), of("boom", { exitCode: 137 })];
    expect(new Set([of(), ...others]).size).toBe(6);
  });

  it("calls the Anthropic API with auth headers + model and returns the text", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({ content: [{ text: "Root cause: OOM" }] }),
    });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    const ai = make({ ANTHROPIC_API_KEY: "sk-ant-x", ANTHROPIC_MODEL: "claude-sonnet-4-6" });
    const request = ai.prepare("boom: exit 1", ctx);
    const out = await ai.analyze(request);
    expect(out).toBe("Root cause: OOM");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe("sk-ant-x");
    expect((init.headers as Record<string, string>)["anthropic-version"]).toBe("2023-06-01");
    const body = JSON.parse(init.body as string) as { model: string; messages: unknown[] };
    expect(body.model).toBe("claude-sonnet-4-6");
    expect(body.messages).toEqual([{ role: "user", content: request.prompt }]);
  });

  it("truncates very long logs to the tail", async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: jest.fn().mockResolvedValue({ content: [{ text: "ok" }] }) });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    const huge = "A".repeat(20000) + "TAIL_MARKER_AT_END";
    const ai = make({ ANTHROPIC_API_KEY: "sk" });
    const request = ai.prepare(huge, ctx);
    expect(request.cut).toBe(true);
    expect(request.text).toHaveLength(12_000);
    await ai.analyze(request);
    const body = fetchMock.mock.calls[0][1].body as string;
    expect(body).toContain("TAIL_MARKER_AT_END");
    expect(body).not.toContain("A".repeat(13000));
    expect(body.length).toBeLessThan(huge.length);
  });

  it("throws on a non-OK API response", async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: false, status: 429 });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    await expect(make({ ANTHROPIC_API_KEY: "sk" }).analyze({ model: "m", prompt: "x" })).rejects.toThrow(/429/);
  });
});
