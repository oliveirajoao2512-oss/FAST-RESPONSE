import type { FastifyInstance } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { normalizePn } from '../../../shared/maintenance.js';
import {
  canProgram, pcpGranted, DEFAULT_STARTS, defaultHours, mountedAfter, piecesPerHour, priorityFromNote, setupNeeds, shiftQty, START_TIME_RE, type DayStarts, type ProgramLine, type SetupNeed,
} from '../../../shared/pcp.js';
import { machineKey, splitLineOf } from '../../../shared/production.js';
import type { Shift } from '../../../shared/shifts.js';
import { audit } from '../audit.js';
import { requireUser } from '../auth.js';
import type { SessionUser } from '../context.js';
import { one, pool, q, tx, type Db } from '../db.js';
import { badRequest, forbidden } from '../errors.js';
import { parseDailyPlan, planDateFromName, planMachineKey } from '../services/productionPlanImport.js';
import { readXlsx, XlsxError } from '../services/xlsx.js';
import { getConfig } from '../settings.js';
import { parse } from '../validation.js';
import { readUpload, validMachine } from './production.js';
import { placeLists } from './workOrders.js';

/**
 * Planejamento diário (João, 30/11/2026): the PCP writes the day's program in the system. It starts from the day before
 * (or from the spreadsheet), the quantities follow the standard cycle, and publishing it (1) makes it the plan the
 * hour round and the panels read and (2) creates the setups its changes of PN need, in Setup.
 */

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const triple = z.array(z.coerce.number().min(0).max(100000)).length(3);
const itemSchema = z.object({
  machine: z.string().trim().min(1).max(40),
  pn: z.string().trim().min(1).max(60),
  op: z.string().trim().max(40).nullish(),
  shifts: z.array(z.number().int().min(1).max(3)).max(3),
  hours: z.array(z.coerce.number().min(0).max(12)).length(3),
  operators: z.array(z.coerce.number().min(0).max(50)).length(3),
  plannedQty: triple,
  qtyManual: z.boolean().default(false),
  cycleSeconds: z.coerce.number().positive().max(3600).nullish(),
  cavities: z.coerce.number().int().min(1).max(64).default(1),
  priority: z.number().int().min(0).max(2).default(0),
  /** priority sequence of the PCP (1 = most urgent), the number of the T1/T2/T3 columns of the spreadsheet */
  seq: z.coerce.number().int().min(1).max(99).nullish(),
  dueAt: z.string().datetime({ offset: true }).nullish(),
  /** "começa às": the line takes the machine at this time (HH:MM) instead of at the start of its first shift */
  startTime: z.string().regex(START_TIME_RE, 'Horário no formato HH:MM').nullish().or(z.literal('').transform(() => null)),
  note: z.string().trim().max(300).nullish(),
});
export type ProgramItem = z.infer<typeof itemSchema>;
const bodySchema = z.object({ items: z.array(itemSchema).max(400) });

async function areaSlug(u: SessionUser) {
  return u.areaId == null ? null : (await one<{ slug: string }>('SELECT slug FROM areas WHERE id = $1', [u.areaId]))?.slug ?? null;
}
export async function pcpGuard(u: SessionUser) {
  if (!canProgram(u, await areaSlug(u), (await getConfig()).pcp.released, pcpGranted(u, (await getConfig()).pcp.users))) throw forbidden('O planejamento diário é do PCP (por enquanto só o administrador).');
}

/** the plant's machines (code → code) and the alias of each spreadsheet name ("MC-02" → "2") */
async function machineCodes() {
  const { maquina } = await placeLists(['maquina']);
  return { list: maquina.map((m) => m.code), byPlanKey: new Map(maquina.map((m) => [planMachineKey(m.code), m.code])) };
}

/**
 * Montagens (João, 04/12/2026: "o que estiver planejado deve ter lançamento"): a plan line that is not a machine is an
 * assembly line. "ROBO 01" finds "ROBO 1"; a "MONT" line finds its montagem by the PN (100.01.0539.01 → "0539.01",
 * 10001049201B → "492 / 493.01", or the PN itself). A line with no montagem yet gets one in Cadastros, named by its PN
 * ("MONT") or by the plan's name (DIESEL, WIP/HONDA…), so the leader can launch it; Cadastros can rename or turn it off.
 */
const asmKey = (s: string) => planMachineKey(s).replace(/([A-Z])0+(?=\d)/g, '$1');
export function assemblyOf(machine: string, pn: string, list: string[]): { code: string; created: boolean } {
  const mont = /^MONT/.test(machineKey(machine));
  const split = splitLineOf(machine);
  if (split) {
    const code = `${split} ${pn.trim().toUpperCase()}`;
    const hit = list.find((c) => machineKey(c) === machineKey(code));
    return hit ? { code: hit, created: false } : { code, created: true };
  }
  if (!mont) {
    const hit = list.find((c) => asmKey(c) === asmKey(machine));
    return hit ? { code: hit, created: false } : { code: machine.trim().replace(/\s+/g, ' ').toUpperCase(), created: true };
  }
  const p = machineKey(pn);
  const exact = list.find((c) => machineKey(c) === p);
  if (exact) return { code: exact, created: false };
  const m = /^\d{5}(\d{4})(\d{2})/.exec(p);
  if (m) {
    const f = m[1].replace(/^0+/, ''), suf = `.${m[2]}`;
    const hit = list.find((c) => {
      const cc = c.replace(/\s/g, '');
      return cc.endsWith(suf) && cc.slice(0, -suf.length).split('/').some((x) => x.replace(/^0+/, '') === f);
    });
    if (hit) return { code: hit, created: false };
    // a montagem registered without the suffix ("0516" for 10001051601B)
    const bare = list.find((c) => !c.includes('.') && c.replace(/\s/g, '').split('/').some((x) => x.replace(/^0+/, '') === f));
    if (bare) return { code: bare, created: false };
  }
  return { code: p, created: true };
}

async function standardsMap(db?: Db) {
  const rows = await q<{ machine: string; pn: string; cycle: number; cavities: number }>(
    `SELECT machine, pn, cycle_seconds::float AS cycle, cavities FROM production_standards`, [], db);
  const byMachinePn = new Map(rows.map((r) => [`${machineKey(r.machine)}|${r.pn.toUpperCase()}`, r]));
  const byPn = new Map<string, typeof rows[number]>();
  for (const r of rows) if (!byPn.has(r.pn.toUpperCase())) byPn.set(r.pn.toUpperCase(), r);
  return { rows, find: (machine: string, pn: string) => byMachinePn.get(`${machineKey(machine)}|${pn.toUpperCase()}`) ?? byPn.get(pn.toUpperCase()) ?? null };
}

const ITEM_SQL = `SELECT machine, pn, op, shifts, hours::float8[] AS hours, operators::float8[] AS operators, planned_qty::float8[] AS "plannedQty",
  qty_manual AS "qtyManual", cycle_seconds::float AS "cycleSeconds", cavities, priority, seq, due_at AS "dueAt", start_time AS "startTime", note
  FROM pcp_program_items WHERE program_id = $1 ORDER BY position`;

/** the program of the latest date before `date`, else the last uploaded spreadsheet plan, turned into program lines */
async function previousProgram(date: string): Promise<{ date: string; source: 'programa' | 'planilha'; items: ProgramItem[] } | null> {
  const prog = await one<{ id: number; date: string }>(
    `SELECT id, to_char(plan_date, 'YYYY-MM-DD') AS date FROM pcp_programs WHERE plan_date < $1 ORDER BY plan_date DESC LIMIT 1`, [date]);
  const plan = await one<{ id: number; date: string }>(
    `SELECT id, to_char(plan_date, 'YYYY-MM-DD') AS date FROM production_plans WHERE plan_date < $1 ORDER BY plan_date DESC, uploaded_at DESC LIMIT 1`, [date]);
  if (prog && (!plan || prog.date >= plan.date)) {
    return { date: prog.date, source: 'programa', items: (await q<any>(ITEM_SQL, [prog.id])).map(fixItem) };
  }
  if (!plan) return null;
  const rows = await q<any>(`SELECT machine, pn, op, shifts, cycle_seconds::float AS cycle, cavities, planned_qty::float8[] AS qty, note, priority, seq, start_time FROM production_plan_items WHERE plan_id = $1 ORDER BY id`, [plan.id]);
  return {
    date: plan.date, source: 'planilha', items: rows.map((r) => ({
      machine: r.machine, pn: r.pn, op: r.op, shifts: r.shifts, hours: [7, 7, 7], operators: [1, 1, 1],
      plannedQty: r.qty ?? [0, 0, 0], qtyManual: false, cycleSeconds: r.cycle, cavities: r.cavities ?? 1,
      priority: priorityFromNote(r.note) || (r.priority ? 1 : 0), seq: r.seq ?? null, dueAt: null, startTime: r.start_time ?? null, note: r.note,
    })),
  };
}

const fixItem = (r: any): ProgramItem => ({ ...r, dueAt: r.dueAt ? new Date(r.dueAt).toISOString() : null });

/** the program's lines carried to another date: same machines and PNs, hours of that weekday, quantities recalculated */
function carry(items: ProgramItem[], date: string, zone: string): ProgramItem[] {
  const hours = defaultHours(DateTime.fromISO(date, { zone }).weekday);
  return items.map((it) => {
    const shifts = it.shifts.filter((t) => hours[t - 1] > 0);
    const h = [0, 1, 2].map((i) => (shifts.includes(i + 1) ? hours[i] : 0));
    return {
      ...it, shifts, hours: h, dueAt: null,
      plannedQty: it.qtyManual ? it.plannedQty.map((v, i) => (shifts.includes(i + 1) ? Math.floor(v) : 0)) : h.map((x, i) => (shifts.includes(i + 1) ? shiftQty(it.cycleSeconds, it.cavities, x) : 0)),
    };
  });
}

/** when each shift of a date starts (Saturday has its own times) */
export function shiftStart(date: string, t: number, shifts: Shift[], zone: string) {
  const d = DateTime.fromISO(date, { zone });
  const sh = shifts[t - 1];
  if (!sh) return null;
  const st = d.weekday === 6 && sh.saturday ? sh.saturday.start : sh.start;
  const [h, m] = st.split(':').map(Number);
  return d.set({ hour: h, minute: m });
}

/** the starts of the three shifts of a date, in minutes from its midnight */
export function dayStarts(date: string, shifts: Shift[], zone: string): DayStarts {
  const mid = DateTime.fromISO(date, { zone }).startOf('day');
  return [1, 2, 3].map((t, i) => {
    const st = shiftStart(date, t, shifts, zone);
    return st ? Math.round(st.diff(mid, 'minutes').minutes) : DEFAULT_STARTS[i];
  }) as DayStarts;
}
/** the moment `at` minutes after the midnight of a date (the 3rd shift runs past 1440) */
export function atOfDay(date: string, at: number, zone: string) {
  return DateTime.fromISO(date, { zone }).startOf('day').plus({ minutes: at });
}

/** average of the machine's last finished tool changes (minutes), else of the plant, else 2h30 */
export async function estimateSetupMin(machine: string, db?: Db) {
  const avg = async (where: string, args: unknown[]) => (await one<{ m: number | null }>(
    `SELECT avg(EXTRACT(EPOCH FROM finished_at - started_at) / 60)::float AS m FROM (
       SELECT finished_at, started_at FROM setups WHERE status IN ('finalizado', 'aguardando_producao') AND finished_at IS NOT NULL
         AND finished_at > started_at AND finished_at - started_at < interval '12 hours' ${where}
       ORDER BY started_at DESC LIMIT 10) x`, args, db))?.m ?? null;
  const m = (await avg(`AND upper(replace(machine, ' ', '')) = $1`, [machineKey(machine)])) ?? (await avg('', []));
  return Math.round(m ?? 150);
}

export async function pcpRoutes(app: FastifyInstance) {
  /** the program of a date (or nothing yet), what the day before had mounted, and the catalogs the editor needs */
  app.get('/api/pcp/programa', async (req) => {
    const u = requireUser(req);
    await pcpGuard(u);
    const { timezone: zone, shifts } = await getConfig();
    const { date: d } = parse(z.object({ date: day.optional() }), req.query);
    const date = d ?? DateTime.now().setZone(zone).toISODate()!;
    const prog = await one<any>(
      `SELECT p.id, p.updated_at AS "updatedAt", p.published_at AS "publishedAt", p.changed_since_publish AS "changed",
              u.name AS "updatedBy", pu.name AS "publishedBy"
         FROM pcp_programs p JOIN users u ON u.id = p.updated_by LEFT JOIN users pu ON pu.id = p.published_by WHERE p.plan_date = $1`, [date]);
    const items = prog ? (await q<any>(ITEM_SQL, [prog.id])).map(fixItem) : [];
    const prev = await previousProgram(date);
    const { list } = await machineCodes();
    const std = await standardsMap();
    const uploaded = await one<{ at: Date; who: string; file: string | null }>(
      `SELECT p.uploaded_at AS at, u.name AS who, p.file_name AS file FROM production_plans p JOIN users u ON u.id = p.uploaded_by
        WHERE p.plan_date = $1 ORDER BY p.uploaded_at DESC LIMIT 1`, [date]);
    return {
      date, weekday: DateTime.fromISO(date, { zone }).weekday, starts: dayStarts(date, shifts, zone), defaultHours: defaultHours(DateTime.fromISO(date, { zone }).weekday),
      program: prog ? { ...prog, id: undefined } : null, items,
      previous: prev ? { date: prev.date, source: prev.source, mounted: Object.fromEntries(mountedAfter(prev.items)) } : null,
      uploadedPlan: uploaded,
      machines: list,
      standards: std.rows.map((r) => ({ machine: r.machine, pn: r.pn, cycleSeconds: r.cycle, cavities: r.cavities })),
    };
  });

  /** lines to start from: the day before carried to this date, or an uploaded spreadsheet (nothing is saved) */
  app.get('/api/pcp/programa/base', async (req) => {
    const u = requireUser(req);
    await pcpGuard(u);
    const { timezone: zone } = await getConfig();
    const { date } = parse(z.object({ date: day }), req.query);
    const prev = await previousProgram(date);
    if (!prev) return { items: [], from: null };
    return { items: carry(prev.items, date, zone), from: { date: prev.date, source: prev.source } };
  });

  app.post('/api/pcp/programa/planilha', async (req) => {
    const u = requireUser(req);
    await pcpGuard(u);
    const { buf, name } = await readUpload(req);
    let wb;
    try { wb = readXlsx(buf); } catch (e) {
      if (e instanceof XlsxError) throw badRequest(e.message);
      throw e;
    }
    const plan = parseDailyPlan(wb);
    if (!plan.items.length) throw badRequest('Não encontrei a aba PLANEJAMENTO com máquinas, turnos (T1, T2, T3) e part numbers.');
    const { byPlanKey } = await machineCodes();
    const std = await standardsMap();
    const { timezone: zone } = await getConfig();
    const date = planDateFromName(name);
    const hours = defaultHours(date ? DateTime.fromISO(date, { zone }).weekday : 1);
    const items: ProgramItem[] = plan.items.map((i) => {
      const code = byPlanKey.get(planMachineKey(i.machine)) ?? i.machine;
      const s = std.find(code, i.pn);
      const cycle = i.cycleSeconds ?? s?.cycle ?? null;
      const cav = i.cycleSeconds ? i.cavities : s?.cavities ?? i.cavities;
      const h = [0, 1, 2].map((k) => (i.shifts.includes(k + 1) ? (i.hours?.[k] ?? hours[k]) : 0));
      const auto = h.map((x, k) => (i.shifts.includes(k + 1) ? shiftQty(cycle, cav, x) : 0));
      const qty = i.qty ? i.qty.map((v, k) => (i.shifts.includes(k + 1) ? v ?? auto[k] : 0)) : auto;
      return {
        machine: code, pn: i.pn, op: i.op, shifts: i.shifts, hours: h, operators: i.operators ?? [1, 1, 1],
        plannedQty: qty, qtyManual: qty.some((v, k) => Math.abs(v - auto[k]) > 1), cycleSeconds: cycle, cavities: cav,
        priority: priorityFromNote(i.note), seq: i.seq ?? null, dueAt: null, note: i.note,
      };
    });
    return { date, fileName: name, items };
  });

  app.put('/api/pcp/programa', async (req) => {
    const u = requireUser(req);
    await pcpGuard(u);
    const { date } = parse(z.object({ date: day }), req.query);
    const { items } = parse(bodySchema, req.body);
    await tx((db) => saveProgram(db, date, clean(items), u.id));
    return { ok: true };
  });

  /**
   * Carga máquina: which machines each PN may run on are the machine × PN standards (production_standards). The PCP
   * frees a PN on another machine here, with the cycle typed on the line or the one the PN has on its usual machine.
   */
  app.post('/api/pcp/carga-maquina', async (req) => {
    const u = requireUser(req);
    await pcpGuard(u);
    const b = parse(z.object({
      machine: z.string().trim().min(1).max(40), pn: z.string().trim().min(1).max(60),
      cycleSeconds: z.coerce.number().positive().max(3600).nullish(), cavities: z.coerce.number().int().min(1).max(64).nullish(),
    }), req.body);
    const machine = await validMachine(b.machine);
    const pn = normalizePn(b.pn) || b.pn.toUpperCase();
    const other = await one<{ cycle: number; cavities: number }>(
      `SELECT cycle_seconds::float AS cycle, cavities FROM production_standards WHERE upper(pn) = upper($1) ORDER BY updated_at DESC LIMIT 1`, [pn]);
    const cycle = b.cycleSeconds ?? other?.cycle;
    if (!cycle) throw badRequest('Esse PN ainda não tem ciclo padrão: digite o ciclo na linha antes de liberar.');
    const cav = b.cavities ?? other?.cavities ?? 1;
    const r = await q(`INSERT INTO production_standards (machine, pn, cycle_seconds, cavities, source, updated_by) VALUES ($1,$2,$3,$4,'manual',$5)
      ON CONFLICT (upper(machine), upper(pn)) DO NOTHING RETURNING machine`, [machine, pn, cycle, cav, u.id]);
    await audit(pool, { actorId: u.id, action: 'pcp.carga_maquina', entityType: 'production_standard', entityId: `${machine}|${pn}`, data: { cycleSeconds: cycle, cavities: cav } });
    return { ok: true, added: r.length > 0, machine, pn, cycleSeconds: cycle, cavities: cav };
  });

  /** saves and publishes: the plan of the day for the hour round and panels, and the setups its changes need */
  app.post('/api/pcp/programa/publicar', async (req) => {
    const u = requireUser(req);
    await pcpGuard(u);
    const { date } = parse(z.object({ date: day }), req.query);
    const { items } = parse(bodySchema, req.body);
    const lines = clean(items);
    if (!lines.some((l) => l.shifts.length)) throw badRequest('O programa não tem nenhuma máquina rodando. Marque ao menos um turno.');
    const { timezone: zone, shifts } = await getConfig();
    const { list, byPlanKey } = await machineCodes();
    const machines = new Set(list.map(machineKey));
    const prev = await previousProgram(date);
    const starts = dayStarts(date, shifts, zone);
    const needs = setupNeeds(lines, prev ? mountedAfter(prev.items, dayStarts(prev.date, shifts, zone)) : new Map(), machines, starts);
    const result = await tx(async (db) => {
      const programId = await saveProgram(db, date, lines, u.id);
      const plan = await one<{ id: number }>(`INSERT INTO production_plans (plan_date, file_name, uploaded_by) VALUES ($1, $2, $3) RETURNING id`,
        [date, 'Planejamento diário (Fast Response)', u.id], db);
      let inPlan = 0;
      const asm = (await q<{ code: string }>(`SELECT code FROM assets WHERE active AND type = 'montagem'`, [], db)).map((r) => r.code);
      const createdAsm: string[] = [];
      for (const l of lines) {
        let code = byPlanKey.get(planMachineKey(l.machine));
        if (!code) {
          if (!l.shifts.length) continue;
          const a = assemblyOf(l.machine, l.pn, asm);
          if (a.created && !asm.includes(a.code)) {
            await q(`INSERT INTO assets (type, code, sort) VALUES ('montagem', $1, 2000)
                     ON CONFLICT (type, lower(code)) DO UPDATE SET active = true`, [a.code], db);
            asm.push(a.code); createdAsm.push(a.code);
          }
          code = a.code;
        }
        inPlan++;
        await q(`INSERT INTO production_plan_items (plan_id, machine, pn, shifts, cycle_seconds, cavities, op, planned_qty, note, priority, seq, start_time, due_at, operators)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [plan!.id, code, l.pn, l.shifts, l.cycleSeconds ?? null, l.cavities, l.op ?? null, l.plannedQty, l.note ?? null, l.priority > 0, l.seq ?? null, l.startTime ?? null, l.dueAt ?? null, l.operators ?? null], db);
      }
      await q(`UPDATE pcp_programs SET published_at = now(), published_by = $2, plan_id = $3, changed_since_publish = false WHERE id = $1`, [programId, u.id, plan!.id], db);

      // setups: keep what is already running or done, refresh the ones still only programmed
      // the same machine and PN may need two setups in a day (e.g. 11h and 21h): matched in order of time
      const existing = await q<{ id: string; machine: string; pn: string; status: string }>(
        `SELECT id, machine, pn, status FROM setups WHERE program_id = $1 AND status <> 'cancelado' ORDER BY planned_at NULLS LAST, created_at`, [programId], db);
      const k0 = (m: string, pn: string) => `${machineKey(m)}|${pn.toUpperCase()}`;
      const count = new Map<string, number>();
      const occ = (m: string, pn: string) => { const b = k0(m, pn); const n = (count.get(b) ?? 0) + 1; count.set(b, n); return `${b}|${n}`; };
      const wanted = new Map([...needs].sort((a, b) => a.at - b.at).map((n) => [occ(n.machine, n.pn), n]));
      count.clear();
      const plannedAt = (n: SetupNeed) => atOfDay(date, n.at, zone).toJSDate();
      // the setup carries the most urgent sequence among the lines of its machine and PN(s)
      const seqOf = (machine: string, pn: string) => {
        const pns = pn.split(' / ').map((x) => x.toUpperCase());
        const s = lines.filter((l) => machineKey(l.machine) === machineKey(machine) && pns.includes(l.pn.toUpperCase()) && l.seq).map((l) => l.seq!);
        return s.length ? Math.min(...s) : null;
      };
      let created = 0, cancelled = 0, kept = 0;
      for (const s of existing) {
        const key = occ(s.machine, s.pn);
        const n = wanted.get(key);
        if (n) {
          wanted.delete(key);
          kept++;
          if (s.status === 'programado') {
            await q(`UPDATE setups SET from_pn = $2, planned_shift = $3, planned_at = $4, seq = $5, updated_at = now() WHERE id = $1`,
              [s.id, n.fromPn, n.shift, plannedAt(n), seqOf(n.machine, n.pn)], db);
          }
        } else if (s.status === 'programado') {
          await q(`UPDATE setups SET status = 'cancelado', note = 'Saiu do planejamento', updated_at = now() WHERE id = $1`, [s.id], db);
          cancelled++;
        }
      }
      for (const n of wanted.values()) {
        const code = byPlanKey.get(planMachineKey(n.machine)) ?? n.machine;
        await q(`INSERT INTO setups (machine, pn, from_pn, status, source, plan_date, planned_shift, planned_at, estimated_min, program_id, created_by, seq)
                 VALUES ($1,$2,$3,'programado','pcp',$4,$5,$6,$7,$8,$9,$10)`,
          [code, n.pn, n.fromPn, date, n.shift, plannedAt(n), await estimateSetupMin(code, db), programId, u.id, seqOf(n.machine, n.pn)], db);
        created++;
      }
      await audit(db, { actorId: u.id, action: 'pcp.publicar', entityType: 'pcp_program', entityId: programId, data: { date, linhas: lines.length, setups: needs.length } });
      return { inPlan, newAssemblies: createdAsm, setups: { created, kept, cancelled, total: needs.length } };
    });
    return { date, lines: lines.length, ...result };
  });
}

/** blank lines out, PN normalized, hours and quantities zero on the shifts that do not run */
function clean(items: ProgramItem[]): ProgramItem[] {
  return items.map((it) => {
    const shifts = [...new Set(it.shifts)].sort();
    const on = (i: number) => shifts.includes(i + 1);
    return {
      ...it, pn: normalizePn(it.pn) || it.pn.trim(), shifts,
      hours: it.hours.map((h, i) => (on(i) ? h : 0)), plannedQty: it.plannedQty.map((v, i) => (on(i) ? Math.round(v * 10) / 10 : 0)),
      note: it.note?.trim() || null, op: it.op?.trim() || null,
    };
  });
}

async function saveProgram(db: Db, date: string, items: ProgramItem[], userId: string) {
  const p = await one<{ id: number }>(
    `INSERT INTO pcp_programs (plan_date, updated_by) VALUES ($1, $2)
       ON CONFLICT (plan_date) DO UPDATE SET updated_by = $2, updated_at = now(), changed_since_publish = true RETURNING id`, [date, userId], db);
  await q(`DELETE FROM pcp_program_items WHERE program_id = $1`, [p!.id], db);
  let pos = 0;
  for (const it of items) {
    await q(`INSERT INTO pcp_program_items (program_id, position, machine, pn, op, shifts, hours, operators, planned_qty, qty_manual, cycle_seconds, cavities, priority, due_at, note, seq, start_time)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [p!.id, pos++, it.machine, it.pn, it.op ?? null, it.shifts, it.hours, it.operators, it.plannedQty, it.qtyManual, it.cycleSeconds ?? null, it.cavities,
        it.priority, it.dueAt ?? null, it.note ?? null, it.seq ?? null, it.startTime ?? null], db);
  }
  return p!.id;
}

export { piecesPerHour };
