/** Raw integer string -> fixed decimal string, e.g. ("10000", 6) -> "0.010000". */
export function formatUnits(raw: string, decimals: number): string {
  const neg = raw.startsWith("-");
  const s = (neg ? raw.slice(1) : raw).padStart(decimals + 1, "0");
  const out = decimals === 0 ? s : `${s.slice(0, -decimals)}.${s.slice(-decimals)}`;
  return neg ? `-${out}` : out;
}

export function shortHex(h: string, n = 6): string {
  return h.length <= 2 + 2 * n ? h : `${h.slice(0, 2 + n)}…${h.slice(-n)}`;
}

export function formatTime(unix: number): string {
  return new Date(unix * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");
}
