import { culprit, fingerprint, stableFile, stableFunction } from "./fingerprint";
import { simplifyMessage } from "./message";
import { parseStack } from "./stack";

const id = (text: string, scope?: string) => fingerprint(parseStack(text), scope).id;
const node = (message: string, line = 41, file = "/app/src/cart.js", type = "TypeError") => `${type}: ${message}\n    at total (${file}:${line}:9)\n    at checkout (/app/src/checkout.js:${line + 7}:3)`;

describe("simplifyMessage", () => {
  it.each([
    ["order 123 failed", "order 9876543210 failed"],
    ["user 6f1c2d3e-1111-4222-8333-444455556666 not found", "user 00000000-aaaa-4bbb-8ccc-dddddddddddd not found"],
    ["no route to 10.0.0.5:5432", "no route to 192.168.1.77:6379"],
    ["GET https://a.example/x?id=1 timed out after 30s", "GET https://b.example/y timed out after 31s"],
    ["token cus_9f8e7d6c5b4a3f2e1d rejected", "token cus_1a2b3c4d5e6f7a8b9c rejected"],
    ["bad commit 3f2a1b9c", "bad commit 0d1e2f3a4b"],
    ["mail to ann@example.com bounced", "mail to bob@mail.example.org bounced"],
    ["at 2026-12-28T10:00:00Z", "at 2026-01-01 03:04:05.678"],
  ])("%s = %s", (a, b) => expect(simplifyMessage(a)).toBe(simplifyMessage(b)));

  it.each([
    ['column "price" does not exist', 'column "name" does not exist'],
    ["invalid utf8", "invalid sha256"],
    ["cannot open cart", "cannot open user"],
  ])("%s is not %s", (a, b) => expect(simplifyMessage(a)).not.toBe(simplifyMessage(b)));

  it("keeps the first line only, at a bounded length", () => {
    expect(simplifyMessage("one\ntwo")).toBe("one");
    expect(simplifyMessage("word ".repeat(500)).length).toBeLessThanOrEqual(200);
  });
});

describe("fingerprint", () => {
  it("puts the same error a thousand times into one group, whatever its message says", () => {
    expect(new Set(Array.from({ length: 1_000 }, (_, i) => id(node(`user ${i} (id ${i * 7}) is gone`)))).size).toBe(1);
  });

  it("does not open a new group when lines move, the app is built in another folder or a bundler renames the file", () => {
    expect(id(node("x", 41))).toBe(id(node("x", 99)));
    expect(id(node("x", 41, "/srv/releases/20261228/src/cart.js"))).toBe(id(node("x")));
    expect(id(node("x", 1, "/app/dist/main.3f2a1b9c.js"))).toBe(id(node("x", 1, "/app/dist/main.77aa01bcde.js")));
  });

  it("tells apart another function, another type, another cause and another scope", () => {
    const base = node("x");
    const ids = [id(base), id(node("x", 41, "/app/src/price.js")), id(node("x", 41, undefined, "RangeError")), id(`${base}\n  [cause]: Error: y\n    at read (/app/src/db.js:1:1)`), id(base, "worker")];
    expect(new Set(ids).size).toBe(5);
  });

  it("does not tell apart by the numbers of a compiler", () => {
    const java = (n: number) => `java.lang.Error: x\n\tat com.shop.Cart$${n}.run(Cart.java:${n})\n\tat com.shop.Cart.lambda$pay$${n}(SourceFile:${n})\n\tat com.shop.Cart$$Lambda$${n}/0x${n}00.run(Unknown Source)`;
    expect(id(java(1))).toBe(id(java(12)));
    const swift = (n: number) => `Fatal error: x\n1 Shop 0x000000010${n} closure #${n} in Cart.total() + ${n} (Cart.swift:${n})`;
    expect(id(swift(1))).toBe(id(swift(2)));
  });

  it("counts a recursion once, however deep it went", () => {
    const deep = (n: number) => `RangeError: Maximum call stack size exceeded\n${"    at walk (/app/src/tree.js:3:5)\n".repeat(n)}    at start (/app/src/main.js:1:1)`;
    expect(id(deep(5))).toBe(id(deep(900)));
    const python = (n: number) => `Traceback (most recent call last):\n  File "/app/main.py", line 1, in start\n${'  File "/app/tree.py", line 3, in walk\n'.repeat(n)}RecursionError: too deep`;
    expect(id(python(5))).toBe(id(python(900)));
  });

  it("goes by the type and the message when there are no functions", () => {
    const plain = (type: string, message: string) => fingerprint([{ type, message, frames: [] }]).id;
    expect(plain("E", "order 1 failed")).toBe(plain("E", "order 2 failed"));
    expect(plain("E", "order 1 failed")).not.toBe(plain("E", "order 1 is late"));
    expect(fingerprint([]).id).toMatch(/^1:[0-9a-f]{32}$/);
  });

  it("goes by the message when the app has no symbols, not by the name of its binary", () => {
    const bare = (reason: string, base: string) => `*** Terminating app due to uncaught exception 'NSRangeException', reason: '${reason}'\n0   CoreFoundation 0x1803a1b0c __exceptionPreprocess + 164\n1   Shop 0x104a3c1b0 ${base} + 49584`;
    expect(id(bare("no row", "0x104a30000"))).toBe(id(bare("no row", "0x102b10000")));
    expect(id(bare("no row", "0x104a30000"))).not.toBe(id(bare("no section", "0x104a30000")));
    expect(id(bare("no row", "Shop"))).not.toBe(id(bare("no section", "Shop")));
    expect(id(bare("no row", "Cart.total()"))).toBe(id(bare("no section", "Cart.total()")));
  });

  it("says which rule made it", () => expect(fingerprint(parseStack(node("x")))).toMatchObject({ rule: 1, id: expect.stringMatching(/^1:/) }));
});

describe("stable names", () => {
  it.each([
    ["webpack-internal:///(rsc)/./src/app/page.tsx", "app/page.tsx"],
    ["https://shop.example/assets/index-DkFhTwQz.js?v=3", "assets/index-#.js"],
    ["/assets/index-D3-kq9Lm.js", "assets/index-#.js"],
    ["C:\\app\\src\\cart.js", "src/cart.js"],
    ["/app/src/user-settings.js", "src/user-settings.js"],
    ["package:shop/cart.dart", "shop/cart.dart"],
  ])("%s is %s", (file, stable) => expect(stableFile(file)).toBe(stable));
  it("leaves a plain function alone", () => expect(stableFunction("async Cart.total [as sum]")).toBe("Cart.total"));

  it("names the app's own function that failed, of the last cause", () => {
    expect(culprit(parseStack(node("x")))).toBe("total (src/cart.js)");
    expect(culprit(parseStack("a.B: x\n\tat com.shop.A.a(A.java:1)\nCaused by: a.C\n\tat java.util.List.get(List.java:1)\n\tat com.shop.B.b(B.java:2)"))).toBe("com.shop.B.b");
    expect(culprit([])).toBe("");
  });
});
