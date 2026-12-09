import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { canEditFichas, canManageFichaModels, cqiItems, cqiOut, CQI_STOP_HOURS, diffValues, fichaMachineFor, headerFields, MAX_FICHA_IMAGE, samePn, withFichaDefaults,
  type CqiReading, type CqiReason, type FichaLayout, type FichaValues } from '../../../shared/fichas.js';
import { pnKey } from '../../../shared/partNumbers.js';
import { canRunSetup } from '../../../shared/pcp.js';
import { audit } from '../audit.js';
import { requireUser } from '../auth.js';
import { withTx, type SessionUser } from '../context.js';
import { one, pool, q, type Db } from '../db.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { notify } from '../notify.js';
import { generateFicha, imageSize, parseModel, readFichaValues, type FieldOverrides, type ParsedModel } from '../services/fichaTemplate.js';
import { XlsxError } from '../services/xlsx.js';
import { getConfig } from '../settings.js';
import { storage } from '../storage.js';
import { parse } from '../validation.js';
import { planMachineKey } from '../services/productionPlanImport.js';
import { planFor, roundPlan, shiftOfHour } from './productionRound.js';

/**
 * Ficha Técnica de Processo (João, 09/12/2026). Each save is a new revision (never edited); the .xlsx is generated on
 * demand from the model version the revision was made on plus its values, so it is always the same file.
 */

// ------------------------------------------------------------------ the models shipped with the system

const SEED: { file: string; name: string; machines: string[] }[] = [
  { file: 'em branco 14, 15, 16, 23.xlsx', name: 'Sopradoras 14, 15, 16 e 23', machines: ['14', '15', '16', '23'] },
  { file: 'em branco 17.xlsx', name: 'Sopradora 17', machines: ['17'] },
  { file: 'em branco 18.xlsx', name: 'Sopradora 18', machines: ['18'] },
  { file: 'em branco 2, 3, 8, 10, 12, 20, 22.xlsx', name: 'Sopradoras 2, 3, 8, 10, 12, 20 e 22', machines: ['2', '3', '8', '10', '12', '20', '22'] },
  { file: 'em branco 120T.xlsx', name: 'Injetora 120T', machines: ['120T'] },
];

async function seedDir(): Promise<string | null> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const d of [path.resolve(here, 'fichas-modelos'), path.resolve(here, '../fichas-modelos'), path.resolve(process.cwd(), 'src/fichas-modelos'), path.resolve(process.cwd(), 'server/src/fichas-modelos')]) {
    if (await fs.stat(d).then((s) => s.isDirectory(), () => false)) return d;
  }
  return null;
}

let seeded = false;
async function ensureModels(db: Db) {
  if (seeded) return;
  const n = await one<{ n: number }>('SELECT count(*)::int AS n FROM ficha_models', [], db);
  if (n!.n === 0) {
    const dir = await seedDir();
    if (!dir) return;
    for (const s of SEED) {
      const buf = await fs.readFile(path.join(dir, s.file)).catch(() => null);
      if (!buf) continue;
      const m = await one<{ id: number }>('INSERT INTO ficha_models (name, machines) VALUES ($1, $2) RETURNING id', [s.name, s.machines], db);
      await q(`INSERT INTO ficha_model_versions (model_id, version, filename, file, sha256) VALUES ($1, 1, $2, $3, $4)`,
        [m!.id, s.file, buf, crypto.createHash('sha256').update(buf).digest('hex')], db);
    }
  }
  seeded = true;
}

// ------------------------------------------------------------------ parsed models (cache)

const cache = new Map<string, ParsedModel>();
async function loadModel(versionId: number, db?: Db): Promise<{ model: ParsedModel; row: VersionRow }> {
  const row = await one<VersionRow>(`SELECT v.id, v.model_id, v.version, v.filename, v.overrides, v.overrides_rev FROM ficha_model_versions v WHERE v.id = $1`, [versionId], db);
  if (!row) throw notFound('Modelo de ficha não encontrado.');
  const key = `${row.id}:${row.overrides_rev}`;
  let model = cache.get(key);
  if (!model) {
    const f = await one<{ file: Buffer }>('SELECT file FROM ficha_model_versions WHERE id = $1', [versionId], db);
    model = parseModel(f!.file, row.overrides as FieldOverrides);
    if (cache.size >= 8) cache.delete(cache.keys().next().value!);
    cache.set(key, model);
  }
  return { model, row };
}
interface VersionRow { id: number; model_id: number; version: number; filename: string; overrides: unknown; overrides_rev: number }

// ------------------------------------------------------------------ permissions

async function access(u: SessionUser) {
  const cfg = await getConfig();
  const slug = u.areaId == null ? null : (await one<{ slug: string }>('SELECT slug FROM areas WHERE id = $1', [u.areaId]))?.slug ?? null;
  const edit = canEditFichas(u, slug, cfg.fichas.released);
  const sgi = u.role === 'admin' || cfg.fichas.notify.includes(u.id);
  const view = edit || sgi;
  // the setup team sees the ficha of the machine and PN it just changed (read only), once the fichas are released
  const read = view || (cfg.fichas.released && canRunSetup(u, slug, cfg.pcp.released));
  return { edit, sgi, view, read, manage: canManageFichaModels(u), cfg };
}
async function guard(u: SessionUser) {
  const a = await access(u);
  if (!a.view) throw forbidden('A ficha técnica de processo ainda está em desenvolvimento (só o administrador).');
  return a;
}
/** reading one ficha (also the setup team) */
async function readGuard(u: SessionUser) {
  const a = await access(u);
  if (!a.read) throw forbidden('Você não pode ver as fichas técnicas.');
  return a;
}

// ------------------------------------------------------------------ helpers

const partFields = (L: FichaLayout) => {
  const pn = L.fields.find((f) => /^PART NUMBER/i.test(f.label));
  const name = L.fields.find((f) => /^NOME DA PE/i.test(f.label));
  return { pn, name };
};
const excelSerial = (d: DateTime) => Math.round(d.startOf('day').toUTC(0, { keepLocalTime: true }).toMillis() / 86400000 + 25569);
const safeName = (s: string) => s.replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

const valuesSchema = z.record(z.string().regex(/^[A-Z]{1,3}\d{1,5}$/), z.string().max(500));
const pictureSchema = z.union([z.literal('keep'), z.null(), z.object({ dataUrl: z.string().max(Math.ceil(MAX_FICHA_IMAGE * 1.4)) })]);
const saveSchema = z.object({
  modelId: z.number().int().positive(),
  machine: z.string().trim().min(1).max(40),
  values: valuesSchema,
  description: z.string().trim().min(3, 'Descreva o que mudou nesta revisão.').max(500),
  picture: pictureSchema.optional(),
  /** revision the technician started from (null for a new ficha): another save in between is refused */
  baseRevision: z.number().int().nullable(),
  fichaId: z.number().int().positive().nullable(),
});

function decodePicture(p: { dataUrl: string }) {
  const m = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(p.dataUrl);
  if (!m) throw badRequest('A imagem do produto deve ser PNG ou JPEG.');
  const data = Buffer.from(m[2], 'base64');
  if (data.length > MAX_FICHA_IMAGE) throw badRequest('Imagem do produto grande demais (máximo 4 MB).');
  const size = imageSize(data);
  if (!size) throw badRequest('Não foi possível ler a imagem do produto.');
  return { data, ...size };
}

async function revisionHistory(fichaId: number, upTo: number, db?: Db) {
  return q<{ revision: number; description: string; created_at: Date; by: string }>(
    `SELECT r.revision, r.description, r.created_at, u.name AS by FROM ficha_revisions r JOIN users u ON u.id = r.created_by
      WHERE r.ficha_id = $1 AND r.revision <= $2 ORDER BY r.revision`, [fichaId, upTo], db);
}

/** fichas saved before the customer column (migration 039): read it from the CLIENTE field of the current revision */
let backfilled = false;
async function backfillCustomers() {
  if (backfilled) return;
  const rows = await q<{ id: number; values: FichaValues; model_version_id: number }>(
    `SELECT f.id, r."values", r.model_version_id FROM fichas f JOIN ficha_revisions r ON r.ficha_id = f.id AND r.revision = f.revision WHERE f.customer IS NULL`);
  for (const r of rows) {
    const { model } = await loadModel(r.model_version_id);
    const ref = headerFields(model.layout).customer?.ref;
    const c = ref ? r.values[ref]?.trim() : '';
    await q('UPDATE fichas SET customer = $2 WHERE id = $1', [r.id, c || '']);
  }
  backfilled = true;
}

const LIST = `SELECT f.id, f.model_id, m.name AS model_name, f.machine, f.part_number, f.part_name, f.customer, f.revision, f.updated_at, u.name AS updated_by_name,
    r.out_of_range, r.sgi_at, r.description AS last_description
  FROM fichas f JOIN ficha_models m ON m.id = f.model_id LEFT JOIN users u ON u.id = f.updated_by
  LEFT JOIN ficha_revisions r ON r.ficha_id = f.id AND r.revision = f.revision
  WHERE f.active`;

export async function fichaRoutes(app: FastifyInstance) {
  // ---- list of fichas and models
  app.get('/api/fichas', async (req) => {
    const u = requireUser(req);
    const a = await guard(u);
    await ensureModels(pool);
    await backfillCustomers();
    const fichas = await q(`${LIST} ORDER BY f.updated_at DESC`);
    const models = await q(`SELECT m.id, m.name, m.machines, m.active,
        (SELECT v.id FROM ficha_model_versions v WHERE v.model_id = m.id ORDER BY v.version DESC LIMIT 1) AS version_id,
        (SELECT v.version FROM ficha_model_versions v WHERE v.model_id = m.id ORDER BY v.version DESC LIMIT 1) AS version,
        (SELECT v.overrides_rev FROM ficha_model_versions v WHERE v.model_id = m.id ORDER BY v.version DESC LIMIT 1) AS overrides_rev
      FROM ficha_models m ORDER BY m.id`);
    return { fichas, models, canEdit: a.edit, canSgi: a.sgi, canManage: a.manage };
  });

  // ---- layout of a model version (immutable per overrides_rev: cached by the browser)
  app.get('/api/fichas/models/versions/:vid/layout', async (req, reply) => {
    await readGuard(requireUser(req));
    const { vid } = parse(z.object({ vid: z.coerce.number().int() }), req.params);
    const { model, row } = await loadModel(vid);
    const { r } = parse(z.object({ r: z.coerce.number().int().optional() }), req.query);
    if (r === row.overrides_rev) reply.header('cache-control', 'private, max-age=31536000, immutable');
    else reply.header('cache-control', 'no-cache');
    return { versionId: row.id, version: row.version, overridesRev: row.overrides_rev, layout: model.layout, parts: { pn: partFields(model.layout).pn?.ref ?? null, name: partFields(model.layout).name?.ref ?? null } };
  });
  app.get('/api/fichas/models/versions/:vid/media/:key', async (req, reply) => {
    await readGuard(requireUser(req));
    const { vid, key } = parse(z.object({ vid: z.coerce.number().int(), key: z.string().max(20) }), req.params);
    const { model } = await loadModel(vid);
    const m = model.media.get(key);
    const buf = m ? model.files.get(m.path)?.() : undefined;
    if (!m || !buf) throw notFound('Imagem não encontrada.');
    return reply.header('content-type', m.mime).header('cache-control', 'private, max-age=31536000, immutable').send(buf);
  });

  // ---- one ficha: current values and the revision list
  app.get('/api/fichas/:id', async (req) => {
    await readGuard(requireUser(req));
    const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
    const f = await one<any>(`${LIST} AND f.id = $1`, [id]);
    if (!f) throw notFound('Ficha não encontrada.');
    const revisions = await q(`SELECT r.id, r.revision, r.model_version_id, r.description, r.changes, r.out_of_range, r.created_at, u.name AS created_by_name,
        r.sgi_at, s.name AS sgi_by_name, r.picture_path IS NOT NULL AS has_picture
      FROM ficha_revisions r JOIN users u ON u.id = r.created_by LEFT JOIN users s ON s.id = r.sgi_by WHERE r.ficha_id = $1 ORDER BY r.revision DESC`, [id]);
    const cur = await one<{ values: FichaValues; model_version_id: number; overrides_rev: number }>(
      'SELECT r."values", r.model_version_id, v.overrides_rev FROM ficha_revisions r JOIN ficha_model_versions v ON v.id = r.model_version_id WHERE r.ficha_id = $1 AND r.revision = $2', [id, f.revision]);
    return { ficha: f, revisions, values: cur?.values ?? {}, modelVersionId: cur?.model_version_id, overridesRev: cur?.overrides_rev ?? 0 };
  });
  app.get('/api/fichas/:id/revisions/:rev', async (req) => {
    await readGuard(requireUser(req));
    const { id, rev } = parse(z.object({ id: z.coerce.number().int(), rev: z.coerce.number().int() }), req.params);
    const r = await one<any>('SELECT revision, "values", model_version_id, changes, description FROM ficha_revisions WHERE ficha_id = $1 AND revision = $2', [id, rev]);
    if (!r) throw notFound('Revisão não encontrada.');
    return r;
  });
  app.get('/api/fichas/:id/revisions/:rev/picture', async (req, reply) => {
    await readGuard(requireUser(req));
    const { id, rev } = parse(z.object({ id: z.coerce.number().int(), rev: z.coerce.number().int() }), req.params);
    const r = await one<{ picture_path: string | null; picture_mime: string | null }>('SELECT picture_path, picture_mime FROM ficha_revisions WHERE ficha_id = $1 AND revision = $2', [id, rev]);
    const buf = r?.picture_path ? await storage.get(r.picture_path) : null;
    if (!buf) throw notFound('Imagem não encontrada.');
    return reply.header('content-type', r!.picture_mime ?? 'image/jpeg').header('cache-control', 'private, max-age=31536000, immutable').send(buf);
  });

  // ---- the Excel file of a revision, in the company model
  app.get('/api/fichas/:id/revisions/:rev/xlsx', async (req, reply) => {
    await guard(requireUser(req));
    const { id, rev } = parse(z.object({ id: z.coerce.number().int(), rev: z.coerce.number().int() }), req.params);
    const r = await one<any>(`SELECT r.*, f.part_number FROM ficha_revisions r JOIN fichas f ON f.id = r.ficha_id WHERE r.ficha_id = $1 AND r.revision = $2`, [id, rev]);
    if (!r) throw notFound('Revisão não encontrada.');
    const { model } = await loadModel(r.model_version_id);
    const cfg = await getConfig();
    const history = (await revisionHistory(id, rev)).map((h) => ({
      revision: h.revision, description: h.description, by: h.by,
      dateSerial: excelSerial(DateTime.fromJSDate(h.created_at).setZone(cfg.timezone)),
    }));
    let picture: { data: Buffer; mime: string; width: number; height: number } | null = null;
    if (r.picture_path) {
      const data = await storage.get(r.picture_path);
      const size = data ? imageSize(data) : null;
      if (data && size) picture = { data, ...size };
    }
    const buf = generateFicha(model, {
      values: r.values, machine: r.machine, revision: r.revision,
      dateSerial: excelSerial(DateTime.fromJSDate(r.created_at).setZone(cfg.timezone)), history, picture,
    });
    const name = safeName(`FT Máquina ${r.machine} - ${r.part_number} - Rev ${String(r.revision).padStart(2, '0')}`) + '.xlsx';
    return reply
      .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="${name.normalize('NFD').replace(/[^\x20-\x7e]/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`)
      .header('cache-control', 'no-store')
      .send(buf);
  });

  // ---- save: a new ficha or a new revision of one
  app.post('/api/fichas', { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const u = requireUser(req);
    const a = await guard(u);
    if (!a.edit) throw forbidden('Você não pode alterar fichas técnicas.');
    const body = parse(saveSchema, req.body);
    const ver = await one<{ id: number }>('SELECT id FROM ficha_model_versions WHERE model_id = $1 ORDER BY version DESC LIMIT 1', [body.modelId]);
    const mdl = await one<{ machines: string[]; active: boolean; name: string }>('SELECT machines, active, name FROM ficha_models WHERE id = $1', [body.modelId]);
    if (!ver || !mdl) throw notFound('Modelo de ficha não encontrado.');
    if (!mdl.machines.some((m) => m.toLowerCase() === body.machine.toLowerCase())) throw badRequest(`A máquina ${body.machine} não usa o modelo "${mdl.name}".`);
    const { model } = await loadModel(ver.id);
    const L = model.layout;
    const known = new Map(L.fields.map((f) => [f.ref, f]));
    const values: FichaValues = {};
    for (const [ref, v] of Object.entries(withFichaDefaults(L, body.values))) if (known.has(ref) && v.trim() !== '') values[ref] = v.trim();
    const { pn, name } = partFields(L);
    const customerRef = headerFields(L).customer?.ref;
    const customer = customerRef ? values[customerRef]?.trim() || null : null;
    const partNumber = pn ? values[pn.ref]?.trim() : '';
    if (!partNumber) throw badRequest('Preencha o PART NUMBER da ficha.');
    const partName = name ? values[name.ref]?.trim() ?? null : null;
    const machine = mdl.machines.find((m) => m.toLowerCase() === body.machine.toLowerCase())!;

    const pic = body.picture && body.picture !== 'keep' ? decodePicture(body.picture) : null;
    let picturePath: string | null = null;
    if (pic) {
      picturePath = `fichas/${crypto.randomUUID()}.${pic.mime === 'image/png' ? 'png' : 'jpg'}`;
      await storage.put(picturePath, pic.data, pic.mime);
    }

    const saved = await withTx(u, req.ip, async (ctx) => {
      let fichaId = body.fichaId;
      let prev: { revision: number; values: FichaValues; model_version_id: number; picture_path: string | null; picture_mime: string | null } | null = null;
      if (fichaId) {
        const f = await one<{ id: number; revision: number; machine: string; part_number: string }>('SELECT id, revision, machine, part_number FROM fichas WHERE id = $1 AND active FOR UPDATE', [fichaId], ctx.db);
        if (!f) throw notFound('Ficha não encontrada.');
        if (body.baseRevision !== f.revision) throw conflict(`Outra pessoa salvou a revisão ${f.revision} desta ficha enquanto você editava. Abra a ficha de novo para ver as mudanças.`, 'revisao_desatualizada');
        prev = (await one<any>('SELECT revision, "values", model_version_id, picture_path, picture_mime FROM ficha_revisions WHERE ficha_id = $1 AND revision = $2', [fichaId, f.revision], ctx.db))!;
        const dup = await one('SELECT 1 FROM fichas WHERE active AND id <> $1 AND lower(machine) = lower($2) AND lower(part_number) = lower($3)', [fichaId, machine, partNumber], ctx.db);
        if (dup) throw conflict(`Já existe uma ficha da máquina ${machine} para o PN ${partNumber}.`);
      } else {
        const dup = await one<{ id: number }>('SELECT id FROM fichas WHERE active AND lower(machine) = lower($1) AND lower(part_number) = lower($2)', [machine, partNumber], ctx.db);
        if (dup) throw conflict(`Já existe uma ficha da máquina ${machine} para o PN ${partNumber}. Abra-a na lista para criar uma nova revisão.`, 'ficha_existe');
      }
      const changes = prev ? diffValues(L, prev.values, values) : [];
      const keepPicture = body.picture === 'keep' || body.picture === undefined;
      const picPath = pic ? picturePath : keepPicture ? prev?.picture_path ?? null : null;
      const picMime = pic ? pic.mime : keepPicture ? prev?.picture_mime ?? null : null;
      if (prev && !changes.length && picPath === prev.picture_path && machine.toLowerCase() === (await one<{ machine: string }>('SELECT machine FROM fichas WHERE id = $1', [fichaId], ctx.db))!.machine.toLowerCase()) {
        throw badRequest('Nada mudou em relação à revisão atual.');
      }
      const revision = prev ? prev.revision + 1 : 0;
      if (!fichaId) {
        fichaId = (await one<{ id: number }>(`INSERT INTO fichas (model_id, machine, part_number, part_name, customer, revision, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,0,$6,$6) RETURNING id`,
          [body.modelId, machine, partNumber, partName, customer, u.id], ctx.db))!.id;
      } else {
        await q('UPDATE fichas SET model_id = $2, machine = $3, part_number = $4, part_name = $5, revision = $6, updated_by = $7, customer = $8, updated_at = now() WHERE id = $1',
          [fichaId, body.modelId, machine, partNumber, partName, revision, u.id, customer], ctx.db);
      }
      const outOfRange = changes.filter((c) => c.outOfPrevious).length;
      await q(`INSERT INTO ficha_revisions (ficha_id, revision, model_version_id, machine, "values", description, changes, out_of_range, picture_path, picture_mime, created_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [fichaId, revision, ver.id, machine, JSON.stringify(values), body.description, JSON.stringify(changes), outOfRange, picPath, picMime, u.id], ctx.db);
      await audit(ctx.db, { actorId: u.id, action: prev ? 'ficha.revisao' : 'ficha.criada', entityType: 'ficha', entityId: fichaId, ip: req.ip,
        data: { maquina: machine, pn: partNumber, revisao: revision, descricao: body.description, alteracoes: changes.length, fora_da_faixa_anterior: outOfRange } });
      const to = a.cfg.fichas.notify.length ? a.cfg.fichas.notify
        : (await q<{ id: string }>(`SELECT id FROM users WHERE active AND role = 'admin'`, [], ctx.db)).map((x) => x.id);
      const what = prev ? `${changes.length} parâmetro${changes.length === 1 ? '' : 's'} alterado${changes.length === 1 ? '' : 's'}` : 'ficha nova';
      await notify(ctx.db, ctx.events, {
        userIds: to, exceptUserId: u.id, type: 'ficha_atualizada', link: `/fichas?id=${fichaId}`,
        title: `Ficha técnica Máq. ${machine} · ${partNumber} · Rev ${String(revision).padStart(2, '0')}`,
        body: `${u.name}: ${what}${outOfRange ? ` (${outOfRange} fora da faixa da revisão anterior)` : ''}. ${body.description}`.slice(0, 400),
      });
      ctx.events.push({ type: 'fichas.changed' });
      return { id: fichaId, revision, changes, outOfRange };
    }).catch(async (e) => {
      if (picturePath) await storage.remove(picturePath).catch(() => {});
      throw e;
    });
    return saved;
  });

  // ---- name and customer of a PN: an earlier ficha of the PN, else the PN register (Cadastros)
  app.get('/api/fichas/pn-info', async (req) => {
    await guard(requireUser(req));
    const { pn: typed } = parse(z.object({ pn: z.string().trim().min(3).max(120) }), req.query);
    // co-products are written "A / B": the first PN names the part
    const pn = typed.split('/')[0].trim();
    const fichas = await q<{ part_number: string; part_name: string | null; customer: string | null }>(
      `SELECT part_number, part_name, customer FROM fichas WHERE active ORDER BY updated_at DESC`);
    const f = fichas.find((x) => samePn(x.part_number, pn) && (x.part_name || x.customer));
    if (f) return { name: f.part_name || null, customer: f.customer || null, source: 'ficha' };
    const key = pnKey(pn);
    const base = key.replace(/^(\d{8,})[A-Z]{1,2}$/, '$1');
    const r = await one<{ description: string | null; customer: string | null }>(
      `SELECT description, customer FROM part_numbers WHERE active AND upper(regexp_replace(code, '[^0-9A-Za-z]', '', 'g')) IN ($1, $2)
        ORDER BY (upper(regexp_replace(code, '[^0-9A-Za-z]', '', 'g')) = $1) DESC, (description IS NOT NULL) DESC LIMIT 1`, [key, base]);
    return r ? { name: r.description, customer: r.customer, source: 'cadastro' } : { name: null, customer: null, source: null };
  });

  // ---- the processista's day: machines and PNs running today, their ficha and whether the CQI is due
  app.get('/api/fichas/hoje', async (req) => {
    const u = requireUser(req);
    const a = await guard(u);
    await ensureModels(pool);
    const zone = a.cfg.timezone;
    const now = DateTime.now().setZone(zone);
    const shift = shiftOfHour(now, a.cfg.shifts, zone);
    const date = shift?.date ?? now.toISODate()!;
    const dayStart = DateTime.fromISO(date, { zone }).startOf('day');
    const models = await q<{ machines: string[] }>('SELECT machines FROM ficha_models WHERE active');
    const fichaMachines = models.flatMap((m) => m.machines);
    const rows = new Map<string, { machine: string; pn: string; now: boolean; sources: Set<string> }>();
    const add = (machine: string, pn: string, source: string, running = false) => {
      if (!machine?.trim() || !pn?.trim()) return;
      const k = `${planMachineKey(machine)}|${pnKey(pn)}`;
      const r = rows.get(k) ?? { machine: machine.trim(), pn: pn.trim(), now: false, sources: new Set<string>() };
      r.sources.add(source);
      if (running) r.now = true;
      rows.set(k, r);
    };
    // what runs this hour (plan corrected by the setups), then the day's plan, what was launched and the setups of the day
    try {
      const rp = await roundPlan(now.startOf('hour').plus({ hours: 1 }), zone, a.cfg.shifts);
      for (const r of rp.rows) add(r.machine, r.pn, r.source === 'setup' ? 'setup' : 'plano', true);
    } catch { /* the hour's plan is a bonus: the day's lists below still work */ }
    const plan = await planFor(date);
    if (plan) for (const it of await q<{ machine: string; pn: string }>('SELECT machine, pn FROM production_plan_items WHERE plan_id = $1 ORDER BY seq NULLS LAST, id', [plan.id])) add(it.machine, it.pn, 'plano');
    for (const e of await q<{ machine: string; pn: string }>('SELECT DISTINCT machine, pn FROM production_entries WHERE period_start >= $1', [dayStart.toJSDate()])) add(e.machine, e.pn, 'apontamento');
    for (const st of await q<{ machine: string; pn: string }>(
      `SELECT machine, pn FROM setups WHERE status IN ('em_andamento', 'aguardando_producao', 'finalizado') AND COALESCE(finished_at, started_at) >= $1`, [dayStart.toJSDate()])) {
      for (const x of st.pn.split('/')) add(st.machine, x, 'setup');
    }

    // what each machine runs now wins over the rest of the day (João, 09/12/2026: máquina 3 changed 649/650 → 441 this
    // morning, the old PNs must leave the list)
    const nowMachines = new Set([...rows.values()].filter((r) => r.now).map((r) => planMachineKey(r.machine)));
    for (const [k, r] of rows) if (!r.now && nowMachines.has(planMachineKey(r.machine))) rows.delete(k);

    // co-products (same mould, "A / B"): one card and one ficha. Pairs from the co-product list and the setups
    const parent = new Map<string, string>();
    const raw = new Map<string, string>();
    const find = (k: string): string => { const p = parent.get(k) ?? k; if (p === k) return k; const r = find(p); parent.set(k, r); return r; };
    const union = (list: string[]) => {
      const keys = list.map((x) => { const k = pnKey(x); if (!raw.has(k)) raw.set(k, x.trim()); return k; }).filter(Boolean);
      for (const k of keys.slice(1)) { const a = find(keys[0]), b = find(k); if (a !== b) parent.set(b, a); }
    };
    for (const c of await q<{ main_pn: string; co_pn: string }>('SELECT main_pn, co_pn FROM coproducts')) union([c.main_pn, c.co_pn]);
    for (const c of await q<{ pn: string }>(`SELECT pn FROM setups WHERE pn LIKE '%/%' UNION SELECT from_pn FROM setups WHERE from_pn LIKE '%/%'`)) union(c.pn.split('/'));
    const members = (pn: string) => {
      const root = find(pnKey(pn));
      const all = [...raw.keys()].filter((k) => find(k) === root).map((k) => raw.get(k)!);
      return all.length > 1 ? all.sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true })) : [pn];
    };
    const merged = new Map<string, { machine: string; pn: string; pns: string[]; now: boolean; sources: Set<string> }>();
    for (const r of rows.values()) {
      const pns = members(r.pn);
      const k = `${planMachineKey(r.machine)}|${find(pnKey(r.pn))}`;
      const m = merged.get(k) ?? { machine: r.machine, pn: pns.join(' / '), pns, now: false, sources: new Set<string>() };
      m.now ||= r.now;
      for (const x of r.sources) m.sources.add(x);
      merged.set(k, m);
    }

    const fichas = await q<{ id: number; machine: string; part_number: string; part_name: string | null; customer: string | null; revision: number }>(
      'SELECT id, machine, part_number, part_name, customer, revision FROM fichas WHERE active');
    // the CQI: last one of each ficha × machine, setups finished and long stops since then
    const since = dayStart.minus({ days: 1 }).toJSDate();
    const last = await q<{ ficha_id: number; mk: string; created_at: Date; by: string; kind: string; shift_date: string; shift: number | null }>(
      `SELECT DISTINCT ON (c.ficha_id, upper(replace(c.machine, ' ', ''))) c.ficha_id, upper(replace(c.machine, ' ', '')) AS mk, c.created_at, u.name AS by, c.kind,
              to_char(c.shift_date, 'YYYY-MM-DD') AS shift_date, c.shift
         FROM ficha_cqi c JOIN users u ON u.id = c.created_by ORDER BY c.ficha_id, upper(replace(c.machine, ' ', '')), c.created_at DESC`);
    const setupsDone = await q<{ machine: string; pn: string; finished_at: Date }>(
      `SELECT machine, pn, finished_at FROM setups WHERE finished_at >= $1 AND status <> 'cancelado'`, [since]);
    const stops = await q<{ asset_ref: string; opened_at: Date; finished_at: Date }>(
      `SELECT asset_ref, opened_at, finished_at FROM work_orders WHERE machine_stopped AND finished_at >= $1 AND finished_at - opened_at >= make_interval(hours => $2)
         AND status NOT IN ('cancelada', 'recusada')`, [since, CQI_STOP_HOURS]);

    const out = [...merged.values()].map((r) => {
      const fm = fichaMachineFor(r.machine, fichaMachines);
      if (!fm) return null;
      const f = fichas.find((x) => x.machine.toLowerCase() === fm.toLowerCase() && r.pns.some((p) => samePn(x.part_number, p))) ?? null;
      const mk = planMachineKey(r.machine);
      let due: CqiReason | null = null;
      let dueAt: Date | null = null;
      const l = f ? last.find((x) => x.ficha_id === f.id && planMachineKey(x.mk) === mk) : undefined;
      if (f) {
        const after = l ? new Date(l.created_at).getTime() : 0;
        const setup = setupsDone.filter((x) => planMachineKey(x.machine) === mk && new Date(x.finished_at).getTime() > after && x.pn.split('/').some((p) => r.pns.some((q2) => pnKey(q2) === pnKey(p)) || samePn(f.part_number, p)))
          .sort((x, y) => +new Date(y.finished_at) - +new Date(x.finished_at))[0];
        const stop = stops.filter((x) => planMachineKey(x.asset_ref) === mk && new Date(x.finished_at).getTime() > after)
          .sort((x, y) => +new Date(y.finished_at) - +new Date(x.finished_at))[0];
        if (setup) { due = 'setup'; dueAt = setup.finished_at; }
        else if (stop) { due = 'parada'; dueAt = stop.finished_at; }
        else if (shift && (!l || l.shift_date !== shift.date || l.shift !== shift.index)) due = 'turno';
      }
      return {
        machine: r.machine, pn: r.pn, now: r.now, sources: [...r.sources], fichaMachine: fm,
        ficha: f ? { id: f.id, partNumber: f.part_number, partName: f.part_name, customer: f.customer || null, revision: f.revision } : null,
        cqi: { last: l ? { at: l.created_at, by: l.by, kind: l.kind } : null, due, dueAt },
      };
    }).filter((x): x is NonNullable<typeof x> => !!x);
    out.sort((x, y) => Number(y.now) - Number(x.now) || x.machine.localeCompare(y.machine, 'pt-BR', { numeric: true }) || x.pn.localeCompare(y.pn));
    return { date, shift: shift ? { index: shift.index, name: shift.name } : null, plan: plan ? { date: plan.plan_date } : null, rows: out };
  });

  // ---- the ficha of a machine and PN (the setup team opens it when the change is done)
  app.get('/api/fichas/para-setup', async (req) => {
    await readGuard(requireUser(req));
    const { machine, pn } = parse(z.object({ machine: z.string().trim().min(1).max(60), pn: z.string().trim().min(1).max(120) }), req.query);
    const models = await q<{ machines: string[] }>('SELECT machines FROM ficha_models WHERE active');
    const fm = fichaMachineFor(machine, models.flatMap((m) => m.machines));
    if (!fm) return { id: null };
    const fichas = await q<{ id: number; machine: string; part_number: string }>('SELECT id, machine, part_number FROM fichas WHERE active AND lower(machine) = lower($1)', [fm]);
    const pns = pn.split('/');
    const f = fichas.find((x) => pns.some((p) => samePn(x.part_number, p)));
    return { id: f?.id ?? null };
  });

  // ---- CQI-23 check list: the technician reads the machine and types the values; the limits come from the ficha
  const cqiSchema = z.object({
    machine: z.string().trim().min(1).max(60),
    kind: z.enum(['P', 'L']),
    reason: z.enum(['turno', 'parada', 'setup', 'outro']),
    plantTemp: z.number().min(-20).max(80).nullable(),
    readings: z.record(z.string().regex(/^[A-Z]{1,3}\d{1,5}$/), z.string().trim().max(40)),
    note: z.string().trim().max(500).nullish(),
  });
  app.post('/api/fichas/:id/cqi', async (req) => {
    const u = requireUser(req);
    const a = await guard(u);
    if (!a.edit) throw forbidden('Só o processista preenche o CQI.');
    const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
    const b = parse(cqiSchema, req.body);
    const f = await one<{ id: number; revision: number; machine: string; part_number: string }>('SELECT id, revision, machine, part_number FROM fichas WHERE id = $1 AND active', [id]);
    if (!f) throw notFound('Ficha não encontrada.');
    const models = await q<{ machines: string[] }>('SELECT machines FROM ficha_models WHERE active');
    const fm = fichaMachineFor(b.machine, models.flatMap((m) => m.machines));
    if (!fm || fm.toLowerCase() !== f.machine.toLowerCase()) throw badRequest(`A máquina ${b.machine} não usa esta ficha (máquina ${f.machine}).`);
    const rev = (await one<{ values: FichaValues; model_version_id: number }>('SELECT "values", model_version_id FROM ficha_revisions WHERE ficha_id = $1 AND revision = $2', [id, f.revision]))!;
    const { model } = await loadModel(rev.model_version_id);
    const items = cqiItems(model.layout, rev.values).filter((it) => it.nom !== '');
    if (!items.length) throw badRequest('Esta ficha não tem parâmetros para o CQI (preencha os nominais da ficha).');
    const missing = items.filter((it) => !(b.readings[it.ref] ?? '').trim());
    if (missing.length) throw badRequest(`Falta o valor lido de: ${missing.slice(0, 4).map((m) => m.label).join(', ')}${missing.length > 4 ? ` e mais ${missing.length - 4}` : ''}.`);
    const readings: CqiReading[] = items.map((it) => {
      const value = b.readings[it.ref].trim();
      const out = cqiOut(value, it.min, it.max);
      return { ...it, value, ...(out ? { out } : {}) };
    });
    const outOfRange = readings.filter((r) => r.out).length;
    const zone = a.cfg.timezone;
    const now = DateTime.now().setZone(zone);
    const sh = shiftOfHour(now, a.cfg.shifts, zone);
    return withTx(u, req.ip, async (ctx) => {
      const row = await one<{ id: number; created_at: Date }>(
        `INSERT INTO ficha_cqi (ficha_id, revision, machine, part_number, shift_date, shift, kind, reason, plant_temp, readings, out_of_range, note, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id, created_at`,
        [id, f.revision, b.machine, f.part_number, sh?.date ?? now.toISODate(), sh?.index ?? null, b.kind, b.reason, b.plantTemp, JSON.stringify(readings), outOfRange, b.note || null, u.id], ctx.db);
      await audit(ctx.db, { actorId: u.id, action: 'ficha.cqi', entityType: 'ficha', entityId: id, ip: req.ip,
        data: { maquina: b.machine, pn: f.part_number, tipo: b.kind, motivo: b.reason, fora_da_tolerancia: outOfRange } });
      if (outOfRange) {
        const to = a.cfg.fichas.notify.length ? a.cfg.fichas.notify : (await q<{ id: string }>(`SELECT id FROM users WHERE active AND role = 'admin'`, [], ctx.db)).map((x) => x.id);
        await notify(ctx.db, ctx.events, {
          userIds: to, exceptUserId: u.id, type: 'ficha_atualizada', link: `/fichas?id=${id}&aba=cqi`,
          title: `CQI fora da tolerância · Máq. ${b.machine} · ${f.part_number}`,
          body: `${u.name}: ${readings.filter((r) => r.out).slice(0, 4).map((r) => `${r.label} ${r.value} (${r.min ?? '—'} a ${r.max ?? '—'})`).join('; ')}${b.note ? `. ${b.note}` : ''}`.slice(0, 400),
        });
      }
      ctx.events.push({ type: 'fichas.changed' });
      return { id: row!.id, outOfRange };
    });
  });
  app.get('/api/fichas/:id/cqi', async (req) => {
    await guard(requireUser(req));
    const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
    const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
    const { from, to } = parse(z.object({ from: day.optional(), to: day.optional() }), req.query);
    const cfg = await getConfig();
    const today = DateTime.now().setZone(cfg.timezone).toISODate()!;
    const f = from ?? DateTime.fromISO(today).minus({ days: 30 }).toISODate()!;
    const t = to ?? today;
    const rows = await q(`SELECT c.id, c.revision, c.machine, c.part_number, to_char(c.shift_date, 'YYYY-MM-DD') AS shift_date, c.shift, c.kind, c.reason,
        c.plant_temp::float AS plant_temp, c.readings, c.out_of_range, c.note, c.created_at, u.name AS created_by_name
      FROM ficha_cqi c JOIN users u ON u.id = c.created_by
      WHERE c.ficha_id = $1 AND c.shift_date BETWEEN $2::date AND $3::date ORDER BY c.created_at DESC LIMIT 500`, [id, f, t]);
    return { from: f, to: t, rows };
  });

  // ---- the administrator removes a ficha (tests, duplicates): it leaves the lists; revisions and CQIs stay in the database
  app.delete('/api/fichas/:id', async (req) => {
    const u = requireUser(req);
    if (!(await access(u)).manage) throw forbidden('Só o administrador exclui fichas.');
    const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
    return withTx(u, req.ip, async (ctx) => {
      const f = await one<{ machine: string; part_number: string }>('UPDATE fichas SET active = false, updated_by = $2, updated_at = now() WHERE id = $1 AND active RETURNING machine, part_number', [id, u.id], ctx.db);
      if (!f) throw notFound('Ficha não encontrada.');
      await audit(ctx.db, { actorId: u.id, action: 'ficha.excluida', entityType: 'ficha', entityId: id, ip: req.ip, data: { maquina: f.machine, pn: f.part_number } });
      ctx.events.push({ type: 'fichas.changed' });
      return { ok: true };
    });
  });

  // ---- mark a revision as uploaded to the SGI
  app.post('/api/fichas/:id/revisions/:rev/sgi', async (req) => {
    const u = requireUser(req);
    const a = await guard(u);
    if (!a.sgi) throw forbidden('Só quem sobe as fichas para o SGI marca o envio.');
    const { id, rev } = parse(z.object({ id: z.coerce.number().int(), rev: z.coerce.number().int() }), req.params);
    const { done } = parse(z.object({ done: z.boolean() }), req.body);
    return withTx(u, req.ip, async (ctx) => {
      const r = await one<{ id: number }>(`UPDATE ficha_revisions SET sgi_at = ${done ? 'now()' : 'NULL'}, sgi_by = ${done ? '$3' : 'NULL'} WHERE ficha_id = $1 AND revision = $2 RETURNING id`,
        done ? [id, rev, u.id] : [id, rev], ctx.db);
      if (!r) throw notFound('Revisão não encontrada.');
      await audit(ctx.db, { actorId: u.id, action: done ? 'ficha.sgi' : 'ficha.sgi_desfeito', entityType: 'ficha', entityId: id, ip: req.ip, data: { revisao: rev } });
      ctx.events.push({ type: 'fichas.changed' });
      return { ok: true };
    });
  });

  // ---- bring an existing filled ficha (.xlsx of the same model) into the form; nothing is saved
  app.post('/api/fichas/importar', async (req) => {
    const u = requireUser(req);
    const a = await guard(u);
    if (!a.edit) throw forbidden('Você não pode alterar fichas técnicas.');
    const { modelId } = parse(z.object({ modelId: z.coerce.number().int().positive() }), req.query);
    const buf = await readFile(req);
    const ver = await one<{ id: number }>('SELECT id FROM ficha_model_versions WHERE model_id = $1 ORDER BY version DESC LIMIT 1', [modelId]);
    if (!ver) throw notFound('Modelo de ficha não encontrado.');
    const { model } = await loadModel(ver.id);
    try {
      const out = readFichaValues(model, buf);
      if (out.checked && out.matches / out.checked < 0.6) throw badRequest('Esta planilha não segue o modelo escolhido (os títulos e campos estão em outras posições). Escolha a máquina certa ou use o modelo atual.');
      return { values: out.values, machine: out.machine, similarity: out.checked ? Math.round((out.matches / out.checked) * 100) : null };
    } catch (e) {
      if (e instanceof XlsxError) throw badRequest(e.message);
      throw e;
    }
  });

  // ---- models: machines, new version of the file, field adjustments (administrator)
  app.put('/api/fichas/models/:id', async (req) => {
    const u = requireUser(req);
    if (!(await access(u)).manage) throw forbidden();
    const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
    const body = parse(z.object({ name: z.string().trim().min(2).max(80), machines: z.array(z.string().trim().min(1).max(40)).max(40), active: z.boolean() }), req.body);
    return withTx(u, req.ip, async (ctx) => {
      const r = await one('UPDATE ficha_models SET name = $2, machines = $3, active = $4 WHERE id = $1 RETURNING id', [id, body.name, [...new Set(body.machines)], body.active], ctx.db);
      if (!r) throw notFound('Modelo não encontrado.');
      await audit(ctx.db, { actorId: u.id, action: 'ficha.modelo', entityType: 'ficha_model', entityId: id, ip: req.ip, data: body });
      return { ok: true };
    });
  });
  app.post('/api/fichas/models', async (req) => {
    const u = requireUser(req);
    if (!(await access(u)).manage) throw forbidden();
    const { modelId, name } = parse(z.object({ modelId: z.coerce.number().int().positive().optional(), name: z.string().trim().min(2).max(80).optional() }), req.query);
    const buf = await readFile(req);
    try {
      const m = parseModel(buf);
      if (m.layout.fields.length < 5) throw badRequest('Não encontrei os campos da ficha nesta planilha. Envie o modelo da ficha técnica (.xlsx).');
    } catch (e) {
      if (e instanceof XlsxError) throw badRequest(e.message);
      throw e;
    }
    return withTx(u, req.ip, async (ctx) => {
      let id = modelId;
      if (!id) {
        if (!name) throw badRequest('Dê um nome ao modelo.');
        id = (await one<{ id: number }>('INSERT INTO ficha_models (name, machines) VALUES ($1, $2) RETURNING id', [name, []], ctx.db))!.id;
      }
      const last = await one<{ version: number; overrides: unknown }>('SELECT version, overrides FROM ficha_model_versions WHERE model_id = $1 ORDER BY version DESC LIMIT 1', [id], ctx.db);
      const version = (last?.version ?? 0) + 1;
      const filename = uploadName.get(req) ?? 'modelo.xlsx';
      const v = await one<{ id: number }>(`INSERT INTO ficha_model_versions (model_id, version, filename, file, sha256, overrides, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [id, version, filename, buf, crypto.createHash('sha256').update(buf).digest('hex'), JSON.stringify(last?.overrides ?? {}), u.id], ctx.db);
      await audit(ctx.db, { actorId: u.id, action: 'ficha.modelo_versao', entityType: 'ficha_model', entityId: id, ip: req.ip, data: { versao: version, arquivo: filename } });
      return { modelId: id, versionId: v!.id, version };
    });
  });
  app.put('/api/fichas/models/versions/:vid/overrides', async (req) => {
    const u = requireUser(req);
    if (!(await access(u)).manage) throw forbidden();
    const { vid } = parse(z.object({ vid: z.coerce.number().int() }), req.params);
    const body = parse(z.object({
      add: z.record(z.string().regex(/^[A-Z]{1,3}\d{1,5}$/), z.enum(['number', 'text', 'mark'])).default({}),
      remove: z.array(z.string().regex(/^[A-Z]{1,3}\d{1,5}$/)).max(2000).default([]),
    }), req.body);
    return withTx(u, req.ip, async (ctx) => {
      const r = await one<{ overrides_rev: number }>('UPDATE ficha_model_versions SET overrides = $2, overrides_rev = overrides_rev + 1 WHERE id = $1 RETURNING overrides_rev', [vid, JSON.stringify(body)], ctx.db);
      if (!r) throw notFound('Modelo não encontrado.');
      await audit(ctx.db, { actorId: u.id, action: 'ficha.modelo_campos', entityType: 'ficha_model_version', entityId: vid, ip: req.ip, data: { adicionados: Object.keys(body.add).length, removidos: body.remove.length } });
      return { overridesRev: r.overrides_rev };
    });
  });
  app.get('/api/fichas/models/versions/:vid/overrides', async (req) => {
    const u = requireUser(req);
    if (!(await access(u)).manage) throw forbidden();
    const { vid } = parse(z.object({ vid: z.coerce.number().int() }), req.params);
    const r = await one<{ overrides: FieldOverrides }>('SELECT overrides FROM ficha_model_versions WHERE id = $1', [vid]);
    if (!r) throw notFound('Modelo não encontrado.');
    return { add: r.overrides.add ?? {}, remove: r.overrides.remove ?? [] };
  });
  app.get('/api/fichas/models/:id/file', async (req, reply) => {
    const u = requireUser(req);
    if (!(await access(u)).manage) throw forbidden();
    const { id } = parse(z.object({ id: z.coerce.number().int() }), req.params);
    const v = await one<{ file: Buffer; filename: string }>('SELECT file, filename FROM ficha_model_versions WHERE model_id = $1 ORDER BY version DESC LIMIT 1', [id]);
    if (!v) throw notFound('Modelo não encontrado.');
    return reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="modelo.xlsx"; filename*=UTF-8''${encodeURIComponent(v.filename)}`).send(v.file);
  });
}

const uploadName = new WeakMap<FastifyRequest, string>();
async function readFile(req: FastifyRequest): Promise<Buffer> {
  if (!req.isMultipart()) throw badRequest('Envie o arquivo Excel (.xlsx).');
  let buf: Buffer | null = null;
  for await (const part of req.parts()) {
    if (part.type !== 'file') continue;
    if (buf) { await part.toBuffer(); continue; }
    if (!/\.xlsx$/i.test(part.filename)) { await part.toBuffer(); throw badRequest('Envie um arquivo .xlsx (Excel).'); }
    uploadName.set(req, part.filename.replace(/[\\/\r\n"]/g, '_').slice(0, 200));
    buf = await part.toBuffer();
  }
  if (!buf) throw badRequest('Envie o arquivo Excel (.xlsx).');
  return buf;
}
