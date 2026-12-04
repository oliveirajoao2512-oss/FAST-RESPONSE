import type { FastifyInstance } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { normalizePn } from '../../../shared/maintenance.js';
import { AFTER_SETUP_STOPS, canProgram, canSeeSetupDashboard, matchSetup, SETUP_STATE_LABEL, type SetupState, canRunSetup, SETUP_CHECKLIST, SETUP_TARGET_MIN, TOOL_DELAY_REASONS } from '../../../shared/pcp.js';
import { machineKey } from '../../../shared/production.js';
import { audit } from '../audit.js';
import { requireUser } from '../auth.js';
import type { SessionUser } from '../context.js';
import { one, pool, q, tx } from '../db.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { publish } from '../realtime.js';
import { fetchSetupHistory } from '../services/setups.js';
import { writeXlsx, type OutCell } from '../services/xlsx.js';
import { getConfig } from '../settings.js';
import { parse, uuid } from '../validation.js';
import { estimateSetupMin } from './pcp.js';
import { placeLists } from './workOrders.js';

/**
 * Setup inside Fast Response (João, 30/11/2026), replacing the separate "Controle de Setup" app. The setups the PCP's
 * program needs arrive "programado" with the planned time and the estimated duration (history of the machine); the
 * setup team starts, finishes (checklist, justification above 2h30) and releases production, same steps as before.
 */

const slugOf = async (u: SessionUser) =>
  u.areaId == null ? null : (await one<{ slug: string }>('SELECT slug FROM areas WHERE id = $1', [u.areaId]))?.slug ?? null;
async function setupGuard(u: SessionUser) {
  const slug = await slugOf(u);
  if (!canRunSetup(u, slug, (await getConfig()).pcp.released)) throw forbidden('O setup é da equipe de setup e da liderança de Produção (por enquanto só o administrador).');
  return slug;
}
/** the dashboard and its Excel: the setup team, or whoever sees Desempenho de setup in Indicadores */
async function dashGuard(u: SessionUser) {
  const slug = await slugOf(u);
  const cfg = await getConfig();
  if (!canRunSetup(u, slug, cfg.pcp.released) && !canSeeSetupDashboard(u, slug, !!cfg.pcp.setupDashboard)) throw forbidden('O desempenho de setup ainda não foi liberado para o seu perfil.');
}

const SETUP_SQL = `SELECT s.id, s.machine, s.pn, s.from_pn AS "fromPn", s.status, s.source, to_char(s.plan_date, 'YYYY-MM-DD') AS "planDate",
  s.planned_shift AS "plannedShift", s.seq, s.planned_at AS "plannedAt", s.estimated_min AS "estimatedMin", s.started_at AS "startedAt",
  s.finished_at AS "finishedAt", s.production_at AS "productionAt", s.operator_name AS "operatorName", r.name AS responsible,
  s.tool_delay AS "toolDelay", s.tool_reason AS "toolReason", s.tool_justification AS "toolJustification",
  s.stop_after AS "stopAfter", s.stop_after_detail AS "stopAfterDetail", s.note, s.checklist
  FROM setups s LEFT JOIN users r ON r.id = s.responsible_id`;

const minutes = (a: Date | string | null, b: Date | string | null) => (a && b ? Math.round((+new Date(b) - +new Date(a)) / 60000) : null);
const shape = (s: any) => ({
  ...s,
  setupMin: minutes(s.startedAt, s.finishedAt),
  waitMin: minutes(s.finishedAt, s.productionAt),
  totalMin: minutes(s.startedAt, s.productionAt ?? s.finishedAt),
});

const changed = () => publish({ type: 'setup.changed' });

async function load(id: string) {
  const s = await one<any>(`${SETUP_SQL} WHERE s.id = $1`, [id]);
  if (!s) throw notFound('Setup não encontrado.');
  return s;
}

/** another setup of the same machine already holds it */
async function busy(machine: string, exceptId: string | null) {
  return one<{ id: string }>(`SELECT id FROM setups WHERE upper(replace(machine, ' ', '')) = $1 AND status IN ('em_andamento', 'aguardando_producao') AND id IS DISTINCT FROM $2`,
    [machineKey(machine), exceptId]);
}

async function cargaPns(machine: string) {
  return (await q<{ pn: string }>(`SELECT pn FROM production_standards WHERE upper(replace(machine, ' ', '')) = $1 ORDER BY pn`, [machineKey(machine)])).map((r) => r.pn);
}

export async function setupRoutes(app: FastifyInstance) {
  /** the board: what the PCP programmed, what is running now and what finished today */
  app.get('/api/setup/quadro', async (req) => {
    const u = requireUser(req);
    const slug = await setupGuard(u);
    const { timezone: zone } = await getConfig();
    const today = DateTime.now().setZone(zone).startOf('day');
    const programmed = await q<any>(`${SETUP_SQL} WHERE s.status = 'programado' AND s.plan_date >= $1::date - 3 ORDER BY s.plan_date, s.planned_shift NULLS LAST, s.seq NULLS LAST, s.planned_at NULLS LAST, s.machine`, [today.toISODate()]);
    const active = await q<any>(`${SETUP_SQL} WHERE s.status IN ('em_andamento', 'aguardando_producao') ORDER BY s.started_at`);
    const done = await q<any>(`${SETUP_SQL} WHERE s.status = 'finalizado' AND s.production_at >= $1 ORDER BY s.production_at DESC`, [today.toJSDate()]);
    const { maquina } = await placeLists(['maquina']);
    return {
      now: new Date().toISOString(), targetMin: SETUP_TARGET_MIN,
      programmed: programmed.map(shape), active: active.map(shape), done: done.map(shape),
      machines: maquina.map((m) => m.code),
      canCancel: canProgram(u, slug, (await getConfig()).pcp.released),
      imported: (await one<{ n: number }>(`SELECT count(*)::int AS n FROM setups WHERE source = 'controle_setup'`))!.n,
    };
  });

  /** the PNs a machine may run (carga máquina), for the setup screen's list */
  app.get('/api/setup/carga', async (req) => {
    const u = requireUser(req);
    await setupGuard(u);
    const { machine } = parse(z.object({ machine: z.string().trim().min(1).max(40) }), req.query);
    return { pns: await cargaPns(machine) };
  });

  /** a setup outside the program (the old app's "Iniciar setup"): starts now */
  app.post('/api/setup', async (req) => {
    const u = requireUser(req);
    await setupGuard(u);
    const b = parse(z.object({ machine: z.string().trim().min(1).max(40), pn: z.string().trim().min(2).max(60), operatorName: z.string().trim().max(80).nullish() }), req.body);
    const { maquina } = await placeLists(['maquina']);
    const code = maquina.find((m) => machineKey(m.code) === machineKey(b.machine))?.code;
    if (!code) throw badRequest('Escolha uma máquina da lista.');
    if (await busy(code, null)) throw conflict(`A máquina ${code} já tem um setup em andamento. Finalize-o antes de iniciar outro.`);
    const pn = normalizePn(b.pn) || b.pn;
    // the PCP already programmed this change: it is that setup that starts (no duplicate)
    const prog = await one<{ id: string }>(`SELECT id FROM setups WHERE status = 'programado' AND upper(replace(machine, ' ', '')) = $1 AND upper(pn) = upper($2)
      ORDER BY planned_at NULLS LAST LIMIT 1`, [machineKey(code), pn]);
    if (prog) {
      await tx(async (db) => {
        await q(`UPDATE setups SET status = 'em_andamento', started_at = now(), responsible_id = $2, operator_name = $3, updated_at = now() WHERE id = $1`, [prog.id, u.id, b.operatorName || null], db);
        await audit(db, { actorId: u.id, action: 'setup.iniciar', entityType: 'setup', entityId: prog.id, data: { machine: code, pn } });
      });
      changed();
      return shape(await load(prog.id));
    }
    // only a PN of this machine's carga máquina (João, 04/12/2026: "tem que ser o pn conforme banco"): a typo like
    // 10001031804 for 10001031807 leaves the hour without a target
    const carga = await cargaPns(code);
    const base = (x: string) => x.toUpperCase().replace(/^(\d{8,})[A-Z]{1,2}$/, '$1');
    if (!carga.some((x) => x.toUpperCase() === pn.toUpperCase() || base(x) === base(pn))) {
      throw badRequest(`O PN ${pn} não está na carga máquina da máquina ${code}. Confira o número${carga.length ? ` (PNs da ${code}: ${carga.slice(0, 12).join(', ')}${carga.length > 12 ? '…' : ''})` : ''}. Se estiver certo, o PCP libera em PCP e Setup → Carga máquina.`, { pn: 'fora da carga máquina' });
    }
    const s = await tx(async (db) => {
      const r = await one<{ id: string }>(
        `INSERT INTO setups (machine, pn, status, source, started_at, responsible_id, operator_name, estimated_min, created_by)
         VALUES ($1,$2,'em_andamento','manual',now(),$3,$4,$5,$3) RETURNING id`,
        [code, pn, u.id, b.operatorName || null, await estimateSetupMin(code, db)], db);
      await audit(db, { actorId: u.id, action: 'setup.iniciar', entityType: 'setup', entityId: r!.id, data: { machine: code, pn: b.pn, fora_do_plano: true } });
      return r!;
    });
    changed();
    return shape(await load(s.id));
  });

  app.post('/api/setup/:id/iniciar', async (req) => {
    const u = requireUser(req);
    await setupGuard(u);
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ operatorName: z.string().trim().max(80).nullish() }), req.body ?? {});
    const s = await load(id);
    if (s.status !== 'programado') throw conflict('Este setup já foi iniciado.');
    if (await busy(s.machine, id)) throw conflict(`A máquina ${s.machine} já tem um setup em andamento. Finalize-o antes de iniciar outro.`);
    await tx(async (db) => {
      await q(`UPDATE setups SET status = 'em_andamento', started_at = now(), responsible_id = $2, operator_name = $3, updated_at = now() WHERE id = $1`, [id, u.id, b.operatorName || null], db);
      await audit(db, { actorId: u.id, action: 'setup.iniciar', entityType: 'setup', entityId: id, data: { machine: s.machine, pn: s.pn } });
    });
    changed();
    return shape(await load(id));
  });

  /** tool change done: checklist (all yes), justification above 2h30; production may start now or later */
  app.post('/api/setup/:id/finalizar', async (req) => {
    const u = requireUser(req);
    await setupGuard(u);
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({
      checklist: z.record(z.string(), z.boolean()),
      toolReason: z.string().trim().max(200).nullish(),
      toolJustification: z.string().trim().max(500).nullish(),
      productionNow: z.boolean().default(false),
    }), req.body);
    const s = await load(id);
    if (s.status !== 'em_andamento') throw conflict('Só um setup em andamento pode ser finalizado.');
    if (SETUP_CHECKLIST.some((c) => b.checklist[c.key] !== true)) throw badRequest('Para liberar, as três perguntas do checklist precisam ser "Sim". Resolva o que falta antes de finalizar.');
    const took = minutes(s.startedAt, new Date())!;
    const late = took > SETUP_TARGET_MIN;
    if (late && !b.toolReason) throw badRequest('A troca passou de 2h30: informe o motivo.');
    if (late && b.toolReason && !TOOL_DELAY_REASONS.includes(b.toolReason)) throw badRequest('Motivo inválido.');
    if (late && b.toolReason === 'Outro motivo operacional' && !b.toolJustification) throw badRequest('Descreva o motivo.');
    await tx(async (db) => {
      await q(`UPDATE setups SET status = $2, finished_at = now(), production_at = CASE WHEN $2 = 'finalizado' THEN now() END, checklist = $3,
                 tool_delay = $4, tool_reason = $5, tool_justification = $6, updated_at = now() WHERE id = $1`,
        [id, b.productionNow ? 'finalizado' : 'aguardando_producao', JSON.stringify(b.checklist), late, late ? b.toolReason : null, late ? b.toolJustification || null : null], db);
      await audit(db, { actorId: u.id, action: 'setup.finalizar', entityType: 'setup', entityId: id, data: { minutos: took, producao_imediata: b.productionNow } });
    });
    changed();
    return shape(await load(id));
  });

  /** the machine started producing after the setup (the time in between is the machine waiting) */
  app.post('/api/setup/:id/producao', async (req) => {
    const u = requireUser(req);
    await setupGuard(u);
    const { id } = parse(z.object({ id: uuid }), req.params);
    const b = parse(z.object({ stopAfter: z.string().trim().max(80).nullish(), detail: z.string().trim().max(300).nullish() }), req.body ?? {});
    const s = await load(id);
    if (s.status !== 'aguardando_producao') throw conflict('Este setup não está aguardando o início da produção.');
    if (b.stopAfter && !AFTER_SETUP_STOPS.includes(b.stopAfter)) throw badRequest('Motivo inválido.');
    await tx(async (db) => {
      await q(`UPDATE setups SET status = 'finalizado', production_at = now(), stop_after = $2, stop_after_detail = $3, updated_at = now() WHERE id = $1`,
        [id, b.stopAfter || null, b.detail || null], db);
      await audit(db, { actorId: u.id, action: 'setup.producao', entityType: 'setup', entityId: id, data: { parada: b.stopAfter ?? null } });
    });
    changed();
    return shape(await load(id));
  });

  /** a programmed setup that will not happen (the PCP changed the plan by hand, the machine stays…) */
  app.post('/api/setup/:id/cancelar', async (req) => {
    const u = requireUser(req);
    const slug = await setupGuard(u);
    if (!canProgram(u, slug, (await getConfig()).pcp.released)) throw forbidden('Só o PCP cancela um setup programado.');
    const { id } = parse(z.object({ id: uuid }), req.params);
    const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(200) }), req.body);
    const s = await load(id);
    if (s.status !== 'programado') throw conflict('Só um setup ainda não iniciado pode ser cancelado.');
    await tx(async (db) => {
      await q(`UPDATE setups SET status = 'cancelado', note = $2, updated_at = now() WHERE id = $1`, [id, reason], db);
      await audit(db, { actorId: u.id, action: 'setup.cancelar', entityType: 'setup', entityId: id, data: { reason } });
    });
    changed();
    return { ok: true };
  });

  /** a note on a setup (the old app's comment button), by the team, at any moment */
  app.post('/api/setup/:id/observacao', async (req) => {
    const u = requireUser(req);
    await setupGuard(u);
    const { id } = parse(z.object({ id: uuid }), req.params);
    const { note } = parse(z.object({ note: z.string().trim().max(500) }), req.body);
    const s = await load(id);
    if (s.status === 'cancelado') throw conflict('Este setup foi cancelado.');
    await q(`UPDATE setups SET note = $2, updated_at = now() WHERE id = $1`, [id, note || null]);
    await audit(pool, { actorId: u.id, action: 'setup.observacao', entityType: 'setup', entityId: id, data: { note } });
    changed();
    return shape(await load(id));
  });

  /** the setups of a period (started in it), for the dashboard and the Excel */
  async function periodRows(req: any) {
    const { timezone: zone } = await getConfig();
    const f = parse(z.object({
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      machine: z.string().max(40).optional(), pn: z.string().max(60).optional(), operator: z.string().max(80).optional(),
      status: z.enum(['em_andamento', 'aguardando_producao', 'finalizado']).optional(), late: z.enum(['1', 'true']).optional(),
    }), req.query);
    const to = (f.to ? DateTime.fromISO(f.to, { zone }) : DateTime.now().setZone(zone)).endOf('day');
    const from = (f.from ? DateTime.fromISO(f.from, { zone }) : to.minus({ days: 29 })).startOf('day');
    const rows = await q<any>(`${SETUP_SQL} WHERE s.status IN ('em_andamento', 'finalizado', 'aguardando_producao') AND s.started_at BETWEEN $1 AND $2
      ORDER BY s.started_at DESC LIMIT 3000`, [from.toJSDate(), to.toJSDate()]);
    const all = rows.map(shape);
    return { zone, from, to, all, rows: all.filter((s) => matchSetup(s, { ...f, late: !!f.late })) };
  }

  app.get('/api/setup/historico', async (req) => {
    const u = requireUser(req);
    await dashGuard(u);
    const { from, to, all, rows: list } = await periodRows(req);
    const timed = list.filter((s) => s.setupMin != null && s.setupMin > 0 && s.setupMin < 720);
    const byMachine = new Map<string, { machine: string; n: number; min: number; late: number }>();
    for (const s of timed) {
      const m = byMachine.get(s.machine) ?? byMachine.set(s.machine, { machine: s.machine, n: 0, min: 0, late: 0 }).get(s.machine)!;
      m.n++; m.min += s.setupMin; if (s.setupMin > SETUP_TARGET_MIN) m.late++;
    }
    return {
      from: from.toISODate(), to: to.toISODate(), rows: list, targetMin: SETUP_TARGET_MIN,
      // the lists of the filters come from the whole period, so a filter never hides its own options
      filters: {
        machines: [...new Set(all.map((s) => s.machine))].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true })),
        operators: [...new Set(all.map((s) => s.operatorName ?? s.responsible).filter(Boolean))].sort(),
      },
      kpis: {
        n: list.length, avgMin: timed.length ? Math.round(timed.reduce((a, s) => a + s.setupMin, 0) / timed.length) : null,
        late: timed.filter((s) => s.setupMin > SETUP_TARGET_MIN).length,
        waitMin: list.reduce((a, s) => a + (s.waitMin && s.waitMin > 0 && s.waitMin < 720 ? s.waitMin : 0), 0),
      },
      byMachine: [...byMachine.values()].map((m) => ({ ...m, avgMin: Math.round(m.min / m.n) })).sort((a, b) => b.avgMin - a.avgMin),
    };
  });

  app.get('/api/setup/export.xlsx', async (req, reply) => {
    const u = requireUser(req);
    await dashGuard(u);
    const { zone, to, rows } = await periodRows(req);
    const dt = (x: string | Date | null): OutCell => ({ v: x ? DateTime.fromJSDate(new Date(x)).setZone(zone).toFormat('dd/MM/yyyy HH:mm') : null });
    const head = ['Máquina', 'PN', 'PN que saiu', 'Origem', 'Status', 'Operador', 'Planejado para', 'Início da troca', 'Fim da troca', 'Produção iniciou',
      'Troca (min)', 'Aguardando produção (min)', 'Acima de 2h30', 'Motivo da demora', 'Justificativa', 'Parou depois por', 'Observação'];
    const sheet = {
      name: 'Setups', freezeRow: 1, autoFilterRow: 1,
      widths: [10, 16, 16, 12, 18, 20, 17, 17, 17, 17, 10, 12, 10, 30, 40, 28, 40],
      rows: [
        head.map((v) => ({ v, s: 2 })),
        ...rows.map((s) => [
          { v: s.machine }, { v: s.pn }, { v: s.fromPn }, { v: s.source === 'pcp' ? 'PCP' : s.source === 'manual' ? 'Fora do plano' : 'App antigo' },
          { v: SETUP_STATE_LABEL[s.status as SetupState] }, { v: s.operatorName ?? s.responsible }, dt(s.plannedAt), dt(s.startedAt), dt(s.finishedAt), dt(s.productionAt),
          { v: s.setupMin }, { v: s.waitMin }, { v: (s.setupMin ?? 0) > SETUP_TARGET_MIN ? 'Sim' : 'Não' }, { v: s.toolReason }, { v: s.toolJustification },
          { v: s.stopAfter ? [s.stopAfter, s.stopAfterDetail].filter(Boolean).join(' · ') : null }, { v: s.note },
        ] as OutCell[]),
      ],
    };
    await audit(pool, { actorId: u.id, action: 'setup.export', entityType: 'setup', data: { setups: rows.length }, ip: req.ip });
    reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename="setups-${to.toISODate()}.xlsx"`).header('cache-control', 'no-store');
    return reply.send(writeXlsx([sheet]));
  });

  /** brings the history of the old Controle de Setup app (once; running again only adds what is new) */
  app.post('/api/setup/importar-controle', async (req) => {
    const u = requireUser(req);
    if (u.role !== 'admin') throw forbidden('Só o administrador importa o histórico.');
    const { since } = parse(z.object({ since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default('2025-01-01') }), req.body ?? {});
    let rows;
    try { rows = await fetchSetupHistory(new Date(`${since}T00:00:00Z`).getTime()); } catch (e) {
      throw badRequest(`Não consegui ler o Controle de Setup: ${(e as Error).message}`);
    }
    let added = 0;
    await tx(async (db) => {
      for (const r of rows) {
        // only finished tool changes: the ones still open keep running in the old app until it is turned off
        if (!r.id || r.status !== 'Finalizado' || !r.finishedAt) continue;
        const status = 'finalizado';
        const res = await q(`INSERT INTO setups (machine, pn, status, source, started_at, finished_at, production_at, operator_name, stop_after, tool_delay, tool_justification, external_id, created_by)
                   VALUES ($1,$2,$3,'controle_setup',$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (external_id) DO NOTHING RETURNING id`,
          [r.machine, r.pn ?? '-', status, r.startedAt, r.finishedAt, r.productionAt ?? r.finishedAt, r.user, r.stopAfter,
            !!r.toolJustification, r.toolJustification ?? null, r.id, u.id], db);
        added += res.length;
      }
      await audit(db, { actorId: u.id, action: 'setup.importar_controle', entityType: 'setup', entityId: null, data: { lidos: rows.length, novos: added, desde: since } });
    });
    changed();
    return { read: rows.length, added };
  });
}
