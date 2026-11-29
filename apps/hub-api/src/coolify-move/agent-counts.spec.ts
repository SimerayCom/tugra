import { agentCounts, sshCounts } from "./coolify-move.service";

describe("the agents line of Move off Coolify counts what the servers are now", () => {
  it("a host-identity check over 23 servers is not '23 in progress'", () => {
    const c = sshCounts(Array.from({ length: 23 }, () => "VERIFIED"));
    expect(c).toMatchObject({ pending: 0, online: 0, total: 23, finished: true });
  });

  it("an agent already there or a probed target is not in progress; an install that runs is", () => {
    expect(sshCounts(["SKIPPED_PRESENT", "READY", "INSTALLING", "WAIT_ENROLL", "ONLINE"])).toMatchObject({ pending: 2, online: 1, skipped: 2 });
  });

  it("every matched server online is 'all online', whatever the last install run says", () => {
    const matched = Array.from({ length: 23 }, () => ({ agentOnline: true }));
    expect(agentCounts(matched, 0, Array.from({ length: 23 }, () => "VERIFIED"))).toEqual({ total: 23, online: 23, offline: 0, missing: 0, installing: 0 });
    expect(agentCounts([{ agentOnline: true }, { agentOnline: false }], 2, ["INSTALLING"])).toEqual({ total: 4, online: 1, offline: 1, missing: 2, installing: 1 });
  });
});
