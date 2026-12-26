import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { Connections } from "./drain";

const LO = "127.0.0.1";
const listen = (s: net.Server) => new Promise<number>((r) => s.listen(0, LO, () => r((s.address() as AddressInfo).port)));

describe("Connections.end", () => {
  it("lets a running request finish, on the server's own port and on a connection that another copy passed on", async () => {
    let finish: (() => void)[] = [];
    const hub = http.createServer((_q, res) => finish.push(() => res.end("complete")));
    const c = new Connections(hub);
    const passedOn = net.createServer({ allowHalfOpen: true }, (s) => hub.emit("connection", s));
    const ports = [await listen(hub), await listen(passedOn)];
    const answers = ports.map(
      (port) =>
        new Promise<string>((resolve, reject) => {
          http
            .get({ host: LO, port, agent: false }, (res) => {
              let body = "";
              res.on("data", (d) => (body += d)).on("end", () => resolve(body));
            })
            .on("error", reject);
        }),
    );
    while (finish.length < 2) await new Promise((r) => setTimeout(r, 10));
    const closed = new Promise((r) => hub.close(r));
    const ended = c.end(5_000);
    setTimeout(() => finish.forEach((f) => f()), 100);
    await Promise.all([closed, ended]);
    await expect(Promise.all(answers)).resolves.toEqual(["complete", "complete"]);
    finish = [];
    await new Promise((r) => passedOn.close(r));
  });

  it("does not wait for an agent connection, which would never end by itself", async () => {
    const hub = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    hub.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, () => undefined));
    const c = new Connections(hub);
    const ws = new WebSocket(`ws://${LO}:${await listen(hub)}`);
    await new Promise((r) => ws.once("open", r));
    const gone = new Promise((r) => ws.once("close", r));
    await Promise.all([new Promise((r) => hub.close(r)), c.end(5_000)]); // hub.close alone hangs here
    await gone;
  });

  it("cuts a request that does not end in time (a live log)", async () => {
    const hub = http.createServer((_q, res) => void res.write("first"));
    const c = new Connections(hub);
    const port = await listen(hub);
    const cut = new Promise<void>((resolve) => {
      http.get({ host: LO, port, agent: false }, (res) => {
        res.on("data", () => undefined);
        res.on("error", () => undefined);
        res.once("close", () => resolve());
      });
    });
    await new Promise((r) => setTimeout(r, 100));
    await Promise.all([new Promise((r) => hub.close(r)), c.end(200)]);
    await cut;
  });
});
