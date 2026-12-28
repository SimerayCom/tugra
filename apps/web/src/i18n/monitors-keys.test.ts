import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import monitors from "./locales/en/monitors.json";

const lookup = (tree: unknown, dotted: string): unknown =>
  dotted.split(".").reduce<unknown>((n, k) => (n && typeof n === "object" ? (n as Record<string, unknown>)[k] : undefined), tree);
const SRC = path.resolve(__dirname, "..");

describe("monitors i18n coverage (uptime + Uptime Kuma import)", () => {
  it("every literal monitors.* key used by the pages and the import flow exists", () => {
    const files = ["components/kuma-import.tsx", "app/(app)/monitors/page.tsx", "app/(app)/monitors/[id]/page.tsx", "app/(app)/monitors/import/page.tsx", "lib/job-ping.ts", "components/job-ping-fields.tsx", "components/job-ping-status.tsx", "components/job-monitor.tsx", "components/channel-checks.tsx", "components/outage-bar.tsx", "components/escalation-steps.tsx", "components/monitor-points.tsx", "app/(app)/monitors/maintenance/page.tsx"];
    const used = new Set<string>();
    for (const f of files) for (const m of readFileSync(path.join(SRC, f), "utf8").matchAll(/["'`](monitors\.[A-Za-z0-9_.]+)["'`]/g)) used.add(m[1]);
    expect(used.size).toBeGreaterThan(30);
    const missing = [...used].filter((k) => !["string", "object"].includes(typeof lookup(monitors, k.replace(/^monitors\./, ""))));
    expect(missing).toEqual([]);
  });

  it("covers every value the hub can send for the dynamic keys", () => {
    const expectKeys = (prefix: string, names: string[]) => {
      for (const n of names) expect(typeof lookup(monitors, `${prefix}.${n}`), `${prefix}.${n}`).toBe("string");
    };
    expectKeys("kuma.status", ["create", "exists", "unsupported", "group", "failed", "created", "reused", "skipped"]);
    expectKeys("kuma.reason", ["type", "target", "keyword", "dns_type", "group", "incomplete", "duplicate_id", "push_inverted"]);
    expectKeys("kuma.warning", ["retry_interval", "cert_expiry", "auth_method", "headers_dropped", "webhook_format", "ntfy_auth", "push_address", "push_every", "push_message", "push_resend"]); // push_schedule is a job sentence
    expectKeys("kuma.error", [
      "not_json", "not_kuma", "empty", "no_docker", "gone", "no_data", "no_sqlite", "copy_failed", "sql_error", "unreadable", "too_large", "pick_container", "not_found", "generic",
    ]);
    expectKeys("job", ["minutes", "hours", "days"].flatMap((u) => [`unit_${u}`, `one_${u}`, `many_${u}`, `grace_one_${u}`]));
    expectKeys("job", ["waiting", "up", "late", "down", "failed", "paused"].flatMap((s) => [`status_${s}`, `say_${s}`]));
    expectKeys("job", ["crontab", "shell", "curl"].flatMap((k) => [`tab_${k}`, `hint_${k}`]));
    expectKeys("maint", ["scheduled", "active", "completed"].map((s) => `state_${s}`));
    expectKeys("points.state", ["up", "down", "unknown"]);
    expectKeys("points.reason", ["waiting", "offline", "outdated", "not_granted", "blocked", "own_address", "busy", "no_answer"]);
    expectKeys("points.error", ["points_type", "points_method", "points_request_options", "points_target"]);
    expectKeys("cf.reason", ["unknown_response", "origin_down", "connect_timeout", "unreachable", "timeout", "ssl_handshake", "ssl_invalid"]);
  });

  it("the import flow has no hardcoded English sentence in its markup", () => {
    for (const f of ["components/kuma-import.tsx", "app/(app)/monitors/import/page.tsx", "app/(app)/monitors/maintenance/page.tsx", "components/outage-bar.tsx", "components/escalation-steps.tsx", "components/monitor-points.tsx"]) {
      const src = readFileSync(path.join(SRC, f), "utf8");
      const jsxText = [...src.matchAll(/>([^<>{}\n]*[A-Za-z]{3,}\s+[A-Za-z]{3,}\s+[A-Za-z]{3,}[^<>{}\n]*)</g)].map((m) => m[1].trim());
      expect(jsxText, f).toEqual([]);
    }
  });
});
