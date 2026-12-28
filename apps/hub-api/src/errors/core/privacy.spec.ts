import { hideHome, hidePersonal, personKey } from "./privacy";
import { cleanSample, commitId, releaseName, type RawSample } from "./sample";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";

describe("hidePersonal", () => {
  it.each([
    ["mail to ann.lee+shop@mail.example.org bounced", "mail to [email] bounced"],
    ["/reset?mail=ann%40example.com&x=1", "/reset?mail=[email]&x=1"],
    ["?next=%2Faccount%2Fsettings%2Fpreferences%2Fnotifications%2Fall%3Femail%3Dann.lee%40example.com", "?next=%2Faccount%2Fsettings%2Fpreferences%2Fnotifications%2Fall%3Femail%[email]"],
    ["/reset?mail=ann.lee%2Btag%40example.com&x=1", "/reset?mail=[email]&x=1"],
    ["ömer@örnek.com girdi", "[email] girdi"],
    ["call +90 532 123 45 67 now", "call [phone] now"],
    ["tel=+442071838750", "tel=[phone]"],
    ["cep 0532 123 45 67", "cep [phone]"],
    ["cep 05321234567", "cep [phone]"],
    ["(415) 555-2671", "[phone]"],
    ["call 1-800-555-2671", "call [phone]"],
    ["ev 0212 555 12 34, 0850 123 45 67", "ev [phone], [phone]"],
    ["GET /by-phone/+905321234567", "GET /by-phone/[phone]"],
    ["/users/05321234567?tel=%2B905321234567", "/users/[phone]?tel=[phone]"],
    ["client 93.184.215.14:51234 left", "client [ip]:51234 left"],
    ["http://93.184.215.14/x", "http://[ip]/x"],
    ["from 2a00:1450:4001:82a::200e", "from [ip]"],
    ["addr:2a00:1450:4001:82a::200e", "addr:[ip]"],
    ["::ffff:93.184.215.14", "::ffff:[ip]"],
    ["card 4111 1111 1111 1111 declined", "card [card] declined"],
    ["card 5500-0000-0000-0004", "card [card]"],
    ["pay to TR33 0006 1005 1978 6457 8413 26 failed", "pay to [iban] failed"],
    ["card 4111 1111 1111 1111 123, order 77 5500 0000 0000 0004", "card [card] 123, order 77 [card]"],
    ["AT61 1904 3002 3457 3201 FAIL", "[iban] FAIL"],
    ["GET /by-ip/93.184.215.14", "GET /by-ip/[ip]"],
    ["GB82WEST12345698765432", "[iban]"],
    [`Authorization ${JWT}`, "Authorization [token]"],
  ])("%s", (text, hidden) => {
    expect(hidePersonal(text)).toBe(hidden);
    expect(hidePersonal(hidden)).toBe(hidden);
  });

  it.each([
    "at total (/app/node_modules/.pnpm/express@4.18.2/node_modules/express/lib/router.js:95:5)",
    "shop@1.0.0-beta.rc is out",
    "git@github.com:acme/shop.git",
    "icon@2x.png is missing",
    "https://user@cache/x",
    "connect ECONNREFUSED 10.0.0.5:5432",
    "listening on 0.0.0.0:3000 and 127.0.0.1",
    "Chrome/120.0.0.0 Safari/537.36",
    "version 1.2.3.4 is out",
    'Json, Version: "13.0.1.2", Chrome 120.0.0.0',
    "GET /x 500 1048576",
    "GET /x 200 123.4567 ms",
    "ratio 0.5321234567",
    "Failed to start getty@tty1.service",
    "took 1735370000000 ms at 10:20:30",
    "order 4111111111111112",
    "2026-12-28T10:20:30.123+03:00",
    "mac aa:bb:cc:dd:ee:ff",
    "std::vector and a::b",
    "commit 3f2a1b9c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a",
    "6f1c2d3e-1111-4222-8333-444455556666",
    "AB12 CDEF is a code",
    "",
  ])("leaves alone: %s", (text) => expect(hidePersonal(text)).toBe(text));

  it.each([
    ["mail to ann@exam…", "mail to [email]…"],
    ["mail to ann@…", "mail to [email]…"],
    ["card 4111 1111 11…", "card [number]…"],
    ["pay TR33 0006 1005 19…", "pay [iban]…"],
    ["token eyJhbGciOiJIUzI1…", "token [token]…"],
    ["nothing to see…", "nothing to see…"],
  ])("hides what a cut left: %s", (text, hidden) => expect(hidePersonal(text)).toBe(hidden));

  it("stays quick on hostile text", () => {
    const began = Date.now();
    for (const unit of ["1 ", "+1-", "a.", "a@", "AB12 ", ":a", "eyJ.", "1.", "%40", "(5"]) hidePersonal(unit.repeat(20_000));
    expect(Date.now() - began).toBeLessThan(3_000);
  });

  it("hides whose computer a path is on", () => {
    expect(hideHome("/Users/annlee/shop/a.dart")).toBe("/Users/~/shop/a.dart");
    expect(hideHome("C:\\Users\\Ann Lee\\a.cs")).toBe("C:\\Users\\~\\a.cs");
    expect(hideHome("ENOENT: scandir '/Users/annlee'")).toBe("ENOENT: scandir '/Users/~'");
    expect(hideHome("GET /users/77 from /app")).toBe("GET /users/77 from /app");
    expect(hideHome("/app/home.js")).toBe("/app/home.js");
  });
});

describe("a kept example", () => {
  const raw: RawSample = {
    at: 5,
    release: "1.4.2 (381)",
    commit: "3F2A1B9",
    thrown: [{ type: "E", message: "no cart for ann@example.com, key s3cret-value", frames: [{ fn: "total", file: "/Users/annlee/shop/cart.dart", line: 4, app: true }] }],
    context: { device: "Pixel 9", os: "Android 16", user: "Ann Lee", ip: "93.184.215.14", thread: { name: "main" } },
    keys: { plan: "pro", email: "ann@example.com", phone: "05321234567" },
    steps: [{ at: 1, name: "open_cart" }],
    person: "ann@example.com",
    trace: "not a trace",
  };
  const clean = (allowedKeys: string[] = []) => cleanSample(raw, { secret: "k1", allowedKeys, hide: (s) => s.replaceAll("s3cret-value", "••••") });

  it("has only listed fields, and nothing that names the person", () => {
    const s = clean();
    expect(s).toMatchObject({ kind: "error", release: "1.4.2 (381)", commit: "3f2a1b9", context: { device: "Pixel 9", os: "Android 16" }, keys: {}, steps: [{ at: 1, name: "open_cart" }], trace: null });
    expect(Object.keys(s.context)).toEqual(["os", "device"]);
    expect(s.thrown[0]!.message).toBe("no cart for [email], key ••••");
    expect(JSON.stringify(s)).not.toMatch(/ann|lee|93\.184|s3cret/i);
  });

  it("takes a value the app attached only when its name was allowed, and hides personal data in it all the same", () => {
    expect(clean(["plan", "email"]).keys).toEqual({ plan: "pro", email: "[email]" });
  });

  it("knows the same person again within one source only", () => {
    expect(clean().person).toBe(personKey("k1", " ann@example.com "));
    expect(personKey("k1", "ann@example.com")).not.toBe(personKey("k2", "ann@example.com"));
    expect(cleanSample({ ...raw, person: " " }, { secret: "k1", allowedKeys: [] }).person).toBeNull();
  });

  it("hides a secret that a cut would have split, and drops a release that is one", () => {
    const s = cleanSample({ at: 1, release: "s3cret-value", thrown: [{ type: "E", message: `${"x".repeat(990)} s3cret-value and more`, frames: [] }] }, { secret: "k", allowedKeys: [], hide: (t) => t.replaceAll("s3cret-value", "••••") });
    expect([s.release, s.thrown[0]!.message]).toEqual([null, `${"x".repeat(990)} •••• and …`]);
  });

  it("is bounded", () => {
    const frames = Array.from({ length: 500 }, (_, i) => ({ fn: "f".repeat(5_000), file: "x", line: i, app: true }));
    const big = cleanSample({ at: 1, thrown: Array.from({ length: 9 }, () => ({ type: "E", message: "m".repeat(50_000), frames })), steps: Array.from({ length: 900 }, (_, i) => ({ at: i, name: "s" })) }, { secret: "k", allowedKeys: [] });
    expect(JSON.stringify(big).length).toBeLessThan(100_000);
    expect(big.steps.at(-1)!.at).toBe(899);
  });

  it("drops a release or a commit that is something else", () => {
    expect([releaseName("ann@example.com"), releaseName("a b c"), releaseName(""), releaseName(null), releaseName("shop-1.2.0+7")]).toEqual([null, null, null, null, "shop-1.2.0+7"]);
    expect([commitId("main"), commitId("abc"), commitId("05321234567"), commitId(undefined)]).toEqual([null, null, null, null]);
  });
});
