import { parseStack } from "./stack";

const lines = (...l: string[]) => l.join("\n");

describe("parseStack", () => {
  it("reads Node: the app's own functions, libraries, async calls and folders with parentheses", () => {
    const [e] = parseStack(
      lines(
        "TypeError: Cannot read properties of undefined (reading 'id')",
        "    at async Object.checkout [as handler] (/app/src/routes/(shop)/cart.js:41:19)",
        "    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)",
        "    at /app/src/server.js:12:3",
        "    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)",
      ),
    );
    expect(e).toMatchObject({ type: "TypeError", message: "Cannot read properties of undefined (reading 'id')" });
    expect(e!.frames).toEqual([
      { fn: "async Object.checkout [as handler]", file: "/app/src/routes/(shop)/cart.js", line: 41, app: true },
      { fn: "Layer.handle", file: "/app/node_modules/express/lib/router/layer.js", line: 95, app: false },
      { fn: "", file: "/app/src/server.js", line: 12, app: true },
      { fn: "process.processTicksAndRejections", file: "node:internal/process/task_queues", line: 95, app: false },
    ]);
  });

  it("reads a message of several lines and the cause of a Node error", () => {
    const got = parseStack(
      lines("Error [ERR_PAY]: payment failed", "try again at least twice", "    at pay (/app/src/pay.js:9:11) {", "  [cause]: RangeError: amount", "      at check (/app/src/amount.js:3:9)", "}"),
    );
    expect(got.map((t) => [t.type, t.message, t.frames.length])).toEqual([
      ["Error", "payment failed\ntry again at least twice", 1],
      ["RangeError", "amount", 1],
    ]);
  });

  it("reads Python from its last line, with what caused the error", () => {
    const got = parseStack(
      lines(
        "Traceback (most recent call last):",
        '  File "/app/shop/db.py", line 12, in load',
        "    return rows[key]",
        "           ~~~~^^^^^",
        "KeyError: 'sku'",
        "",
        "The above exception was the direct cause of the following exception:",
        "",
        "Traceback (most recent call last):",
        '  File "/usr/lib/python3.12/site-packages/django/core/handlers/base.py", line 197, in _get_response',
        "    response = wrapped(request)",
        '  File "/app/shop/views.py", line 30, in cart',
        "    raise CartError(sku) from e",
        "shop.errors.CartError: no such article",
      ),
    );
    expect(got.map((t) => [t.type, t.message])).toEqual([["shop.errors.CartError", "no such article"], ["KeyError", "'sku'"]]);
    expect(got[0]!.frames).toEqual([
      { fn: "cart", file: "/app/shop/views.py", line: 30, app: true },
      { fn: "_get_response", file: "/usr/lib/python3.12/site-packages/django/core/handlers/base.py", line: 197, app: false },
    ]);
  });

  it("reads Python that was cut before its last line", () => {
    expect(parseStack(lines("Traceback (most recent call last):", '  File "/app/a.py", line 1, in f', "    g()…"))).toEqual([{ type: "", message: "", frames: [{ fn: "f", file: "/app/a.py", line: 1, app: true }] }]);
  });

  it("reads Java and Kotlin with causes, and leaves out what was suppressed", () => {
    const got = parseStack(
      lines(
        'Exception in thread "main" java.lang.IllegalStateException: cart is closed',
        "\tat com.shop.Cart.add(Cart.java:41)",
        "\tat app//com.shop.CartKt$add$1.invokeSuspend(Cart.kt:12)",
        "\tat java.base/java.lang.Thread.run(Thread.java:840)",
        "\tSuppressed: java.io.IOException: close",
        "\t\tat com.shop.Log.close(Log.java:5)",
        "\t\tCaused by: java.io.EOFException",
        "\t\t\tat com.shop.Log.read(Log.java:9)",
        "Caused by: java.lang.NullPointerException",
        "\tat com.shop.Price.of(SourceFile:7)",
        "\t... 2 more",
      ),
    );
    expect(got.map((t) => [t.type, t.message, t.frames.map((f) => f.app)])).toEqual([
      ["java.lang.IllegalStateException", "cart is closed", [true, true, false]],
      ["java.lang.NullPointerException", "", [true]],
    ]);
    expect(got[0]!.frames[0]).toEqual({ fn: "com.shop.Cart.add", file: "Cart.java", line: 41, app: true });
  });

  it("takes a name with a package for the type when there is no message, and skips what was logged before the trace", () => {
    const at = "\tat com.shop.A.a(A.java:1)";
    expect(parseStack(lines("Request failed", "java.lang.IllegalStateException: x", at, "Caused by: com.shop.OutOfStock", at)).map((t) => [t.type, t.message])).toEqual([
      ["java.lang.IllegalStateException", "x"],
      ["com.shop.OutOfStock", ""],
    ]);
    expect(parseStack(lines("Unhandled exception:", "FormatException: bad", "#0      f (package:shop/a.dart:1:1)"))[0]).toMatchObject({ type: "FormatException", message: "bad" });
  });

  it("reads Swift as Apple and as a server write it", () => {
    const [apple] = parseStack(
      lines(
        "*** Terminating app due to uncaught exception 'NSRangeException', reason: 'index 4 beyond bounds'",
        "0   CoreFoundation  0x00000001803a1b0c __exceptionPreprocess + 164",
        "1   Shop            0x0000000104a3c1b0 closure #1 in Cart.total() + 132 (Cart.swift:41)",
      ),
    );
    expect(apple).toMatchObject({ type: "NSRangeException", message: "index 4 beyond bounds" });
    expect(apple!.frames).toEqual([
      { fn: "__exceptionPreprocess", file: "CoreFoundation", app: false },
      { fn: "closure #1 in Cart.total()", file: "Cart.swift", line: 41, app: true },
    ]);
    const [server] = parseStack(
      lines("Shop/Cart.swift:9: Fatal error: Index out of range", "Thread 0 crashed:", "0 [ra] [system] 0x00007f1c2a3b swift_fail + 12 in libswiftCore.so", "1 [ra] 0x000055d0c1a2 Cart.total() + 44 in Shop at /src/Sources/Shop/Cart.swift:41:9"),
    );
    expect(server).toMatchObject({ type: "Fatal error", message: "Index out of range" });
    expect(server!.frames.map((f) => [f.fn, f.file, f.line, f.app])).toEqual([
      ["swift_fail", "libswiftCore.so", undefined, false],
      ["Cart.total()", "/src/Sources/Shop/Cart.swift", 41, true],
    ]);
  });

  it("reads Dart, also without a first line", () => {
    const [e] = parseStack(lines("#0      Cart.total (package:shop/cart.dart:41:9)", "<asynchronous suspension>", "#1      main.<anonymous closure> (package:flutter/src/widgets/binding.dart:12:3)"));
    expect(e).toEqual({
      type: "",
      message: "",
      frames: [
        { fn: "Cart.total", file: "package:shop/cart.dart", line: 41, app: true },
        { fn: "main.<anonymous closure>", file: "package:flutter/src/widgets/binding.dart", line: 12, app: false },
      ],
    });
  });

  it("finds nothing in text that is no stack trace", () => {
    for (const text of ["", "connection refused", "look at the log", "3 errors in total", "at least (two) of them", "Caused by: rain"]) expect(parseStack(text)).toEqual([]);
  });

  it("stays quick and bounded on hostile text", () => {
    const began = Date.now();
    for (const text of ["a$".repeat(40_000), `${"a.".repeat(400)}!\n    at f (/a.js:1:1)`, "    at ".repeat(9_000), `x\n${"    at f (/app/a.js:1:1)\n".repeat(5_000)}`, "#0 ".repeat(20_000), `1 ${" ".repeat(900)}0x`]) parseStack(text);
    expect(Date.now() - began).toBeLessThan(2_000);
    expect(parseStack(`Error: x\n${Array.from({ length: 5_000 }, (_, i) => `    at f${i} (/app/a.js:1:1)\n`).join("")}`)[0]!.frames).toHaveLength(100);
  });
});
