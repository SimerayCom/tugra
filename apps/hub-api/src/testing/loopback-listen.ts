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

Test.prototype.serverAddress = function (this: LoopbackTest, app: NetServer, path: string): string {
  this._loopbackApp = app;
  this._loopbackPath = path;
  if (!app.address() && !binding.has(app)) {
    binding.add(app);
    const done = () => binding.delete(app);
    app.once("listening", done);
    app.once("error", done);
    this._server = app.listen(0, "127.0.0.1");
  }
  return urlFor(app, path);
};

Test.prototype.end = function (this: LoopbackTest, fn?: (err: unknown, res?: unknown) => void) {
  const app = this._loopbackApp;
  if (app && !app.address()) {
    const onError = (err: unknown) => {
      app.off("listening", onListening);
      if (fn) fn(err);
    };
    const onListening = () => {
      app.off("error", onError);
      this.url = urlFor(app, this._loopbackPath ?? "");
      originalEnd.call(this, fn);
    };
    app.once("listening", onListening);
    app.once("error", onError);
    return this;
  }
  if (app) this.url = urlFor(app, this._loopbackPath ?? "");
  return originalEnd.call(this, fn);
};
