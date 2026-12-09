import type { Server as NetServer } from "node:net";
import { Server as TlsServer } from "node:tls";

/**
 * Test-only: supertest binds an unbound server to 127.0.0.1 instead of the wildcard address.
 *
 * supertest 7 starts such a server with `server.listen(0)` (wildcard) and then requests http://127.0.0.1:<port>.
 * macOS lets another process keep 127.0.0.1 on that same port, so the request can reach that process instead of
 * the server under test (seen as a stray 401 in the relay's uniform-404 spec). Binding 127.0.0.1 makes the kernel
 * hand out a port that is free on that address. Binding to a host is asynchronous, so the request is sent once
 * the server is listening; concurrent requests on one unbound server share the single bind.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Test = require("supertest/lib/test") as { prototype: Record<string, unknown> };
type LoopbackTest = {
  url: string;
  _server?: NetServer;
  _loopbackApp?: NetServer;
  _loopbackPath?: string;
};

const binding = new WeakSet<NetServer>();
const urlFor = (app: NetServer, path: string) => {
  const address = app.address();
  const port = address && typeof address === "object" ? address.port : 0;
  return `${app instanceof TlsServer ? "https" : "http"}://127.0.0.1:${port}${path}`;
};

const originalEnd = Test.prototype.end as (this: LoopbackTest, fn?: (err: unknown, res?: unknown) => void) => unknown;

/** Bind `app` to 127.0.0.1 unless a bind is already under way; the caller that starts it owns (and later closes) the listener. */
const startBind = (t: LoopbackTest, app: NetServer): void => {
  if (app.address() || binding.has(app)) return;
  binding.add(app);
  const done = () => binding.delete(app);
  app.once("listening", done);
  app.once("error", done);
  t._server = app.listen(0, "127.0.0.1");
};

/** Run `go` once `app` is listening (now, or after the bind under way / a fresh one this request starts and owns). */
const whenListening = (t: LoopbackTest, app: NetServer, go: () => void, fail: (err: unknown) => void): void => {
  if (app.address()) return go();
  startBind(t, app); // a request built before an earlier one closed the shared listener binds again instead of waiting forever
  const onError = (err: unknown) => {
    app.off("listening", onListening);
    fail(err);
  };
  const onListening = () => {
    app.off("error", onError);
    go();
  };
  app.once("listening", onListening);
  app.once("error", onError);
};

Test.prototype.serverAddress = function (this: LoopbackTest, app: NetServer, path: string): string {
  this._loopbackApp = app;
  this._loopbackPath = path;
  startBind(this, app);
  return urlFor(app, path);
};

Test.prototype.end = function (this: LoopbackTest, fn?: (err: unknown, res?: unknown) => void) {
  const app = this._loopbackApp;
  if (!app) return originalEnd.call(this, fn);
  whenListening(
    this,
    app,
    () => {
      this.url = urlFor(app, this._loopbackPath ?? "");
      originalEnd.call(this, fn);
    },
    (err) => fn?.(err),
  );
  return this;
};

const originalPipe = Test.prototype.pipe as (this: LoopbackTest, stream: NodeJS.WritableStream, options?: unknown) => NodeJS.WritableStream;
Test.prototype.pipe = function (this: LoopbackTest, stream: NodeJS.WritableStream, options?: unknown) {
  const app = this._loopbackApp;
  if (!app || app.address()) {
    if (app) this.url = urlFor(app, this._loopbackPath ?? "");
    return originalPipe.call(this, stream, options);
  }
  whenListening(
    this,
    app,
    () => {
      this.url = urlFor(app, this._loopbackPath ?? "");
      originalPipe.call(this, stream, options);
    },
    (err) => (stream as NodeJS.WritableStream & { destroy?: (e?: unknown) => void }).destroy?.(err),
  );
  return stream;
};
