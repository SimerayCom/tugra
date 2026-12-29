import { MASK, knownSecrets, maskLogText, maskableValues, plainLogText, urlPasswords } from "./log-mask";

describe("masking an app's logs for a token that may read logs but not secrets", () => {
  it("hides every known secret value, longest first, wherever it appears", () => {
    const values = maskableValues(["s3cr3t-password", "s3cr3t-password-long", "postgres://app:pw-9f8e7d6c@db:5432/app"]);
    const text = "login with s3cr3t-password-long\nDATABASE_URL=postgres://app:pw-9f8e7d6c@db:5432/app\ns3cr3t-password again";
    const out = maskLogText(text, values);
    expect(out).toBe(`login with ${MASK}\nDATABASE_URL=${MASK}\n${MASK} again`);
  });

  it("does not hide short or obviously public values (a port, a flag), and drops duplicates", () => {
    expect(maskableValues(["3000", "true", "production", "real-secret-1", "real-secret-1", "", "  ", "abcdefg", "12345678"])).toEqual(["real-secret-1"]);
  });

  it("hides credentials in any URL and bearer tokens, even when the value is not a known secret", () => {
    expect(maskLogText("connect redis://default:hunter2xyz@cache:6379 ok", [])).toBe(`connect redis://default:${MASK}@cache:6379 ok`);
    expect(maskLogText("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def", [])).toBe(`Authorization: Bearer ${MASK}`);
    // the next line is not the token
    expect(maskLogText("scheme Bearer\n2026-12-01T00:00:00Z stdout ok", [])).toBe("scheme Bearer\n2026-12-01T00:00:00Z stdout ok");
    expect(maskLogText("plain line, nothing to hide", [])).toBe("plain line, nothing to hide");
  });

  it("hides a value of several lines (a PEM key) in logs stored a line at a time, each line with its own time in front", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\nq1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c2v3b4n5m6\n-----END PRIVATE KEY-----\n";
    const stored = pem.trim().split("\n").map((l, i) => `2026-12-22T00:00:0${i}Z stdout ${l}`).join("\n");
    const out = maskLogText(stored, maskableValues([pem]));
    expect(out).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7");
    expect(out).not.toContain("q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c2v3b4n5m6");
    expect(out).toContain("2026-12-22T00:00:01Z stdout ••••");
  });

  it("a value known to be a secret is hidden also when it is short or all digits, where it stands alone", () => {
    const values = maskableValues(["3000"], ["40718263", "h!nt7", "abc", "true"]);
    expect(values).toEqual(["40718263", "h!nt7"]);
    expect(maskLogText("pw=40718263 id 1407182639 40718263\n'h!nt7' h!nt72 on 3000", values)).toBe(`pw=${MASK} id 1407182639 ${MASK}\n'${MASK}' h!nt72 on 3000`);
    expect(maskLogText("pw \u001b[31m40718263\u001b[0m end", values)).toBe(`pw ${MASK} end`);
    expect(maskLogText("redis://default:40718263@cache", values)).toBe(`redis://default:${MASK}@cache`);
  });

  it("what counts as a secret for certain: the password of a URL, a secret-looking name, a value that is no plain word or short number", () => {
    expect(knownSecrets({ PORT: "3000", LOG_LEVEL: "verbose", DB_PASSWORD: "4071", PIN: "407182", DATABASE_URL: "postgres://app:p%40ss@db/app" })).toEqual([
      "4071",
      "407182",
      "postgres://app:p%40ss@db/app",
      "p%40ss",
      "p@ss",
    ]);
    expect(urlPasswords(["https://example.com", "redis://:12%@cache", null])).toEqual(["12%"]);
  });

  it("treats a value as text, not a pattern", () => {
    expect(maskLogText("a.b*c+d(e)f a-b-c", maskableValues(["a.b*c+d(e)f"]))).toBe(`${MASK} a-b-c`);
  });
});

describe("masking text that a terminal would draw", () => {
  const E = "\u001b";
  const values = maskableValues(["s3cr3t-password"]);

  it.each([
    ["a colour inside", `pw s3cr3t-${E}[31mpass${E}[0mword end`],
    ["a colour with parameters", `pw s3cr${E}[38;5;196;1m3t-password end`],
    ["the 8-bit form", "pw s3cr3t\u009b31m-password end"],
    ["a link", `pw s3cr3t-${E}]8;;https://x.test${E}\\password${E}]8;;${E}\\ end`],
    ["a character set code", `pw s3cr3t${E}(B-password end`],
    ["control characters", "pw s3cr3t\u0000-pass\u0007word end"],
    ["a colour written out by a JSON logger", "pw s3cr3t-\\u001b[31mpass\\x1b[0mword end"],
  ])("a value is hidden with %s", (_name, text) => {
    expect(maskLogText(text, values)).toBe(`pw ${MASK} end`);
  });

  it("the credential of a URL and a bearer token too, and a value that itself has such a code", () => {
    expect(maskLogText(`redis://default:hunt${E}[1mer2xyz@cache`, [])).toBe(`redis://default:${MASK}@cache`);
    expect(maskLogText(`Bearer ${E}[33meyJhbGciOi${E}[0mJIUzI1NiJ9`, [])).toBe(`Bearer ${MASK}`);
    expect(maskLogText(`a key${E}[1mvalue-123 b`, maskableValues([`key${E}[1mvalue-123`]))).toBe(`a ${MASK} b`);
  });

  it("a long value that a code splits right after a shorter one is hidden whole", () => {
    expect(maskLogText(`hunter2xyz${E}[0m-ABCDEFGH`, maskableValues(["hunter2xyz", "hunter2xyz-ABCDEFGH"]))).toBe(MASK);
  });

  it.each([
    ["a cut colour", `x ${E}[3s3cr3t-password end`],
    ["a cut code", `x ${E}s3cr3t-password end`],
    ["a cut 8-bit code", "x \u009b3s3cr3t-password end"],
    ["a cut colour written out", "x \\u001b[3s3cr3t-password end"],
  ])("a value right after %s is hidden from its first character", (_name, text) => {
    const out = maskLogText(text, values);
    expect(out).toContain(`${MASK} end`);
    expect(out).not.toContain("cr3t");
  });

  it("a bearer token right after a cut code is hidden too", () => {
    expect(maskLogText(`${E}[3Bearer eyJhbGciOiJIUzI1NiJ9`, [])).toBe(`Bearer ${MASK}`);
  });

  it("a code that nothing ends takes only itself, and text in the wrong encoding is not a code", () => {
    expect(plainLogText(`a ${E}]0;title and the rest`)).toBe("a 0;title and the rest");
    expect(plainLogText(`a ${E}]0;title${E}[0m rest`)).toBe("a  rest");
    expect(plainLogText("x \u009d rest of message")).toBe("x  rest of message");
    expect(plainLogText("ba\u00c5\u009far\u00c4\u00b1l\u00c4\u00b1 \u00c3\u009c rest")).toBe("ba\u00c5ar\u00c4\u00b1l\u00c4\u00b1 \u00c3 rest");
  });

  it("the rest reads as on a screen: tabs, line ends and other languages stay", () => {
    expect(plainLogText(`${E}[32mok${E}[0m\tçalıştı ✓\r\nnext`)).toBe("ok\tçalıştı ✓\r\nnext");
    expect(plainLogText("C:\\new\\x [31m \\e")).toBe("C:\\new\\x [31m \\e");
  });

  it.each([`${E}]`.repeat(131072), `${E}[`.repeat(131072), `${E}]${"a".repeat(262144)}`, `${E}[${"1".repeat(262144)}`, "\\u001b[".repeat(43691), "\u009d".repeat(262144), "\u009da".repeat(131072), `\u009d${"a".repeat(262144)}`].map((t, i) => [i, t] as const))("256 KiB of codes (#%i) are read in well under a second", (_i, text) => {
    // The best of three: a pause of a busy machine is not the masking's time, and a slow pattern is slow each time.
    const took = [1, 2, 3].map(() => {
      const t0 = performance.now();
      maskLogText(text, values);
      return performance.now() - t0;
    });
    expect(Math.min(...took)).toBeLessThan(500);
  });
});

describe("masking a hostile log line", () => {
  // `a.a.a.…` is one long scheme-shaped run: an unbounded scheme pattern rescans it from every word boundary (quadratic, seconds at this size)
  const adversarial = [
    "a.".repeat(131072),
    `${"a.".repeat(131072)}://`,
    `${"a.".repeat(131072)}x`,
    `x://u:${"a".repeat(262144)}`,
    "a://".repeat(65536),
    `a://${":".repeat(262144)}`,
  ];

  it.each(adversarial.map((t, i) => [i, t] as const))("a 256 KiB line (#%i) masks in well under a second", (_i, text) => {
    expect(text.length).toBeGreaterThanOrEqual(262144);
    // The best of three: a pause of a busy machine is not the masking's time, and a slow pattern is slow each time.
    const took = [1, 2, 3].map(() => {
      const t0 = performance.now();
      maskLogText(text, []);
      return performance.now() - t0;
    });
    expect(Math.min(...took)).toBeLessThan(500);
  });

  it("still masks the credential of a URL that follows a long run, and of a scheme with punctuation", () => {
    expect(maskLogText(`${"a.".repeat(1000)} https://u:pw-12345678@host/x svn+ssh://git:tok@h git+x.y-z://a:b@c`, [])).toBe(
      `${"a.".repeat(1000)} https://u:${MASK}@host/x svn+ssh://git:${MASK}@h git+x.y-z://a:${MASK}@c`,
    );
    expect(maskLogText("no scheme here: user:pass@host and a bearer-free line", [])).toBe("no scheme here: user:pass@host and a bearer-free line");
  });

  it("a password with a slash in it, a token as the user of a URL and a signed link are hidden too; a port with a path is not a password", () => {
    expect(maskLogText("connect postgres://app:p/w-1234@db:5432/main ok", [])).toBe(`connect postgres://app:${MASK}@db:5432/main ok`);
    expect(maskLogText("clone https://abcdef1234567890@git.example.com/a.git", [])).toBe(`clone https://${MASK}@git.example.com/a.git`);
    expect(maskLogText("GET https://s3.example.com/b/k?X-Amz-Expires=60&X-Amz-Signature=0123abcd&x=1", [])).toBe(`GET https://s3.example.com/b/k?X-Amz-Expires=60&X-Amz-Signature=${MASK}&x=1`);
    expect(maskLogText("POST /login?next=/a&token=abc123 200", [])).toBe(`POST /login?next=/a&token=${MASK} 200`);
    for (const text of ["see http://localhost:5173/@vite/client", "https://registry.example.com:443/@scope/pkg", "mail a@b.example about http://web:3000", "GET /?page=2&sort=asc", "curl http://app:3000/health?token=${TOKEN}"]) expect(maskLogText(text, [])).toBe(text);
  });

  it.each([`a://b:${"c".repeat(262144)} @`, `${"a://b:".repeat(43691)} @`, `${"?token=".repeat(37450)}`, `https://${"a".repeat(262144)} @`].map((t, i) => [i, t] as const))("a hostile line with an @ (#%i) masks in well under a second", (_i, text) => {
    // The best of three: a pause of a busy machine is not the masking's time, and a slow pattern is slow each time.
    const took = [1, 2, 3].map(() => {
      const t0 = performance.now();
      maskLogText(text, []);
      return performance.now() - t0;
    });
    expect(Math.min(...took)).toBeLessThan(500);
  });
});
