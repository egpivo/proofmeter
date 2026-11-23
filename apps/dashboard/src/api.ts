import type { OpsOverview, OpsReceipt, OpsSession, OpsSummaries } from "@proofmeter/shared";

async function get<T>(path: string): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

export interface DashboardData {
  overview: OpsOverview;
  sessions: OpsSession[];
  receipts: OpsReceipt[];
  summaries: OpsSummaries;
}

export async function loadDashboard(): Promise<DashboardData> {
  const [overview, s, r, summaries] = await Promise.all([
    get<OpsOverview>("/ops/overview"),
    get<{ sessions: OpsSession[] }>("/ops/sessions"),
    get<{ receipts: OpsReceipt[] }>("/ops/receipts?limit=50"),
    get<OpsSummaries>("/ops/summaries"),
  ]);
  return { overview, sessions: s.sessions, receipts: r.receipts, summaries };
}
