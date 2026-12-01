import { normalizePn } from '../../../shared/maintenance.js';
import { machineKey } from '../../../shared/production.js';
import { q } from '../db.js';
import type { Workbook } from './xlsx.js';

/** co-product PN → the main PNs it comes out with (a co-product can belong to more than one mould) */
export async function coproductMap() {
  const rows = await q<{ main_pn: string; co_pn: string }>('SELECT main_pn, co_pn FROM coproducts');
  const m = new Map<string, Set<string>>();
  for (const r of rows) (m.get(r.co_pn) ?? m.set(r.co_pn, new Set()).get(r.co_pn)!).add(r.main_pn);
  return m;
}

/**
 * Marks the reports of a co-product that ran with its main PN on the same machine at the same time: the machine time
 * is the main PN's, so these do not count it again (OEE and minutes of the conferência).
 */
export function markCoproducts<T extends { machine: string; pn: string; start: string | Date; end: string | Date }>(
  entries: T[], map: Map<string, Set<string>>,
): (T & { coOf: string | null })[] {
  return entries.map((e) => {
    const mains = map.get((normalizePn(e.pn) ?? '')) ?? null;
    const a = +new Date(e.start), b = +new Date(e.end);
    const main = mains ? entries.find((o) => o !== e && machineKey(o.machine) === machineKey(e.machine) && mains.has(normalizePn(o.pn) ?? '')
      && +new Date(o.start) < b && +new Date(o.end) > a) : undefined;
    return { ...e, coOf: main ? main.pn : null };
  });
}

/** the company list: columns COD_PRINCIPAL and COD_SECUNDARIO (any sheet, header in the first rows) */
export function parseCoproducts(wb: Workbook) {
  const pairs: { main: string; co: string }[] = [];
  for (const s of wb.sheets) {
    let cols: { main: number; co: number } | null = null;
    for (const [, row] of [...s.rows].sort((x, y) => x[0] - y[0])) {
      const cell = (i: number) => { const v = row.get(i); return v == null ? '' : typeof v === 'number' ? String(Math.round(v)) : String(v); };
      if (!cols) {
        let main = -1, co = -1;
        for (const [i, v] of row) {
          const t = String(v ?? '').trim().toUpperCase().replace(/[\s_-]+/g, '');
          if (t === 'CODPRINCIPAL' || t === 'PRINCIPAL') main = i;
          if (t === 'CODSECUNDARIO' || t === 'SECUNDARIO' || t === 'COPRODUTO') co = i;
        }
        if (main >= 0 && co >= 0) cols = { main, co };
        continue;
      }
      const main = normalizePn(cell(cols.main)), co = normalizePn(cell(cols.co));
      if (main && co && main !== co && !pairs.some((p) => p.main === main && p.co === co)) pairs.push({ main, co });
    }
    if (cols) break;
  }
  return pairs;
}
