import { isInternalHost } from "./internal-host";

describe("isInternalHost", () => {
  it("refuses loopback, the metadata service, private, CGNAT and unique-local literals and local names", () => {
    for (const h of ["localhost", "127.0.0.1", "169.254.169.254", "10.0.0.5", "172.16.1.1", "192.168.1.10", "100.64.0.1", "[::1]", "fd00::1", "fe80::1", "metadata.google.internal", "db.internal", "printer.local", "0.0.0.0"]) {
      expect([h, isInternalHost(h)]).toEqual([h, true]);
    }
  });
  it("lets a public host through", () => {
    for (const h of ["backups.example.com", "s3.eu-central-1.amazonaws.com", "8.8.8.8", "172.32.0.1", "2001:db8::1"]) expect([h, isInternalHost(h)]).toEqual([h, false]);
  });
});
