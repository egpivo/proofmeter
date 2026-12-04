/**
 * Reads a request body without ever buffering more than `limit` bytes (+1 chunk). A declared Content-Length
 * above the limit is refused without reading at all; a streamed body is cancelled as soon as it passes the
 * limit. The caller hands `tooLarge` to the app pipeline, which answers 413 at the same point Fastify does
 * (after onRequest hooks), so authentication, CORS and error formats are unchanged.
 */
export async function readBodyCapped(
  req: Request,
  limit: number,
): Promise<{ body?: string; tooLarge: boolean }> {
  if (req.method === "GET" || req.method === "HEAD" || req.body === null) return { tooLarge: false };
  const declared = req.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) {
    await req.body.cancel().catch(() => undefined);
    return { tooLarge: true };
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return { tooLarge: true };
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return { body: new TextDecoder().decode(all), tooLarge: false };
}
