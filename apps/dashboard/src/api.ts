import type {
  OpsOverview,
  OpsReceipt,
  OpsSession,
  OpsSummaries,
  OpsTimeline,
  OpsVisuals,
} from "@proofmeter/shared";

/** Optional bearer token source (tenant Dashboard). Without it, behaviour is unchanged (local ops API). */
export interface ApiAuth {
  getToken: () => Promise<string>;
  /** Base URL of the tenant API (default: same origin). */
  base?: string;
}

async function fetchJson<T>(path: string, auth?: ApiAuth): Promise<T> {
  const r = auth
    ? await fetch(`${auth.base ?? ""}${path}`, {
        headers: { authorization: `Bearer ${await auth.getToken()}` },
      })
    : await fetch(path);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

export interface DashboardData {
  overview: OpsOverview;
  sessions: OpsSession[];
  receipts: OpsReceipt[];
  summaries: OpsSummaries;
  visuals: OpsVisuals;
  timeline: OpsTimeline;
}

export async function loadDashboard(auth?: ApiAuth): Promise<DashboardData> {
  const get = <T>(path: string) => fetchJson<T>(path, auth);
  const [overview, s, r, summaries, visuals, timeline] = await Promise.all([
    get<OpsOverview>("/ops/overview"),
    get<{ sessions: OpsSession[] }>("/ops/sessions"),
    get<{ receipts: OpsReceipt[] }>("/ops/receipts?limit=50"),
    get<OpsSummaries>("/ops/summaries"),
    get<OpsVisuals>("/ops/visuals"),
    get<OpsTimeline>("/ops/timeline"),
  ]);
  return { overview, sessions: s.sessions, receipts: r.receipts, summaries, visuals, timeline };
}
