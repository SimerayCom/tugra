import { createHash } from "node:crypto";
import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { AnalysisPreview } from "./deployment-analysis";

const PROVIDER = "Anthropic";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const DEFAULT_MODEL = "claude-haiku-4-5-20251001";
const MAX_LOG_CHARS = 12_000; // send the tail — failures surface at the end

export interface AnalyzeContext {
  appName: string;
  status: string;
  exitCode: number | null;
}

/** One analysis, ready to be sent: what is shown of it, and the whole text the provider gets. */
export interface AnalysisRequest extends AnalysisPreview {
  prompt: string;
}

/**
 * Opt-in AI assistance: sends a failed deployment's logs to Anthropic and
 * returns a plain-language diagnosis. Disabled (503) unless the instance admin
 * has set ANTHROPIC_API_KEY — logs only leave the box on explicit request.
 * `prepare` works out what would be sent and sends nothing; `analyze` sends exactly that.
 */
@Injectable()
export class AiService {
  constructor(private readonly config: ConfigService) {}

  configured(): boolean {
    return !!this.config.get<string>("ANTHROPIC_API_KEY");
  }

  prepare(logs: string, ctx: AnalyzeContext): AnalysisRequest {
    this.key();
    const model = this.config.get<string>("ANTHROPIC_MODEL") || DEFAULT_MODEL;

    const cut = logs.length > MAX_LOG_CHARS;
    const text = cut ? logs.slice(-MAX_LOG_CHARS) : logs;
    const prompt =
      `You are a DevOps assistant. A container deployment for "${ctx.appName}" ` +
      `failed (status ${ctx.status}, exit code ${ctx.exitCode ?? "unknown"}). ` +
      `Analyze the build/run log below and respond concisely in markdown with: ` +
      `**Likely root cause** and **Concrete fix steps**.\n\n` +
      "```\n" + text + "\n```";
    const digest = createHash("sha256").update(JSON.stringify([ANTHROPIC_URL, model, prompt])).digest("hex");
    return { provider: PROVIDER, model, text, cut, digest, prompt };
  }

  async analyze({ model, prompt }: Pick<AnalysisRequest, "model" | "prompt">): Promise<string> {
    const key = this.key();
    const res = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 1024,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) throw new Error(`Anthropic API: HTTP ${res.status}`);
    const data = (await res.json()) as { content?: Array<{ text?: string }> };
    return data.content?.[0]?.text ?? "";
  }

  private key(): string {
    const key = this.config.get<string>("ANTHROPIC_API_KEY");
    if (!key) throw new ServiceUnavailableException("AI analysis is not configured");
    return key;
  }
}
