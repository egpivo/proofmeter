import { hexToBigInt, keccak256, toBytes } from "viem";

/** Deterministic demo market data. Not real prices: derived from keccak256(symbol) so tests are stable. */
export function marketDataFixture(symbol: string) {
  const h = hexToBigInt(keccak256(toBytes(`proofmeter.fixture.${symbol}`)));
  const priceCents = 100n + (h % 9_999_900n);
  const changeBps = Number((h >> 64n) % 2001n) - 1000;
  return {
    symbol,
    price: (Number(priceCents) / 100).toFixed(2),
    currency: "USD",
    change24hPct: (changeBps / 100).toFixed(2),
    asOf: "2026-01-01T00:00:00Z",
    source: "proofmeter deterministic demo fixture (not real market data)",
  };
}
