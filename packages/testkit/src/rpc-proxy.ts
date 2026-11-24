import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * TEST ONLY. A JSON-RPC forwarder for fault injection against a local anvil. In `dropSendAck` mode it
 * forwards `eth_sendRawTransaction` to the upstream node (which accepts it) and then destroys the client
 * connection, so the caller never receives the acknowledgement. It never alters or logs payloads.
 */
export interface RpcProxy {
  url: string;
  /** Number of upcoming eth_sendRawTransaction calls whose acknowledgement is dropped. */
  dropSendAcks(n: number): void;
  /** eth_sendRawTransaction calls forwarded upstream, and how many acks were dropped. */
  stats(): { sendRawForwarded: number; acksDropped: number; methods: Record<string, number> };
  close(): Promise<void>;
}

export async function startRpcProxy(upstream: string): Promise<RpcProxy> {
  let drop = 0;
  let sendRawForwarded = 0;
  let acksDropped = 0;
  const methods: Record<string, number> = {};
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let calls: Array<{ method?: string }> = [];
      try {
        const j = JSON.parse(body);
        calls = Array.isArray(j) ? j : [j];
      } catch {
        // forward as-is
      }
      for (const c of calls) if (c.method) methods[c.method] = (methods[c.method] ?? 0) + 1;
      const isSend = calls.some((c) => c.method === "eth_sendRawTransaction");
      try {
        const up = await fetch(upstream, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        });
        const text = await up.text();
        if (isSend) sendRawForwarded++;
        if (isSend && drop > 0) {
          drop--;
          acksDropped++;
          req.socket.destroy(); // upstream accepted; the caller never hears back
          return;
        }
        res.writeHead(up.status, { "content-type": "application/json" });
        res.end(text);
      } catch {
        res.writeHead(502);
        res.end();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    dropSendAcks: (n) => {
      drop = n;
    },
    stats: () => ({ sendRawForwarded, acksDropped, methods: { ...methods } }),
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
