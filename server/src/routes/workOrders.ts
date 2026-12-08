import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { fileTypeFromBuffer } from 'file-type';
import { DateTime } from 'luxon';
import { z } from 'zod';
import {
  ADJ_MATERIAL_REASON, ADJ_REASON_CODES, analyzesSchedule, eventText, SCHEDULE_APPROVER_AREA_SLUG, WO_BUSY_STATUSES, WO_CANCELABLE_STATUSES, WO_CLOSED_STATUSES, WO_WAITING_STATUSES, woStart, leadsDomain, WO_DOMAIN, WO_DOMAINS, WO_KINDS, WO_PRIORITIES, WO_PRIORITY_LABELS,
  WO_COMPONENT_LABELS, WO_COMPONENTS, WO_LOCATION_LABELS, WO_LOCATIONS, WO_STATUS_LABELS, domainLocations, seesDomainDashboard, orderAnalyticsDomains, plantPanelDomains, woCategory, woCode, workedMs, worksDomain, woTimes, normalizePn, normalizeToolCode, componentTool, type Interval, type WoDomain, type WoLocation, type WoPriority, type WoStatus,
} from '../../../shared/maintenance.js';
import { findPn, matchPn, type PartNumber } from '../../../shared/partNumbers.js';
import { machineKey, pnDigits, type Tool, type ToolReason } from '../../../shared/tools.js';
import { OFF_SHIFT, shiftOf, shiftRanges, shiftSchedule } from '../../../shared/shifts.js';
import { audit } from '../audit.js';
import { orderAnalyticsRoutes } from './orderAnalytics.js';
import { requireUser } from '../auth.js';
import { withTx, type Ctx, type SessionUser } from '../context.js';
import { one, pool, q, type Db } from '../db.js';
import { badRequest, forbidden, notFound, unprocessable } from '../errors.js';
import { notify } from '../notify.js';
import { purgeWorkOrder } from '../services/purge.js';
import { workOrderPdf } from '../services/workOrderPdf.js';
import { writeXlsx, type OutCell } from '../services/xlsx.js';
import { getConfig } from '../settings.js';
import { storage } from '../storage.js';
import { optText, parse, uuid } from '../validation.js';

const PHOTO_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'video/mp4', 'video/quicktime']);

const cachedAreaId = new Map<WoDomain, number | null>();
/** Area whose gestores and líderes run the domain's queue (Manutenção, Processos). */
export async function domainAreaId(d: WoDomain): Promise<number | null> {
  if (!cachedAreaId.has(d)) cachedAreaId.set(d, (await one<{ id: number }>('SELECT id FROM areas WHERE slug = $1', [WO_DOMAIN[d].areaSlug]))?.id ?? null);
  return cachedAreaId.get(d)!;
}
let cachedApprover: number | null | undefined;
/** Area whose gestores approve planned maintenance (Manutenção). */
async function approverAreaId(): Promise<number | null> {
  if (cachedApprover === undefined) cachedApprover = (await one<{ id: number }>('SELECT id FROM areas WHERE slug = $1', [SCHEDULE_APPROVER_AREA_SLUG]))?.id ?? null;
  return cachedApprover;
}
async function scheduleApprovers(db: Db) {
  return (await q<{ id: string }>(`SELECT id FROM users WHERE active AND role = 'gestor' AND area_id = $1`, [await approverAreaId()], db)).map((r) => r.id);
}

/** Machines and assembly cells registered in Cadastros, in the plant's order. */
export async function placeLists(types: WoLocation[]) {
  const rows = await q<{ type: WoLocation; code: string; description: string | null }>(
    `SELECT type, code, description FROM assets WHERE active AND type = ANY($1) ORDER BY sort, code`, [types]);
  return Object.fromEntries(types.map((t) => [t, rows.filter((r) => r.type === t).map(({ code, description }) => ({ code, description }))])) as Record<WoLocation, { code: string; description: string | null }[]>;
}

/**
 * Who is warned about the domain's orders on the phone: its technicians (manutentores / processistas, from any area) and
 * everybody of the area that runs it (Manutenção / Processos), except the other module's technicians.
 */
export async function domainAudience(d: WoDomain, db: Db, areaId: number | null) {
  const other = WO_DOMAIN[d === 'manutencao' ? 'ajuste' : 'manutencao'].workerRole;
  return (await q<{ id: string }>(
    `SELECT id FROM users WHERE active AND (role = $2 OR (area_id = $1 AND role <> $3))`, [areaId, WO_DOMAIN[d].workerRole, other], db)).map((r) => r.id);
}

/** Gestores and líderes of the area that runs the domain. */
async function domainLeaders(db: Db, areaId: number | null) {
  return (await q<{ id: string }>(`SELECT id FROM users WHERE active AND role IN ('gestor','lider') AND area_id = $1`, [areaId], db)).map((r) => r.id);
}

/** Technicians and leadership of the domain (who can receive an order). */
export async function domainTeam(d: WoDomain, db: Db, areaId: number | null) {
  return q<{ id: string; name: string; role: string }>(
    `SELECT id, name, role FROM users WHERE active AND (role = $2 OR (role IN ('gestor','lider') AND area_id = $1)) ORDER BY role = $2 DESC, name`,
    [areaId, WO_DOMAIN[d].workerRole], db);
}

const LIST_COLS = `w.id, w.domain, w.number, w.code, w.opened_by, w.area_id, w.asset_ref, w.location_type, w.kind, w.reason, w.part_number, w.virgin_pct::float AS virgin_pct, w.regrind_pct::float AS regrind_pct, w.machine_stopped, w.description, w.priority, w.pinned,
  w.status, w.suggested_to, w.transfer_from, w.transfer_to, w.service_done, w.material, w.opened_at, w.first_accepted_at, w.finished_at,
  w.finished_by, w.updated_at, w.version, w.imported, w.legacy_number, w.component, w.tool_code, tl.description AS tool_description,
  w.scheduled, w.requested_start, w.planned_start, w.planned_hours::float AS planned_hours, w.analyzed_at, w.analysis_note, an.name AS analyzed_by_name, w.cancelled_at, w.cancel_reason, cb.name AS cancelled_by_name,
  pn.description AS part_description,
  ob.name AS opened_by_name, a.name AS area_name, a.color AS area_color, sg.name AS suggested_name, tf.name AS transfer_from_name,
  tt.name AS transfer_to_name, fb.name AS finished_by_name,
  COALESCE((SELECT json_agg(json_build_object('id', x.user_id, 'name', xu.name, 'since', x.joined_at) ORDER BY x.joined_at)
     FROM work_order_workers x JOIN users xu ON xu.id = x.user_id WHERE x.work_order_id = w.id AND x.left_at IS NULL), '[]') AS workers,
  COALESCE((SELECT json_agg(json_build_object('from', p.started_at, 'to', p.ended_at, 'reason', p.reason) ORDER BY p.started_at)
     FROM work_order_pauses p WHERE p.work_order_id = w.id), '[]') AS pauses,
  (SELECT count(*) FROM work_order_attachments f WHERE f.work_order_id = w.id)::int AS files`;
const LIST_FROM = `work_orders w JOIN users ob ON ob.id = w.opened_by JOIN areas a ON a.id = w.area_id
  LEFT JOIN part_numbers pn ON pn.code = w.part_number LEFT JOIN tools tl ON tl.code = w.tool_code
  LEFT JOIN users sg ON sg.id = w.suggested_to LEFT JOIN users tf ON tf.id = w.transfer_from
  LEFT JOIN users tt ON tt.id = w.transfer_to LEFT JOIN users fb ON fb.id = w.finished_by
  LEFT JOIN users an ON an.id = w.analyzed_by LEFT JOIN users cb ON cb.id = w.cancelled_by`;
const QUEUE_ORDER = `w.pinned DESC, CASE w.priority WHEN 'critica' THEN 0 WHEN 'alta' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, w.opened_at`;

const withTimes = (r: any) => {
  const pauses: Interval[] = r.pauses.map((p: any) => ({ from: p.from, to: p.to }));
  // planned maintenance counts from the approved date, not from the day it was asked for
  return { ...r, start_at: woStart(r), times: woTimes({ ...r, opened_at: woStart(r) }, pauses) };
};

async function loadForUpdate(ctx: Ctx, d: WoDomain, id: string) {
  const w = await one<any>('SELECT * FROM work_orders WHERE id = $1 AND domain = $2 FOR UPDATE', [id, d], ctx.db);
  if (!w) throw notFound(`${WO_DOMAIN[d].short} não encontrada.`);
  return w;
}
const activeWorkers = async (ctx: Ctx, id: string) =>
  (await q<{ user_id: string }>('SELECT user_id FROM work_order_workers WHERE work_order_id = $1 AND left_at IS NULL', [id], ctx.db)).map((r) => r.user_id);

/**
 * One order at a time: the open order (OS or OA, in service or paused) a person is already on, other than `exceptId`.
 * Takes a per-person lock so two accepts by the same person at the same moment cannot both pass.
 */
async function busyWith(ctx: Ctx, userId: string, exceptId: string) {
  await ctx.db.query('SELECT pg_advisory_xact_lock(727005, hashtext($1))', [userId]);
  return one<{ code: string }>(
    `SELECT w.code FROM work_order_workers x JOIN work_orders w ON w.id = x.work_order_id
      WHERE x.user_id = $1 AND x.left_at IS NULL AND w.id <> $2 AND w.status = ANY($3) ORDER BY x.joined_at LIMIT 1`,
    [userId, exceptId, WO_BUSY_STATUSES], ctx.db);
}
const BUSY_HINT = 'Finalize, devolva ou saia dela antes de pegar outra.';
async function assertFree(ctx: Ctx, userId: string, exceptId: string, name?: string) {
  const b = await busyWith(ctx, userId, exceptId);
  if (b) throw unprocessable(name ? `${name} já está atuando na ${b.code}. Uma ordem por vez.` : `Você já está atuando na ${b.code}. ${BUSY_HINT}`);
}

async function event(ctx: Ctx, id: string, action: string, data: Record<string, unknown> = {}) {
  await q('INSERT INTO work_order_events (work_order_id, actor_id, action, data) VALUES ($1,$2,$3,$4)', [id, ctx.actor.id, action, JSON.stringify(data)], ctx.db);
  await q('UPDATE work_orders SET updated_at = now(), version = version + 1 WHERE id = $1', [id], ctx.db);
  ctx.events.push({ type: 'os.changed' });
}

async function endPause(ctx: Ctx, id: string) {
  await q('UPDATE work_order_pauses SET ended_at = now(), ended_by = $2 WHERE work_order_id = $1 AND ended_at IS NULL', [id, ctx.actor.id], ctx.db);
}

/** Gerente (gestor) of the domain's area: kept informed of acceptance and finish. */
function guardWorker(d: WoDomain, u: SessionUser, areaId: number | null) {
  if (!worksDomain(d, u, areaId)) throw forbidden(`Somente a equipe de ${WO_DOMAIN[d].team} atua nas ${WO_DOMAIN[d].short}.`);
}
function guardLeader(d: WoDomain, u: SessionUser, areaId: number | null) {
  if (!leadsDomain(u, areaId)) throw forbidden(`Somente o gestor e o líder de ${WO_DOMAIN[d].team} podem fazer isso.`);
}
const assertOpen = (w: any) => {
  const S = w.domain === 'ajuste' ? 'OA' : 'OS';
  if (w.status === 'finalizada') throw unprocessable(`Esta ${S} já foi finalizada.`);
  if (w.status === 'recusada') throw unprocessable(`Esta ${S} programada foi recusada pelo gestor de Manutenção.`);
  if (w.status === 'cancelada') throw unprocessable(`Esta ${S} foi cancelada.`);
};

const pct = z.number().min(0).max(100).nullable().optional();
const createSchema = z.object({
  areaId: z.number().int().positive(),
  location: z.enum(WO_LOCATIONS),
  assetRef: z.string().trim().min(1, 'obrigatório').max(120),
  component: z.enum(WO_COMPONENTS).optional(),
  /** the device (D) or trim die (T) when the problem is in one; null when the opener does not know which */
  toolCode: z.string().trim().max(12).nullish(),
  kind: z.enum(WO_KINDS).optional(),
  reason: z.number().int().refine((n) => ADJ_REASON_CODES.includes(n), 'motivo inválido').optional(),
  partNumber: optText(60),
  virginPct: pct,
  regrindPct: pct,
  machineStopped: z.boolean().optional(),
  description: z.string().trim().min(1, 'obrigatório').max(2000),
  /** planned maintenance: date asked and how many hours the equipment will be stopped */
  scheduled: z.boolean().default(false),
  plannedStart: z.string().datetime({ offset: true }).optional(),
  plannedHours: z.number().positive('informe as horas').max(720).optional(),
});
const fmtWhen = async (x: Date | string) => DateTime.fromJSDate(new Date(x)).setZone((await getConfig()).timezone).toFormat("dd/MM/yyyy 'às' HH:mm");
const categoryOf = woCategory;
const reason = z.object({ motivo: z.string().trim().min(1, 'informe o motivo').max(300) });

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const reportQuery = z.object({
  from: day.optional(),
  to: day.optional(),
  areaId: z.coerce.number().int().positive().optional(),
  /** kind (maintenance) or reason number (adjustment) */
  category: z.string().max(20).optional(),
  asset: z.string().trim().max(120).optional(),
  location: z.enum(WO_LOCATIONS).optional(),
  pn: z.string().trim().max(60).optional(),
  shift: z.string().trim().max(40).optional(),
  component: z.enum(WO_COMPONENTS).optional(),
  tool: z.string().trim().max(12).optional(),
});

const pnLabel = (r: any) => (r.part_description ? `${r.part_number} · ${r.part_description}` : r.part_number ?? '');

export const activePartNumbers = () =>
  q<PartNumber>('SELECT code, description, customer, machine FROM part_numbers WHERE active ORDER BY code');

/**
 * The PN stored on an order. Once part numbers are registered, only a registered one is accepted (stored as
 * registered), and a typo gets the closest registered codes as a suggestion. Before that, the typed PN is kept.
 */
async function resolvePartNumber(typed: string | null | undefined): Promise<string | null> {
  const pn = normalizePn(typed);
  if (!pn) return null;
  const list = await activePartNumbers();
  if (!list.length) return pn;
  const found = findPn(list, pn);
  if (found) return found.code;
  const close = matchPn(list, pn, { limit: 3 }).map((m) => m.code);
  throw badRequest(close.length
    ? `O part number ${pn} não está cadastrado. Você quis dizer ${close.join(' ou ')}?`
    : `O part number ${pn} não está cadastrado. Escolha um PN da lista ou peça o cadastro ao gestor.`, { partNumber: 'não cadastrado' });
}

export const activeTools = () =>
  q<Tool>('SELECT code, type, description, molds, part_numbers, machines, active FROM tools WHERE active ORDER BY code');

/**
 * The device or trim die of an order. Once tools are registered, only a registered one of the right kind is accepted;
 * before that, any well-formed code (D405, T129) is kept.
 */
async function resolveTool(typed: string | null | undefined, component: string | null, db: Db = pool): Promise<string | null> {
  const type = componentTool(component as any);
  if (!typed?.trim() || !type) return null;
  const what = type === 'dispositivo' ? 'dispositivo' : 'trim die';
  const code = normalizeToolCode(typed, type);
  if (!code) throw badRequest(`Código de ${what} inválido: use ${type === 'dispositivo' ? 'D seguido do número (ex.: D405)' : 'T seguido do número (ex.: T129)'}.`, { toolCode: 'inválido' });
  const registered = await one<{ n: number; found: boolean }>('SELECT count(*)::int AS n, bool_or(code = $1 AND active) AS found FROM tools', [code], db);
  if (registered!.n && !registered!.found) throw badRequest(`O ${what} ${code} não está cadastrado. Confira o número ou peça o cadastro em Administração → Cadastros.`, { toolCode: 'não cadastrado' });
  return code;
}

/**
 * Devices / trim dies to suggest when an order is opened on a machine: the ones of the part number being made, the
 * ones registered on the machine, the ones of the products standard on the machine and the ones already used in
 * orders of that machine, in this order of confidence.
 */
async function suggestTools(asset: string, pn: string | null | undefined) {
  const key = machineKey(asset);
  const [tools, pns, used] = await Promise.all([
    activeTools(),
    q<{ code: string; machine: string }>('SELECT code, machine FROM part_numbers WHERE active AND machine IS NOT NULL'),
    q<{ tool_code: string; asset_ref: string; n: number }>(
      `SELECT tool_code, asset_ref, count(*)::int AS n FROM work_orders WHERE tool_code IS NOT NULL AND location_type = 'maquina' GROUP BY 1, 2`),
  ]);
  const out = new Map<string, ToolReason>();
  const add = (code: string, why: ToolReason) => { if (!out.has(code)) out.set(code, why); };
  const pk = pnDigits(pn);
  if (pk) for (const t of tools) if (t.part_numbers.includes(pk)) add(t.code, 'pn');
  if (key) {
    for (const t of tools) if (t.machines.some((m) => machineKey(m) === key)) add(t.code, 'maquina');
    const machinePns = new Set(pns.filter((p) => machineKey(p.machine) === key).map((p) => pnDigits(p.code)));
    for (const t of tools) if (t.part_numbers.some((p) => machinePns.has(p))) add(t.code, 'pn_maquina');
    for (const u of used.filter((x) => machineKey(x.asset_ref) === key).sort((a, b) => b.n - a.n)) add(u.tool_code, 'historico');
  }
  return { tools, suggested: [...out].map(([code, why]) => ({ code, why })) };
}

/** Dashboard filters: period (default: the current month), requesting area, type/reason, machine and part number. */
async function readFilters(req: FastifyRequest) {
  const qs = parse(reportQuery, req.query);
  const { timezone: zone, shifts } = await getConfig();
  // imported history only has the day, not the hour: it has no shift
  const shiftOfRow = (r: any) => (r.imported ? null : shiftOf(r.opened_at, shifts, zone));
  const to = qs.to ? DateTime.fromISO(qs.to, { zone }) : DateTime.now().setZone(zone);
  const from = qs.from ? DateTime.fromISO(qs.from, { zone }) : to.startOf('month');
  const match = (r: any) =>
    (!qs.areaId || r.area_id === qs.areaId) &&
    (!qs.category || String(r.kind ?? r.reason) === qs.category) &&
    (!qs.asset || r.asset_ref.trim().toUpperCase() === qs.asset.toUpperCase()) &&
    (!qs.location || r.location_type === qs.location) &&
    (!qs.pn || r.part_number === normalizePn(qs.pn)) &&
    (!qs.shift || shiftOfRow(r) === qs.shift) &&
    (!qs.component || r.component === qs.component) &&
    (!qs.tool || r.tool_code === normalizeToolCode(qs.tool));
  return { from: from.startOf('day'), to: to.endOf('day'), zone, match, shifts, shiftOfRow };
}

export async function workOrderRoutes(app: FastifyInstance) {
  for (const d of WO_DOMAINS) domainRoutes(app, d);
  plantPanelRoutes(app);
  await orderAnalyticsRoutes(app);
}

function domainRoutes(app: FastifyInstance, d: WoDomain) {
  const D = WO_DOMAIN[d];
  const api = D.api;
  const notFoundMsg = `${D.short} não encontrada.`;

  app.get(`${api}/options`, async (req) => {
    const u = requireUser(req);
    const areaId = await domainAreaId(d);
    const [areas, team] = await Promise.all([
      q('SELECT id, slug, name, color FROM areas WHERE active ORDER BY sort'),
      domainTeam(d, pool, areaId),
    ]);
    return {
      areas, team, teamAreaId: areaId, canWork: worksDomain(d, u, areaId), canLead: leadsDomain(u, areaId),
      // one order at a time: who is already on an open order (OS or OA), and which
      busy: Object.fromEntries((await q<{ user_id: string; code: string; id: string; domain: WoDomain }>(
        `SELECT DISTINCT ON (x.user_id) x.user_id, w.code, w.id, w.domain FROM work_order_workers x JOIN work_orders w ON w.id = x.work_order_id
          WHERE x.left_at IS NULL AND w.status = ANY($1) ORDER BY x.user_id, x.joined_at`, [WO_BUSY_STATUSES]))
        .map((r) => [r.user_id, { code: r.code, id: r.id, domain: r.domain }])),
      canSchedule: d === 'manutencao', canAnalyze: d === 'manutencao' && analyzesSchedule(u, await approverAreaId()),
      canSeeDashboard: seesDomainDashboard(u, areaId), places: await placeLists(domainLocations(d)),
      // part numbers already used in any order, most recent first, to suggest while typing
      partNumbers: (await q<{ pn: string }>(
        `SELECT part_number AS pn FROM work_orders WHERE part_number IS NOT NULL GROUP BY 1 ORDER BY max(opened_at) DESC LIMIT 500`)).map((r) => r.pn),
    };
  });

  /** Registered part numbers, matched in the browser while the PN is typed. */
  app.get(`${api}/part-numbers`, async (req) => {
    requireUser(req);
    return activePartNumbers();
  });

  /** Devices and trim dies (all of them) and the ones suggested for the machine / part number of the order. */
  app.get(`${api}/tools`, async (req) => {
    requireUser(req);
    const qs = parse(z.object({ asset: z.string().trim().max(120).default(''), pn: z.string().trim().max(60).optional() }), req.query);
    return suggestTools(qs.asset, qs.pn);
  });

  /** Machines: registered assets first, then references already used in orders. */
  app.get(`${api}/assets`, async (req) => {
    requireUser(req);
    const { q: text } = parse(z.object({ q: z.string().max(60).default('') }), req.query);
    const term = `%${text}%`;
    return q(
      `SELECT code, description FROM (
         SELECT code, description, 0 AS rank FROM assets WHERE active AND type IN ('maquina','equipamento','molde') AND (code ILIKE $1 OR description ILIKE $1)
         UNION
         SELECT DISTINCT asset_ref, NULL, 1 FROM work_orders WHERE asset_ref ILIKE $1
       ) x ORDER BY rank, code LIMIT 12`, [term]);
  });

  app.get(api, async (req) => {
    requireUser(req);
    const qs = parse(z.object({
      view: z.enum(['abertas', 'finalizadas']).default('abertas'),
      q: z.string().max(100).optional(),
      from: day.optional(),
      to: day.optional(),
      asset: z.string().trim().max(120).optional(),
      pn: z.string().trim().max(60).optional(),
    }), req.query);
    const term = qs.q?.trim() ? `%${qs.q.trim()}%` : null;
    const search = `w.domain = $2 AND ($1::text IS NULL OR w.code ILIKE $1 OR w.asset_ref ILIKE $1 OR w.description ILIKE $1 OR w.service_done ILIKE $1 OR w.part_number ILIKE $1 OR w.tool_code ILIKE $1 OR w.legacy_number::text ILIKE $1)`;
    if (qs.view === 'abertas') {
      const rows = await q(`SELECT ${LIST_COLS} FROM ${LIST_FROM} WHERE w.status <> ALL($3) AND ${search} ORDER BY ${QUEUE_ORDER}`, [term, d, WO_CLOSED_STATUSES]);
      return rows.map(withTimes);
    }
    const zone = (await getConfig()).timezone;
    const from = qs.from ? DateTime.fromISO(qs.from, { zone }).startOf('day').toJSDate() : null;
    const to = qs.to ? DateTime.fromISO(qs.to, { zone }).endOf('day').toJSDate() : null;
    const rows = await q(
      `SELECT ${LIST_COLS} FROM ${LIST_FROM} WHERE w.status IN ('finalizada', 'recusada', 'cancelada') AND ${search}
          AND ($3::timestamptz IS NULL OR COALESCE(w.finished_at, w.analyzed_at, w.cancelled_at) >= $3) AND ($4::timestamptz IS NULL OR COALESCE(w.finished_at, w.analyzed_at, w.cancelled_at) <= $4)
          AND ($5::text IS NULL OR upper(trim(w.asset_ref)) = upper($5))
          AND ($6::text IS NULL OR w.part_number = $6)
        ORDER BY COALESCE(w.finished_at, w.analyzed_at, w.cancelled_at) DESC LIMIT 1500`, [term, d, from, to, qs.asset || null, normalizePn(qs.pn)]);
    return rows.map(withTimes);
  });

  app.get(`${api}/:id`, async (req) => {
    requireUser(req);
    const { id } = parse(z.object({ id: uuid }), req.params);
    const o = await detail(id);
    return { ...o, attachments: o.attachments.map(({ storage_path: _, ...f }: any) => f) };
  });

  /** Evidence of the order as a PDF, available from the moment it is opened. */
  app.get(`${api}/:id/comprovante.pdf`, async (req, reply) => {
    const u = requireUser(req);
    const { id } = parse(z.object({ id: uuid }), req.params);
    const o = await detail(id);
    const photos = await Promise.all(o.attachments.slice(0, 12).map(async (f: any) => ({
      ...f, data: f.mime === 'image/jpeg' || f.mime === 'image/png' ? await storage.get(f.storage_path) : null,
    })));
    const pdf = await workOrderPdf({
      domain: d, order: o, category: categoryOf(o), zone: (await getConfig()).timezone, issuedBy: u.name,
      events: o.events.map((e: any) => ({ ...e, text: eventText(e) })), hoursByWorker: o.hoursByWorker, photos,
    });
    await audit(pool, { actorId: u.id, action: `${D.short.toLowerCase()}.pdf`, entityType: 'work_order', entityId: id, data: { codigo: o.code }, ip: req.ip });
    reply
      .header('content-type', 'application/pdf')
      .header('content-disposition', `inline; filename="${o.code}.pdf"`)
      .header('cache-control', 'no-store');
    return reply.send(pdf);
  });

  async function detail(id: string): Promise<any> {
    const row = await one(`SELECT ${LIST_COLS} FROM ${LIST_FROM} WHERE w.id = $1 AND w.domain = $2`, [id, d]);
    if (!row) throw notFound(notFoundMsg);
    const [events, stints, files] = await Promise.all([
      q(`SELECT e.id, e.action, e.data, e.created_at, u.name AS actor_name FROM work_order_events e LEFT JOIN users u ON u.id = e.actor_id
          WHERE e.work_order_id = $1 ORDER BY e.created_at, e.id`, [id]),
      q(`SELECT x.user_id, u.name, x.joined_at, x.left_at, x.left_reason FROM work_order_workers x JOIN users u ON u.id = x.user_id
          WHERE x.work_order_id = $1 ORDER BY x.joined_at`, [id]),
      q(`SELECT id, purpose, filename, mime, size_bytes, created_at, storage_path FROM work_order_attachments WHERE work_order_id = $1 ORDER BY created_at`, [id]),
    ]);
    const full = withTimes(row);
    const pauses: Interval[] = full.pauses.map((p: any) => ({ from: p.from, to: p.to }));
    // hours per technician, without paused time
    const byWorker = new Map<string, { id: string; name: string; ms: number }>();
    for (const s of stints) {
      const cur = byWorker.get(s.user_id) ?? { id: s.user_id, name: s.name, ms: 0 };
      cur.ms += workedMs({ from: s.joined_at, to: s.left_at }, pauses);
      byWorker.set(s.user_id, cur);
    }
    return { ...full, events, stints, attachments: files as any[], hoursByWorker: [...byWorker.values()] };
  }

  app.post(api, async (req, reply) => {
    const u = requireUser(req);
    const b = parse(createSchema, req.body);
    if (d === 'manutencao' && !b.kind) throw badRequest('Informe o tipo de manutenção.', { kind: 'obrigatório' });
    const planned = b.scheduled;
    if (planned) {
      if (d !== 'manutencao') throw badRequest('Só ordens de manutenção podem ser programadas.');
      if (!b.plannedStart) throw badRequest('Informe a data e a hora da manutenção programada.', { plannedStart: 'obrigatório' });
      if (new Date(b.plannedStart).getTime() < Date.now() - 3600_000) throw badRequest('A data da manutenção programada já passou.', { plannedStart: 'no passado' });
      if (!b.plannedHours) throw badRequest('Informe quantas horas a máquina vai ficar parada.', { plannedHours: 'obrigatório' });
    } else if (b.machineStopped === undefined) throw badRequest('Responda se a máquina está parada.', { machineStopped: 'obrigatório' });
    if (d === 'ajuste' && !b.reason) throw badRequest('Informe o motivo do ajuste.', { reason: 'obrigatório' });
    if (!domainLocations(d).includes(b.location)) throw badRequest('Ordens de ajuste são abertas somente em máquinas.');
    const place = await one<{ code: string }>('SELECT code FROM assets WHERE active AND type = $1 AND lower(code) = lower($2)', [b.location, b.assetRef]);
    if (!place) throw badRequest(`Escolha ${b.location === 'montagem' ? 'a montagem' : 'a máquina'} da lista.`, { assetRef: 'fora da lista' });
    // maintenance on a machine: the machine itself, a device or the trim die
    const component = d === 'manutencao' && b.location === 'maquina' ? b.component : null;
    if (d === 'manutencao' && b.location === 'maquina' && !component) throw badRequest('Informe se o problema é na máquina, no dispositivo ou no trim die.', { component: 'obrigatório' });
    const part = await resolvePartNumber(b.partNumber);
    const tool = await resolveTool(b.toolCode, component ?? null);
    const material = d === 'ajuste' && b.reason === ADJ_MATERIAL_REASON;
    if (material && (b.virginPct == null || b.regrindPct == null)) throw badRequest('Informe a % de material virgem e a % de moído.');
    const areaId = await domainAreaId(d);
    const out = await withTx(u, req.ip, async (ctx) => {
      if (!(await one('SELECT id FROM areas WHERE id = $1', [b.areaId], ctx.db))) throw badRequest('Setor inválido.');
      const year = DateTime.now().setZone((await getConfig()).timezone).year;
      const seq = d === 'ajuste' ? 'adjustment_order_number_seq' : 'work_order_number_seq';
      const { n } = (await one<{ n: number }>(`SELECT nextval('${seq}')::int AS n`, [], ctx.db))!;
      const stopped = !planned && !!b.machineStopped;
      const priority: WoPriority = stopped ? 'critica' : 'normal';
      const row = {
        kind: d === 'manutencao' ? b.kind! : null,
        reason: d === 'ajuste' ? b.reason! : null,
        part_number: part,
        virgin_pct: material ? b.virginPct : null,
        regrind_pct: material ? b.regrindPct : null,
      };
      const w = (await one<any>(
        `INSERT INTO work_orders (domain, number, code, opened_by, area_id, asset_ref, kind, reason, part_number, virgin_pct, regrind_pct, machine_stopped, description, priority, location_type,
            status, scheduled, requested_start, planned_start, planned_hours, component, tool_code)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$18,$19,$20,$21) RETURNING id, code`,
        [d, n, woCode(year, n, d), u.id, b.areaId, place.code, row.kind, row.reason, row.part_number, row.virgin_pct, row.regrind_pct,
          stopped, b.description, priority, b.location,
          planned ? 'em_analise' : 'aberta', planned, planned ? b.plannedStart : null, planned ? b.plannedHours : null, component, tool], ctx.db))!;
      const category = categoryOf(row);
      await event(ctx, w.id, 'abriu', {
        local: WO_LOCATION_LABELS[b.location], maquina: place.code,
        ...(component && component !== 'maquina' ? { onde: WO_COMPONENT_LABELS[component].toLowerCase() } : {}),
        ...(tool ? { [component === 'trim_die' ? 'trim_die' : 'dispositivo']: tool } : {}),
        [d === 'ajuste' ? 'motivo' : 'tipo']: category, parada: stopped,
        ...(planned ? { programada: await fmtWhen(b.plannedStart!), horas: b.plannedHours } : {}),
        ...(row.part_number ? { part_number: row.part_number } : {}),
        ...(material ? { virgem: row.virgin_pct, moido: row.regrind_pct } : {}),
      });
      await audit(ctx.db, { actorId: u.id, action: `${D.short.toLowerCase()}.create`, entityType: 'work_order', entityId: w.id, data: { codigo: w.code, maquina: b.assetRef }, ip: ctx.ip });
      if (planned) {
        await notify(ctx.db, ctx.events, {
          userIds: await scheduleApprovers(ctx.db), type: 'os_programada', exceptUserId: u.id, workOrderId: w.id,
          title: `${w.code}: manutenção programada aguardando sua aprovação`,
          body: `${b.assetRef} · ${await fmtWhen(b.plannedStart!)} · ${b.plannedHours} h parada. Pedida por ${u.name}.`,
        });
      }
      if (priority === 'critica') {
        const team = await domainAudience(d, ctx.db, areaId);
        await notify(ctx.db, ctx.events, {
          userIds: team, type: 'os_aberta', exceptUserId: u.id, workOrderId: w.id,
          title: `${w.code}: máquina parada — ${b.assetRef}${tool ? ` · ${tool}` : ''}`, body: `${category} · aberta por ${u.name}. ${b.description.slice(0, 160)}`,
        });
      } else if (!planned && (await getConfig()).orders.notifyTeamOnEveryOpen) {
        const team = await domainAudience(d, ctx.db, areaId);
        await notify(ctx.db, ctx.events, {
          userIds: team, type: 'os_nova', exceptUserId: u.id, workOrderId: w.id,
          title: `${w.code}: nova ${D.short} — ${b.assetRef}${tool ? ` · ${tool}` : ''}`, body: `${category} · aberta por ${u.name}. ${b.description.slice(0, 160)}`,
        });
      }
      return w;
    });
    reply.code(201);
    return out;
  });

  app.post(`${api}/:id/attachments`, async (req, reply) => {
    const u = requireUser(req);
    const { id } = parse(z.object({ id: uuid }), req.params);
    const w = await one<any>('SELECT id, opened_by, status FROM work_orders WHERE id = $1 AND domain = $2', [id, d]);
    if (!w) throw notFound(notFoundMsg);
    const areaId = await domainAreaId(d);
    if (w.opened_by !== u.id && !worksDomain(d, u, areaId)) throw forbidden(`Somente quem abriu a ${D.short} ou a equipe de ${D.team} pode anexar fotos.`);
    const saved: any[] = [];
    let purpose: 'abertura' | 'servico' = 'abertura';
    for await (const part of req.parts()) {
      if (part.type === 'field') {
        if (part.fieldname === 'purpose' && String(part.value) === 'servico') purpose = 'servico';
        continue;
      }
      const buf = await part.toBuffer();
      if (buf.length === 0) throw badRequest('Arquivo vazio.');
      const mime = (await fileTypeFromBuffer(buf))?.mime as string | undefined;
      if (!mime || !PHOTO_MIME.has(mime)) throw badRequest(`Envie fotos ou vídeos (${part.filename}).`);
      const fileId = crypto.randomUUID();
      const now = new Date();
      const rel = `os/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${fileId}`;
      await storage.put(rel, buf, mime);
      const filename = part.filename.replace(/[\\/\r\n"]/g, '_').slice(0, 200) || 'foto';
      try {
        await withTx(u, req.ip, async (ctx) => {
          await q(
            `INSERT INTO work_order_attachments (id, work_order_id, purpose, filename, mime, size_bytes, sha256, storage_path, uploaded_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [fileId, id, purpose, filename, mime, buf.length, crypto.createHash('sha256').update(buf).digest('hex'), rel, u.id], ctx.db);
          await event(ctx, id, 'anexou', { arquivo: filename, finalidade: purpose });
        });
      } catch (e) {
        await storage.remove(rel);
        throw e;
      }
      saved.push({ id: fileId, filename, mime, purpose });
    }
    if (!saved.length) throw badRequest('Nenhum arquivo recebido.');
    reply.code(201);
    return saved;
  });

  app.get(`${api}/files/:id`, async (req, reply) => {
    requireUser(req);
    const { id } = parse(z.object({ id: uuid }), req.params);
    const a = await one<any>('SELECT f.* FROM work_order_attachments f JOIN work_orders w ON w.id = f.work_order_id WHERE f.id = $1 AND w.domain = $2', [id, d]);
    if (!a) throw notFound('Arquivo não encontrado.');
    const data = await storage.get(a.storage_path);
    if (!data) throw notFound('Arquivo indisponível no armazenamento.');
    reply.header('Content-Type', a.mime);
    reply.header('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
    reply.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(a.filename)}`);
    // a file never changes under its id: the browser keeps it instead of downloading it again (bandwidth)
    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    return reply.send(data);
  });

  // ------------------------------------------------------------ actions

  const act = (name: string, fn: (ctx: Ctx, w: any, body: unknown, areaId: number | null) => Promise<void>) =>
    app.post(`${api}/:id/${name}`, async (req) => {
      const u = requireUser(req);
      const { id } = parse(z.object({ id: uuid }), req.params);
      const areaId = await domainAreaId(d);
      await withTx(u, req.ip, async (ctx) => fn(ctx, await loadForUpdate(ctx, d, id), req.body, areaId));
      return { ok: true };
    });
  const isTeamMember = (t: any, areaId: number | null) => t?.active && worksDomain(d, { id: t.id, role: t.role, areaId: t.area_id }, areaId);

  /** Accept (first one), join an order already being handled, or take over a hand-over addressed to me. */
  act('aceitar', async (ctx, w, _b, areaId) => {
    guardWorker(d, ctx.actor, areaId);
    assertOpen(w);
    if (w.status === 'em_analise') throw unprocessable('Esta manutenção programada ainda aguarda a aprovação do gestor de Manutenção.');
    const waiting = WO_WAITING_STATUSES.includes(w.status);
    const me = ctx.actor.id;
    const workers = await activeWorkers(ctx, w.id);
    if (workers.includes(me)) throw unprocessable(`Você já está atuando nesta ${D.short}.`);
    await assertFree(ctx, me, w.id);
    await q('INSERT INTO work_order_workers (work_order_id, user_id) VALUES ($1,$2)', [w.id, me], ctx.db);
    if (w.transfer_to === me) {
      await q(`UPDATE work_order_workers SET left_at = now(), left_reason = 'passou' WHERE work_order_id = $1 AND user_id = $2 AND left_at IS NULL`, [w.id, w.transfer_from], ctx.db);
      await q('UPDATE work_orders SET transfer_from = NULL, transfer_to = NULL WHERE id = $1', [w.id], ctx.db);
      const from = await one<{ name: string }>('SELECT name FROM users WHERE id = $1', [w.transfer_from], ctx.db);
      await event(ctx, w.id, 'assumiu', { de: from?.name });
      await notify(ctx.db, ctx.events, { userIds: [w.transfer_from], type: 'os_transferida', workOrderId: w.id, title: `${w.code}: ${ctx.actor.name} assumiu a ${D.short}` });
    } else {
      await event(ctx, w.id, waiting ? 'aceitou' : 'entrou');
    }
    if (waiting) {
      await q(`UPDATE work_orders SET status = 'em_atendimento', first_accepted_at = COALESCE(first_accepted_at, now()), suggested_to = NULL WHERE id = $1`, [w.id], ctx.db);
      await notify(ctx.db, ctx.events, {
        userIds: [w.opened_by, ...(await domainLeaders(ctx.db, areaId))], type: 'os_aceita', exceptUserId: me, workOrderId: w.id,
        title: `${w.code}: ${ctx.actor.name} está atuando`, body: w.asset_ref,
      });
    } else if (w.suggested_to === me) {
      await q('UPDATE work_orders SET suggested_to = NULL WHERE id = $1', [w.id], ctx.db);
    }
  });

  /** Leave the order. The last one to leave returns it to the queue. */
  act('devolver', async (ctx, w, body) => {
    const { motivo } = parse(reason, body);
    assertOpen(w);
    const me = ctx.actor.id;
    const workers = await activeWorkers(ctx, w.id);
    if (!workers.includes(me)) throw unprocessable(`Você não está atuando nesta ${D.short}.`);
    const last = workers.length === 1;
    await q(`UPDATE work_order_workers SET left_at = now(), left_reason = $3 WHERE work_order_id = $1 AND user_id = $2 AND left_at IS NULL`,
      [w.id, me, last ? 'devolveu' : 'saiu'], ctx.db);
    if (w.transfer_from === me) await q('UPDATE work_orders SET transfer_from = NULL, transfer_to = NULL WHERE id = $1', [w.id], ctx.db);
    if (last) {
      await endPause(ctx, w.id);
      await q(`UPDATE work_orders SET status = $2, transfer_from = NULL, transfer_to = NULL WHERE id = $1`, [w.id, w.scheduled ? 'programada' : 'aberta'], ctx.db);
      await notify(ctx.db, ctx.events, {
        userIds: [w.opened_by], type: 'os_devolvida', exceptUserId: me, workOrderId: w.id,
        title: `${w.code} voltou para a fila`, body: `${ctx.actor.name}: ${motivo}`,
      });
    }
    await event(ctx, w.id, last ? 'devolveu' : 'saiu', { motivo });
  });

  /** Hand the order over to a colleague; effective only when they accept. */
  act('passar', async (ctx, w, body, areaId) => {
    const { userId } = parse(z.object({ userId: uuid }), body);
    assertOpen(w);
    const me = ctx.actor.id;
    const workers = await activeWorkers(ctx, w.id);
    if (!workers.includes(me)) throw unprocessable(`Só quem está atuando pode passar a ${D.short}.`);
    if (userId === me || workers.includes(userId)) throw badRequest(`Escolha alguém que ainda não está na ${D.short}.`);
    const target = await one<any>('SELECT id, name, role, area_id, active FROM users WHERE id = $1', [userId], ctx.db);
    if (!isTeamMember(target, areaId)) throw badRequest(`Escolha um ${D.worker} ativo.`);
    await assertFree(ctx, userId, w.id, target.name);
    await q('UPDATE work_orders SET transfer_from = $2, transfer_to = $3 WHERE id = $1', [w.id, me, userId], ctx.db);
    await event(ctx, w.id, 'passou', { para: target.name });
    await notify(ctx.db, ctx.events, {
      userIds: [userId], type: 'os_transferida', workOrderId: w.id,
      title: `${w.code}: ${ctx.actor.name} quer passar a ${D.short} para você`, body: `${w.asset_ref}. Abra a ${D.short} e aceite para assumir.`,
    });
  });

  /** Decline (receiver) or cancel (sender) a pending hand-over. */
  act('recusar', async (ctx, w) => {
    const me = ctx.actor.id;
    if (!w.transfer_to || (w.transfer_to !== me && w.transfer_from !== me)) throw unprocessable(`Não há passagem pendente para você nesta ${D.short}.`);
    await q('UPDATE work_orders SET transfer_from = NULL, transfer_to = NULL WHERE id = $1', [w.id], ctx.db);
    const declined = w.transfer_to === me;
    await event(ctx, w.id, declined ? 'recusou' : 'cancelou_passagem');
    if (declined) await notify(ctx.db, ctx.events, { userIds: [w.transfer_from], type: 'os_transferida', workOrderId: w.id, title: `${w.code}: ${ctx.actor.name} não aceitou a passagem` });
  });

  const canHandle = async (ctx: Ctx, w: any, areaId: number | null) =>
    leadsDomain(ctx.actor, areaId) || (await activeWorkers(ctx, w.id)).includes(ctx.actor.id);

  /**
   * Adds a colleague who is working on the order too (two people on the same job). Done by whoever is on the order or
   * by the leadership; the colleague's hours count from now, or from when the work started if `desdeInicio`.
   */
  act('incluir', async (ctx, w, body, areaId) => {
    const b = parse(z.object({ userId: uuid, desdeInicio: z.boolean().default(false) }), body);
    assertOpen(w);
    if (w.status !== 'em_atendimento' && w.status !== 'pausada') throw unprocessable(`Aceite a ${D.short} antes de incluir outro ${D.worker}.`);
    if (!(await canHandle(ctx, w, areaId))) throw forbidden(`Só quem está atuando (ou a liderança) pode incluir alguém na ${D.short}.`);
    const workers = await activeWorkers(ctx, w.id);
    if (workers.includes(b.userId)) throw badRequest(`Essa pessoa já está atuando nesta ${D.short}.`);
    const t = await one<any>('SELECT id, name, role, area_id, active FROM users WHERE id = $1', [b.userId], ctx.db);
    if (!isTeamMember(t, areaId)) throw badRequest(`Escolha um ${D.worker} ativo.`);
    await assertFree(ctx, t.id, w.id, t.name);
    const since = b.desdeInicio ? (w.first_accepted_at ?? new Date()) : new Date();
    await q('INSERT INTO work_order_workers (work_order_id, user_id, joined_at) VALUES ($1,$2,$3)', [w.id, b.userId, since], ctx.db);
    if (w.transfer_to === b.userId) await q('UPDATE work_orders SET transfer_from = NULL, transfer_to = NULL WHERE id = $1', [w.id], ctx.db);
    if (w.suggested_to === b.userId) await q('UPDATE work_orders SET suggested_to = NULL WHERE id = $1', [w.id], ctx.db);
    await event(ctx, w.id, 'incluiu', { quem: t.name, ...(b.desdeInicio ? { desde: await fmtWhen(since) } : {}) });
    await notify(ctx.db, ctx.events, {
      userIds: [t.id], type: 'os_indicada', exceptUserId: ctx.actor.id, workOrderId: w.id,
      title: `${w.code}: ${ctx.actor.name} incluiu você na ${D.short}`, body: `${w.asset_ref}${w.tool_code ? ` · ${w.tool_code}` : ''}. Suas horas já estão contando.`,
    });
  });

  /** Informs or corrects the device / trim die (the maintainer often confirms the right D at the machine). */
  act('dispositivo', async (ctx, w, body, areaId) => {
    const b = parse(z.object({ toolCode: z.string().trim().max(12).nullable() }), body);
    const type = componentTool(w.component);
    if (!type) throw unprocessable(`Esta ${D.short} não é de dispositivo nem de trim die.`);
    const allowed = w.opened_by === ctx.actor.id || worksDomain(d, ctx.actor, areaId);
    if (!allowed) throw forbidden(`Só quem abriu a ${D.short} ou a equipe de ${D.team} pode alterar o ${type === 'dispositivo' ? 'dispositivo' : 'trim die'}.`);
    if (w.status === 'recusada') throw unprocessable(`Esta ${D.short} programada foi recusada pelo gestor de Manutenção.`);
    const code = await resolveTool(b.toolCode, w.component, ctx.db);
    if (code === w.tool_code) return;
    await q('UPDATE work_orders SET tool_code = $2 WHERE id = $1', [w.id, code], ctx.db);
    await event(ctx, w.id, 'dispositivo', { tipo: type === 'dispositivo' ? 'o dispositivo' : 'o trim die', de: w.tool_code, para: code ?? 'não informado' });
  });

  act('pausar', async (ctx, w, body, areaId) => {
    const { motivo } = parse(reason, body);
    if (w.status !== 'em_atendimento') throw unprocessable(`Só uma ${D.short} em atendimento pode ser pausada.`);
    if (!(await canHandle(ctx, w, areaId))) throw forbidden(`Só quem está atuando pode pausar a ${D.short}.`);
    await q('INSERT INTO work_order_pauses (work_order_id, reason, started_by) VALUES ($1,$2,$3)', [w.id, motivo, ctx.actor.id], ctx.db);
    await q(`UPDATE work_orders SET status = 'pausada' WHERE id = $1`, [w.id], ctx.db);
    await event(ctx, w.id, 'pausou', { motivo });
  });

  act('retomar', async (ctx, w, _b, areaId) => {
    if (w.status !== 'pausada') throw unprocessable(`Esta ${D.short} não está pausada.`);
    if (!(await canHandle(ctx, w, areaId))) throw forbidden(`Só quem está atuando pode retomar a ${D.short}.`);
    await endPause(ctx, w.id);
    await q(`UPDATE work_orders SET status = 'em_atendimento' WHERE id = $1`, [w.id], ctx.db);
    await event(ctx, w.id, 'retomou');
  });

  act('finalizar', async (ctx, w, body, areaId) => {
    const b = parse(z.object({
      servico: z.string().trim().min(1, d === 'ajuste' ? 'descreva a ação tomada' : 'descreva o serviço realizado').max(2000), material: optText(500),
      /** colleagues who did the job together but were not on the order: they get the hours from the start of the work */
      ajudantes: z.array(uuid).max(10).default([]),
      /** whoever did the job confirms whether the machine stood still (the opener may have answered wrong) */
      maquinaParada: z.boolean().optional(),
    }), body);
    if (w.status !== 'em_atendimento' && w.status !== 'pausada') throw unprocessable(`Só uma ${D.short} em atendimento pode ser finalizada.`);
    if (!(await canHandle(ctx, w, areaId))) throw forbidden(`Só quem está atuando pode finalizar a ${D.short}.`);
    const workers = await activeWorkers(ctx, w.id);
    for (const id of new Set(b.ajudantes)) {
      if (workers.includes(id)) continue;
      const t = await one<any>('SELECT id, name, role, area_id, active FROM users WHERE id = $1', [id], ctx.db);
      if (!isTeamMember(t, areaId)) throw badRequest(`Escolha ${D.worker}es ativos como ajudantes.`);
      await assertFree(ctx, t.id, w.id, t.name);
      const since = (await one<{ at: Date }>(
        'SELECT min(joined_at) AS at FROM work_order_workers WHERE work_order_id = $1 AND left_at IS NULL', [w.id], ctx.db))?.at ?? w.first_accepted_at ?? new Date();
      await q('INSERT INTO work_order_workers (work_order_id, user_id, joined_at) VALUES ($1,$2,$3)', [w.id, id, since], ctx.db);
      await event(ctx, w.id, 'incluiu', { quem: t.name, desde: await fmtWhen(since) });
    }
    await endPause(ctx, w.id);
    await q(`UPDATE work_order_workers SET left_at = now(), left_reason = 'finalizou' WHERE work_order_id = $1 AND left_at IS NULL`, [w.id], ctx.db);
    await q(
      `UPDATE work_orders SET status = 'finalizada', finished_at = now(), finished_by = $2, service_done = $3, material = $4,
              transfer_from = NULL, transfer_to = NULL, suggested_to = NULL, pinned = false WHERE id = $1`,
      [w.id, ctx.actor.id, b.servico, b.material], ctx.db);
    if (b.maquinaParada !== undefined && w.location_type === 'maquina' && !w.scheduled && b.maquinaParada !== w.machine_stopped) {
      // corrected at the finish: the hour reports, the OEE and the stopped-machine indicators read the right answer
      await q('UPDATE work_orders SET machine_stopped = $2 WHERE id = $1', [w.id, b.maquinaParada], ctx.db);
      await event(ctx, w.id, 'parada_corrigida', { de: w.machine_stopped ? 'parada' : 'rodando', para: b.maquinaParada ? 'parada' : 'rodando' });
    }
    await event(ctx, w.id, 'finalizou', { servico: b.servico, material: b.material });
    await audit(ctx.db, { actorId: ctx.actor.id, action: `${D.short.toLowerCase()}.finish`, entityType: 'work_order', entityId: w.id, data: { codigo: w.code }, ip: ctx.ip });
    await notify(ctx.db, ctx.events, {
      userIds: [w.opened_by, ...(await domainLeaders(ctx.db, areaId))], type: 'os_finalizada', exceptUserId: ctx.actor.id, workOrderId: w.id,
      title: `${w.code} finalizada — ${w.asset_ref}`, body: b.servico.slice(0, 200),
    });
  });

  /**
   * Cancels an order opened by mistake (not a finish): whoever opened it, the leadership of the area or the administrator,
   * with the reason, while nobody is working on it. It leaves the queue, shows in Finalizadas as cancelled and stays out
   * of the indicators.
   */
  act('cancelar', async (ctx, w, body, areaId) => {
    const { motivo } = parse(reason, body);
    if (w.opened_by !== ctx.actor.id && !leadsDomain(ctx.actor, areaId)) throw forbidden(`Só quem abriu a ${D.short} (ou a liderança de ${D.team}) pode cancelar.`);
    assertOpen(w);
    if (!WO_CANCELABLE_STATUSES.includes(w.status)) {
      throw unprocessable(`Esta ${D.short} já está em atendimento: peça para quem está atuando devolver para a fila e então cancele.`);
    }
    await q(`UPDATE work_orders SET status = 'cancelada', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3,
              pinned = false, suggested_to = NULL, transfer_from = NULL, transfer_to = NULL WHERE id = $1`, [w.id, ctx.actor.id, motivo], ctx.db);
    await event(ctx, w.id, 'cancelou', { motivo });
    await audit(ctx.db, { actorId: ctx.actor.id, action: `${D.short.toLowerCase()}.cancel`, entityType: 'work_order', entityId: w.id, data: { codigo: w.code, motivo }, ip: ctx.ip });
    // whoever was warned about it learns it no longer needs anyone
    const notified = (await q<{ user_id: string }>(`SELECT DISTINCT user_id FROM notifications WHERE work_order_id = $1`, [w.id], ctx.db)).map((r) => r.user_id);
    await notify(ctx.db, ctx.events, {
      userIds: [...notified, w.opened_by], type: 'os_cancelada', exceptUserId: ctx.actor.id, workOrderId: w.id,
      title: `${w.code} cancelada — ${w.asset_ref}`, body: `${ctx.actor.name}: ${motivo}`,
    });
  });

  /** The gestor of Manutenção approves the planned maintenance (on the asked date or another one) or refuses it. */
  act('analisar', async (ctx, w, body, areaId) => {
    if (!analyzesSchedule(ctx.actor, await approverAreaId())) throw forbidden('Somente o gestor de Manutenção aprova a manutenção programada.');
    if (w.status !== 'em_analise') throw unprocessable('Esta OS não está aguardando aprovação.');
    const b = parse(z.discriminatedUnion('decisao', [
      z.object({ decisao: z.literal('aprovar'), plannedStart: z.string().datetime({ offset: true }), plannedHours: z.number().positive().max(720), obs: optText(500) }),
      z.object({ decisao: z.literal('recusar'), motivo: z.string().trim().min(1, 'informe o motivo').max(500) }),
    ]), body);
    if (b.decisao === 'aprovar') {
      const when = await fmtWhen(b.plannedStart);
      await q(`UPDATE work_orders SET status = 'programada', planned_start = $2, planned_hours = $3, analyzed_by = $4, analyzed_at = now(), analysis_note = $5 WHERE id = $1`,
        [w.id, b.plannedStart, b.plannedHours, ctx.actor.id, b.obs], ctx.db);
      const moved = new Date(b.plannedStart).getTime() !== new Date(w.requested_start).getTime();
      await event(ctx, w.id, 'aprovou', { data: when, horas: b.plannedHours, ...(b.obs ? { obs: b.obs } : {}), ...(moved ? { pedida: await fmtWhen(w.requested_start) } : {}) });
      const team = await domainAudience(d, ctx.db, areaId);
      await notify(ctx.db, ctx.events, {
        userIds: [w.opened_by, ...team], type: 'os_programada', exceptUserId: ctx.actor.id, workOrderId: w.id,
        title: `${w.code}: manutenção programada aprovada para ${when}`,
        body: `${w.asset_ref} · ${b.plannedHours} h parada.${moved ? ' O gestor de Manutenção mudou a data pedida.' : ''}${b.obs ? ` ${b.obs}` : ''}`,
      });
    } else {
      await q(`UPDATE work_orders SET status = 'recusada', analyzed_by = $2, analyzed_at = now(), analysis_note = $3, pinned = false, suggested_to = NULL WHERE id = $1`,
        [w.id, ctx.actor.id, b.motivo], ctx.db);
      await event(ctx, w.id, 'reprovou', { motivo: b.motivo });
      await notify(ctx.db, ctx.events, {
        userIds: [w.opened_by, ...(await domainLeaders(ctx.db, areaId))], type: 'os_programada', exceptUserId: ctx.actor.id, workOrderId: w.id,
        title: `${w.code}: manutenção programada recusada pelo gestor de Manutenção`, body: b.motivo,
      });
    }
    await audit(ctx.db, { actorId: ctx.actor.id, action: `os.schedule_${b.decisao}`, entityType: 'work_order', entityId: w.id, data: { codigo: w.code }, ip: ctx.ip });
  });

  act('prioridade', async (ctx, w, body, areaId) => {
    guardLeader(d, ctx.actor, areaId);
    assertOpen(w);
    const b = parse(z.object({ priority: z.enum(WO_PRIORITIES).optional(), pinned: z.boolean().optional() }), body);
    const data: Record<string, unknown> = {};
    if (b.priority && b.priority !== w.priority) {
      await q('UPDATE work_orders SET priority = $2 WHERE id = $1', [w.id, b.priority], ctx.db);
      data.prioridade = `${WO_PRIORITY_LABELS[w.priority as WoPriority]} → ${WO_PRIORITY_LABELS[b.priority]}`;
    }
    if (b.pinned !== undefined && b.pinned !== w.pinned) {
      await q('UPDATE work_orders SET pinned = $2 WHERE id = $1', [w.id, b.pinned], ctx.db);
      data.topo = b.pinned ? 'fixada no topo da fila' : 'saiu do topo da fila';
    }
    if (Object.keys(data).length) await event(ctx, w.id, 'priorizou', data);
  });

  act('indicar', async (ctx, w, body, areaId) => {
    guardLeader(d, ctx.actor, areaId);
    assertOpen(w);
    const { userId } = parse(z.object({ userId: uuid.nullable() }), body);
    if (userId === w.suggested_to) return;
    let name: string | null = null;
    if (userId) {
      const t = await one<any>('SELECT id, name, role, area_id, active FROM users WHERE id = $1', [userId], ctx.db);
      if (!isTeamMember(t, areaId)) throw badRequest(`Escolha um ${D.worker} ativo.`);
      name = t.name;
    }
    await q('UPDATE work_orders SET suggested_to = $2 WHERE id = $1', [w.id, userId], ctx.db);
    await event(ctx, w.id, 'indicou', { para: name ?? 'ninguém' });
    if (userId) {
      await notify(ctx.db, ctx.events, {
        userIds: [userId], type: 'os_indicada', exceptUserId: ctx.actor.id, workOrderId: w.id,
        title: `${w.code} foi indicada para você`, body: `${w.asset_ref} · ${WO_PRIORITY_LABELS[w.priority as WoPriority]}. Indicada por ${ctx.actor.name}.`,
      });
    }
  });

  app.post(`${api}/:id/purge`, async (req) => {
    const u = requireUser(req);
    if (u.role !== 'admin') throw forbidden('Somente o administrador pode excluir definitivamente.');
    const { id } = parse(z.object({ id: uuid }), req.params);
    const { confirm } = parse(z.object({ confirm: z.string() }), req.body);
    const w = await one<any>('SELECT code FROM work_orders WHERE id = $1 AND domain = $2', [id, d]);
    if (!w) throw notFound(notFoundMsg);
    if (confirm.trim().toUpperCase() !== w.code) throw badRequest(`Digite ${w.code} para confirmar.`);
    const files = await withTx(u, req.ip, async (ctx) => {
      const f = await purgeWorkOrder(ctx.db, id);
      await audit(ctx.db, { actorId: u.id, action: `${D.short.toLowerCase()}.purge`, entityType: 'work_order_purged', data: { codigo: w.code }, ip: ctx.ip });
      ctx.events.push({ type: 'os.changed' });
      return f;
    });
    for (const f of files) await storage.remove(f);
    return { ok: true };
  });

  // ------------------------------------------------------------ dashboard (leadership of the domain's area only)

  const guardDashboard = async (u: SessionUser) => {
    if (!seesDomainDashboard(u, await domainAreaId(d))) throw forbidden(`O painel de ${D.title} é exclusivo dos gestores e líderes de ${D.team}.`);
  };
  const reportRows = async (from: Date, to: Date) => {
    const rows = await q(`SELECT ${LIST_COLS} FROM ${LIST_FROM} WHERE w.domain = $3 AND w.status NOT IN ('em_analise', 'recusada', 'cancelada')
        AND w.opened_at <= $2 AND (w.finished_at IS NULL OR w.finished_at >= $1) ORDER BY w.opened_at`, [from, to, d]);
    return rows.map(withTimes);
  };

  app.get(`${api}/report`, async (req) => {
    const u = requireUser(req);
    await guardDashboard(u);
    const { from, to, zone, match, shifts, shiftOfRow } = await readFilters(req);
    const f = from.toJSDate(), t = to.toJSDate();
    const all = await reportRows(f, t);
    const rows = all.filter(match);
    const ids = new Set(rows.map((r) => r.id));
    const inRange = (x: string | Date | null) => x != null && new Date(x) >= f && new Date(x) <= t;
    const opened = rows.filter((r) => inRange(r.opened_at));
    const finished = rows.filter((r) => inRange(r.finished_at));
    const hours = (msv: number) => msv / 3600_000;
    const avg = (xs: number[]) => (xs.length ? hours(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
    const now = await q<{ status: WoStatus; priority: WoPriority; machine_stopped: boolean; n: number }>(
      `SELECT status, priority, machine_stopped, count(*)::int AS n FROM work_orders WHERE domain = $1 AND status IN ('aberta', 'em_atendimento', 'pausada') GROUP BY 1, 2, 3`, [d]);
    const count = (p: (r: (typeof now)[number]) => boolean) => now.filter(p).reduce((a, r) => a + r.n, 0);
    // stopped-machine hours: opening → finish (or now) of orders opened with the machine stopped, clipped to the range
    const clip = (a: string | Date, b: string | Date | null) => Math.max(0, Math.min(t.getTime(), b ? new Date(b).getTime() : Date.now()) - Math.max(f.getTime(), new Date(a).getTime()));
    const stoppedMs = (r: any) => (r.machine_stopped ? clip(r.opened_at, r.finished_at) : 0);

    // time series: by day up to ~2 months, by week up to ~6 months, by month beyond
    const days = to.diff(from, 'days').days;
    const bucket: 'dia' | 'semana' | 'mes' = days <= 62 ? 'dia' : days <= 190 ? 'semana' : 'mes';
    const unit = bucket === 'dia' ? 'day' : bucket === 'semana' ? 'week' : 'month';
    const keyOf = (x: string | Date) => DateTime.fromJSDate(new Date(x)).setZone(zone).startOf(unit).toISODate()!;
    const keys: string[] = [];
    for (let m = from.startOf(unit); m <= to; m = m.plus({ [`${unit}s`]: 1 })) keys.push(m.toISODate()!);
    const series = keys.map((k) => {
      const o = opened.filter((r) => keyOf(r.opened_at) === k);
      const fin = finished.filter((r) => keyOf(r.finished_at) === k);
      return {
        key: k, opened: o.length, finished: fin.length,
        waitH: avg(o.filter((r) => r.first_accepted_at).map((r) => r.times.waitMs)),
        workH: avg(fin.map((r) => r.times.workMs ?? 0)),
      };
    });

    const group = (key: (r: any) => string, label: (r: any) => string) => {
      const m = new Map<string, { key: string; label: string; n: number; stoppedH: number; workMs: number[]; finished: number }>();
      for (const r of rows) {
        const k = key(r);
        const cur = m.get(k) ?? { key: k, label: label(r), n: 0, stoppedH: 0, workMs: [] as number[], finished: 0 };
        if (inRange(r.opened_at)) cur.n++;
        cur.stoppedH += hours(stoppedMs(r));
        if (inRange(r.finished_at)) { cur.finished++; cur.workMs.push(r.times.workMs ?? 0); }
        m.set(k, cur);
      }
      return [...m.values()].filter((x) => x.n || x.stoppedH || x.finished)
        .map(({ workMs, ...x }) => ({ ...x, workH: avg(workMs) }))
        .sort((a, b) => b.n - a.n || b.stoppedH - a.stoppedH);
    };
    const assets = group((r) => r.asset_ref.trim().toUpperCase(), (r) => r.asset_ref.trim())
      .sort((a, b) => b.stoppedH - a.stoppedH || b.n - a.n).slice(0, 12);
    const byCategory = group((r) => String(r.kind ?? r.reason), (r) => categoryOf(r));
    const byArea = group((r) => String(r.area_id), (r) => r.area_name);
    // maintenance on machines: was it the machine itself, a device or the trim die
    const byComponent = group((r) => r.component ?? '', (r) => (r.component ? WO_COMPONENT_LABELS[r.component as keyof typeof WO_COMPONENT_LABELS] : '')).filter((x) => x.key);
    const byPn = group((r) => r.part_number ?? '', pnLabel).filter((x) => x.key).slice(0, 15);
    // devices (D) and trim dies (T) with most orders
    const byTool = group((r) => r.tool_code ?? '', (r) => (r.tool_description ? `${r.tool_code} · ${r.tool_description}` : r.tool_code ?? '')).filter((x) => x.key).slice(0, 15);
    const withPn = opened.filter((r) => r.part_number).length;
    // shift in which each order was opened, in the order of the day
    const shiftGroups = group((r) => shiftOfRow(r) ?? '', (r) => shiftOfRow(r) ?? '');
    const offShift = shiftGroups.some((x) => x.key === OFF_SHIFT) ? [{ name: OFF_SHIFT, start: '', end: '', days: undefined, saturday: null }] : [];
    const byShift = [...shiftRanges(shifts), ...offShift].map((s) => {
      const g = shiftGroups.find((x) => x.key === s.name);
      const w = opened.filter((r) => r.first_accepted_at && shiftOfRow(r) === s.name).map((r) => r.times.waitMs);
      return { key: s.name, label: s.name, start: s.start, end: s.end, schedule: s.start ? shiftSchedule(s) : 'quando nenhum turno trabalha', n: g?.n ?? 0, stoppedH: g?.stoppedH ?? 0, finished: g?.finished ?? 0, workH: g?.workH ?? null, waitH: avg(w) };
    });

    // when problems appear: openings by weekday × hour
    const heat = Array.from({ length: 7 }, () => Array(24).fill(0) as number[]);
    for (const r of opened.filter((o) => !o.imported)) {
      const x = DateTime.fromJSDate(new Date(r.opened_at)).setZone(zone);
      heat[x.weekday - 1][x.hour]++;
    }

    const stints = (await q<any>(
      `SELECT x.work_order_id, x.user_id, u.name, x.joined_at, x.left_at FROM work_order_workers x JOIN users u ON u.id = x.user_id
        JOIN work_orders w ON w.id = x.work_order_id
        WHERE w.domain = $3 AND x.joined_at <= $2 AND (x.left_at IS NULL OR x.left_at >= $1)`, [f, t, d])).filter((s) => ids.has(s.work_order_id));
    const pausesBy = new Map<string, Interval[]>();
    const pauseReasons = new Map<string, { reason: string; n: number; hours: number }>();
    for (const p of await q<any>(
      `SELECT p.work_order_id, p.reason, p.started_at, p.ended_at FROM work_order_pauses p JOIN work_orders w ON w.id = p.work_order_id
        WHERE w.domain = $3 AND p.started_at <= $2 AND (p.ended_at IS NULL OR p.ended_at >= $1)`, [f, t, d])) {
      if (!ids.has(p.work_order_id)) continue;
      pausesBy.set(p.work_order_id, [...(pausesBy.get(p.work_order_id) ?? []), { from: p.started_at, to: p.ended_at }]);
      const cur = pauseReasons.get(p.reason) ?? { reason: p.reason, n: 0, hours: 0 };
      cur.n++;
      cur.hours += hours(clip(p.started_at, p.ended_at));
      pauseReasons.set(p.reason, cur);
    }
    const finishedBy = new Map<string, number>();
    for (const r of finished) if (r.finished_by) finishedBy.set(r.finished_by, (finishedBy.get(r.finished_by) ?? 0) + 1);
    const workers = new Map<string, { id: string; name: string; hours: number; orders: Set<string> }>();
    for (const s of stints) {
      const from_ = new Date(Math.max(f.getTime(), new Date(s.joined_at).getTime()));
      const to_ = new Date(Math.min(t.getTime(), s.left_at ? new Date(s.left_at).getTime() : Date.now()));
      const cur = workers.get(s.user_id) ?? { id: s.user_id, name: s.name, hours: 0, orders: new Set<string>() };
      cur.hours += hours(workedMs({ from: from_, to: to_ }, pausesBy.get(s.work_order_id) ?? []));
      cur.orders.add(s.work_order_id);
      workers.set(s.user_id, cur);
    }

    const waits = opened.filter((r) => r.first_accepted_at).map((r) => r.times.waitMs);
    return {
      from: from.toISODate(), to: to.toISODate(), bucket,
      now: {
        aberta: count((r) => r.status === 'aberta'), em_atendimento: count((r) => r.status === 'em_atendimento'), pausada: count((r) => r.status === 'pausada'),
        criticas: count((r) => r.priority === 'critica'), paradas: count((r) => r.machine_stopped),
      },
      totals: {
        opened: opened.length, finished: finished.length,
        stoppedOpened: opened.filter((r) => r.machine_stopped).length,
        waitH: avg(waits),
        workH: avg(finished.map((r) => r.times.workMs ?? 0)),
        totalH: avg(finished.map((r) => r.times.totalMs)),
        stoppedH: rows.reduce((a, r) => a + hours(stoppedMs(r)), 0),
        // share of orders accepted within 30 minutes of opening
        quickPct: waits.length ? waits.filter((x) => x <= 30 * 60_000).length / waits.length : null,
      },
      series,
      assets,
      byCategory,
      byArea,
      byPn,
      byShift,
      byComponent,
      byTool,
      pnCoverage: opened.length ? withPn / opened.length : null,
      heat,
      pauses: [...pauseReasons.values()].sort((a, b) => b.hours - a.hours),
      workers: [...workers.values()].map((w) => ({ id: w.id, name: w.name, hours: w.hours, orders: w.orders.size, finished: finishedBy.get(w.id) ?? 0 }))
        .sort((a, b) => b.hours - a.hours),
      filters: {
        areas: [...new Map(all.map((r) => [r.area_id, { id: r.area_id, name: r.area_name }])).values()],
        categories: [...new Map(all.map((r) => [String(r.kind ?? r.reason), { key: String(r.kind ?? r.reason), label: categoryOf(r) }])).values()],
        partNumbers: [...new Set(all.map((r) => r.part_number).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true })),
        tools: [...new Set(all.map((r) => r.tool_code).filter(Boolean))].sort(),
      },
    };
  });

  app.get(`${api}/export.xlsx`, async (req, reply) => {
    const u = requireUser(req);
    // the Excel also serves the analytical dashboard (Indicadores)
    const slug = u.areaId == null ? null : (await one<{ slug: string }>('SELECT slug FROM areas WHERE id = $1', [u.areaId]))?.slug;
    if (!orderAnalyticsDomains(u, slug, ((await getConfig()).pcp.indicators ?? []).includes(u.id)).includes(d)) await guardDashboard(u);
    const { from, to, zone, match, shiftOfRow } = await readFilters(req);
    const rows = (await reportRows(from.toJSDate(), to.toJSDate())).filter((r) => match(r) && new Date(r.opened_at) >= from.toJSDate());
    const dt = (x: string | Date | null): OutCell => ({ v: x ? DateTime.fromJSDate(new Date(x)).setZone(zone).toFormat('dd/MM/yyyy HH:mm') : null });
    const h = (msv: number | null): OutCell => ({ v: msv == null ? null : Math.round((msv / 3600_000) * 100) / 100 });
    const adj = d === 'ajuste';
    const head = [D.short, 'Status', 'Prioridade', 'Setor', 'Local', 'Máquina / montagem', ...(adj ? [] : ['Onde foi o problema', 'Dispositivo / trim die']), adj ? 'Motivo' : 'Tipo', 'Part number', ...(adj ? ['% virgem', '% moído'] : []),
      'Máquina parada', 'Problema', 'Aberta por', adj ? 'Hora da chamada' : 'Abertura', 'Turno', adj ? 'Hora inicial' : 'Primeiro aceite', adj ? 'Hora final' : 'Finalização',
      'Finalizada por', adj ? 'Ação tomada' : 'Serviço realizado', adj ? 'Observações' : 'Material', 'Espera (h)', adj ? 'Tempo de ajuste (h)' : 'Atendimento (h)', 'Pausado (h)', 'Total (h)'];
    const sheet = {
      name: D.title,
      freezeRow: 1, autoFilterRow: 1,
      widths: [15, 15, 11, 16, 11, 24, ...(adj ? [] : [16, 14]), adj ? 40 : 12, 16, ...(adj ? [9, 9] : []), 10, 50, 22, 17, 11, 17, 17, 22, 50, 30, 10, 12, 10, 10],
      rows: [
        head.map((v) => ({ v, s: 2 })),
        ...rows.map((r) => [
          { v: r.code }, { v: WO_STATUS_LABELS[r.status as WoStatus] }, { v: WO_PRIORITY_LABELS[r.priority as WoPriority] }, { v: r.area_name },
          { v: r.location_type ? WO_LOCATION_LABELS[r.location_type as WoLocation] : null }, { v: r.asset_ref }, ...(adj ? [] : [{ v: r.component ? WO_COMPONENT_LABELS[r.component as keyof typeof WO_COMPONENT_LABELS] : null }, { v: r.tool_code }]), { v: categoryOf(r) }, { v: r.part_number }, ...(adj ? [{ v: r.virgin_pct }, { v: r.regrind_pct }] : []),
          { v: r.machine_stopped ? 'Sim' : 'Não' }, { v: r.description },
          { v: r.opened_by_name }, dt(r.opened_at), { v: shiftOfRow(r) }, dt(r.first_accepted_at), dt(r.finished_at), { v: r.finished_by_name }, { v: r.service_done },
          { v: r.material }, h(r.first_accepted_at ? r.times.waitMs : null), h(r.times.workMs), h(r.times.pausedMs), h(r.finished_at ? r.times.totalMs : null),
        ] as OutCell[]),
      ],
    };
    await audit(pool, { actorId: u.id, action: `${D.short.toLowerCase()}.export`, entityType: 'work_order', data: { ordens: rows.length }, ip: req.ip });
    reply
      .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="${adj ? 'ordens-ajuste' : 'ordens-manutencao'}-${to.toISODate()}.xlsx"`)
      .header('cache-control', 'no-store');
    return reply.send(writeXlsx([sheet]));
  });
}

/** Test hook: the domain area ids are cached per process. */
export function resetMaintenanceAreaCache() {
  cachedAreaId.clear();
  cachedApprover = undefined;
}

// ------------------------------------------------------------ plant panel (Power BI style), administrator and plant manager

const panelQuery = z.object({
  domain: z.enum(WO_DOMAINS).default('manutencao'),
  year: z.coerce.number().int().min(2020).max(2100).optional(),
  month: z.coerce.number().int().min(1).max(12).optional(),
  location: z.enum(WO_LOCATIONS).optional(),
  asset: z.string().trim().max(120).optional(),
  pn: z.string().trim().max(60).optional(),
});

function plantPanelRoutes(app: FastifyInstance) {
  app.get('/api/painel', async (req) => {
    const u = requireUser(req);
    const qs = parse(panelQuery, req.query);
    const d = qs.domain;
    const areaSlug = u.areaId == null ? null : (await one<{ slug: string }>('SELECT slug FROM areas WHERE id = $1', [u.areaId]))?.slug;
    const allowed = plantPanelDomains(u, areaSlug);
    if (!allowed.length) throw forbidden('O painel da planta é exclusivo do administrador, do plant manager e dos gestores de Manutenção e Processos.');
    if (!allowed.includes(d)) throw forbidden(`Você vê apenas a janela de ${WO_DOMAIN[allowed[0]].team} do painel da planta.`);
    const { timezone: zone, shifts } = await getConfig();
    const nowDt = DateTime.now().setZone(zone);
    const year = qs.year ?? nowDt.year;
    const yStart = DateTime.fromObject({ year, month: 1, day: 1 }, { zone });
    const yEnd = yStart.endOf('year');
    const nowMs = Date.now();
    const types = qs.location ? [qs.location] : domainLocations(d);
    const places = await placeLists(domainLocations(d));
    const match = (r: any) =>
      (!qs.location || r.location_type === qs.location) &&
      (!qs.asset || r.asset_ref.trim().toUpperCase() === qs.asset.toUpperCase()) &&
      (!qs.pn || r.part_number === normalizePn(qs.pn));

    const rows = (await q(
      `SELECT ${LIST_COLS} FROM ${LIST_FROM} WHERE w.domain = $3 AND w.status NOT IN ('em_analise', 'recusada', 'cancelada')
          AND w.opened_at <= $2 AND (w.finished_at IS NULL OR w.finished_at >= $1) ORDER BY w.opened_at`,
      [yStart.toJSDate(), yEnd.toJSDate(), d])).map(withTimes).filter(match);
    const ids = new Set(rows.map((r) => r.id));
    const hours = (msv: number) => msv / 3600_000;
    const avg = (xs: number[]) => (xs.length ? hours(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
    const within = (x: string | Date | null, a: number, b: number) => x != null && new Date(x).getTime() >= a && new Date(x).getTime() <= b;
    const clip = (from: string | Date, to: string | Date | null, a: number, b: number) =>
      Math.max(0, Math.min(b, to ? new Date(to).getTime() : nowMs) - Math.max(a, new Date(from).getTime()));
    const downtime = (a: number, b: number) => rows.reduce((t, r) => t + (r.machine_stopped ? clip(r.opened_at, r.finished_at, a, b) : 0), 0);
    // equipment considered for availability: the chosen one, or every registered machine/assembly of the filter
    const units = qs.asset ? 1 : types.reduce((n, t) => n + (places[t]?.length ?? 0), 0) || 1;

    const stats = (a: number, b: number) => {
      const end = Math.min(b, nowMs);
      const opened = rows.filter((r) => within(r.opened_at, a, b));
      const finished = rows.filter((r) => within(r.finished_at, a, b));
      const stops = opened.filter((r) => r.machine_stopped).length;
      const down = downtime(a, end);
      const span = Math.max(0, end - a) * units;
      return {
        opened: opened.length, finished: finished.length, stops,
        downtimeH: hours(down),
        mttrH: avg(finished.map((r) => r.times.workMs ?? 0)),
        waitH: avg(opened.filter((r) => r.first_accepted_at).map((r) => r.times.waitMs)),
        // 24 h/day assumption: share of time the equipment was not stopped by an order
        availability: span > 0 ? Math.max(0, 1 - down / span) : null,
        mtbfH: stops ? hours(Math.max(0, span - down)) / stops : null,
        opened_rows: opened, finished_rows: finished,
      };
    };

    const months = Array.from({ length: 12 }, (_, i) => {
      const m = yStart.plus({ months: i });
      const a = m.toMillis(), b = m.endOf('month').toMillis();
      if (a > nowMs) return { month: i + 1, future: true, opened: 0, finished: 0, stops: 0, downtimeH: null, mttrH: null, waitH: null, availability: null };
      const { opened_rows: _o, finished_rows: _f, mtbfH: _m, ...x } = stats(a, b);
      return { month: i + 1, future: false, ...x };
    });

    const pStart = qs.month ? yStart.plus({ months: qs.month - 1 }) : yStart;
    const pEnd = qs.month ? pStart.endOf('month') : yEnd;
    const a = pStart.toMillis(), b = pEnd.toMillis();
    const { opened_rows, finished_rows, ...period } = stats(a, b);

    const tally = (key: (r: any) => string, label: (r: any) => string, list: any[]) => {
      const m = new Map<string, { key: string; label: string; n: number; downtimeH: number }>();
      for (const r of list) {
        const k = key(r);
        const cur = m.get(k) ?? { key: k, label: label(r), n: 0, downtimeH: 0 };
        cur.n++;
        m.set(k, cur);
      }
      for (const r of rows) {
        const cur = m.get(key(r));
        if (cur && r.machine_stopped) cur.downtimeH += hours(clip(r.opened_at, r.finished_at, a, Math.min(b, nowMs)));
      }
      return [...m.values()].sort((x, y) => y.n - x.n || y.downtimeH - x.downtimeH);
    };

    const stints = (await q<any>(
      `SELECT x.work_order_id, x.user_id, u.name, x.joined_at, x.left_at FROM work_order_workers x JOIN users u ON u.id = x.user_id
        JOIN work_orders w ON w.id = x.work_order_id WHERE w.domain = $3 AND x.joined_at <= $2 AND (x.left_at IS NULL OR x.left_at >= $1)`,
      [new Date(a), new Date(b), d])).filter((x) => ids.has(x.work_order_id));
    const pausesBy = new Map<string, Interval[]>();
    for (const p of await q<any>(
      `SELECT p.work_order_id, p.started_at, p.ended_at FROM work_order_pauses p JOIN work_orders w ON w.id = p.work_order_id
        WHERE w.domain = $1 AND p.started_at <= $3 AND (p.ended_at IS NULL OR p.ended_at >= $2)`, [d, new Date(a), new Date(b)])) {
      pausesBy.set(p.work_order_id, [...(pausesBy.get(p.work_order_id) ?? []), { from: p.started_at, to: p.ended_at }]);
    }
    const workers = new Map<string, { name: string; hours: number; orders: Set<string> }>();
    for (const x of stints) {
      const from_ = new Date(Math.max(a, new Date(x.joined_at).getTime()));
      const to_ = new Date(Math.min(b, x.left_at ? new Date(x.left_at).getTime() : nowMs));
      const cur = workers.get(x.user_id) ?? { name: x.name, hours: 0, orders: new Set<string>() };
      cur.hours += hours(workedMs({ from: from_, to: to_ }, pausesBy.get(x.work_order_id) ?? []));
      cur.orders.add(x.work_order_id);
      workers.set(x.user_id, cur);
    }

    const openNow = rows.filter((r) => r.status !== 'finalizada' && r.status !== 'programada');
    const lastStop = (await one<{ at: Date | null }>(
      `SELECT max(opened_at) AS at FROM work_orders WHERE domain = $1 AND machine_stopped AND status <> 'cancelada' AND ($2::text IS NULL OR location_type = $2)
          AND ($3::text IS NULL OR upper(trim(asset_ref)) = upper($3))`, [d, qs.location ?? null, qs.asset || null]))?.at ?? null;
    const years = (await q<{ y: number }>(`SELECT DISTINCT extract(year FROM opened_at AT TIME ZONE $1)::int AS y FROM work_orders ORDER BY 1`, [zone])).map((r) => r.y);

    return {
      domain: d, year, month: qs.month ?? null,
      years: [...new Set([...years, nowDt.year])].sort(),
      places,
      units,
      period,
      now: {
        open: openNow.length,
        waiting: openNow.filter((r) => r.status === 'aberta').length,
        stopped: openNow.filter((r) => r.machine_stopped).length,
        daysSinceStop: lastStop ? Math.floor((nowMs - new Date(lastStop).getTime()) / 86_400_000) : null,
      },
      months,
      byCategory: tally((r) => String(r.kind ?? r.reason), (r) => categoryOf(r), opened_rows),
      byAsset: tally((r) => r.asset_ref.trim().toUpperCase(), (r) => r.asset_ref.trim(), opened_rows).slice(0, 12),
      byLocation: tally((r) => r.location_type ?? 'sem', (r) => (r.location_type ? WO_LOCATION_LABELS[r.location_type as WoLocation] : 'Sem local'), opened_rows),
      byArea: tally((r) => String(r.area_id), (r) => r.area_name, opened_rows),
      byPn: tally((r) => r.part_number ?? '', pnLabel, opened_rows).filter((x) => x.key).slice(0, 12),
      byComponent: tally((r) => r.component ?? '', (r) => (r.component ? WO_COMPONENT_LABELS[r.component as keyof typeof WO_COMPONENT_LABELS] : ''), opened_rows).filter((x) => x.key),
      byShift: (() => {
        const sh = (r: any) => (r.imported ? '' : shiftOf(r.opened_at, shifts, zone) ?? '');
        const t = tally(sh, sh, opened_rows);
        const rows = shiftRanges(shifts).map((s) => ({ key: s.name, label: `${s.name} (${s.start}–${s.end})`, n: t.find((x) => x.key === s.name)?.n ?? 0, downtimeH: t.find((x) => x.key === s.name)?.downtimeH ?? 0 }));
        const off = t.find((x) => x.key === OFF_SHIFT);
        return off ? [...rows, { key: OFF_SHIFT, label: OFF_SHIFT, n: off.n, downtimeH: off.downtimeH ?? 0 }] : rows;
      })(),
      partNumbers: (await q<{ pn: string }>(`SELECT DISTINCT part_number AS pn FROM work_orders WHERE domain = $1 AND part_number IS NOT NULL`, [d]))
        .map((r) => r.pn).sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true })),
      byWorker: [...workers.values()].map((w) => ({ name: w.name, hours: w.hours, orders: w.orders.size })).sort((x, y) => y.hours - x.hours),
      finishedCount: finished_rows.length,
    };
  });
}
