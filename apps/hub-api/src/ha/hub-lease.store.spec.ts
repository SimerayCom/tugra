import { leaseUrl } from "./hub-lease.store";

describe("leaseUrl", () => {
  it("gives the lease its own small pool and an end to a question without an answer", () => {
    expect(leaseUrl("postgresql://t:p@db:5432/t?schema=public")).toBe("postgresql://t:p@db:5432/t?socket_timeout=5&schema=public&connection_limit=2&pool_timeout=5");
    expect(leaseUrl("postgresql://t:p@db:5432/t")).toBe("postgresql://t:p@db:5432/t?socket_timeout=5&connection_limit=2&pool_timeout=5");
  });
  it("keeps what the operator's URL already says", () => {
    expect(leaseUrl("postgresql://t:p@db/t?socket_timeout=9&connection_limit=1&pool_timeout=3")).toBe("postgresql://t:p@db/t?socket_timeout=9&connection_limit=1&pool_timeout=3");
  });
});
