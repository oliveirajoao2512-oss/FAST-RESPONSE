import { DateTime } from 'luxon';
import type { Ctx } from '../context.js';
import { one, q } from '../db.js';
import { createIssue, finishImported } from './issues.js';
import { serialToDate, type CellValue, type Workbook } from './xlsx.js';

/**
 * "Problemas Diário" spreadsheet (the paper/Excel list used before the system):
 * Data | Part number | Máquina | Problema | Responsável | Ação | Data finalização | Finalizado.
 * Each line becomes a pendência opened on its real date; finished lines are recorded as concluded on their
 * finish date. Who was responsible in the spreadsheet is kept in the description: the pendência goes to the
 * area's managers (people named there often have no access to pendências).
 */
export interface ProblemRow {
  line: number;
  openedOn: string;
  pn: string | null;
  machine: string | null;
  problem: string;
  responsible: string | null;
  action: string | null;
  finishedOn: string | null;
  finished: boolean;
  suggestedArea: string;
}

const norm = (v: CellValue) => (v == null ? '' : String(v).trim());
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

const HEADERS: Record<string, string[]> = {
  date: ['data'],
  pn: ['part number', 'pn', 'codigo'],
  machine: ['maquina', 'local'],
  problem: ['problema', 'descricao'],
  responsible: ['responsavel'],
  action: ['acao', 'acoes'],
  finishedOn: ['data finalizacao', 'data de finalizacao', 'finalizacao'],
  finished: ['finalizado', 'status'],
};

/** a cell with a date: Excel serial, ISO text, or "dd/mm" / "dd/mm/yy(yy)" (year taken from the previous line) */
function toDate(v: CellValue, date1904: boolean, yearHint: number | null): string | null {
  if (typeof v === 'number') return serialToDate(v, date1904);
  const s = norm(v);
  if (!s) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(s);
  if (!m) return null;
  let year = m[3] ? Number(m[3]) : (yearHint ?? DateTime.now().year);
  if (year < 100) year += 2000;
  const d = DateTime.fromObject({ year, month: Number(m[2]), day: Number(m[1]) });
  return d.isValid ? d.toISODate() : null;
}

/** area suggestion from the words of the problem and of the action (editable before importing) */
export function suggestArea(problem: string, action: string | null): string {
  const t = fold(`${problem} ${action ?? ''}`);
  if (/(prensa|hidraul|vazamento|cabecote|software|booster|eletric|motor|bomba|compressor|quebr)/.test(t)) return 'manutencao';
  return 'processos';
}

export function parseProblems(wb: Workbook): { rows: ProblemRow[]; sheet: string | null } {
  for (const sheet of wb.sheets) {
    let headerRow = -1;
    const col: Record<string, number> = {};
    for (const [r, cells] of [...sheet.rows.entries()].sort((a, b) => a[0] - b[0]).slice(0, 10)) {
      const found: Record<string, number> = {};
      for (const [c, v] of cells) {
        const h = fold(norm(v));
        for (const [key, names] of Object.entries(HEADERS)) {
          if (found[key] == null && names.some((n) => h === n || (n.length > 4 && h.startsWith(n)))) found[key] = c;
        }
      }
      // "data finalizacao" also starts with "data": keep the plain one for the opening date
      if (found.finishedOn != null && found.date === found.finishedOn) {
        const plain = [...cells.entries()].find(([, v]) => fold(norm(v)) === 'data');
        if (plain) found.date = plain[0];
      }
      if (found.date != null && found.problem != null) { headerRow = r; Object.assign(col, found); break; }
    }
    if (headerRow < 0) continue;
    const rows: ProblemRow[] = [];
    let yearHint: number | null = null;
    for (const [r, cells] of [...sheet.rows.entries()].sort((a, b) => a[0] - b[0])) {
      if (r <= headerRow) continue;
      const get = (k: string) => (col[k] == null ? null : cells.get(col[k]) ?? null);
      const problem = norm(get('problem'));
      if (!problem) continue;
      const openedOn = toDate(get('date'), wb.date1904, yearHint);
      if (openedOn) yearHint = Number(openedOn.slice(0, 4));
      let finishedOn = toDate(get('finishedOn'), wb.date1904, yearHint);
      // "23/11" without a year after an opening in December belongs to the next year
      if (finishedOn && openedOn && finishedOn < openedOn && !/\d{4}/.test(norm(get('finishedOn')))) {
        finishedOn = DateTime.fromISO(finishedOn).plus({ years: 1 }).toISODate();
      }
      const status = fold(norm(get('finished')));
      const action = norm(get('action')) || null;
      rows.push({
        line: r,
        openedOn: openedOn ?? DateTime.now().toISODate()!,
        pn: norm(get('pn')) || null,
        machine: norm(get('machine')) || null,
        problem: problem.slice(0, 200),
        responsible: norm(get('responsible')) || null,
        action,
        finishedOn,
        finished: /^(finalizad|conclu|ok|sim)/.test(status),
        suggestedArea: suggestArea(problem, action),
      });
    }
    return { rows, sheet: sheet.name };
  }
  return { rows: [], sheet: null };
}

/** who is credited with the area's finished problems: its gestor who used the system most recently, else its líder, else the importer */
async function areaManager(ctx: Ctx, areaId: number): Promise<string> {
  const r = await one<{ id: string }>(
    `SELECT id FROM users WHERE active AND role IN ('gestor', 'lider') AND area_id = $1
      ORDER BY (role = 'gestor') DESC, last_login_at DESC NULLS LAST, name LIMIT 1`, [areaId], ctx.db);
  return r?.id ?? ctx.actor.id;
}

const MARK = 'Importado da planilha "Problemas Diário"';

export async function importProblems(ctx: Ctx, rows: ProblemRow[], areaBySlugOrId: Map<number, number>, tz: string) {
  const areas = await q<{ id: number; slug: string }>('SELECT id, slug FROM areas WHERE active', [], ctx.db);
  const bySlug = new Map(areas.map((a) => [a.slug, a.id]));
  let created = 0, finished = 0, skipped = 0;
  const codes: string[] = [];
  for (const r of rows) {
    const areaId = areaBySlugOrId.get(r.line) ?? bySlug.get(r.suggestedArea)!;
    const openedAt = DateTime.fromISO(r.openedOn, { zone: tz }).set({ hour: 8 }).toJSDate();
    const dup = await one(
      `SELECT id FROM issues WHERE title = $1 AND (opened_at AT TIME ZONE $2)::date = $3::date AND description LIKE $4`,
      [r.problem, tz, r.openedOn, `${MARK}%`], ctx.db);
    if (dup) { skipped++; continue; }
    const description = [
      `${MARK} (linha ${r.line}).`,
      r.pn ? `Part number: ${r.pn}` : null,
      r.responsible ? `Responsável na planilha: ${r.responsible}` : null,
    ].filter(Boolean).join('\n');
    const manager = r.finished ? await areaManager(ctx, areaId) : null;
    const issue = await createIssue(ctx, {
      title: r.problem, description, areaId, assigneeId: manager, priority: 'media', source: 'fast_response',
      assetType: r.machine ? 'maquina' : null, assetRef: r.machine ? (/^\d/.test(r.machine) ? `Máquina ${r.machine}` : r.machine) : null,
      expectedAction: r.action, importedOpenedAt: openedAt, silent: true,
    });
    created++;
    codes.push(issue.code);
    if (r.finished && manager) {
      const done = DateTime.fromISO(r.finishedOn ?? r.openedOn, { zone: tz }).set({ hour: 17 }).toJSDate();
      await finishImported(ctx, issue.id, { solution: r.action ?? '', completedAt: done });
      finished++;
    }
  }
  return { created, finished, skipped, codes };
}
