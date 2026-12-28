import http from "node:http";
import https from "node:https";
import net from "node:net";
import selfsigned from "selfsigned";

const TIMEOUT_MS = Number(process.env.SAYPI_SMOKE_TIMEOUT_MS) || 45_000;

/**
 * An HTTPS mock behind a proxy that knows only `hosts`, so nothing leaves the
 * machine. Start Firefox with the `prefs` that send it there.
 */
export async function startMocks(hosts, serve) {
  const pems = await selfsigned.generate([{ name: "commonName", value: "saypi-e2e" }], { days: 1 });
  const server = https.createServer({ key: pems.private, cert: pems.cert }, serve);
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const refuse = (_req, res) => res.writeHead(502).end();
  const proxy = http.createServer(refuse).on("connect", (req, client) => {
    client.on("error", () => client.destroy());
    if (!hosts.includes(req.url.replace(/:443$/, ""))) return client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    const upstream = net.connect(server.address().port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      client.pipe(upstream).pipe(client);
    });
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  await new Promise(done => proxy.listen(0, "127.0.0.1", done));
  const { port } = proxy.address();
  const prefs = {
    "network.proxy.type": 1,
    "network.proxy.http": "127.0.0.1", "network.proxy.http_port": port,
    "network.proxy.ssl": "127.0.0.1", "network.proxy.ssl_port": port,
  };
  return { prefs, close: () => { proxy.close(); server.close(); server.closeAllConnections(); } };
}

export async function until(what, probe) {
  const deadline = Date.now() + TIMEOUT_MS;
  let last;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) return last;
    await new Promise(done => setTimeout(done, 200));
  }
  throw new Error(`Timed out waiting until ${what}`);
}
