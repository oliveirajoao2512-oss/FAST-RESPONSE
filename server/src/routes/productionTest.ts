import type { FastifyInstance } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { machineKey } from '../../../shared/production.js';
import { requireUser } from '../auth.js';
import { q } from '../db.js';
import { forbidden } from '../errors.js';
import { planMachineKey } from '../services/productionPlanImport.js';
import { getConfig } from '../settings.js';
import { parse } from '../validation.js';
import { atOfDay, dayStarts } from './pcp.js';
import { loadStops } from './production.js';
import { planFor, roundPlan, shiftOfHour } from './productionRound.js';
import { placeLists } from './workOrders.js';

/**
 * Novo apontamento — modo teste (João, 03/12/2026): "quero testar no sistema sem computar dados". One read-only call
 * with everything the new screen needs for a shift: the PCP's plan of the shift per machine, what runs in each hour
 * (plan corrected by setups, same rule as the rodada), and the real OS/OA/setup stops. Nothing here writes; the
 * screen keeps the test entries only in the browser. Admin only until João approves.
 */

const query = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  shift: z.coerce.number().int().min(1).max(3).optional(),
});

export async function productionTestRoutes(app: FastifyInstance) {
  app.get('/api/producao/teste/turno', async (req) => {
    const u = requireUser(req);
    if (u.role !== 'admin') throw forbidden('A tela de teste do novo apontamento é só do administrador por enquanto.');
    const { timezone: zone, shifts } = await getConfig();
    const now = DateTime.now().setZone(zone);
    const cur = shiftOfHour(now.startOf('hour'), shifts, zone);
    const p = parse(query, req.query);
    const date = p.date ?? cur?.date ?? now.toISODate()!;
    const index = p.shift ?? cur?.index ?? 1;
    const sh = shifts[index - 1];

    // the shift's hours: from its start to the next shift's start (Saturday uses its own end)
    const starts = dayStarts(date, shifts, zone);
    const from = atOfDay(date, starts[index - 1], zone);
    let to = atOfDay(date, index < 3 ? starts[index] : starts[0] + 1440, zone);
    if (from.weekday === 6 && sh?.saturday) {
      const [h, m] = sh.saturday.end.split(':').map(Number);
      const satEnd = from.startOf('day').plus({ hours: h, minutes: m });
      if (satEnd > from) to = satEnd;
    }
    const hours: DateTime[] = [];
    for (let t = from; t < to && hours.length < 12; t = t.plus({ hours: 1 })) hours.push(t);

    const lists = await placeLists(['maquina', 'montagem']);
    const codes = new Map(lists.maquina.map((m) => [planMachineKey(m.code), m.code]));

    // the plan of the shift: every line of the date's plan that runs in this shift
    const plan = await planFor(date);
    const items = plan ? await q<any>(
      `SELECT machine, pn, shifts, start_time AS "startTime", due_at AS "dueAt", cycle_seconds::float AS cycle, cavities,
              planned_qty::float8[] AS qty, operators::float8[] AS ops, priority, seq, note, op
         FROM production_plan_items WHERE plan_id = $1 ORDER BY id`, [plan.id]) : [];
    const planLines = items
      .filter((it) => it.shifts?.includes(index))
      .map((it) => ({
        machine: codes.get(planMachineKey(it.machine)) ?? it.machine, pn: it.pn,
        qty: it.qty?.[index - 1] ?? null, operators: it.ops?.[index - 1] ?? null,
        critical: !!it.priority, seq: it.seq ?? null, note: it.note ?? null,
        startTime: it.startTime ?? null, dueAt: it.dueAt ? new Date(it.dueAt).toISOString() : null,
        cycleSeconds: it.cycle ?? null, cavities: it.cavities ?? null,
      }));

    // the whole plan as the PCP sees it (all shifts), in the machine order of the PCP screen
    const order = new Map(lists.maquina.map((m, i) => [m.code, i]));
    const fullPlan = items.map((it, i) => ({
      i, machine: codes.get(planMachineKey(it.machine)) ?? it.machine, pn: it.pn, shifts: it.shifts ?? [],
      startTime: it.startTime ?? null, dueAt: it.dueAt ? new Date(it.dueAt).toISOString() : null,
      cycleSeconds: it.cycle ?? null, cavities: it.cavities ?? 1, op: it.op ?? null,
      qty: [0, 1, 2].map((k) => it.qty?.[k] ?? null), operators: [0, 1, 2].map((k) => it.ops?.[k] ?? null),
      critical: !!it.priority, seq: it.seq ?? null, note: it.note ?? null,
    })).sort((x, y) => (order.get(x.machine) ?? 999) - (order.get(y.machine) ?? 999) || x.i - y.i).map(({ i: _i, ...r }) => r);

    // what runs in each hour: the same rule as the rodada (plan + "começa às" + the last setup)
    const perHour = [] as { start: string; rows: { machine: string; pn: string; source: string; cycleSeconds: number | null; cavities: number | null; perHour: number | null; critical: boolean; seq: number | null }[] }[];
    for (const h of hours) {
      const r = await roundPlan(h.plus({ hours: 1 }), zone, shifts);
      perHour.push({
        start: h.toISO()!,
        rows: r.rows.map((x) => ({ machine: x.machine, pn: x.pn, source: x.source, cycleSeconds: x.cycleSeconds, cavities: x.cavities, perHour: x.perHour, critical: !!x.critical, seq: x.seq ?? null })),
      });
    }

    // the real stops of the shift (OS/OA with the machine stopped, setups); the screen cuts them per hour
    const all = [...lists.maquina, ...lists.montagem].map((m) => m.code);
    const { byMachine, setup } = await loadStops(all, from.toJSDate(), to.toJSDate());
    const stops = [...byMachine.entries()].flatMap(([key, list]) => list.map((s) => ({ machine: key, ...s })));

    const standards = await q<{ machine: string; pn: string; cycleSeconds: number; cavities: number }>(
      `SELECT machine, pn, cycle_seconds::float AS "cycleSeconds", cavities FROM production_standards ORDER BY machine, pn`);

    return {
      date, shift: { index, name: sh?.name ?? `${index}º turno` },
      start: from.toISO(), end: to.toISO(), now: now.toISO(), current: cur ? { date: cur.date, index: cur.index } : null,
      plan: plan ? { date: plan.plan_date, uploadedAt: plan.uploaded_at, by: plan.who, sameDay: plan.plan_date === date } : null,
      machines: lists.maquina.map((m) => ({ code: m.code, key: machineKey(m.code) })),
      assemblies: lists.montagem.map((m) => ({ code: m.code, key: machineKey(m.code) })),
      planLines, fullPlan, hours: perHour, stops, setupSource: setup, standards,
    };
  });
}
