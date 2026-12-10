import type { FastifyInstance } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { normalizePn } from '../../../shared/maintenance.js';
import { activeLines } from '../../../shared/pcp.js';
import { canEditStandards, canReportProduction, cargaMatch, machineKey, parentLineKey, surePn, NO_PROGRAM_REASON, OTHER_STOP_REASONS, productionAccess } from '../../../shared/production.js';
import { OFF_SHIFT, shiftOf, type Shift } from '../../../shared/shifts.js';
import { audit } from '../audit.js';
import { requireUser } from '../auth.js';
import { one, pool, q, tx, type Db } from '../db.js';
import { AppError, badRequest } from '../errors.js';
import { notify } from '../notify.js';
import { publish, type RealtimeEvent } from '../realtime.js';
import { parseDailyPlan, parsePlanCycles, planDateFromName, planMachineKey } from '../services/productionPlanImport.js';
import { setupSnapshot, type SetupRow } from '../services/setups.js';
import { getConfig } from '../settings.js';
import { parse } from '../validation.js';
import { coproductMap } from '../services/coproducts.js';
import { readXlsx, XlsxError } from '../services/xlsx.js';
import { applyPlanCycles, loadStops, checkPeriod, ENTRY_SQL, evaluateEntries, findStandard, guard, readUpload, viewGuard, validMachine } from './production.js';
import { atOfDay, dayStarts } from './pcp.js';
import { placeLists } from './workOrders.js';
import { warnClosedDeliveries } from './productionStaff.js';

/**
 * "Rodada da hora" (João, 27/11/2026): when an hour closes, the system already knows which machines run which PN —
 * from the PCP's daily plan, corrected by the setups finished in the Controle de Setup — so the leader only types the
 * pieces. Saving shows at once the meta × real of each machine and the stops that explain the difference.
 */

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** plans older than this many days are not used for an hour */
const PLAN_FALLBACK_DAYS = 3;

/** which shift (1, 2, 3) an hour belongs to, and the date that shift started (the 3º turno starts the day before) */
export function shiftOfHour(start: DateTime, shifts: Shift[], zone: string) {
  const name = shiftOf(start.toJSDate(), shifts, zone);
  if (!name || name === OFF_SHIFT) return null;
  const index = shifts.findIndex((s) => s.name === name) + 1;
  const sh = shifts[index - 1];
  const local = start.setZone(zone);
  const st = local.weekday === 6 && sh.saturday ? sh.saturday.start : sh.start;
  const date = local.toFormat('HH:mm') < st ? local.minus({ days: 1 }) : local;
  return { name, index, date: date.toISODate()! };
}

export async function planFor(date: string, db: Db = pool) {
  return one<{ id: number; plan_date: string; uploaded_at: Date; uploaded_by: string; file_name: string | null; who: string }>(
    `SELECT p.id, to_char(p.plan_date, 'YYYY-MM-DD') AS plan_date, p.uploaded_at, p.uploaded_by, p.file_name, u.name AS who
       FROM production_plans p JOIN users u ON u.id = p.uploaded_by
      WHERE p.plan_date <= $1::date AND p.plan_date > $1::date - $2::int
      ORDER BY p.plan_date DESC, p.uploaded_at DESC LIMIT 1`, [date, PLAN_FALLBACK_DAYS], db);
}

export interface RoundRow {
  machine: string; pn: string; source: 'plano' | 'setup'; op: string | null;
  setup: { status: string; startedAt: string; user: string | null } | null;
  cycleSeconds: number | null; cavities: number | null; perHour: number | null;
  /** horário de carregamento: when the PCP needs the pieces ready */
  dueAt?: string | null;
  /** the plan as the leader sees it (João, 01/12/2026): priority sequence, "crítico", "começa às", the shift's quantity */
  seq?: number | null; critical?: boolean; note?: string | null; startTime?: string | null;
  plannedShift?: number | null; producedShift?: number;
  /** the setup app recorded this PN, out of the machine's carga máquina: the row uses the PCP's setup instead */
  setupPn?: string | null;
}

/** PNs of the PCP's setup of the day for a machine (a co-product setup lists them as "A / B") */
async function pcpSetupPns(machine: string, date: string) {
  const r = await one<{ pn: string }>(
    `SELECT pn FROM setups WHERE source = 'pcp' AND plan_date = $2::date AND upper(replace(machine, ' ', '')) = $1 AND status <> 'cancelado'
      ORDER BY planned_at DESC NULLS LAST LIMIT 1`, [machineKey(machine), date]);
  return r ? r.pn.split('/').map((x) => normalizePn(x.trim())!).filter(Boolean) : null;
}

/** the machines expected to run in the hour [start, end), with their PN */
export async function roundPlan(end: DateTime, zone: string, shifts: Shift[]) {
  const start = end.minus({ hours: 1 });
  const shift = shiftOfHour(start, shifts, zone);
  if (!shift) return { start, end, shift: null, plan: null, rows: [] as RoundRow[], setupOk: null as boolean | null };
  const plan = await planFor(shift.date);
  const lists = await placeLists(['maquina', 'montagem']);
  const maquina = [...lists.maquina, ...lists.montagem];
  const codes = new Map(maquina.map((m) => [planMachineKey(m.code), m.code]));

  // a line with "começa às" takes the machine at that time: the hour shows what runs at its start
  const all = plan
    ? await q<any>(`SELECT machine, pn, op, shifts, start_time AS "startTime", due_at, cycle_seconds::float AS cycle, cavities, planned_qty::float8[] AS qty, priority, seq, note FROM production_plan_items WHERE plan_id = $1 ORDER BY id`, [plan.id])
    : [];
  const starts = dayStarts(shift.date, shifts, zone);
  const mid = DateTime.fromISO(shift.date, { zone }).startOf('day');
  const a = Math.round(start.diff(mid, 'minutes').minutes), b = Math.round(end.diff(mid, 'minutes').minutes);
  const perMachine = new Map<string, any[]>();
  for (const it of all) perMachine.set(planMachineKey(it.machine), [...(perMachine.get(planMachineKey(it.machine)) ?? []), it]);
  const items = [...perMachine.values()].flatMap((ls) => activeLines(ls, a, b, starts));
  const byMachine = new Map<string, RoundRow[]>();
  for (const it of items) {
    const code = codes.get(planMachineKey(it.machine));
    if (!code) continue;
    const list = byMachine.get(code) ?? [];
    if (!list.some((r) => r.pn === it.pn)) list.push({ machine: code, pn: it.pn, source: 'plano', op: it.op, setup: null, cycleSeconds: it.cycle, cavities: it.cavities, perHour: null, dueAt: it.due_at ? new Date(it.due_at).toISOString() : null,
      seq: it.seq ?? null, critical: !!it.priority, note: it.note ?? null, startTime: it.startTime ?? null, plannedShift: it.qty?.[shift.index - 1] ?? null, producedShift: 0 });
    byMachine.set(code, list);
  }

  // the plan moves a machine to a new PN at a shift change, but the PN only changes through a setup (João, 09/12/2026:
  // máquina 23 showed 670 in the 2º turno while still making 620.08). A PCP setup of the day into that PN that is
  // still "programado" keeps the outgoing PN of the day's plan on the machine; only a real setup (started here or recorded in the
  // Controle de Setup app, below) changes it.
  const pending = await q<{ machine: string; pn: string; from_pn: string; planned_at: Date | null }>(
    `SELECT machine, pn, from_pn, planned_at FROM setups WHERE source = 'pcp' AND status = 'programado' AND plan_date = $1::date AND from_pn IS NOT NULL`, [shift.date]);
  for (const st of pending) {
    const code = codes.get(planMachineKey(st.machine));
    const list = code ? byMachine.get(code) : undefined;
    if (!code || !list) continue;
    const into = st.pn.split('/').map((x) => normalizePn(x)!).filter(Boolean);
    if (!list.some((r) => into.includes(r.pn))) continue;
    const outgoing = st.from_pn.split('/').map((x) => normalizePn(x)!).filter(Boolean);
    // only a change the plan makes during the day (620.08 in the 1º turno, 670 from the 2º): when the outgoing PN is
    // not in the day's plan, the PCP already planned the day on the new PN (máquinas 15 and 20, 09/12/2026)
    if (!outgoing.some((x) => all.some((it) => planMachineKey(it.machine) === planMachineKey(code) && it.pn === x))) continue;
    const kept = list.filter((r) => !into.includes(r.pn));
    for (const x of outgoing) {
      if (kept.some((r) => r.pn === x)) continue;
      const pl = all.find((it) => planMachineKey(it.machine) === planMachineKey(code) && it.pn === x);
      kept.push({ machine: code, pn: x, source: 'plano', op: pl?.op ?? null, setup: null, cycleSeconds: pl?.cycle ?? null, cavities: pl?.cavities ?? null, perHour: null,
        seq: pl?.seq ?? null, critical: !!pl?.priority, note: pl?.note ?? null, startTime: pl?.startTime ?? null, plannedShift: pl?.qty?.[shift.index - 1] ?? null, producedShift: 0 });
    }
    byMachine.set(code, kept);
  }

  // the last setup of each machine (last 24 h) tells what it runs: a machine only changes PN through a setup
  const snap = await setupSnapshot(end.toMillis() - 24 * 3600_000, end.toMillis());
  const latest = new Map<string, SetupRow>();
  for (const s of snap?.rows ?? []) {
    const code = codes.get(planMachineKey(s.machine));
    if (!code || new Date(s.startedAt).getTime() >= end.toMillis()) continue;
    const cur = latest.get(code);
    if (!cur || cur.startedAt < s.startedAt) latest.set(code, s);
  }
  for (const [code, s] of latest) {
    const pn = normalizePn(s.pn);
    const planned = byMachine.get(code) ?? [];
    const info = { status: s.status, startedAt: s.startedAt, user: s.user };
    // the setup app leaves out the revision letter: 10001050001 is the planned 10001050001B
    const base = (x: string) => x.toUpperCase().replace(/^(\d{8,})[A-Z]{1,2}$/, '$1');
    // co-products of one mould come as "A / B" (João, 10/12/2026: máquina 20 got 599 / 600.01): each PN is a row
    const parts = (s.pn ?? '').split('/').map((x) => normalizePn(x)!).filter(Boolean);
    if (parts.length > 1) {
      if (parts.every((x) => planned.some((r) => r.pn === x || base(r.pn) === base(x)))) {
        if (s.status !== 'Finalizado') for (const r of planned) r.setup = info;
        continue;
      }
      const rows: RoundRow[] = [];
      for (const x of parts) {
        const pl = all.find((it) => planMachineKey(it.machine) === planMachineKey(code) && (it.pn === x || base(it.pn) === base(x)));
        rows.push({ machine: code, pn: pl?.pn ?? x, source: pl ? 'plano' : 'setup', op: pl?.op ?? null, setup: info, cycleSeconds: pl?.cycle ?? null, cavities: pl?.cavities ?? null, perHour: null,
          seq: pl?.seq ?? null, critical: !!pl?.priority, note: pl?.note ?? null, startTime: pl?.startTime ?? null, plannedShift: pl?.qty?.[shift.index - 1] ?? null, producedShift: 0 });
      }
      byMachine.set(code, rows);
      continue;
    }
    if (pn && !planned.some((r) => r.pn === pn || base(r.pn) === base(pn))) {
      // a PN typed wrong in the setup app (João, 04/12/2026: máquina 4 got 10001031804 for the planned 10001031807) has no
      // carga máquina on this machine: the PCP's setup of the day for that machine says what really went in
      // carga máquina first; else the PCP's setup of the day; else the one carga PN it surely means (a typo); else the plan
      const carga = (await q<{ pn: string }>(`SELECT pn FROM production_standards WHERE upper(replace(machine, ' ', '')) = $1`, [machineKey(code)])).map((r) => r.pn);
      const inCarga = cargaMatch(pn, carga);
      const sure = inCarga ? null : surePn(pn, carga);
      const fix = inCarga ? null : (await pcpSetupPns(code, shift.date)) ?? (sure ? [sure] : null);
      const keep = fix?.length ? fix : null;
      if (!inCarga && !keep && planned.length) {
        for (const r of planned) r.setup = info;
      } else if (keep) {
        const rows: RoundRow[] = [];
        for (const x of keep) {
          const pl = all.find((it) => planMachineKey(it.machine) === planMachineKey(code) && it.pn === x);
          rows.push({ machine: code, pn: x, source: 'plano', op: pl?.op ?? null, setup: info, cycleSeconds: pl?.cycle ?? null, cavities: pl?.cavities ?? null, perHour: null,
            seq: pl?.seq ?? null, critical: !!pl?.priority, note: pl?.note ?? null, startTime: pl?.startTime ?? null, plannedShift: pl?.qty?.[shift.index - 1] ?? null, producedShift: 0, setupPn: pn });
        }
        byMachine.set(code, rows);
      } else {
        byMachine.set(code, [{ machine: code, pn, source: 'setup', op: null, setup: info, cycleSeconds: null, cavities: null, perHour: null }]);
      }
    } else if (s.status !== 'Finalizado' && planned.length) {
      for (const r of planned) r.setup = info;
    }
  }

  const order = new Map(maquina.map((m, i) => [m.code, i]));
  const rows = [...byMachine.values()].flat().sort((a, b) => (order.get(a.machine) ?? 0) - (order.get(b.machine) ?? 0));
  for (const r of rows) {
    const std = await findStandard(r.machine, r.pn);
    // another machine's carga (WIP/HONDA 10001076208M got machine 11's blow cycle, 07/12/2026) never beats the plan's own cycle
    if (std && (std.sameMachine || !r.cycleSeconds)) { r.cycleSeconds = std.cycleSeconds; r.cavities = std.cavities; }
    r.perHour = r.cycleSeconds ? Math.floor((3600 / r.cycleSeconds) * (r.cavities || 1) * 10 + 1e-9) / 10 : null;
  }
  // what each machine + PN already made in this shift (the leader sees programado × feito)
  if (rows.length) {
    const from = atOfDay(shift.date, starts[shift.index - 1], zone);
    const made = await q<{ machine: string; pn: string; qty: number }>(
      `SELECT upper(replace(machine, ' ', '')) AS machine, pn, sum(quantity)::float AS qty FROM production_entries
        WHERE shift = $1 AND period_start >= $2 AND period_start < $3 GROUP BY 1, 2`,
      [shift.name, from.toJSDate(), from.plus({ hours: 12 }).toJSDate()]);
    for (const r of rows) r.producedShift = made.find((m) => m.machine === machineKey(r.machine) && m.pn === r.pn)?.qty ?? 0;
  }
  return { start, end, shift, plan, rows, setupOk: snap ? snap.ok : null };
}

/** the hour that closed last (or the one ending at `at`, rounded down to the hour) */
const hourEnd = (zone: string, at?: string) => (at ? DateTime.fromISO(at, { zone }) : DateTime.now().setZone(zone)).startOf('hour');

export async function productionRoundRoutes(app: FastifyInstance) {
  /** the PCP sends the day's plan (sheet PLANEJAMENTO); commit=0 shows what was read */
  app.post('/api/producao/planejamento', async (req) => {
    const u = requireUser(req);
    await guard(u);
    const f = parse(z.object({ commit: z.enum(['0', '1']).default('0'), date: day.optional() }), req.query);
    const { buf, name } = await readUpload(req);
    let wb;
    try { wb = readXlsx(buf); } catch (e) {
      if (e instanceof XlsxError) throw badRequest(e.message);
      throw e;
    }
    const plan = parseDailyPlan(wb);
    if (!plan.items.length) throw badRequest('Não encontrei a aba PLANEJAMENTO com máquinas, turnos (T1, T2, T3) e part numbers.');
    const { timezone: zone } = await getConfig();
    const date = f.date ?? planDateFromName(name) ?? DateTime.now().setZone(zone).toISODate()!;
    const { maquina } = await placeLists(['maquina']);
    const codes = new Map(maquina.map((m) => [planMachineKey(m.code), m.code]));
    const mapped = plan.items.map((i) => ({ ...i, code: codes.get(planMachineKey(i.machine)) ?? null }));
    const outside = [...new Set(mapped.filter((i) => !i.code).map((i) => i.machine))];
    const cycles = await applyPlanCycles(parsePlanCycles(wb), u.id, f.commit === '1');
    const perShift = [1, 2, 3].map((t) => new Set(mapped.filter((i) => i.code && i.shifts.includes(t)).map((i) => i.code)).size);
    const summary = {
      date, fileName: name, machinesPerShift: perShift,
      running: mapped.filter((i) => i.code && i.shifts.length).map((i) => ({ machine: i.code, pn: i.pn, shifts: i.shifts })),
      stopped: [...new Set(mapped.filter((i) => i.code && !i.shifts.length).map((i) => i.code!))],
      outside, cycles,
    };
    if (f.commit !== '1') return summary;
    await tx(async (db) => {
      const p = await one<{ id: number }>(`INSERT INTO production_plans (plan_date, file_name, uploaded_by) VALUES ($1, $2, $3) RETURNING id`, [date, name.slice(0, 200), u.id], db);
      for (const i of mapped.filter((x) => x.code)) {
        await q(`INSERT INTO production_plan_items (plan_id, machine, pn, shifts, cycle_seconds, cavities, op, planned_qty, note, priority, seq, operators)
                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [p!.id, i.code, i.pn, i.shifts, i.cycleSeconds, i.cavities, i.op, i.qty, i.note?.slice(0, 300) ?? null, i.priority, i.seq ?? null, i.operators ?? null], db);
      }
      await audit(db, { actorId: u.id, action: 'producao.planejamento', entityType: 'production_plan', entityId: p!.id, data: { date, file: name, itens: mapped.length } });
    });
    return summary;
  });

  app.get('/api/producao/planejamento', async (req) => {
    const u = requireUser(req);
    await viewGuard(u);
    const { timezone: zone } = await getConfig();
    const { date } = parse(z.object({ date: day.optional() }), req.query);
    const d = date ?? DateTime.now().setZone(zone).toISODate()!;
    const plan = await planFor(d);
    if (!plan) return { date: d, plan: null };
    const items = await q<any>(`SELECT machine, pn, shifts, op FROM production_plan_items WHERE plan_id = $1 ORDER BY id`, [plan.id]);
    return {
      date: d,
      plan: { id: plan.id, date: plan.plan_date, uploadedAt: plan.uploaded_at, by: plan.who, fileName: plan.file_name, sameDay: plan.plan_date === d },
      machinesPerShift: [1, 2, 3].map((t) => new Set(items.filter((i) => i.shifts.includes(t)).map((i) => i.machine)).size),
      items,
    };
  });

  /** the hour to report: machines and PNs already filled, and what was already reported in it */
  app.get('/api/producao/rodada', async (req) => {
    const u = requireUser(req);
    const slug = await viewGuard(u);
    const { end: at } = parse(z.object({ end: z.string().max(40).optional() }), req.query);
    const { timezone: zone, shifts } = await getConfig();
    const now = DateTime.now().setZone(zone);
    let end = hourEnd(zone, at);
    if (end > now.startOf('hour')) end = now.startOf('hour');
    const r = await roundPlan(end, zone, shifts);
    const done = await q<any>(`${ENTRY_SQL} WHERE e.period_start < $2 AND e.period_end > $1 ORDER BY e.machine`, [r.start.toJSDate(), r.end.toJSDate()]);
    const { entries, setup } = await evaluateEntries(done, u.id, canEditStandards(u, slug));
    const key = (m: string, pn: string) => `${machineKey(m)}|${pn}`;
    const byKey = new Map(entries.map((e) => [key(e.machine, e.pn), e]));
    // the stops already registered in the hour, so the tablet compares while the leader types
    const machines = [...new Set(r.rows.map((x) => x.machine))];
    const { byMachine } = await loadStops(machines, r.start.toJSDate(), r.end.toJSDate());
    // OS/OA opened in the hour with the machine running: shown, but they do not explain lost pieces
    const running = machines.length ? await q<any>(
      `SELECT w.code, w.domain, w.asset_ref, w.opened_at, w.finished_at, left(w.description, 80) AS description
         FROM work_orders w
        WHERE NOT w.machine_stopped AND w.location_type IN ('maquina', 'montagem') AND upper(replace(w.asset_ref, ' ', '')) = ANY($1)
          AND w.status NOT IN ('cancelada', 'recusada') AND w.opened_at < $3 AND COALESCE(w.finished_at, now()) > $2`,
      [[...new Set([...machines.map(machineKey), ...machines.map(parentLineKey).filter((k): k is string => !!k)])], r.start.toJSDate(), r.end.toJSDate()]) : [];
    // a meal told in an earlier hour (or another PN) of the machine that reaches into this hour comes filled in
    const meals = machines.length ? await q<{ machine: string; break_start: Date; break_end: Date }>(
      `SELECT DISTINCT ON (upper(replace(machine, ' ', ''))) machine, break_start, break_end FROM production_entries
        WHERE break_start IS NOT NULL AND upper(replace(machine, ' ', '')) = ANY($1) AND break_start < $3 AND break_end > $2
        ORDER BY upper(replace(machine, ' ', '')), created_at DESC`, [[...new Set([...machines.map(machineKey), ...machines.map(parentLineKey).filter((k): k is string => !!k)])], r.start.toJSDate(), r.end.toJSDate()]) : [];
    // co-produtos: the main PN of the machine brings its co-products (same shots), so the leader can save them together
    const co = await coproductMap();
    const coOf = (row: { machine: string; pn: string }) => r.rows.find((o) => machineKey(o.machine) === machineKey(row.machine) && co.get(row.pn.toUpperCase())?.has(o.pn.toUpperCase()))?.pn ?? null;
    const rows = r.rows.map((row) => ({
      ...row, entry: byKey.get(key(row.machine, row.pn)) ?? null,
      coOf: coOf(row),
      coProducts: r.rows.filter((o) => o !== row && machineKey(o.machine) === machineKey(row.machine) && co.get(o.pn.toUpperCase())?.has(row.pn.toUpperCase())).map((o) => o.pn),
      meal: (() => { const m = meals.find((x) => machineKey(x.machine) === machineKey(row.machine)); return m ? { start: m.break_start.toISOString(), end: m.break_end.toISOString() } : null; })(),
      stops: byMachine.get(machineKey(row.machine)) ?? [],
      running: running.filter((o) => machineKey(o.asset_ref) === machineKey(row.machine) || machineKey(o.asset_ref) === parentLineKey(row.machine)).map((o) => ({
        ref: o.code, source: o.domain === 'ajuste' ? 'ajuste' : 'manutencao', label: `${o.code} · ${o.description ?? ''}`.trim(),
        start: new Date(o.opened_at).getTime(), end: o.finished_at ? new Date(o.finished_at).getTime() : Date.now(),
      })),
    }));
    const extra = entries.filter((e) => !r.rows.some((row) => key(row.machine, row.pn) === key(e.machine, e.pn)));
    return {
      start: r.start.toISO(), end: r.end.toISO(), shift: r.shift,
      plan: r.plan ? { date: r.plan.plan_date, uploadedAt: r.plan.uploaded_at, by: r.plan.who, sameDay: r.plan.plan_date === r.shift?.date } : null,
      setup: setup ?? (r.setupOk == null ? null : { ok: r.setupOk, error: null }),
      rows, extra,
      pending: rows.filter((x) => !x.entry).length,
      isLatest: end.equals(now.startOf('hour')),
    };
  });

  /** saves the hour: one report per machine + PN with a quantity; each line is checked on its own */
  app.post('/api/producao/rodada', async (req, reply) => {
    const u = requireUser(req);
    const slug = await guard(u);
    const b = parse(z.object({
      start: z.coerce.date(), end: z.coerce.date(),
      items: z.array(z.object({
        machine: z.string().trim().min(1).max(40), pn: z.string().trim().min(1).max(60),
        quantity: z.coerce.number().int().min(0).max(1_000_000),
        breakMinutes: z.coerce.number().int().min(0).max(720).default(0),
        // the meal told by its times: the minutes inside the hour are counted here (they win over breakMinutes)
        breakStart: z.coerce.date().optional().nullable(),
        breakEnd: z.coerce.date().optional().nullable(),
        // the machine stopped part of the hour for a reason with no OS/OA/setup (code + minutes)
        otherStopMinutes: z.coerce.number().int().min(0).max(720).optional(),
        otherStopReason: z.string().trim().max(200).optional().nullable(),
        note: z.string().trim().max(500).optional().nullable(),
      })).min(1, 'Informe a quantidade de pelo menos uma máquina.').max(200),
    }), req.body);
    const { shifts, timezone } = await getConfig();
    const ids: string[] = [];
    const errors: { machine: string; pn: string; erro: string }[] = [];
    for (const it of b.items) {
      try {
        const machine = await validMachine(it.machine);
        const pn = normalizePn(it.pn)!;
        let breakMin = it.breakMinutes;
        if (it.breakStart || it.breakEnd) {
          if (!it.breakStart || !it.breakEnd || it.breakEnd <= it.breakStart) throw badRequest('Informe o início e o fim da refeição.');
          if (it.breakEnd.getTime() - it.breakStart.getTime() > 4 * 3600_000) throw badRequest('A refeição tem mais de 4 horas: confira os horários.');
          breakMin = Math.round(Math.max(0, Math.min(it.breakEnd.getTime(), b.end.getTime()) - Math.max(it.breakStart.getTime(), b.start.getTime())) / 60_000);
        }
        if (breakMin * 60_000 >= b.end.getTime() - b.start.getTime()) throw badRequest('A refeição precisa ser menor que o período.');
        let otherMin = it.otherStopMinutes ?? 0;
        let otherReason = otherMin > 0 ? it.otherStopReason ?? null : null;
        if (otherMin > 0 && !(otherReason && otherReason.length >= 3)) throw badRequest('Informe o motivo da parada.');
        // only the plant's stop codes (João, 01/12/2026: free text ended up in the wrong field)
        if (otherReason && otherReason !== NO_PROGRAM_REASON && !OTHER_STOP_REASONS.includes(otherReason)) throw badRequest('Escolha o motivo da parada na lista de códigos.');
        // meal and stops belong to the machine, not to the PN: a PN reported after another of the same machine in the
        // same hour takes what was told there
        const sib = await one<{ break_minutes: number; break_start: Date | null; break_end: Date | null; other_stop_minutes: number | null; other_stop_reason: string | null }>(
          `SELECT break_minutes, break_start, break_end, other_stop_minutes, other_stop_reason FROM production_entries
            WHERE upper(replace(machine, ' ', '')) = $1 AND period_start = $2 AND period_end = $3 ORDER BY created_at LIMIT 1`,
          [machineKey(machine), b.start, b.end]);
        if (sib) {
          breakMin = sib.break_minutes; it.breakStart = sib.break_start; it.breakEnd = sib.break_end;
          otherMin = sib.other_stop_minutes ?? 0; otherReason = sib.other_stop_reason;
        }
        if (otherMin + breakMin > (b.end.getTime() - b.start.getTime()) / 60_000) throw badRequest('Parada e refeição passam do tempo da hora.');
        await checkPeriod(machine, pn, b.start, b.end, null);
        let std = await findStandard(machine, pn);
        // no line in the carga máquina: the cycle the PCP typed in the plan is the meta the tablet showed (01/12/2026)
        if (!std) {
          const rp = await roundPlan(DateTime.fromJSDate(b.end, { zone: timezone }), timezone, shifts);
          const pr = rp.rows.find((r) => machineKey(r.machine) === machineKey(machine) && r.pn === pn && r.cycleSeconds);
          if (pr) std = { cycleSeconds: pr.cycleSeconds!, cavities: pr.cavities ?? 1, sameMachine: true, machine };
        }
        const row = await one<{ id: string }>(
          `INSERT INTO production_entries (machine, pn, shift, period_start, period_end, quantity, cycle_seconds, cavities, standard_machine, note, leader_id, break_minutes, break_start, break_end, other_stop_minutes, other_stop_reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
          [machine, pn, shiftOf(b.start, shifts, timezone), b.start, b.end, it.quantity, std?.cycleSeconds ?? null, std?.cavities ?? null,
            std && !std.sameMachine ? std.machine : null, it.note || null, u.id, breakMin, it.breakStart ?? null, it.breakEnd ?? null, otherMin || null, otherMin ? otherReason : null]);
        ids.push(row!.id);
      } catch (e) {
        errors.push({ machine: it.machine, pn: it.pn, erro: e instanceof AppError ? e.message : 'Não foi possível salvar.' });
      }
    }
    if (ids.length) {
      // a critical PN that just closed the day's quantity warns the PCP (never fails the save)
      const sh = shiftOfHour(DateTime.fromJSDate(b.start, { zone: timezone }), shifts, timezone);
      if (sh) await warnClosedDeliveries(sh.date, [...new Set(b.items.map((i) => normalizePn(i.pn)!))]).catch((e) => req.log.error(e, 'aviso de entrega'));
    }
    if (ids.length) await audit(pool, { actorId: u.id, action: 'producao.rodada', entityType: 'production_entry', data: { inicio: b.start, fim: b.end, salvos: ids.length, erros: errors.length } });
    const rows = ids.length ? await q<any>(`${ENTRY_SQL} WHERE e.id = ANY($1::uuid[]) ORDER BY e.machine`, [ids]) : [];
    const { entries } = await evaluateEntries(rows, u.id, canEditStandards(u, slug));
    // lines that could not be saved come back in `errors`, next to the ones saved
    reply.code(ids.length ? 201 : 200);
    return { saved: ids.length, errors, entries };
  });
}

/**
 * When an hour closes, the people who report production get a notice on the phone with the number of machines to
 * report. Once per hour (dedupe key), only in the first 15 minutes after the hour, and only when a plan exists.
 */
export async function runProductionRoundNotice(now = new Date()) {
  const { timezone: zone, shifts } = await getConfig();
  const end = DateTime.fromJSDate(now).setZone(zone).startOf('hour');
  if (now.getTime() - end.toMillis() > 15 * 60_000) return { sent: false };
  const r = await roundPlan(end, zone, shifts);
  if (!r.shift || !r.plan || !r.rows.length) return { sent: false };
  const users = await q<{ id: string; role: string; slug: string | null }>(
    `SELECT u.id, u.role, a.slug FROM users u LEFT JOIN areas a ON a.id = u.area_id WHERE u.active AND u.role IN ('admin', 'plant_manager', 'lider', 'gestor')`);
  const to = users.filter((x) => canReportProduction(x, x.slug)).map((x) => x.id);
  if (!to.length) return { sent: false };
  const events: RealtimeEvent[] = [];
  const machines = new Set(r.rows.map((x) => x.machine)).size;
  await notify(pool, events, {
    userIds: to, type: 'producao_hora', dedupeKey: `producao_hora:${end.toISO()}`,
    title: `Hora fechada ${r.start.toFormat('HH:mm')}–${end.toFormat('HH:mm')}: aponte a produção`,
    body: `${machines} máquina(s) rodando no ${r.shift.name}. Máquina e PN já estão preenchidos.`,
  });
  for (const e of events) publish(e);
  return { sent: true, machines, adminOnly: productionAccess.adminOnly };
}
