import { proxyToHub } from "../../../../../../../../lib/hub-stream-proxy";

// Whole-log download (GET): the hub streams it as it arrives from the agent, so it is piped through, never buffered (lib/hub-stream-proxy.ts).
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: Request, ctx: Ctx) {
  return proxyToHub(req, `/api/v1/servers/${encodeURIComponent((await ctx.params).id)}/containers/logs/download`);
}
