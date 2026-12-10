import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { normalizePn } from '../../../shared/maintenance.js';
import {
  addOee, COMPLEMENT_SUFFIX, placeComplement, twinHead, parentLineKey, LAUNCH_STOP_CODES, SLOW_CYCLE_CODE, SLOW_CYCLE_REASON, canEditStandards, canReportProduction, canViewProduction, checkProduction, emptyOee, LOSS_LABEL, machineKey, oeeOf, oeeParts, PRODUCTION_MAX_HOURS,
  NO_PROGRAM_REASON, OTHER_STOP_REASONS, SCRAP_REASONS, STOP_SOURCE_LABEL, UNJUSTIFIED_MESSAGE, type GapKind, type LossKey, type OeeParts, type OeeSum, type StopInput,
} from '../../../shared/production.js';
import { shiftOf } from '../../../shared/shifts.js';
import { OEE_GROUP_LABEL, oeeGroupOf, type OeeGroup } from '../../../shared/oeeGroups.js';
import { pcpGranted } from '../../../shared/pcp.js';
import { audit } from '../audit.js';
import { requireUser } from '../auth.js';
import type { SessionUser } from '../context.js';
import { one, pool, q, tx, type Db } from '../db.js';
import { publish } from '../realtime.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { coproductMap, markCoproducts, parseCoproducts } from '../services/coproducts.js';
import { parsePlanCycles, planMachineKey } from '../services/productionPlanImport.js';
import { setupInterval, setupSnapshot } from '../services/setups.js';
import { readXlsx, XlsxError } from '../services/xlsx.js';
import { getConfig } from '../settings.js';
import { parse } from '../validation.js';
import { placeLists } from './workOrders.js';
import { missingHours } from '../services/missingHours.js';

/**
 * Conferência de produção, stage 1 (João, 27/11/2026). The leader reports pieces per machine and period; the
 * conferência compares them with the standard cycle and with the stops that already exist in the system
 * (OS and OA with the machine stopped, setups from the Controle de Setup). Nothing is copied from those modules:
 * stops are read at the moment the conferência is shown, so an order registered later still counts.
 */

const areaSlugOf = async (u: SessionUser) =>
  u.areaId == null ? null : (await one<{ slug: string }>('SELECT slug FROM areas WHERE id = $1', [u.areaId]))?.slug ?? null;
export async function guard(u: SessionUser) {
  const slug = await areaSlugOf(u);
  if (!canReportProduction(u, slug, (await getConfig()).pcp.launchers.includes(u.id))) throw forbidden('O apontamento de produção é dos líderes e gestores de Produção, do plant manager e do administrador.');
  return slug;
}
/** read-only routes: also the people released in Configurações (pcp.users) */
export async function viewGuard(u: SessionUser) {
  const slug = await areaSlugOf(u);
  const cfg = await getConfig();
  if (!canViewProduction(u, slug, pcpGranted(u, cfg.pcp.users) || (cfg.pcp.indicators ?? []).includes(u.id), cfg.pcp.launchers.includes(u.id))) throw forbidden('A Produção é dos líderes e gestores de Produção, do plant manager e do administrador.');
  return slug;
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const entrySchema = z.object({
  machine: z.string().trim().min(1).max(40),
  pn: z.string().trim().min(1).max(60),
  start: z.coerce.date(),
  end: z.coerce.date(),
  quantity: z.coerce.number().int().min(0).max(1_000_000),
  breakMinutes: z.coerce.number().int().min(0).max(720).default(0),
  note: z.string().trim().max(500).optional().nullable(),
});
const standardSchema = z.object({
  machine: z.string().trim().min(1).max(40),
  pn: z.string().trim().min(1).max(60),
  cycleSeconds: z.coerce.number().positive().max(3600),
  cavities: z.coerce.number().int().min(1).max(64).default(1),
});

/** the standard for machine + PN; when that machine has none, the one of another machine running the same PN */
export async function findStandard(machine: string, pn: string, db?: Db) {
  // exact PN first; then the same PN without its revision letter (the setup app writes 10001050001 for 10001050001B)
  const rows = await q<{ machine: string; cycle_seconds: number; cavities: number }>(
    `SELECT machine, cycle_seconds::float AS cycle_seconds, cavities FROM production_standards
      WHERE upper(pn) = upper($1) OR regexp_replace(upper(pn), '^([0-9]{8,})[A-Z]{1,2}$', '\\1') = regexp_replace(upper($1), '^([0-9]{8,})[A-Z]{1,2}$', '\\1')
      ORDER BY (upper(pn) = upper($1)) DESC, (upper(replace(machine, ' ', '')) = $2) DESC, updated_at DESC`, [pn, machineKey(machine)], db);
  const r = rows[0];
  if (!r) return null;
  return { cycleSeconds: r.cycle_seconds, cavities: r.cavities, sameMachine: machineKey(r.machine) === machineKey(machine), machine: r.machine };
}

export async function validMachine(code: string) {
  const { maquina } = await placeLists(['maquina']);
  const m = maquina.find((p) => machineKey(p.code) === machineKey(code));
  if (!m) throw badRequest('Escolha uma máquina da lista.', { machine: 'fora do cadastro' });
  return m.code;
}

/**
 * Same machine and same PN cannot be reported twice for the same time. Different PNs at once are fine: several
 * machines blow two or three PNs together (left/right parts, family molds).
 */
export async function checkPeriod(machine: string, pn: string, start: Date, end: Date, exceptId: string | null) {
  if (end <= start) throw badRequest('O fim do período precisa ser depois do início.', { end: 'antes do início' });
  if (end.getTime() - start.getTime() > PRODUCTION_MAX_HOURS * 3600_000) throw badRequest(`Um apontamento cobre no máximo ${PRODUCTION_MAX_HOURS} horas.`, { end: 'período longo demais' });
  if (end.getTime() > Date.now() + 10 * 60_000) throw badRequest('O período não pode terminar no futuro.', { end: 'no futuro' });
  const clash = await one<{ pn: string; period_start: Date; period_end: Date }>(
    `SELECT pn, period_start, period_end FROM production_entries
      WHERE upper(replace(machine, ' ', '')) = $1 AND upper(pn) = upper($5) AND period_start < $3 AND period_end > $2 AND ($4::uuid IS NULL OR id <> $4) LIMIT 1`,
    [machineKey(machine), start, end, exceptId, pn]);
  if (clash) {
    const { timezone: zone } = await getConfig();
    const hm = (d: Date) => DateTime.fromJSDate(d).setZone(zone).toFormat('dd/MM HH:mm');
    throw conflict(`A máquina ${machine} já tem apontamento do PN ${clash.pn} de ${hm(clash.period_start)} a ${hm(clash.period_end)}. Ajuste o período.`, 'periodo_sobreposto');
  }
}

/** every registered stop on these machines that touches [from, to] */
export async function loadStops(machines: string[], from: Date, to: Date, opts: { running?: boolean } = {}) {
  const keys = [...new Set(machines.map(machineKey))];
  const byMachine = new Map<string, StopInput[]>(keys.map((k) => [k, []]));
  if (!keys.length) return { byMachine, setup: null as null | { ok: boolean; error: string | null } };
  const now = Date.now();
  // double-head machines: the orders of the other head are read too
  const withTwins = [...new Set([...keys, ...keys.map(twinHead).filter((k): k is string => !!k), ...keys.map(parentLineKey).filter((k): k is string => !!k)])];
  const orders = await q<any>(
    `SELECT w.code, w.domain, w.asset_ref, w.opened_at, w.finished_at, w.component, w.machine_stopped, left(w.description, 80) AS description
       FROM work_orders w
      WHERE (w.machine_stopped OR $4::bool) AND w.location_type IN ('maquina', 'montagem') AND upper(replace(w.asset_ref, ' ', '')) = ANY($1)
        AND w.status NOT IN ('cancelada', 'recusada', 'em_analise', 'programada')
        AND w.opened_at < $3 AND COALESCE(w.finished_at, now()) > $2`, [withTwins, from, to, !!opts.running]);
  for (const o of orders) {
    const stop: StopInput = {
      source: o.domain === 'ajuste' ? 'ajuste' : 'manutencao', ref: o.code,
      label: `${o.code} · ${o.description ?? ''}`.trim(),
      start: new Date(o.opened_at).getTime(), end: o.finished_at ? new Date(o.finished_at).getTime() : now,
      ...(o.machine_stopped ? {} : { optional: true }),
    };
    const own = machineKey(o.asset_ref);
    byMachine.get(own)?.push(stop);
    // an order on a split line (WIP/HONDA) stops each of its PN montagens
    for (const k of keys) if (parentLineKey(k) === own) byMachine.get(k)?.push(stop);
    // the other head stops too, unless the OS is on a dispositivo / trim die of this head
    const twin = twinHead(own);
    const toolOnly = o.domain !== 'ajuste' && (o.component === 'dispositivo' || o.component === 'trim_die');
    if (twin && !toolOnly) byMachine.get(twin)?.push({ ...stop, label: `${stop.label} (aberta no cabeçote ${own})` });
  }
  // a setup can start the day before and hold the machine into the period
  const snap = await setupSnapshot(from.getTime() - 36 * 3600_000, to.getTime());
  for (const s of snap?.rows ?? []) {
    const list = byMachine.get(machineKey(s.machine));
    if (!list) continue;
    const { start, end } = setupInterval(s, now);
    if (end <= from.getTime() || start >= to.getTime()) continue;
    list.push({ source: 'setup', ref: s.id, label: `Setup${s.pn ? ` PN ${s.pn}` : ''}${s.user ? ` · ${s.user}` : ''}${s.status !== 'Finalizado' ? ` · ${s.status.toLowerCase()}` : ''}`, start, end });
  }
  return { byMachine, setup: snap ? { ok: snap.ok, error: snap.error ?? null } : null };
}


export const ENTRY_SQL = `SELECT e.*, e.cycle_seconds::float AS cycle, l.name AS leader, r.name AS reason_by
  FROM production_entries e JOIN users l ON l.id = e.leader_id LEFT JOIN users r ON r.id = e.gap_reason_by`;

const codeName = (c: { code: number; name: string }) => `${String(c.code).padStart(2, '0')} ${c.name}`;
/** the informed stop of one report split by the code the leader picked (a launch keeps each code's minutes) */
export function otherStopSplit(e: { stops: { source: string; minutes: number }[]; stopCodes: Record<string, number> | null; otherStopReason: string | null; noProgram: boolean; oee: OeeParts | null }): [string, number][] {
  if (e.noProgram) return [];
  // the OEE's own minutes (trimmed when the pieces made leave less time stopped), so the codes add up to the bar
  const total = e.oee ? e.oee.stop.outro : e.stops.filter((x) => x.source === 'outro').reduce((a, x) => a + x.minutes, 0);
  if (!total) return [];
  const codes = LAUNCH_STOP_CODES.filter((c) => c.oee && !('auto' in c) && (e.stopCodes?.[c.code] ?? 0) > 0);
  const sum = codes.reduce((a, c) => a + e.stopCodes![c.code], 0);
  if (sum) return codes.map((c) => [codeName(c), (total * e.stopCodes![c.code]) / sum]);
  return [[e.otherStopReason ?? 'Sem motivo', total]];
}
/** minutes that left the planned time (meal, energy, try out, no program): they do not lower the OEE */
export function offOeeSplit(e: { start: string | Date; end: string | Date; stopCodes: Record<string, number> | null; breakMin?: number | null; noProgram: boolean }): [string, number][] {
  if (e.noProgram) return [['01 Sem programação', (+new Date(e.end) - +new Date(e.start)) / 60000]];
  const codes = LAUNCH_STOP_CODES.filter((c) => !c.oee && (e.stopCodes?.[c.code] ?? 0) > 0);
  if (codes.length) return codes.map((c) => [codeName(c), e.stopCodes![c.code]]);
  return e.breakMin ? [['Refeição / pausa', e.breakMin]] : [];
}

/**
 * The leader's complement of an order (João, 04/12/2026): its minutes fill free time of the hour, right after the order
 * closed and then before it (placeComplement), with the order's own source, so an adjustment stays an adjustment.
 */
function withComplements(r: any, stops: StopInput[]): StopInput[] {
  const extra = (r.stop_extra ?? {}) as Record<string, number>;
  const a = +new Date(r.period_start), b = +new Date(r.period_end);
  const out = [...stops];
  for (const [ref, min] of Object.entries(extra)) {
    const s = stops.find((x) => x.ref === ref);
    if (!s || !(min > 0)) continue;
    for (const [start, end] of placeComplement(out, a, b, s.end, min)) {
      out.push({ source: s.source, ref: `${ref}${COMPLEMENT_SUFFIX}`, label: `${s.label} · complemento do líder +${min} min`, start, end });
    }
  }
  return out;
}

/** each report with its meta × real and the stops that explain the difference (read now, never copied) */
export async function evaluateEntries(rows: any[], userId: string, manager: boolean) {
    // a report saved before its standard existed uses today's standard (and says so)
    const missing = rows.filter((r) => r.cycle == null);
    const late = new Map<string, Awaited<ReturnType<typeof findStandard>>>();
    for (const r of missing) late.set(r.id, await findStandard(r.machine, r.pn));

    const span = rows.length
      ? { a: new Date(Math.min(...rows.map((r) => +new Date(r.period_start)))), b: new Date(Math.max(...rows.map((r) => +new Date(r.period_end)))) }
      : null;
    const { byMachine, setup } = span ? await loadStops(rows.map((r) => r.machine), span.a, span.b, { running: true }) : { byMachine: new Map(), setup: null };

    const entries = rows.map((r) => {
      const lateStd = late.get(r.id) ?? null;
      const cycle = r.cycle ?? lateStd?.cycleSeconds ?? null;
      const cavities = r.cavities ?? lateStd?.cavities ?? null;
      const c = checkProduction({
        start: +new Date(r.period_start), end: +new Date(r.period_end), quantity: r.quantity,
        cycleSeconds: cycle, cavities, breakMin: r.break_minutes, stops: withComplements(r, (byMachine.get(machineKey(r.machine)) ?? []).filter((s: StopInput) => !(r.ignored_stops ?? []).includes(s.ref) && (!s.optional || (r.included_stops ?? []).includes(s.ref)))),
        otherStop: r.other_stop_minutes ? { minutes: r.other_stop_minutes, reason: r.other_stop_reason ?? 'Parada sem OS', ref: `informada-${r.id}` } : null,
      });
      return {
        id: r.id, machine: r.machine, pn: r.pn, shift: r.shift, start: r.period_start, end: r.period_end,
        leader: r.leader, leaderId: r.leader_id, note: r.note, createdAt: r.created_at, updatedAt: r.updated_at,
        cycleSeconds: cycle, cavities,
        standardFrom: r.cycle != null ? (r.standard_machine ? 'outra_maquina' : 'maquina') : lateStd ? 'atual' : null,
        standardMachine: r.standard_machine ?? (lateStd && !lateStd.sameMachine ? lateStd.machine : null),
        reason: r.gap_reason, reasonBy: r.reason_by, reasonAt: r.gap_reason_at,
        gapKind: (r.gap_kind ?? null) as GapKind | null, scrapPieces: r.scrap_pieces ?? null,
        breakStart: r.break_start ?? null, breakEnd: r.break_end ?? null,
        otherStopMinutes: r.other_stop_minutes ?? null, otherStopReason: r.other_stop_reason ?? null,
        stopCodes: (r.stop_codes ?? null) as Record<string, number> | null, stopExtra: (r.stop_extra ?? null) as Record<string, number> | null, scrapCodes: (r.scrap_codes ?? null) as Record<string, number> | null,
        noProgram: !!r.no_program, origin: r.origin ?? null,
        oee: oeeParts(c, { kind: r.gap_kind ?? null, scrap: r.scrap_pieces ?? null, reason: r.gap_reason }),
        message: c.status === 'divergencia' && !r.gap_reason ? UNJUSTIFIED_MESSAGE : null,
        canEdit: r.leader_id === userId || manager,
        ...c,
        stops: c.stops.map((s) => ({ ...s, sourceLabel: STOP_SOURCE_LABEL[s.source], start: new Date(s.start).toISOString(), end: new Date(s.end).toISOString() })),
      };
    });
  return { entries: markCoproducts(entries, await coproductMap()), setup };
}

/** the single .xlsx/.xlsm file of a multipart request */
export async function readUpload(req: FastifyRequest) {
  let buf: Buffer | null = null;
  let name = '';
  for await (const part of req.parts()) {
    if (part.type !== 'file') continue;
    if (!/\.(xlsx|xlsm)$/i.test(part.filename)) throw badRequest('Envie a planilha no formato Excel (.xlsx ou .xlsm).');
    buf = await part.toBuffer();
    name = part.filename;
  }
  if (!buf) throw badRequest('Selecione a planilha.');
  return { buf, name };
}

/**
 * Standard cycles from the PCP spreadsheet. A cycle typed by hand is never overwritten; one that came from the
 * Controle de Ciclo is replaced, since the spreadsheet has cavities. commit=false only says what would change.
 */
export async function applyPlanCycles(parsed: ReturnType<typeof parsePlanCycles>, userId: string, commit: boolean) {
  const { maquina } = await placeLists(['maquina']);
  const codes = new Map(maquina.map((m) => [planMachineKey(m.code), m.code]));
  const current = new Map((await q<any>(`SELECT machine, pn, cycle_seconds::float AS cycle, cavities, source FROM production_standards`))
    .map((r) => [`${machineKey(r.machine)}|${r.pn}`, r]));
  const outside = new Map<string, number>();
  const changes: { machine: string; pn: string; cycleSeconds: number; cavities: number; before: { cycleSeconds: number; cavities: number; source: string } | null }[] = [];
  let same = 0, manual = 0;
  for (const it of parsed.items) {
    const machine = codes.get(planMachineKey(it.machine));
    if (!machine) { outside.set(it.machine, (outside.get(it.machine) ?? 0) + 1); continue; }
    const cur = current.get(`${machineKey(machine)}|${it.pn}`);
    if (cur?.source === 'manual') { manual++; continue; }
    if (cur && cur.cycle === it.cycleSeconds && cur.cavities === it.cavities) { same++; continue; }
    changes.push({ machine, pn: it.pn, cycleSeconds: it.cycleSeconds, cavities: it.cavities, before: cur ? { cycleSeconds: cur.cycle, cavities: cur.cavities, source: cur.source } : null });
  }
  if (commit) {
    for (const c of changes) {
      await q(
        `INSERT INTO production_standards (machine, pn, cycle_seconds, cavities, source, updated_by) VALUES ($1,$2,$3,$4,'planilha_pcp',$5)
         ON CONFLICT (upper(machine), upper(pn)) DO UPDATE SET cycle_seconds = EXCLUDED.cycle_seconds, cavities = EXCLUDED.cavities,
           source = 'planilha_pcp', updated_by = EXCLUDED.updated_by, updated_at = now()
           WHERE production_standards.source <> 'manual'`, [c.machine, c.pn, c.cycleSeconds, c.cavities, userId]);
    }
  }
  return {
    sheets: parsed.sheets, total: parsed.items.length,
    added: changes.filter((c) => !c.before).length, updated: changes.filter((c) => c.before).length, same, manual,
    outside: [...outside.entries()].map(([machine, n]) => ({ machine, n })).sort((a, b) => b.n - a.n),
    mismatches: parsed.mismatches,
    examples: changes.filter((c) => c.before).slice(0, 10),
  };
}

export async function productionRoutes(app: FastifyInstance) {
  app.get('/api/producao/opcoes', async (req) => {
    const u = requireUser(req);
    const slug = await viewGuard(u);
    const { maquina } = await placeLists(['maquina']);
    const standards = await q<any>(
      `SELECT s.machine, s.pn, s.cycle_seconds::float AS "cycleSeconds", s.cavities, s.source, s.updated_at AS "updatedAt", p.description
         FROM production_standards s LEFT JOIN part_numbers p ON upper(p.code) = upper(s.pn) ORDER BY s.machine, s.pn`);
    const { shifts, timezone } = await getConfig();
    // where the last report of each machine ended, to suggest the next period
    const last = await q<any>(
      `SELECT DISTINCT ON (upper(machine)) machine, pn, period_end AS "periodEnd" FROM production_entries
        WHERE period_end > now() - interval '24 hours' ORDER BY upper(machine), period_end DESC`);
    return {
      machines: maquina.map((m) => m.code), standards, shifts, timezone, last,
      canEditStandards: canEditStandards(u, slug),
    };
  });

  app.post('/api/producao/apontamentos', async (req, reply) => {
    const u = requireUser(req);
    await guard(u);
    const b = parse(entrySchema, req.body);
    const machine = await validMachine(b.machine);
    const pn = normalizePn(b.pn)!;
    if (b.breakMinutes * 60_000 >= b.end.getTime() - b.start.getTime()) throw badRequest('A pausa de refeição precisa ser menor que o período.', { breakMinutes: 'maior que o período' });
    await checkPeriod(machine, pn, b.start, b.end, null);
    const std = await findStandard(machine, pn);
    const { shifts, timezone } = await getConfig();
    const row = await one<{ id: string }>(
      `INSERT INTO production_entries (machine, pn, shift, period_start, period_end, quantity, cycle_seconds, cavities, standard_machine, note, leader_id, break_minutes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [machine, pn, shiftOf(b.start, shifts, timezone), b.start, b.end, b.quantity, std?.cycleSeconds ?? null, std?.cavities ?? null,
        std && !std.sameMachine ? std.machine : null, b.note || null, u.id, b.breakMinutes]);
    await audit(pool, { actorId: u.id, action: 'producao.apontar', entityType: 'production_entry', entityId: row!.id, data: { machine, pn, quantity: b.quantity } });
    reply.code(201);
    return { id: row!.id, standard: std };
  });

  /** correction by whoever reported it, or by the leadership; the previous values stay in the audit log */
  app.patch('/api/producao/apontamentos/:id', async (req) => {
    const u = requireUser(req);
    const slug = await guard(u);
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const old = await one<any>('SELECT * FROM production_entries WHERE id = $1', [id]);
    if (!old) throw notFound();
    if (old.leader_id !== u.id && !canEditStandards(u, slug)) throw forbidden('Só quem apontou ou a gestão de Produção corrige este apontamento.');
    const b = parse(entrySchema, req.body);
    const machine = await validMachine(b.machine);
    const pn = normalizePn(b.pn)!;
    if (b.breakMinutes * 60_000 >= b.end.getTime() - b.start.getTime()) throw badRequest('A pausa de refeição precisa ser menor que o período.', { breakMinutes: 'maior que o período' });
    await checkPeriod(machine, pn, b.start, b.end, id);
    const sameStd = machineKey(machine) === machineKey(old.machine) && pn === old.pn;
    const std = sameStd ? null : await findStandard(machine, pn);
    const { shifts, timezone } = await getConfig();
    await q(
      `UPDATE production_entries SET machine = $2, pn = $3, shift = $4, period_start = $5, period_end = $6, quantity = $7, note = $8,
              cycle_seconds = CASE WHEN $9 THEN cycle_seconds ELSE $10 END, cavities = CASE WHEN $9 THEN cavities ELSE $11 END,
              standard_machine = CASE WHEN $9 THEN standard_machine ELSE $12 END, updated_at = now(), updated_by = $13, break_minutes = $14
        WHERE id = $1`,
      [id, machine, pn, shiftOf(b.start, shifts, timezone), b.start, b.end, b.quantity, b.note || null, sameStd,
        std?.cycleSeconds ?? null, std?.cavities ?? null, std && !std.sameMachine ? std.machine : null, u.id, b.breakMinutes]);
    await audit(pool, {
      actorId: u.id, action: 'producao.corrigir', entityType: 'production_entry', entityId: id,
      data: { antes: { machine: old.machine, pn: old.pn, start: old.period_start, end: old.period_end, quantity: old.quantity, note: old.note, breakMinutes: old.break_minutes } },
    });
    return { ok: true };
  });

  /** the leader explains time that no registered stop covers */
  app.post('/api/producao/apontamentos/:id/motivo', async (req) => {
    const u = requireUser(req);
    await guard(u);
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const b = parse(z.object({
      // the defect of the scrap (or, for old reports, the reason told)
      reason: z.string().trim().max(1000).optional().nullable(),
      // refugo = bad pieces (Qualidade of the OEE); ritmo = pieces not made (Performance)
      kind: z.enum(['refugo', 'ritmo']).optional(),
      scrapPieces: z.coerce.number().int().min(0).max(1_000_000).optional(),
      // a stop with no OS/OA/setup: no raw material, packaging, components…
      stopMinutes: z.coerce.number().int().min(0).max(720).optional(),
      stopReason: z.string().trim().max(200).optional().nullable(),
    }), req.body);
    const stopMin = b.stopMinutes ?? 0;
    if (stopMin > 0 && !(b.stopReason && b.stopReason.length >= 3)) throw badRequest('Informe o motivo da parada.');
    if (b.kind === 'refugo' && !(b.scrapPieces! > 0) && stopMin === 0) throw badRequest('Informe quantas peças foram refugadas.');
    const scrap = b.kind === 'refugo' && b.scrapPieces! > 0 ? b.scrapPieces! : null;
    if (scrap && !(b.reason && b.reason.length >= 3)) throw badRequest('Informe o defeito do refugo.');
    if (!scrap && stopMin === 0 && !(b.reason && b.reason.length >= 3)) throw badRequest('Descreva o motivo.');
    // closed lists (João, 01/12/2026: a stop had been typed as the defect of the scrap)
    if (stopMin > 0 && b.stopReason !== NO_PROGRAM_REASON && !OTHER_STOP_REASONS.includes(b.stopReason!)) throw badRequest('Escolha o motivo da parada na lista de códigos.');
    if (scrap && !SCRAP_REASONS.includes(b.reason!)) throw badRequest('Escolha o defeito do refugo na lista de defeitos.');
    const old = await one<{ gap_reason: string | null; gap_kind: string | null; scrap_pieces: number | null; other_stop_minutes: number | null; other_stop_reason: string | null;
      machine: string; period_start: Date; period_end: Date; cycle: number | null; cavities: number | null; quantity: number }>(
      `SELECT gap_reason, gap_kind, scrap_pieces, other_stop_minutes, other_stop_reason, machine, period_start, period_end,
              cycle_seconds::float AS cycle, cavities, quantity FROM production_entries WHERE id = $1`, [id]);
    if (!old) throw notFound();
    // scrap can never be more than the machine could make in the hour
    if (scrap && old.cycle) {
      const most = Math.ceil(((+old.period_end - +old.period_start) / 1000 / old.cycle) * (old.cavities || 1));
      if (scrap > most) throw badRequest(`Refugo maior do que a máquina faz no período (no máximo ${most} peças pelo ciclo).`);
    }
    const reason = scrap || !stopMin ? b.reason! : b.stopReason!;
    await q(`UPDATE production_entries SET gap_reason = $2, gap_reason_by = $3, gap_reason_at = now(), gap_kind = $4, scrap_pieces = $5,
               other_stop_minutes = $6, other_stop_reason = $7 WHERE id = $1`,
      [id, reason, u.id, scrap ? 'refugo' : b.kind === 'ritmo' ? 'ritmo' : null, scrap, stopMin || null, stopMin ? b.stopReason : null]);
    // the stop is the machine's: the other PNs of the machine in the same hour get the same stop
    await q(`UPDATE production_entries SET other_stop_minutes = $2, other_stop_reason = $3
              WHERE id <> $1 AND upper(replace(machine, ' ', '')) = upper(replace($4, ' ', '')) AND period_start = $5 AND period_end = $6`,
      [id, stopMin || null, stopMin ? b.stopReason : null, old.machine, old.period_start, old.period_end]);
    // co-produtos saved in the same hour with this main PN and still without a reason take the same answer (same shots);
    // each one can still be corrected on its own in the Conferência
    const copied = await q<{ id: string }>(
      `UPDATE production_entries c SET gap_reason = $2, gap_reason_by = $3, gap_reason_at = now(), gap_kind = $4, scrap_pieces = $5,
              other_stop_minutes = $6, other_stop_reason = $7
         FROM production_entries m JOIN coproducts k ON upper(k.main_pn) = upper(m.pn)
        WHERE m.id = $1 AND c.id <> m.id AND c.gap_reason IS NULL AND upper(c.pn) = upper(k.co_pn)
          AND upper(replace(c.machine, ' ', '')) = upper(replace(m.machine, ' ', '')) AND c.period_start = m.period_start AND c.period_end = m.period_end
        RETURNING c.id`,
      [id, reason, u.id, scrap ? 'refugo' : b.kind === 'ritmo' ? 'ritmo' : null, scrap, stopMin || null, stopMin ? b.stopReason : null]);
    await audit(pool, { actorId: u.id, action: 'producao.motivo', entityType: 'production_entry', entityId: id,
      data: { antes: { motivo: old.gap_reason, tipo: old.gap_kind, refugo: old.scrap_pieces, parada: old.other_stop_minutes, motivoParada: old.other_stop_reason },
        motivo: reason, refugo: scrap, parada: stopMin || null, motivoParada: stopMin ? b.stopReason : null, coprodutos: copied.map((c) => c.id) } });
    return { ok: true, coproducts: copied.length };
  });

  app.get('/api/producao/conferencia', async (req) => {
    const u = requireUser(req);
    const slug = await viewGuard(u);
    const manager = canEditStandards(u, slug);
    const f = parse(z.object({
      from: day.optional(), to: day.optional(), machine: z.string().trim().max(40).optional(),
      status: z.enum(['sem_padrao', 'meta', 'justificada', 'divergencia']).optional(),
    }), req.query);
    const { timezone: zone } = await getConfig();
    const today = DateTime.now().setZone(zone);
    const from = (f.from ? DateTime.fromISO(f.from, { zone }) : today).startOf('day');
    const to = (f.to ? DateTime.fromISO(f.to, { zone }) : from).endOf('day');
    const rows = await q<any>(
      `${ENTRY_SQL}
        WHERE e.period_start >= $1 AND e.period_start <= $2 AND ($3::text IS NULL OR upper(replace(e.machine, ' ', '')) = $3)
        ORDER BY e.period_start DESC, e.machine`,
      [from.toJSDate(), to.toJSDate(), f.machine ? machineKey(f.machine) : null]);
    const { entries: all, setup } = await evaluateEntries(rows, u.id, manager);
    const entries = all.filter((e) => !f.status || e.status === f.status);

    // a co-product shares the machine time of its main PN: its minutes are not added a second time
    const sum = (k: 'expected' | 'quantity' | 'lossMin' | 'stopMin' | 'justifiedMin' | 'unjustifiedMin' | 'unjustifiedPieces') =>
      Math.round(entries.reduce((n, e) => n + (e.coOf && k.endsWith('Min') ? 0 : ((e[k] as number | null) ?? 0)), 0) * 10) / 10;
    return {
      from: from.toISODate(), to: to.toISODate(), setup,
      totals: {
        entries: entries.length,
        expected: sum('expected'), quantity: sum('quantity'), lossMin: sum('lossMin'), stopMin: sum('stopMin'),
        justifiedMin: sum('justifiedMin'), unjustifiedMin: sum('unjustifiedMin'), unjustifiedPieces: sum('unjustifiedPieces'),
        byStatus: Object.fromEntries(['meta', 'justificada', 'divergencia', 'sem_padrao'].map((s) => [s, entries.filter((e) => e.status === s).length])),
        pendingReason: entries.filter((e) => e.status === 'divergencia' && !e.reason).length,
      },
      entries,
    };
  });

  /**
   * OEE of the reported production: Disponibilidade (registered stops), Performance (rhythm) and Qualidade (scrap told
   * by the leader), by period, shift and machine. Only reports with a standard cycle count.
   */
  app.get('/api/producao/oee', async (req) => {
    const u = requireUser(req);
    const slug = await viewGuard(u);
    const f = parse(z.object({
      from: day.optional(), to: day.optional(), machine: z.string().trim().max(40).optional(), shift: z.string().trim().max(40).optional(),
      pn: z.string().trim().max(60).optional(), grupo: z.enum(['maquina', 'montagem']).optional(),
    }), req.query);
    const { timezone: zone, shifts, production } = await getConfig();
    // OEE Máquina × OEE Montagem (João, 10/12/2026): both totals always come back; the rest follows the chosen group
    const oeeMachines = production.oeeMachines;
    const inGroup = (m: string) => !f.grupo || oeeGroupOf(m, oeeMachines) === f.grupo;
    const groupTotals: Record<OeeGroup, OeeSum> = { maquina: emptyOee(), montagem: emptyOee() };
    const today = DateTime.now().setZone(zone);
    const from = (f.from ? DateTime.fromISO(f.from, { zone }) : today).startOf('day');
    let to = (f.to ? DateTime.fromISO(f.to, { zone }) : from).endOf('day');
    if (to < from) to = from.endOf('day');
    if (to.diff(from, 'days').days > 400) throw badRequest('Escolha um período de até 13 meses.');
    const rows = await q<any>(
      `${ENTRY_SQL}
        WHERE e.period_start >= $1 AND e.period_start <= $2 AND ($3::text IS NULL OR upper(replace(e.machine, ' ', '')) = $3)
          AND ($4::text IS NULL OR e.shift = $4) AND ($5::text IS NULL OR strpos(upper(e.pn), upper($5)) > 0)
        ORDER BY e.period_start`,
      [from.toJSDate(), to.toJSDate(), f.machine ? machineKey(f.machine) : null, f.shift || null, f.pn || null]);
    const { entries, setup } = await evaluateEntries(rows, u.id, canEditStandards(u, slug));

    const hourly = from.hasSame(to, 'day');
    const bucketOf = (iso: string | Date) => {
      const d = DateTime.fromJSDate(new Date(iso)).setZone(zone);
      return hourly ? d.toFormat('HH:00') : d.toISODate()!;
    };
    const total = emptyOee();
    const groups = { machine: new Map<string, OeeSum>(), shift: new Map<string, OeeSum>(), bucket: new Map<string, OeeSum>(), pn: new Map<string, OeeSum>() };
    const add = (m: Map<string, OeeSum>, k: string, p: NonNullable<typeof entries[number]['oee']>) => addOee(m.get(k) ?? m.set(k, emptyOee()).get(k)!, p);
    const scrapBy = new Map<string, number>();
    const rhythmBy = new Map<string, number>();
    const otherBy = new Map<string, number>();
    const otherByMachine = new Map<string, Map<string, number>>();
    const rhythmByMachine = new Map<string, Map<string, number>>();
    const complements: { machine: string; start: string; ref: string; source: string; min: number; counted: number; leader: string; pn: string }[] = [];
    const offBy = new Map<string, number>();
    const offByMachine = new Map<string, Map<string, number>>();
    let noStandard = 0;
    // where each scrap was (João, 07/12/2026: click the chart → hour, machine, PN); co-products and PNs without cycle too
    const scrapRows: { reason: string; machine: string; pn: string; start: string; shift: string | null; pieces: number }[] = [];
    const addScrap = (reason: string, pieces: number, e: (typeof entries)[number]) => {
      scrapBy.set(reason, (scrapBy.get(reason) ?? 0) + pieces);
      scrapRows.push({ reason, machine: e.machine, pn: e.pn, start: new Date(e.start).toISOString(), shift: e.shift ?? null, pieces });
    };
    for (const e of entries) {
      if (e.oee && !e.coOf) addOee(groupTotals[oeeGroupOf(e.machine, oeeMachines)], e.oee);
      if (!inGroup(e.machine)) continue;
      if (e.gapKind === 'refugo' && e.scrapPieces) {
        // "Refugo: A Bolha 5, C Rebarba 3" → one bar per defect
        const parts = String(e.reason ?? '').replace(/^Refugo:\s*/, '').split(/,\s*(?=[A-Z]\s)/).map((x: string) => /^(.+?)\s+(\d+)$/.exec(x.trim())).filter((m): m is RegExpExecArray => !!m);
        const sum = parts.reduce((a: number, m: RegExpExecArray) => a + Number(m[2]), 0);
        if (parts.length && sum === e.scrapPieces) for (const m of parts) addScrap(m[1], Number(m[2]), e);
        else addScrap(e.reason ?? 'Sem motivo', e.scrapPieces, e);
      } else if (e.oee && !e.coOf && e.status === 'divergencia' && !e.reason && !e.gapKind && e.unjustifiedPieces) addScrap('Sem defeito informado', e.unjustifiedPieces, e);
      if (!e.oee) {
        // an hour without program has no cycle to measure, but the time is still shown as outside the OEE
        if (e.noProgram && !e.coOf) for (const [reason, min] of offOeeSplit(e)) {
          offBy.set(reason, (offBy.get(reason) ?? 0) + min);
          const mm = offByMachine.get(e.machine) ?? offByMachine.set(e.machine, new Map()).get(e.machine)!;
          mm.set(reason, (mm.get(reason) ?? 0) + min);
        }
        noStandard++; continue;
      }
      add(groups.pn, e.pn, e.oee);
      // a co-product runs in the same shots as its main PN: the machine time is counted once, by the main PN
      if (e.coOf) continue;
      addOee(total, e.oee);
      add(groups.machine, e.machine, e.oee);
      add(groups.shift, e.shift ?? 'Fora do turno', e.oee);
      add(groups.bucket, bucketOf(e.start), e.oee);
      // the leaders' complements of OS/OA time (João: shown in the indicator with the minutes added)
      for (const [ref, min] of Object.entries(e.stopExtra ?? {})) {
        const st = e.stops.find((x) => x.ref === `${ref}${COMPLEMENT_SUFFIX}`);
        if (!st || !(min > 0) || complements.some((c) => c.machine === e.machine && c.ref === ref && +new Date(c.start) === +new Date(e.start))) continue;
        complements.push({ machine: e.machine, start: e.start, ref, source: st.source, min, counted: Math.round(st.minutes), leader: e.leader, pn: e.pn });
      }
      for (const [reason, min] of otherStopSplit(e)) {
        otherBy.set(reason, (otherBy.get(reason) ?? 0) + min);
        const mm = otherByMachine.get(e.machine) ?? otherByMachine.set(e.machine, new Map()).get(e.machine)!;
        mm.set(reason, (mm.get(reason) ?? 0) + min);
      }
      for (const [reason, min] of offOeeSplit(e)) {
        offBy.set(reason, (offBy.get(reason) ?? 0) + min);
        const mm = offByMachine.get(e.machine) ?? offByMachine.set(e.machine, new Map()).get(e.machine)!;
        mm.set(reason, (mm.get(reason) ?? 0) + min);
      }
      if (e.stopCodes?.[SLOW_CYCLE_CODE]) {
        // code 10: the hour's rhythm loss is the slow cycle
        const mm = rhythmByMachine.get(e.machine) ?? rhythmByMachine.set(e.machine, new Map()).get(e.machine)!;
        rhythmBy.set(SLOW_CYCLE_REASON, (rhythmBy.get(SLOW_CYCLE_REASON) ?? 0) + e.oee.rhythmMin);
        mm.set(SLOW_CYCLE_REASON, (mm.get(SLOW_CYCLE_REASON) ?? 0) + e.oee.rhythmMin);
      } else if (e.gapKind !== 'refugo' && e.reason && e.status === 'divergencia') rhythmBy.set(e.reason, (rhythmBy.get(e.reason) ?? 0) + (e.unjustifiedMin ?? 0));
    }
    // planned hours nobody launched: planned time with nothing made (availability loss "Hora planejada não lançada")
    const units = await placeLists(['maquina', 'montagem']);
    const missing = await missingHours({
      from, to, zone, shifts, units: [...units.maquina, ...units.montagem].map((m) => m.code),
      machine: f.machine || null, shift: f.shift || null, pn: f.pn || null,
    });
    const addMissing = (t: OeeSum) => { t.plannedMin += 60; t.missingMin += 60; };
    for (const m of missing) {
      addMissing(groupTotals[oeeGroupOf(m.machine, oeeMachines)]);
      if (!inGroup(m.machine)) continue;
      addMissing(total);
      addMissing(groups.machine.get(m.machine) ?? groups.machine.set(m.machine, emptyOee()).get(m.machine)!);
      addMissing(groups.shift.get(m.shift) ?? groups.shift.set(m.shift, emptyOee()).get(m.shift)!);
      const bk = bucketOf(m.start);
      addMissing(groups.bucket.get(bk) ?? groups.bucket.set(bk, emptyOee()).get(bk)!);
    }
    const r1 = (n: number) => Math.round(n * 10) / 10;
    const pack = (k: string, t: OeeSum) => ({
      key: k, ...oeeOf(t), plannedMin: r1(t.plannedMin), good: t.good, scrap: t.scrap, entries: t.entries,
      lossMin: r1(t.plannedMin - t.goodMin),
    });
    const losses = (t: OeeSum) => ([
      ['manutencao', t.stop.manutencao], ['ajuste', t.stop.ajuste], ['setup', t.stop.setup], ['outro', t.stop.outro],
      ['refugo', t.scrapMin], ['ritmo', t.rhythmMin], ['pendente', t.pendingMin], ['nao_lancado', t.missingMin],
    ] as [LossKey, number][]).map(([key, m]) => ({ key, label: LOSS_LABEL[key], min: r1(m) }));
    // every hour (or day) of the period, even the ones without reports, so the trend shows the gaps
    const buckets: string[] = [];
    if (hourly) for (let h = 0; h < 24; h++) buckets.push(`${String(h).padStart(2, '0')}:00`);
    else for (let d = from; d <= to; d = d.plus({ days: 1 })) buckets.push(d.toISODate()!);
    const sortMachines = (a: string, b: string) => a.localeCompare(b, 'pt-BR', { numeric: true });
    const byReason = (m?: Map<string, number>) => [...(m ?? [])].map(([reason, min]) => ({ reason, min: r1(min) })).filter((x) => x.min > 0).sort((a, b) => b.min - a.min);
    const shownMissing = missing.filter((m) => inGroup(m.machine));
    const shown = entries.filter((e) => inGroup(e.machine));
    return {
      from: from.toISODate(), to: to.toISODate(), bucket: hourly ? 'hora' : 'dia', setup,
      grupo: f.grupo ?? null, oeeMachines,
      groups: (['maquina', 'montagem'] as OeeGroup[]).map((g) => ({ ...pack(g, groupTotals[g]), label: OEE_GROUP_LABEL[g] })),
      shifts: shifts.map((s) => s.name),
      totals: { ...pack('total', total), stopMin: r1(total.stop.manutencao + total.stop.ajuste + total.stop.setup + total.stop.outro), noStandard,
        pendingReason: shown.filter((e) => e.status === 'divergencia' && !e.reason).length,
        aboveStandard: shown.filter((e) => e.aboveStandard).length, missingHours: shownMissing.length },
      missing: shownMissing.slice(0, 3000),
      complements: complements.sort((a, b) => +new Date(b.start) - +new Date(a.start)).slice(0, 500),
      losses: losses(total),
      series: buckets.map((k) => groups.bucket.has(k) ? pack(k, groups.bucket.get(k)!) : { key: k, oee: null, availability: null, performance: null, quality: null, plannedMin: 0, good: 0, scrap: 0, entries: 0, lossMin: 0 }),
      byMachine: [...groups.machine].sort((a, b) => sortMachines(a[0], b[0])).map(([k, t]) => ({ ...pack(k, t), losses: losses(t),
        otherStopByReason: byReason(otherByMachine.get(k)), offOeeByReason: byReason(offByMachine.get(k)), rhythmByReason: byReason(rhythmByMachine.get(k)) })),
      byShift: [...groups.shift].sort((a, b) => a[0].localeCompare(b[0])).map(([k, t]) => ({ ...pack(k, t), losses: losses(t) })),
      byPn: [...groups.pn].map(([k, t]) => pack(k, t)).sort((a, b) => b.lossMin - a.lossMin).slice(0, 15),
      scrapByReason: [...scrapBy].map(([reason, pieces]) => ({ reason, pieces })).sort((a, b) => b.pieces - a.pieces),
      scrapRows: scrapRows.sort((a, b) => a.start.localeCompare(b.start)),
      otherStopByReason: byReason(otherBy),
      offOeeByReason: byReason(offBy),
      rhythmByReason: byReason(rhythmBy),
    };
  });

  app.put('/api/producao/padroes', async (req) => {
    const u = requireUser(req);
    const slug = await guard(u);
    if (!canEditStandards(u, slug)) throw forbidden('Os ciclos padrão são editados pelo gestor de Produção, plant manager ou administrador.');
    const b = parse(standardSchema, req.body);
    const machine = await validMachine(b.machine);
    const pn = normalizePn(b.pn)!;
    const old = await one<any>(`SELECT cycle_seconds::float AS cycle, cavities FROM production_standards WHERE upper(machine) = upper($1) AND upper(pn) = upper($2)`, [machine, pn]);
    await q(
      `INSERT INTO production_standards (machine, pn, cycle_seconds, cavities, source, updated_by) VALUES ($1,$2,$3,$4,'manual',$5)
       ON CONFLICT (upper(machine), upper(pn)) DO UPDATE SET cycle_seconds = EXCLUDED.cycle_seconds, cavities = EXCLUDED.cavities,
         source = 'manual', updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [machine, pn, b.cycleSeconds, b.cavities, u.id]);
    await audit(pool, { actorId: u.id, action: 'producao.padrao', entityType: 'production_standard', entityId: `${machine}|${pn}`, data: { antes: old ?? null, cycleSeconds: b.cycleSeconds, cavities: b.cavities } });
    return { ok: true };
  });

  /** takes a PN off a machine (carga máquina): its cycle there stops counting; past reports keep theirs */
  app.delete('/api/producao/padroes', async (req) => {
    const u = requireUser(req);
    const slug = await guard(u);
    if (!canEditStandards(u, slug)) throw forbidden('A carga máquina é editada pelo gestor de Produção, plant manager ou administrador.');
    const b = parse(z.object({ machine: z.string().trim().min(1).max(40), pn: z.string().trim().min(1).max(60) }), req.query);
    const old = await one<any>(`DELETE FROM production_standards WHERE upper(machine) = upper($1) AND upper(pn) = upper($2)
      RETURNING machine, pn, cycle_seconds::float AS cycle, cavities, source`, [b.machine, b.pn]);
    if (!old) throw badRequest('Esse PN já não está nessa máquina.');
    await audit(pool, { actorId: u.id, action: 'producao.padrao_removido', entityType: 'production_standard', entityId: `${old.machine}|${old.pn}`, data: { antes: old } });
    return { ok: true };
  });

  /**
   * An OS/OA opened as "machine running" that in fact stopped the machine (João, 01/12/2026: máquina 8 at 6:30): the
   * leader tells it in the hour round and the order becomes a stop, for the hour reports and for the indicators.
   * Recorded in the order's history with who said it.
   */
  app.post('/api/producao/ordem-parou', async (req) => {
    const u = requireUser(req);
    await guard(u);
    const { ref } = parse(z.object({ ref: z.string().trim().min(3).max(40) }), req.body);
    const w = await one<{ id: string; code: string; machine_stopped: boolean; location_type: string | null; scheduled: boolean; status: string }>(
      `SELECT id, code, machine_stopped, location_type, scheduled, status FROM work_orders WHERE code = $1`, [ref]);
    if (!w) throw notFound('Ordem não encontrada.');
    if (w.location_type !== 'maquina' || w.scheduled || ['cancelada', 'recusada', 'em_analise'].includes(w.status)) throw badRequest(`A ${w.code} não é uma ordem de máquina que possa contar como parada.`);
    if (w.machine_stopped) return { ok: true };
    await tx(async (db) => {
      await q('UPDATE work_orders SET machine_stopped = true, updated_at = now(), version = version + 1 WHERE id = $1', [w.id], db);
      await q(`INSERT INTO work_order_events (work_order_id, actor_id, action, data) VALUES ($1,$2,'parada_corrigida',$3)`,
        [w.id, u.id, JSON.stringify({ de: 'rodando', para: 'parada', origem: 'apontamento da produção' })], db);
      await audit(db, { actorId: u.id, action: 'producao.ordem_parou', entityType: 'work_order', entityId: w.id, data: { codigo: w.code } });
    });
    publish({ type: 'os.changed' });
    return { ok: true };
  });

  /* ---------------------------------------------------------------- co-produtos (molde família) */
  const coGuard = async (req: FastifyRequest) => {
    const u = requireUser(req);
    const slug = await guard(u);
    if (!canEditStandards(u, slug)) throw forbidden('Os co-produtos são editados pelo gestor de Produção, plant manager ou administrador.');
    return u;
  };
  app.get('/api/producao/coprodutos', async (req) => {
    await viewGuard(requireUser(req));
    return { items: await q(`SELECT main_pn AS "main", co_pn AS "co" FROM coproducts ORDER BY main_pn, co_pn`) };
  });
  app.post('/api/producao/coprodutos', async (req) => {
    const u = await coGuard(req);
    const b = parse(z.object({ main: z.string().trim().min(2).max(60), co: z.string().trim().min(2).max(60) }), req.body);
    const main = normalizePn(b.main)!, co = normalizePn(b.co)!;
    if (main === co) throw badRequest('O co-produto precisa ser um PN diferente do principal.');
    const r = await q(`INSERT INTO coproducts (main_pn, co_pn, created_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING main_pn`, [main, co, u.id]);
    if (r.length) await audit(pool, { actorId: u.id, action: 'producao.coproduto', entityType: 'coproduct', entityId: `${main}|${co}`, data: { main, co } });
    return { added: r.length };
  });
  app.delete('/api/producao/coprodutos', async (req) => {
    const u = await coGuard(req);
    const b = parse(z.object({ main: z.string().trim().min(1).max(60), co: z.string().trim().min(1).max(60) }), req.query);
    const old = await one(`DELETE FROM coproducts WHERE main_pn = $1 AND co_pn = $2 RETURNING main_pn`, [normalizePn(b.main), normalizePn(b.co)]);
    if (!old) throw badRequest('Esse par de co-produtos já não está cadastrado.');
    await audit(pool, { actorId: u.id, action: 'producao.coproduto_removido', entityType: 'coproduct', entityId: `${b.main}|${b.co}`, data: { main: b.main, co: b.co } });
    return { ok: true };
  });
  /** the company list (COD_PRINCIPAL, COD_SECUNDARIO): commit=0 only counts; pairs are only added, never removed */
  app.post('/api/producao/coprodutos/importar', async (req) => {
    const u = await coGuard(req);
    const { commit } = parse(z.object({ commit: z.enum(['0', '1']).default('0') }), req.query);
    const { buf } = await readUpload(req);
    let pairs;
    try { pairs = parseCoproducts(readXlsx(buf)); } catch (e) {
      if (e instanceof XlsxError) throw badRequest(e.message);
      throw e;
    }
    if (!pairs.length) throw badRequest('Nenhuma linha com as colunas COD_PRINCIPAL e COD_SECUNDARIO foi encontrada.');
    const have = new Set((await q<{ k: string }>(`SELECT main_pn || '|' || co_pn AS k FROM coproducts`)).map((r) => r.k));
    const fresh = pairs.filter((p) => !have.has(`${p.main}|${p.co}`));
    if (commit === '1' && fresh.length) {
      await q(`INSERT INTO coproducts (main_pn, co_pn, created_by) SELECT m, c, $3 FROM unnest($1::text[], $2::text[]) AS t(m, c) ON CONFLICT DO NOTHING`,
        [fresh.map((p) => p.main), fresh.map((p) => p.co), u.id]);
      await audit(pool, { actorId: u.id, action: 'producao.coprodutos_importados', entityType: 'coproduct', data: { novos: fresh.length, na_planilha: pairs.length } });
    }
    return { found: pairs.length, added: fresh.length, same: pairs.length - fresh.length };
  });

  /**
   * Standard cycles (with cavities) from the PCP spreadsheet. commit=0 only shows what would change. A cycle typed by
   * hand is never overwritten; one that came from the Controle de Ciclo is replaced, since the spreadsheet has cavities.
   */
  app.post('/api/producao/padroes/importar-planilha', async (req) => {
    const u = requireUser(req);
    const slug = await guard(u);
    if (!canEditStandards(u, slug)) throw forbidden('Os ciclos padrão são editados pelo gestor de Produção, plant manager ou administrador.');
    const { commit } = parse(z.object({ commit: z.enum(['0', '1']).default('0') }), req.query);
    const { buf } = await readUpload(req);
    let parsed;
    try { parsed = parsePlanCycles(readXlsx(buf)); } catch (e) {
      if (e instanceof XlsxError) throw badRequest(e.message);
      throw e;
    }
    if (!parsed.items.length) throw badRequest('Nenhuma aba com colunas de máquina, part number e ciclo foi encontrada.');
    const summary = await applyPlanCycles(parsed, u.id, commit === '1');
    if (commit === '1') await audit(pool, { actorId: u.id, action: 'producao.importar_planilha', entityType: 'production_standard', data: { added: summary.added, updated: summary.updated, abas: parsed.sheets } });
    return summary;
  });

  /**
   * Loads the standard cycles of the Controle de Ciclo app (Firestore controleciclos-fb533, collection produtos:
   * pn, maquinaPadrao, cicloPadrao). Read only there; here it never overwrites a cycle typed by hand.
   */
  app.post('/api/producao/padroes/importar-ciclo', async (req) => {
    const u = requireUser(req);
    const slug = await guard(u);
    if (!canEditStandards(u, slug)) throw forbidden('Os ciclos padrão são editados pelo gestor de Produção, plant manager ou administrador.');
    const products = await cycleProducts();
    const { maquina } = await placeLists(['maquina']);
    const codes = new Map(maquina.map((m) => [machineKey(m.code), m.code]));
    let added = 0, updated = 0, kept = 0;
    const skipped: string[] = [];
    for (const p of products) {
      // the Controle de Ciclo writes the injection machines as "INJEÇÃO 120T"; the plant list has "INJETORA 120 T"
      const alias = (m: string) => machineKey(m).replace(/^INJE[ÇC][ÃA]O/, 'INJETORA');
      const machine = p.machine ? codes.get(alias(p.machine)) : undefined;
      const pn = normalizePn(p.pn);
      if (!machine || !pn || !(p.cycle > 0) || p.cycle > 3600) { skipped.push(`${p.pn || '?'}${p.machine ? ` (máq. ${p.machine})` : ''}`); continue; }
      const r = await one<{ inserted: boolean } | undefined>(
        `INSERT INTO production_standards (machine, pn, cycle_seconds, cavities, source, updated_by) VALUES ($1,$2,$3,1,'controle_ciclo',$4)
         ON CONFLICT (upper(machine), upper(pn)) DO UPDATE SET cycle_seconds = EXCLUDED.cycle_seconds, updated_by = EXCLUDED.updated_by, updated_at = now()
           WHERE production_standards.source = 'controle_ciclo' AND production_standards.cycle_seconds <> EXCLUDED.cycle_seconds
         RETURNING (xmax = 0) AS inserted`, [machine, pn, p.cycle, u.id]);
      if (!r) kept++; else if (r.inserted) added++; else updated++;
    }
    await audit(pool, { actorId: u.id, action: 'producao.importar_ciclo', entityType: 'production_standard', data: { added, updated, kept, skipped: skipped.length } });
    return { total: products.length, added, updated, kept, skipped };
  });
}

/** standard cycles from the Controle de Ciclo app; tests replace it */
export let cycleProducts = async (): Promise<{ pn: string; machine: string | null; cycle: number }[]> => {
  const base = `https://firestore.googleapis.com/v1/projects/${process.env.CYCLE_FIRESTORE_PROJECT || 'controleciclos-fb533'}/databases/(default)/documents/produtos`;
  const out: { pn: string; machine: string | null; cycle: number }[] = [];
  let token = '';
  do {
    const r = await fetch(`${base}?pageSize=300${token ? `&pageToken=${token}` : ''}`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw badRequest(`O Controle de Ciclo não respondeu (${r.status}).`);
    const j = (await r.json()) as any;
    for (const d of j.documents ?? []) {
      const f = d.fields ?? {};
      const num = (v: any) => (v ? Number(v.integerValue ?? v.doubleValue ?? v.stringValue) : NaN);
      out.push({ pn: f.pn?.stringValue ?? '', machine: f.maquinaPadrao?.stringValue ?? null, cycle: num(f.cicloPadrao) });
    }
    token = j.nextPageToken ?? '';
  } while (token);
  return out;
};
export function setCycleProducts(f: typeof cycleProducts) { cycleProducts = f; }
