import type { FastifyInstance } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { canSeeProductionPanel, machineKey } from '../../../shared/production.js';
import { pcpGranted } from '../../../shared/pcp.js';
import { oeeGroupOf } from '../../../shared/oeeGroups.js';
import { requireUser } from '../auth.js';
import { one, q } from '../db.js';
import { badRequest, forbidden } from '../errors.js';
import { getConfig } from '../settings.js';
import { parse } from '../validation.js';
import { ENTRY_SQL, evaluateEntries } from './production.js';
import { shiftOfHour } from './productionRound.js';

/**
 * Indicadores → Produção (João, 30/11/2026): the PCP's plan of each day (QTDE per shift, priority PNs) against what the
 * leaders reported hour by hour. Same people as the OS/OA dashboards: administrator, plant manager, gestor of Produção.
 * The plan of a date is its last upload; the 3º turno counts for the day it started. OEE comes from /api/producao/oee.
 */
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const r1 = (n: number) => Math.round(n * 10) / 10;

interface Line { machine: string; pn: string; planned: number; produced: number; scrap: number; priority: boolean; note: string | null; op: string | null; entries: number; plannedShifts: number; seq: number | null }
const emptyLine = (machine: string, pn: string): Line => ({ machine, pn, planned: 0, produced: 0, scrap: 0, priority: false, note: null, op: null, entries: 0, plannedShifts: 0, seq: null });

export async function productionPanelRoutes(app: FastifyInstance) {
  app.get('/api/producao/painel', async (req) => {
    const u = requireUser(req);
    const slug = u.areaId == null ? null : (await one<{ slug: string }>('SELECT slug FROM areas WHERE id = $1', [u.areaId]))?.slug ?? null;
    const cfg = await getConfig();
    if (!canSeeProductionPanel(u, slug, pcpGranted(u, cfg.pcp.users) || (cfg.pcp.indicators ?? []).includes(u.id))) throw forbidden('O painel de produção é do administrador, do plant manager e do gestor de Produção.');
    const f = parse(z.object({
      from: day.optional(), to: day.optional(), shift: z.enum(['1', '2', '3']).optional(),
      machine: z.string().trim().max(40).optional(), pn: z.string().trim().max(60).optional(), priority: z.enum(['1']).optional(),
      grupo: z.enum(['maquina', 'montagem']).optional(),
    }), req.query);
    const { timezone: zone, shifts } = await getConfig();
    const today = DateTime.now().setZone(zone).startOf('day');
    const from = f.from ? DateTime.fromISO(f.from, { zone }) : today;
    let to = f.to ? DateTime.fromISO(f.to, { zone }) : from;
    if (to < from) to = from;
    if (to.diff(from, 'days').days > 400) throw badRequest('Escolha um período de até 13 meses.');
    const shiftF = f.shift ? Number(f.shift) : null;
    const mKey = f.machine ? machineKey(f.machine) : null;
    const pnF = f.pn ? f.pn.toUpperCase() : null;
    const dates: string[] = [];
    for (let d = from; d <= to; d = d.plus({ days: 1 })) dates.push(d.toISODate()!);

    // ---- plan: the last upload of each date (no fallback: a day without a plan has nothing planned)
    const plans = await q<{ id: number; date: string; has_qty: boolean }>(
      `SELECT DISTINCT ON (p.plan_date) p.id, to_char(p.plan_date, 'YYYY-MM-DD') AS date,
              EXISTS (SELECT 1 FROM production_plan_items i WHERE i.plan_id = p.id AND i.planned_qty IS NOT NULL) AS has_qty
         FROM production_plans p WHERE p.plan_date BETWEEN $1::date AND $2::date ORDER BY p.plan_date, p.uploaded_at DESC`,
      [from.toISODate(), to.toISODate()]);
    const items = plans.length ? await q<any>(
      `SELECT plan_id, machine, pn, shifts, op, note, priority, seq, planned_qty::float8[] AS qty FROM production_plan_items WHERE plan_id = ANY($1::int[])`,
      [plans.map((p) => p.id)]) : [];
    const dateOfPlan = new Map(plans.map((p) => [p.id, p.date]));
    // Máquina / Montagem buttons (João, 10/12/2026): only the machines of the chosen group
    const inGroup = (machine: string) => !f.grupo || oeeGroupOf(machine, cfg.production.oeeMachines) === f.grupo;
    const keep = (machine: string, pn: string) => inGroup(machine) && (!mKey || machineKey(machine) === mKey) && (!pnF || pn.toUpperCase().includes(pnF));

    const lines = new Map<string, Line>();
    const lineOf = (machine: string, pn: string) => {
      const k = `${machineKey(machine)}|${pn.toUpperCase()}`;
      return lines.get(k) ?? lines.set(k, emptyLine(machine, pn)).get(k)!;
    };
    const byDate = new Map(dates.map((d) => [d, { planned: 0, produced: 0 }]));
    const byShift = new Map([1, 2, 3].map((t) => [t, { planned: 0, produced: 0 }]));
    for (const it of items) {
      if (!keep(it.machine, it.pn)) continue;
      const line = lineOf(it.machine, it.pn);
      if (it.priority) line.priority = true;
      if (it.seq && (line.seq == null || it.seq < line.seq)) line.seq = it.seq;
      if (it.note) line.note = it.note;
      if (it.op) line.op = it.op;
      for (const t of it.shifts as number[]) {
        if (shiftF && t !== shiftF) continue;
        const qty = it.qty?.[t - 1] ?? 0;
        line.planned += qty;
        line.plannedShifts++;
        byDate.get(dateOfPlan.get(it.plan_id)!)!.planned += qty;
        byShift.get(t)!.planned += qty;
      }
    }

    // ---- realized: every report of the shifts that started in the period
    const rows = await q<any>(
      `${ENTRY_SQL} WHERE e.period_start >= $1 AND e.period_start < $2 ORDER BY e.period_start`,
      [from.minus({ hours: 6 }).toJSDate(), to.plus({ days: 1, hours: 8 }).toJSDate()]);
    const { entries } = await evaluateEntries(rows, u.id, true);
    const hours = Array.from({ length: 24 }, (_, h) => h);
    const heat = new Map<string, { n: number; worst: number }[]>();
    const RANK: Record<string, number> = { meta: 1, sem_padrao: 1, justificada: 2, divergencia: 3 };
    let scrapTotal = 0, entriesN = 0, pendingReason = 0;
    for (const e of entries) {
      const st = DateTime.fromJSDate(new Date(e.start)).setZone(zone);
      const sh = shiftOfHour(st, shifts, zone);
      const date = sh?.date ?? st.toISODate()!;
      if (!byDate.has(date)) continue;
      if (shiftF && sh?.index !== shiftF) continue;
      if (!keep(e.machine, e.pn)) continue;
      if (f.priority && !lines.get(`${machineKey(e.machine)}|${e.pn.toUpperCase()}`)?.priority) continue;
      const scrap = e.oee?.scrap ?? 0;
      const line = lineOf(e.machine, e.pn);
      line.produced += e.quantity;
      line.scrap += scrap;
      line.entries++;
      byDate.get(date)!.produced += e.quantity;
      if (sh) byShift.get(sh.index)!.produced += e.quantity;
      scrapTotal += scrap;
      entriesN++;
      if (e.status === 'divergencia' && !e.reason && !e.gapKind) pendingReason++;
      const cells = heat.get(e.machine) ?? heat.set(e.machine, hours.map(() => ({ n: 0, worst: 0 }))).get(e.machine)!;
      const c = cells[st.hour];
      c.n++;
      c.worst = Math.max(c.worst, RANK[e.status] ?? 1);
    }

    // a machine stopped in the plan (no shift) and with nothing reported is not shown
    let list = [...lines.values()].filter((l) => l.planned > 0 || l.produced > 0);
    if (f.priority) list = list.filter((l) => l.priority);
    const sortM = (a: string, b: string) => a.localeCompare(b, 'pt-BR', { numeric: true });
    const pack = (l: Line) => ({
      ...l, planned: r1(l.planned), remaining: r1(Math.max(0, l.planned - l.produced)),
      pct: l.planned > 0 ? l.produced / l.planned : null, outOfPlan: l.planned === 0 && l.produced > 0,
    });
    const planned = list.reduce((a, l) => a + l.planned, 0);
    const produced = list.reduce((a, l) => a + l.produced, 0);
    const onPlan = list.reduce((a, l) => a + Math.min(l.produced, l.planned), 0);
    const machines = new Map<string, { machine: string; planned: number; produced: number; scrap: number; priority: boolean; seq: number | null; pns: ReturnType<typeof pack>[] }>();
    for (const l of list) {
      const m = machines.get(machineKey(l.machine)) ?? machines.set(machineKey(l.machine), { machine: l.machine, planned: 0, produced: 0, scrap: 0, priority: false, seq: null, pns: [] }).get(machineKey(l.machine))!;
      m.planned += l.planned; m.produced += l.produced; m.scrap += l.scrap; m.priority ||= l.priority;
      if (l.seq && (m.seq == null || l.seq < m.seq)) m.seq = l.seq;
      m.pns.push(pack(l));
    }
    return {
      from: from.toISODate(), to: to.toISODate(), today: today.toISODate(),
      plans: { days: dates.length, withPlan: plans.length, withoutQty: plans.filter((p) => !p.has_qty).length },
      kpis: {
        planned: r1(planned), produced, remaining: r1(list.reduce((a, l) => a + Math.max(0, l.planned - l.produced), 0)),
        adherence: planned > 0 ? onPlan / planned : null, pct: planned > 0 ? produced / planned : null,
        scrap: scrapTotal, scrapPct: produced + scrapTotal > 0 ? scrapTotal / (produced + scrapTotal) : null,
        outOfPlan: list.filter((l) => l.planned === 0 && l.produced > 0).reduce((a, l) => a + l.produced, 0),
        entries: entriesN, pendingReason,
        priority: { n: list.filter((l) => l.priority).length, done: list.filter((l) => l.priority && l.planned > 0 && l.produced >= l.planned).length },
      },
      priority: list.filter((l) => l.priority).map(pack).sort((a, b) => (a.pct ?? 0) - (b.pct ?? 0)),
      byMachine: [...machines.values()].sort((a, b) => sortM(a.machine, b.machine)).map((m) => ({
        ...m, planned: r1(m.planned), remaining: r1(Math.max(0, m.planned - m.produced)), pct: m.planned > 0 ? m.produced / m.planned : null,
        pns: m.pns.sort((a, b) => Number(b.priority) - Number(a.priority) || b.planned - a.planned),
      })),
      byShift: [...byShift].map(([t, v]) => ({ key: String(t), label: shifts[t - 1]?.name ?? `${t}º turno`, planned: r1(v.planned), produced: v.produced, pct: v.planned > 0 ? v.produced / v.planned : null })),
      series: [...byDate].map(([d, v]) => ({ key: d, planned: r1(v.planned), produced: v.produced, pct: v.planned > 0 ? v.produced / v.planned : null })),
      heat: [...heat].sort((a, b) => sortM(a[0], b[0])).map(([machine, cells]) => ({ machine, cells })),
      options: {
        machines: [...new Set([...items.map((i) => i.machine), ...entries.map((e) => e.machine)])].filter(inGroup).sort(sortM),
        pns: [...new Set([...items.map((i) => i.pn), ...entries.map((e) => e.pn)])].sort(),
        shifts: shifts.slice(0, 3).map((s, i) => ({ key: String(i + 1), label: s.name })),
      },
    };
  });
}
