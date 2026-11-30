import { q } from '../db.js';
/**
 * Read-only link to the "Controle de Setup" app (Firestore project controle-f7242, collection `setups`).
 * Fast Response never writes there: it only asks which machines are in setup now and what happened today,
 * through Firestore's REST API. Shown only to the administrator for now (João's request, 27/11/2026).
 *
 * SETUP_FIRESTORE_PROJECT changes the project; SETUP_SOURCE=off turns the link off.
 */

export type SetupStatus = 'Em andamento' | 'Aguardando Produção' | 'Finalizado';
export interface SetupRow {
  id: string;
  machine: string;
  pn: string | null;
  user: string | null;
  status: SetupStatus;
  startedAt: string;
  /** end of the setup itself; production may start later ("Aguardando Produção") */
  finishedAt: string | null;
  productionAt: string | null;
  stopAfter: string | null;
  toolJustification?: string | null;
}
export interface SetupSnapshot { ok: boolean; error?: string; rows: SetupRow[]; fetchedAt: string }
/** setups still open (any start) plus every setup started between fromMs and toMs */
type Fetcher = (fromMs: number, toMs: number) => Promise<SetupRow[]>;

const project = () => process.env.SETUP_FIRESTORE_PROJECT || 'controle-f7242';
const enabled = () => process.env.SETUP_SOURCE !== 'off' && process.env.NODE_ENV !== 'test';

const val = (v: any): any =>
  v == null ? null
    : 'stringValue' in v ? v.stringValue
      : 'integerValue' in v ? Number(v.integerValue)
        : 'doubleValue' in v ? v.doubleValue
          : 'booleanValue' in v ? v.booleanValue
            : null;
const iso = (ms: unknown) => (typeof ms === 'number' && ms > 0 ? new Date(ms).toISOString() : null);

async function runQuery(where: unknown): Promise<any[]> {
  const url = `https://firestore.googleapis.com/v1/projects/${project()}/databases/(default)/documents:runQuery`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'setups' }], where } }),
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) throw new Error(`Controle de Setup respondeu ${r.status}`);
  const out = (await r.json()) as any[];
  return out.filter((x) => x.document).map((x) => Object.fromEntries(Object.entries(x.document.fields ?? {}).map(([k, v]) => [k, val(v)])));
}

export function toRow(d: Record<string, any>): SetupRow | null {
  if (!d.maquina || !d.inicio_timestamp) return null;
  const status: SetupStatus = d.status || (d.fim_timestamp ? 'Finalizado' : 'Em andamento');
  return {
    id: String(d.id ?? ''),
    machine: String(d.maquina).trim(),
    pn: d.pn ? String(d.pn) : null,
    user: d.usuario ? String(d.usuario) : null,
    status,
    startedAt: iso(d.inicio_timestamp)!,
    finishedAt: iso(d.fim_timestamp),
    productionAt: iso(d.inicio_producao_timestamp),
    stopAfter: d.teve_parada_pos_inicio ? (d.motivo_parada_pos_inicio ?? null) : null,
    toolJustification: d.teve_atraso_ferramenta ? [d.motivo_ferramenta_opcao, d.justificativa_ferramenta].filter(Boolean).join(' — ') || null : null,
  };
}

const tsFilter = (op: string, ms: number) => ({ fieldFilter: { field: { fieldPath: 'inicio_timestamp' }, op, value: { integerValue: String(Math.floor(ms)) } } });
const firestoreFetcher: Fetcher = async (fromMs, toMs) => {
  const [open, recent] = await Promise.all([
    runQuery({ fieldFilter: { field: { fieldPath: 'status' }, op: 'IN', value: { arrayValue: { values: [{ stringValue: 'Em andamento' }, { stringValue: 'Aguardando Produção' }] } } } }),
    runQuery(Number.isFinite(toMs)
      ? { compositeFilter: { op: 'AND', filters: [tsFilter('GREATER_THAN_OR_EQUAL', fromMs), tsFilter('LESS_THAN_OR_EQUAL', toMs)] } }
      : tsFilter('GREATER_THAN_OR_EQUAL', fromMs)),
  ]);
  const byId = new Map<string, SetupRow>();
  for (const d of [...recent, ...open]) {
    const row = toRow(d);
    if (row) byId.set(row.id || `${row.machine}|${row.startedAt}`, row);
  }
  return [...byId.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
};

/** every setup of the old app started since `sinceMs` (to bring its history into Fast Response) */
export async function fetchSetupHistory(sinceMs: number): Promise<SetupRow[]> {
  if (fetcher) return fetcher(sinceMs, Infinity);
  const docs = await runQuery(tsFilter('GREATER_THAN_OR_EQUAL', sinceMs));
  return docs.map(toRow).filter((r): r is SetupRow => !!r);
}

/** setups run inside Fast Response (João, 30/11/2026), in the same shape, so the stops of the conferência see them too */
async function nativeRows(fromMs: number, toMs: number): Promise<SetupRow[]> {
  const rows = await q<any>(
    `SELECT id, machine, pn, operator_name, status, started_at, finished_at, production_at, stop_after FROM setups
      WHERE source <> 'controle_setup' AND started_at IS NOT NULL
        AND (status IN ('em_andamento', 'aguardando_producao') OR (started_at >= $1 AND started_at <= $2))`,
    [new Date(fromMs), Number.isFinite(toMs) ? new Date(toMs) : new Date(8.64e15)]);
  const label: Record<string, SetupStatus> = { em_andamento: 'Em andamento', aguardando_producao: 'Aguardando Produção', finalizado: 'Finalizado' };
  return rows.filter((r) => label[r.status]).map((r) => ({
    id: `fr-${r.id}`, machine: r.machine, pn: r.pn, user: r.operator_name, status: label[r.status],
    startedAt: new Date(r.started_at).toISOString(), finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
    productionAt: r.production_at ? new Date(r.production_at).toISOString() : null, stopAfter: r.stop_after,
  }));
}

let fetcher: Fetcher | null = null;
let cache: { key: string; at: number; snap: SetupSnapshot } | null = null;

/** tests plug a fake source here; null goes back to the default */
export function setSetupFetcher(f: Fetcher | null) { fetcher = f; cache = null; }

/** cached for 30 s, so a TV refreshing every 30 s does not hammer Firestore */
export async function setupSnapshot(sinceMs: number, untilMs = Infinity): Promise<SetupSnapshot | null> {
  const f = fetcher ?? (enabled() ? firestoreFetcher : null);
  const own = await nativeRows(sinceMs, untilMs).catch(() => [] as SetupRow[]);
  if (!f) return own.length ? { ok: true, rows: own, fetchedAt: new Date().toISOString() } : null;
  const merge = (s: SetupSnapshot): SetupSnapshot => (own.length ? { ...s, rows: [...s.rows, ...own].sort((a, b) => a.startedAt.localeCompare(b.startedAt)) } : s);
  const now = Date.now();
  const key = `${sinceMs}|${untilMs}`;
  if (cache && cache.key === key && now - cache.at < 30_000) return merge(cache.snap);
  try {
    const snap = { ok: true, rows: await f(sinceMs, untilMs), fetchedAt: new Date(now).toISOString() };
    cache = { key, at: now, snap };
    return merge(snap);
  } catch (e) {
    // keep showing the last good data, flagged as stale
    if (cache && cache.key === key) return merge({ ...cache.snap, ok: false, error: (e as Error).message });
    return merge({ ok: false, error: (e as Error).message, rows: [], fetchedAt: new Date(now).toISOString() });
  }
}

export { machineKey } from '../../../shared/production.js';

/** when the machine was held by the setup: from its start until production started (or now, while still open) */
export function setupInterval(s: SetupRow, nowMs = Date.now()): { start: number; end: number } {
  const start = new Date(s.startedAt).getTime();
  const end = s.productionAt ? new Date(s.productionAt).getTime()
    : s.status === 'Finalizado' ? new Date(s.finishedAt ?? s.startedAt).getTime() : nowMs;
  return { start, end: Math.max(start, end) };
}
