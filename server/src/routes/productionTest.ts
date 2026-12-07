import type { FastifyInstance } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { normalizePn } from '../../../shared/maintenance.js';
import { canEditStandards, cargaMatch, nearestPns, surePn, DEFECTS_MONTAGEM, DEFECTS_SOPRO, LAUNCH_STOP_CODES, machineKey, NO_PROGRAM_REASON, SLOW_CYCLE_CODE, SLOW_CYCLE_REASON } from '../../../shared/production.js';
import { shiftOf } from '../../../shared/shifts.js';
import { audit } from '../audit.js';
import { requireUser } from '../auth.js';
import { one, pool, q, tx } from '../db.js';
import { badRequest } from '../errors.js';
import { planMachineKey } from '../services/productionPlanImport.js';
import { getConfig } from '../settings.js';
import { parse } from '../validation.js';
import { atOfDay, dayStarts } from './pcp.js';
import { checkPeriod, ENTRY_SQL, evaluateEntries, findStandard, guard, loadStops, viewGuard } from './production.js';
import { planFor, roundPlan, shiftOfHour } from './productionRound.js';
import { warnClosedDeliveries } from './productionStaff.js';
import { placeLists } from './workOrders.js';

/**
 * Novo apontamento (João, 03/12/2026; official the same day). GET: everything the screen needs for a shift — the PCP's
 * plan per machine, what runs in each hour (plan corrected by setups, same rule as the rodada), the real OS/OA/setup
 * stops and what was already launched. POST /api/producao/lancamento: one machine × one hour, saved in
 * production_entries so the Conferência, OEE and panels keep working (see migration 035). Same access as Produção.
 */

const query = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  shift: z.coerce.number().int().min(1).max(3).optional(),
});

export async function productionTestRoutes(app: FastifyInstance) {
  app.get('/api/producao/teste/turno', async (req) => {
    const u = requireUser(req);
    await viewGuard(u);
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
    const codes = new Map([...lists.maquina, ...lists.montagem].map((m) => [planMachineKey(m.code), m.code]));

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
    const order = new Map([...lists.maquina, ...lists.montagem].map((m, i) => [m.code, i]));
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
    const { byMachine, setup } = await loadStops(all, from.toJSDate(), to.toJSDate(), { running: true });
    const stops = [...byMachine.entries()].flatMap(([key, list]) => list.map((s) => ({ machine: key, ...s })));

    const standards = await q<{ machine: string; pn: string; cycleSeconds: number; cavities: number }>(
      `SELECT machine, pn, cycle_seconds::float AS "cycleSeconds", cavities FROM production_standards ORDER BY machine, pn`);

    // what was already launched in the shift (any screen), to show and to correct
    const launched = await q<any>(
      `SELECT id, machine, pn, period_start, quantity, scrap_codes, stop_codes, stop_extra, ignored_stops, included_stops, no_program, origin, other_stop_reason, scrap_pieces, leader_id
         FROM production_entries WHERE period_start >= $1 AND period_start < $2 ORDER BY period_start, created_at`, [from.toJSDate(), to.toJSDate()]);
    const entries = launched.map((e) => ({
      id: e.id, machine: e.machine, key: machineKey(e.machine), pn: e.pn, start: new Date(e.period_start).toISOString(), good: e.quantity,
      scrap: e.scrap_codes ?? (e.scrap_pieces ? { '?': e.scrap_pieces } : {}), stops: e.stop_codes ?? {}, extra: e.stop_extra ?? {}, ignored: e.ignored_stops ?? [], included: e.included_stops ?? [],
      noProgram: e.no_program || e.other_stop_reason === NO_PROGRAM_REASON, origin: e.origin,
    }));
    // a machine out of the plan keeps the PN the leader told until a setup changes it: the last launch of the last 24 h
    const told = await q<{ machine: string; pn: string; cycle: number | null; cavities: number | null }>(
      `SELECT DISTINCT ON (upper(replace(machine, ' ', ''))) machine, pn, cycle_seconds::float AS cycle, cavities FROM production_entries
        WHERE period_start > $1::timestamptz - interval '24 hours' AND period_start < $2 AND NOT no_program
        ORDER BY upper(replace(machine, ' ', '')), period_start DESC`, [from.toJSDate(), to.toJSDate()]);

    return {
      // a PN told wrong earlier (not in the carga) turns into the one it surely meant, or is dropped so the leader picks again
      entries, told: told.map((t) => {
        const carga = standards.filter((x) => machineKey(x.machine) === machineKey(t.machine)).map((x) => x.pn);
        const pn = carga.length && !cargaMatch(t.pn, carga) ? surePn(t.pn, carga) : t.pn;
        if (!pn) return null;
        const std = pn !== t.pn ? standards.find((x) => machineKey(x.machine) === machineKey(t.machine) && x.pn === pn) : null;
        return { key: machineKey(t.machine), pn, cycle: std ? std.cycleSeconds : t.cycle, cavities: std ? std.cavities : t.cavities ?? 1 };
      }).filter((t) => t != null),
      date, shift: { index, name: sh?.name ?? `${index}º turno` },
      start: from.toISO(), end: to.toISO(), now: now.toISO(), current: cur ? { date: cur.date, index: cur.index } : null,
      plan: plan ? { date: plan.plan_date, uploadedAt: plan.uploaded_at, by: plan.who, sameDay: plan.plan_date === date } : null,
      machines: lists.maquina.map((m) => ({ code: m.code, key: machineKey(m.code) })),
      assemblies: lists.montagem.map((m) => ({ code: m.code, key: machineKey(m.code) })),
      planLines, fullPlan, hours: perHour, stops, setupSource: setup, standards,
    };
  });
}

const launchSchema = z.object({
  machine: z.string().trim().min(1).max(40),
  start: z.coerce.date(),
  noProgram: z.boolean().default(false),
  items: z.array(z.object({
    pn: z.string().trim().min(1).max(60),
    good: z.coerce.number().int().min(0).max(1_000_000),
    scrap: z.record(z.string().regex(/^[A-S]$/), z.coerce.number().int().min(0).max(1_000_000)).default({}),
    // a PN out of the plan and of the carga máquina: the cycle the leader typed
    cycleSeconds: z.coerce.number().positive().max(36_000).optional().nullable(),
    cavities: z.coerce.number().int().min(1).max(64).optional().nullable(),
  })).max(6).default([]),
  stops: z.record(z.string().regex(/^([2-9]|1[0-3])$/), z.coerce.number().int().min(0).max(60)).default({}),
  ignored: z.array(z.string().max(80)).max(20).default([]),
  /** minutes the leader adds to an order of this hour (ref → min) */
  extra: z.record(z.string().max(80), z.coerce.number().int().min(0).max(60)).default({}),
  /** OS/OA opened with the machine running that the leader says did stop the machine */
  included: z.array(z.string().max(80)).max(20).default([]),
});

export async function productionLaunchRoutes(app: FastifyInstance) {
  app.post('/api/producao/lancamento', async (req, reply) => {
    const u = requireUser(req);
    const slug = await guard(u);
    const b = parse(launchSchema, req.body);
    const { timezone: zone, shifts } = await getConfig();
    const lists = await placeLists(['maquina', 'montagem']);
    const m = lists.maquina.find((x) => machineKey(x.code) === machineKey(b.machine));
    const mont = lists.montagem.find((x) => machineKey(x.code) === machineKey(b.machine));
    const machine = m?.code ?? mont?.code;
    if (!machine) throw badRequest('Escolha uma máquina ou montagem da lista.');
    const start = DateTime.fromJSDate(b.start, { zone }).startOf('hour');
    const end = start.plus({ hours: 1 });
    const scrapList = mont ? 'montagem' : 'sopro';
    const letters = new Set((mont ? DEFECTS_MONTAGEM : DEFECTS_SOPRO).map((d) => d[0]));
    const defectName = new Map((mont ? DEFECTS_MONTAGEM : DEFECTS_SOPRO));

    // the stops belong to the machine: meal + codes outside the OEE leave the planned time; the rest are stops
    const stops: Record<string, number> = Object.fromEntries(Object.entries(b.stops).filter(([, v]) => v > 0));
    // code 10 is a mark, not minutes: the pieces missing in the hour are explained as a slow cycle
    const slow = !!stops[SLOW_CYCLE_CODE];
    if (slow) stops[SLOW_CYCLE_CODE] = 1;
    const offOee = LAUNCH_STOP_CODES.filter((c) => !c.oee).reduce((a, c) => a + (stops[c.code] ?? 0), 0);
    const inOee = LAUNCH_STOP_CODES.filter((c) => c.oee && c.code !== SLOW_CYCLE_CODE && stops[c.code]);
    const inOeeMin = inOee.reduce((a, c) => a + stops[c.code], 0);
    const extra = Object.fromEntries(Object.entries(b.extra).filter(([ref, v]) => v > 0 && !b.ignored.includes(ref)));
    const extraMin = Object.values(extra).reduce((a, v) => a + v, 0);
    if (!b.noProgram && offOee + inOeeMin + extraMin > 60) throw badRequest('As paradas somam mais de 60 minutos: confira.');
    if (!b.noProgram && !b.items.length) throw badRequest('Informe as peças de pelo menos um PN.');
    const stopReason = inOee.map((c) => `${String(c.code).padStart(2, '0')} ${c.name}${inOee.length > 1 ? ` (${stops[c.code]} min)` : ''}`).join(' · ').slice(0, 200) || null;

    const existing = await q<{ id: string; pn: string; leader_id: string }>(
      `SELECT id, pn, leader_id FROM production_entries WHERE upper(replace(machine, ' ', '')) = $1 AND period_start = $2 AND period_end = $3`,
      [machineKey(machine), start.toJSDate(), end.toJSDate()]);
    const manager = canEditStandards(u, slug);
    if (existing.some((e) => e.leader_id !== u.id) && !manager && u.role !== 'lider') throw badRequest('Só o líder ou o gestor corrigem esta hora.');

    // a machine's PN must be in its carga máquina or in its plan (João, 07/12/2026: no more divergent PNs)
    if (m && !b.noProgram) {
      const carga = (await q<{ pn: string }>(`SELECT pn FROM production_standards WHERE upper(replace(machine, ' ', '')) = $1`, [machineKey(machine)])).map((r) => r.pn);
      const plan = (await q<{ pn: string; machine: string }>(
        `SELECT i.pn, i.machine FROM production_plan_items i JOIN production_plans p ON p.id = i.plan_id
          WHERE p.plan_date BETWEEN $1::date - 3 AND $1::date + 1`, [start.toISODate()]))
        .filter((r) => planMachineKey(r.machine) === planMachineKey(machine)).map((r) => r.pn);
      for (const it of b.items) {
        if (!cargaMatch(it.pn, [...carga, ...plan])) {
          const near = nearestPns(it.pn, carga, 3);
          throw badRequest(`O PN ${it.pn} não está na carga máquina da ${machine}.${near.length ? ` Você quis dizer ${near.join(' ou ')}?` : ''} Se o PN estiver certo, o PCP libera em PCP e Setup → Carga máquina.`, { pn: 'fora da carga máquina' });
        }
      }
    }
    const items = b.noProgram
      ? [{ pn: b.items[0]?.pn ?? existing[0]?.pn ?? 'SEM PROGRAMAÇÃO', good: 0, scrap: {}, cycleSeconds: null, cavities: null }]
      : b.items;
    const ids: string[] = [];
    const keep = new Set(items.map((i) => (normalizePn(i.pn) ?? i.pn).toUpperCase()));
    const stale = existing.filter((e) => !keep.has(e.pn.toUpperCase()));
    await tx(async (db) => {
      // a correction that changed the PNs of the hour replaces the old lines (kept in the audit below)
      if (stale.length) await q(`DELETE FROM production_entries WHERE id = ANY($1::uuid[])`, [stale.map((e) => e.id)], db);
      for (const it of items) {
        const pn = normalizePn(it.pn) ?? it.pn.toUpperCase();
        const scrap = Object.fromEntries(Object.entries(it.scrap).filter(([L, n]) => n > 0 && letters.has(L)));
        const scrapTotal = Object.values(scrap).reduce((a, n) => a + n, 0);
        const ex = existing.find((e) => e.pn.toUpperCase() === pn.toUpperCase());
        await checkPeriod(machine, pn, start.toJSDate(), end.toJSDate(), ex?.id ?? null);
        let std = m ? await findStandard(machine, pn) : null;
        // another machine's carga never beats the cycle of this line's plan (the meta the leader saw)
        if ((!std || !std.sameMachine) && it.cycleSeconds) std = { cycleSeconds: it.cycleSeconds, cavities: it.cavities ?? 1, sameMachine: true, machine };
        if (!std || !std.sameMachine) {
          const rp = await roundPlan(end, zone, shifts);
          const pr = rp.rows.find((r) => machineKey(r.machine) === machineKey(machine) && r.pn === pn && r.cycleSeconds);
          if (pr) std = { cycleSeconds: pr.cycleSeconds!, cavities: pr.cavities ?? 1, sameMachine: true, machine };
        }
        const reasonText = scrapTotal ? `Refugo: ${Object.entries(scrap).map(([L, n]) => `${L} ${defectName.get(L)} ${n}`).join(', ')}`.slice(0, 500)
          : slow && !b.noProgram ? SLOW_CYCLE_REASON : null;
        const gapKind = scrapTotal ? 'refugo' : slow && !b.noProgram ? 'ritmo' : null;
        const vals = [
          machine, pn, shiftOf(start.toJSDate(), shifts, zone), start.toJSDate(), end.toJSDate(), b.noProgram ? 0 : it.good,
          std?.cycleSeconds ?? null, std?.cavities ?? null, std && !std.sameMachine ? std.machine : null, u.id,
          b.noProgram ? 0 : offOee, b.noProgram ? 60 : inOeeMin || null, b.noProgram ? NO_PROGRAM_REASON : stopReason,
          gapKind, scrapTotal || null, reasonText,
          JSON.stringify(scrap), scrapList, JSON.stringify(b.noProgram ? {} : stops), b.ignored, b.noProgram,
          b.noProgram || !extraMin ? null : JSON.stringify(extra), b.noProgram ? [] : b.included,
        ];
        if (ex) {
          await q(`UPDATE production_entries SET shift = $3, quantity = $6, cycle_seconds = $7, cavities = $8, standard_machine = $9,
                     updated_at = now(), updated_by = $10::uuid, break_minutes = $11, break_start = NULL, break_end = NULL,
                     other_stop_minutes = $12, other_stop_reason = $13, gap_kind = $14, scrap_pieces = $15,
                     gap_reason = $16, gap_reason_by = CASE WHEN $16::text IS NULL THEN NULL ELSE $10::uuid END, gap_reason_at = CASE WHEN $16::text IS NULL THEN NULL ELSE now() END,
                     scrap_codes = $17, scrap_list = $18, stop_codes = $19, ignored_stops = $20, no_program = $21, origin = 'lancamento',
                     stop_extra = $22, included_stops = $23
                    WHERE id = $24 AND upper(replace(machine, ' ', '')) = upper(replace($1, ' ', '')) AND upper(pn) = upper($2) AND period_start = $4 AND period_end = $5`,
            [...vals, ex.id], db);
          ids.push(ex.id);
        } else {
          const row = await one<{ id: string }>(
            `INSERT INTO production_entries (machine, pn, shift, period_start, period_end, quantity, cycle_seconds, cavities, standard_machine, leader_id,
               break_minutes, other_stop_minutes, other_stop_reason, gap_kind, scrap_pieces, gap_reason, gap_reason_by, gap_reason_at,
               scrap_codes, scrap_list, stop_codes, ignored_stops, no_program, origin, stop_extra, included_stops)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, CASE WHEN $16::text IS NULL THEN NULL ELSE $10::uuid END, CASE WHEN $16::text IS NULL THEN NULL ELSE now() END,
               $17,$18,$19,$20,$21,'lancamento',$22,$23) RETURNING id`, vals, db);
          ids.push(row!.id);
        }
      }
    });
    await audit(pool, { actorId: u.id, action: existing.length ? 'producao.lancamento_corrigido' : 'producao.lancamento', entityType: 'production_entry',
      data: { maquina: machine, inicio: start.toISO(), substituidos: stale.map((e) => e.pn), semProgramacao: b.noProgram, pns: items.map((i) => ({ pn: i.pn, boas: i.good, refugo: i.scrap })), paradas: stops, complementos: extra } });
    const sh = shiftOfHour(start, shifts, zone);
    if (sh && !b.noProgram) await warnClosedDeliveries(sh.date, items.map((i) => normalizePn(i.pn) ?? i.pn)).catch((e) => req.log.error(e, 'aviso de entrega'));
    const rows = await q<any>(`${ENTRY_SQL} WHERE e.id = ANY($1::uuid[]) ORDER BY e.pn`, [ids]);
    const { entries } = await evaluateEntries(rows, u.id, manager);
    reply.code(existing.length ? 200 : 201);
    return { saved: ids.length, corrected: existing.length > 0, entries };
  });
}
