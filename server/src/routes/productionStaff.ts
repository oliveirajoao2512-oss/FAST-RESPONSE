import type { FastifyInstance } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { canEditStandards, machineKey, staffCoverage, type StaffLine } from '../../../shared/production.js';
import type { Shift } from '../../../shared/shifts.js';
import { audit } from '../audit.js';
import { requireUser } from '../auth.js';
import { one, pool, q } from '../db.js';
import { notify } from '../notify.js';
import { publish, type RealtimeEvent } from '../realtime.js';
import { getConfig } from '../settings.js';
import { parse } from '../validation.js';
import { atOfDay, dayStarts } from './pcp.js';
import { guard, viewGuard } from './production.js';
import { planFor, shiftOfHour } from './productionRound.js';

/**
 * Mão de obra e entrega do dia (João, 02/12/2026): the PCP's MOD per machine and shift against the operators the
 * leader has, and for each PN of the day the planned quantity against what was reported, with the forecast to close
 * it at the current rhythm. When a critical or top-priority PN closes the day, the PCP is warned: it may stop it and
 * move the people to the next priority.
 */
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const r1 = (n: number) => Math.round(n * 10) / 10;
/** pieces per hour are measured over the last hours reported */
const RHYTHM_HOURS = 2;

interface PlanRow { machine: string; pn: string; shifts: number[]; operators: number[] | null; qty: number[] | null; priority: boolean; seq: number | null }

async function planRows(date: string) {
  const plan = await planFor(date);
  const rows = plan ? await q<PlanRow>(
    `SELECT machine, pn, shifts, operators::float8[] AS operators, planned_qty::float8[] AS qty, priority, seq FROM production_plan_items WHERE plan_id = $1 ORDER BY id`,
    [plan.id]) : [];
  return { plan, rows };
}

/** start and end of each shift (1, 2, 3) of a date: a shift ends where the next one starts, the 3º at the next 1º */
function shiftWindows(date: string, shifts: Shift[], zone: string) {
  const st = dayStarts(date, shifts, zone);
  return [0, 1, 2].map((i) => ({ from: atOfDay(date, st[i], zone), to: atOfDay(date, i < 2 ? st[i + 1] : st[0] + 1440, zone) }));
}

export async function deliveryOfDay(date: string, rows: PlanRow[], shifts: Shift[], zone: string, now = DateTime.now()) {
  const win = shiftWindows(date, shifts, zone);
  const byPn = new Map<string, { pn: string; machines: Set<string>; planned: number; critical: boolean; seq: number | null; lastShift: number }>();
  for (const r of rows) {
    const k = r.pn.toUpperCase();
    const d = byPn.get(k) ?? byPn.set(k, { pn: r.pn, machines: new Set(), planned: 0, critical: false, seq: null, lastShift: 0 }).get(k)!;
    for (const t of r.shifts) {
      const qty = r.qty?.[t - 1] ?? 0;
      if (qty <= 0) continue;
      d.planned += qty;
      d.machines.add(r.machine);
      d.lastShift = Math.max(d.lastShift, t);
    }
    if (r.priority) d.critical = true;
    if (r.seq && (d.seq == null || r.seq < d.seq)) d.seq = r.seq;
  }
  const list = [...byPn.values()].filter((d) => d.planned > 0);
  if (!list.length) return [];
  const from = win[0].from, to = win[2].to;
  const made = await q<{ pn: string; qty: number; recent: number; first_recent: Date | null }>(
    `SELECT upper(pn) AS pn, sum(quantity)::float AS qty,
            sum(quantity) FILTER (WHERE period_end > $3)::float AS recent, min(period_start) FILTER (WHERE period_end > $3) AS first_recent
       FROM production_entries WHERE period_start >= $1 AND period_start < $2 AND upper(pn) = ANY($4) GROUP BY 1`,
    [from.toJSDate(), to.toJSDate(), now.minus({ hours: RHYTHM_HOURS }).toJSDate(), list.map((d) => d.pn.toUpperCase())]);
  const byKey = new Map(made.map((m) => [m.pn, m]));
  return list.map((d) => {
    const m = byKey.get(d.pn.toUpperCase());
    const produced = m?.qty ?? 0;
    const remaining = Math.max(0, d.planned - produced);
    // rhythm: pieces of the last hours reported, over the time they cover (at least one hour)
    const span = m?.first_recent ? Math.max(1, now.diff(DateTime.fromJSDate(m.first_recent), 'hours').hours) : 0;
    const perHour = m?.recent && span ? m.recent / Math.min(span, RHYTHM_HOURS + 1) : null;
    const planEnd = win[d.lastShift - 1].to;
    const forecast = remaining > 0 && perHour ? now.plus({ hours: remaining / perHour }) : null;
    const status = remaining <= 0 ? 'fechou'
      : now >= planEnd ? 'nao_fechou'
        : !forecast ? 'sem_ritmo'
          : forecast <= planEnd ? 'no_prazo' : 'atrasado';
    return {
      pn: d.pn, machines: [...d.machines].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true })),
      critical: d.critical, seq: d.seq, planned: r1(d.planned), produced, remaining: r1(remaining),
      pct: produced / d.planned, perHour: perHour == null ? null : r1(perHour),
      forecastAt: forecast?.toISO() ?? null, planEnd: planEnd.toISO(), status,
    };
  }).sort((a, b) => Number(b.critical) - Number(a.critical) || (a.seq ?? 999) - (b.seq ?? 999) || a.pn.localeCompare(b.pn));
}

/** machines of each shift with their MOD (a machine with several PNs needs the most any of them asks) */
function staffLines(rows: PlanRow[], t: number): StaffLine[] {
  const m = new Map<string, StaffLine>();
  for (const r of rows) {
    if (!r.shifts.includes(t)) continue;
    const ops = r.operators?.[t - 1] ?? 0;
    const k = machineKey(r.machine);
    const cur = m.get(k) ?? m.set(k, { machine: r.machine, operators: 0, seq: null, critical: false }).get(k)!;
    cur.operators = Math.max(cur.operators, ops);
    if (r.priority) cur.critical = true;
    if (r.seq && (cur.seq == null || r.seq < cur.seq)) cur.seq = r.seq;
  }
  return [...m.values()].filter((l) => l.operators > 0);
}

/** the date whose shifts are running now (the 3º turno after midnight belongs to the day before) */
function currentShiftDate(shifts: Shift[], zone: string) {
  const now = DateTime.now().setZone(zone);
  const sh = shiftOfHour(now, shifts, zone);
  return { date: sh?.date ?? now.toISODate()!, shift: sh?.index ?? null };
}

/**
 * After an hour is saved: a critical PN (or priority #1–#10) that just reached the day's quantity warns the PCP
 * (the people who see the production panel and who sent the plan). Once per PN and day.
 */
export async function warnClosedDeliveries(date: string, pns: string[]) {
  const { timezone: zone, shifts } = await getConfig();
  const { plan, rows } = await planRows(date);
  if (!plan || plan.plan_date !== date || !pns.length) return 0;
  const keys = new Set(pns.map((p) => p.toUpperCase()));
  const closed = (await deliveryOfDay(date, rows, shifts, zone))
    .filter((d) => keys.has(d.pn.toUpperCase()) && d.status === 'fechou' && (d.critical || (d.seq != null && d.seq <= 10)));
  if (!closed.length) return 0;
  const users = await q<{ id: string; role: string; slug: string | null }>(
    `SELECT u.id, u.role, a.slug FROM users u LEFT JOIN areas a ON a.id = u.area_id WHERE u.active AND u.role IN ('admin', 'plant_manager', 'gestor')`);
  const to = [...users.filter((x) => canEditStandards(x, x.slug)).map((x) => x.id), plan.uploaded_by];
  const events: RealtimeEvent[] = [];
  const dd = DateTime.fromISO(date).toFormat('dd/MM');
  for (const d of closed) {
    await notify(pool, events, {
      userIds: to, type: 'producao_meta', dedupeKey: `entrega:${date}:${d.pn.toUpperCase()}`,
      title: `${d.pn} fechou a quantidade de ${dd}: ${d.produced} de ${d.planned} pç`,
      body: `${d.critical ? 'CRÍTICO' : `Prioridade #${d.seq}`} · ${d.machines.join(', ')}. Pode parar ou passar a mão de obra para a próxima prioridade.`,
    });
  }
  for (const e of events) publish(e);
  return closed.length;
}

export async function productionStaffRoutes(app: FastifyInstance) {
  app.get('/api/producao/mao-de-obra', async (req) => {
    const u = requireUser(req);
    await viewGuard(u);
    const { timezone: zone, shifts } = await getConfig();
    const f = parse(z.object({ date: day.optional() }), req.query);
    const cur = currentShiftDate(shifts, zone);
    const date = f.date ?? cur.date;
    const { plan, rows } = await planRows(date);
    const heads = await q<{ shift: number; operators: number; reported_at: Date; who: string }>(
      `SELECT DISTINCT ON (h.shift) h.shift, h.operators, h.reported_at, u.name AS who
         FROM production_headcount h JOIN users u ON u.id = h.reported_by
        WHERE h.shift_date = $1 ORDER BY h.shift, h.reported_at DESC`, [date]);
    const win = shiftWindows(date, shifts, zone);
    return {
      date, currentShift: date === cur.date ? cur.shift : null,
      plan: plan ? { date: plan.plan_date, sameDay: plan.plan_date === date, hasMod: rows.some((r) => r.operators?.some((o) => o > 0)) } : null,
      shifts: [1, 2, 3].map((t) => {
        const h = heads.find((x) => x.shift === t);
        return {
          index: t, name: shifts[t - 1]?.name ?? `${t}º turno`, from: win[t - 1].from.toISO(), to: win[t - 1].to.toISO(),
          reported: h ? { by: h.who, at: h.reported_at.toISOString() } : null,
          ...staffCoverage(staffLines(rows, t), h ? h.operators : null),
        };
      }),
      delivery: plan ? await deliveryOfDay(date, rows, shifts, zone) : [],
    };
  });

  /** the leader tells how many operators the shift has (one number; the last one told is the one in force) */
  app.post('/api/producao/mao-de-obra', async (req) => {
    const u = requireUser(req);
    await guard(u);
    const b = parse(z.object({ date: day, shift: z.coerce.number().int().min(1).max(3), operators: z.coerce.number().int().min(0, 'Informe quantos operadores tem.').max(500) }), req.body);
    const row = await one<{ id: number }>(`INSERT INTO production_headcount (shift_date, shift, operators, reported_by) VALUES ($1, $2, $3, $4) RETURNING id`,
      [b.date, b.shift, b.operators, u.id]);
    await audit(pool, { actorId: u.id, action: 'producao.mao_de_obra', entityType: 'production_headcount', entityId: row!.id, data: { data: b.date, turno: b.shift, operadores: b.operators } });
    return { ok: true };
  });
}
