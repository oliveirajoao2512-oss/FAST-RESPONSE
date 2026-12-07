import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { productionAccess } from '../../shared/production.js';
import { one, q } from '../src/db.js';
import { missingHours } from '../src/services/missingHours.js';
import { getConfig } from '../src/settings.js';
import { resetMaintenanceAreaCache } from '../src/routes/workOrders.js';
import { setSetupFetcher } from '../src/services/setups.js';
import { areaId, Client, createUser, setup } from './helpers.js';

describe('novo apontamento: lançamento por máquina e hora', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  let lider: Client, operador: Client, gestor: Client;
  // an hour that already ended, on a weekday morning (1º turno)
  const start = DateTime.fromISO('2026-11-25T08:00:00', { zone: 'America/Sao_Paulo' }).toISO()!;

  beforeAll(async () => {
    ctx = await setup();
    resetMaintenanceAreaCache();
    lider = await ctx.c('liderProd');
    operador = await ctx.c('operador');
    gestor = await new Client(ctx.app).login((await createUser('Gestor Producao', 'gestor', 'producao')).email);
    productionAccess.adminOnly = false;
    setSetupFetcher(async () => []);
    expect((await gestor.put('/api/producao/padroes', { machine: '12', pn: '10009990001', cycleSeconds: 60, cavities: 1 })).status).toBe(200);
    expect((await gestor.put('/api/producao/padroes', { machine: '12', pn: '10009990002', cycleSeconds: 60, cavities: 1 })).status).toBe(200);
  });
  afterAll(async () => { setSetupFetcher(null); await ctx.app.close(); });

  it('grava boas, refugo por letra e paradas por código; a conferência lê como justificado', async () => {
    expect((await operador.post('/api/producao/lancamento', { machine: '12', start, items: [{ pn: '10009990001', good: 40 }] })).status).toBe(403);
    const r = await lider.post('/api/producao/lancamento', {
      machine: '12', start,
      items: [{ pn: '10009990001', good: 40, scrap: { A: 5, C: 3 } }, { pn: '10009990002', good: 45, scrap: { A: 2 } }],
      stops: { 2: 10, 4: 5 },
    });
    expect(r.status).toBe(201);
    expect(r.body.saved).toBe(2);
    const rows = await q<any>(`SELECT pn, quantity, break_minutes, other_stop_minutes, other_stop_reason, scrap_pieces, gap_kind, scrap_codes, stop_codes, origin
                                FROM production_entries WHERE origin = 'lancamento' ORDER BY pn`);
    expect(rows[0]).toMatchObject({ pn: '10009990001', quantity: 40, break_minutes: 10, other_stop_minutes: 5, other_stop_reason: '04 Falta de embalagem', scrap_pieces: 8, gap_kind: 'refugo', scrap_codes: { A: 5, C: 3 } });
    expect(rows[1]).toMatchObject({ pn: '10009990002', quantity: 45, scrap_pieces: 2 });
    // meta 50 (60 − 10 of meal) = 40 good + 8 scrap + 5 lost in the stop: the conference shows it explained
    const e = r.body.entries.find((x: any) => x.pn === '10009990001');
    expect(e).toMatchObject({ plannedMin: 50, stopMin: 5, reason: expect.stringMatching(/^Refugo: A Contaminação 5, C Dimensões/) });
    expect(e.message).toBeNull();
    // the scrap chart splits by defect and says where each one was
    const o = await gestor.get(`/api/producao/oee?from=2026-11-25&to=2026-11-25&machine=12`);
    expect(o.body.scrapByReason).toEqual(expect.arrayContaining([{ reason: 'A Contaminação', pieces: 7 }]));
    expect(o.body.scrapRows).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'A Contaminação', machine: '12', pn: '10009990002', pieces: 2 })]));
  });

  it('try out e falta de energia saem do tempo planejado (fora do OEE)', async () => {
    const s2 = DateTime.fromISO(start).plus({ hours: 1 }).toISO();
    const r = await lider.post('/api/producao/lancamento', { machine: '12', start: s2, items: [{ pn: '10009990001', good: 30 }], stops: { 7: 20, 3: 10 } });
    expect(r.status).toBe(201);
    expect(r.body.entries[0]).toMatchObject({ breakMin: 30, plannedMin: 30, stopMin: 0, status: 'meta' });
  });

  it('o líder corrige a hora; sem programação; hora futura não', async () => {
    const r = await lider.post('/api/producao/lancamento', { machine: '12', start, items: [{ pn: '10009990001', good: 50 }, { pn: '10009990002', good: 50 }] });
    expect(r.status).toBe(200);
    expect(r.body.corrected).toBe(true);
    const n = await q<any>(`SELECT pn, quantity, scrap_pieces, other_stop_minutes FROM production_entries WHERE origin = 'lancamento' AND period_start = $1 ORDER BY pn`, [start]);
    expect(n).toEqual([
      { pn: '10009990001', quantity: 50, scrap_pieces: null, other_stop_minutes: null },
      { pn: '10009990002', quantity: 50, scrap_pieces: null, other_stop_minutes: null },
    ]);
    const s3 = DateTime.fromISO(start).plus({ hours: 2 }).toISO();
    const np = await lider.post('/api/producao/lancamento', { machine: '12', start: s3, noProgram: true, items: [{ pn: '10009990001', good: 0 }] });
    expect(np.status).toBe(201);
    expect(np.body.entries[0]).toMatchObject({ quantity: 0, plannedMin: 0, otherStopReason: 'Máquina sem programação' });
    const future = DateTime.now().plus({ hours: 2 }).startOf('hour').toISO();
    expect((await lider.post('/api/producao/lancamento', { machine: '12', start: future, items: [{ pn: '10009990001', good: 10 }] })).status).toBe(400);
    expect((await lider.post('/api/producao/lancamento', { machine: '12', start, items: [{ pn: '10009990001', good: 10 }], stops: { 4: 50, 2: 20 } })).status).toBe(400);
  });

  it('código 10 não pede minutos: o que falta vira perda de ritmo; o painel separa as paradas por código', async () => {
    const s4 = DateTime.fromISO(start).plus({ hours: 3 }).toISO()!;
    const r = await lider.post('/api/producao/lancamento', { machine: '12', start: s4, items: [{ pn: '10009990001', good: 10 }], stops: { 10: 1, 8: 10, 2: 15 } });
    expect(r.status).toBe(201);
    // meta 45 (60 − 15 de refeição) = 10 boas + 10 da falta de mão de obra + 25 de ciclo lento: justificado, sem minutos de parada no código 10
    expect(r.body.entries[0]).toMatchObject({ breakMin: 15, stopMin: 10, otherStopReason: '08 Falta de mão de obra', reason: '10 Máquina não atinge o ciclo', gapKind: 'ritmo' });
    const o = await gestor.get(`/api/producao/oee?from=2026-11-25&to=2026-11-25&machine=12`);
    expect(o.status).toBe(200);
    const m = o.body.byMachine[0];
    expect(m.otherStopByReason).toEqual([{ reason: '08 Falta de mão de obra', min: 10 }]);
    expect(m.rhythmByReason).toEqual([{ reason: '10 Máquina não atinge o ciclo', min: 25 }]);
    expect(o.body.offOeeByReason).toEqual(expect.arrayContaining([{ reason: '02 Refeição', min: 15 }, { reason: '01 Sem programação', min: 60 }]));
    // before 04/12/2026 no planned hour counts as missing
    expect(o.body.totals.missingHours).toBe(0);
    const c = await gestor.get(`/api/producao/conferencia?from=2026-11-25&to=2026-11-25&machine=12`);
    expect(c.body.entries.find((e: any) => new Date(e.start).toISOString() === new Date(s4).toISOString())).toMatchObject({ stopCodes: { 10: 1, 8: 10, 2: 15 }, noProgram: false });
  });

  it('hora planejada sem lançamento conta como faltando (a partir de 04/12/2026)', async () => {
    const { timezone: zone, shifts } = await getConfig();
    const u = await one<{ id: string }>(`SELECT leader_id AS id FROM production_entries LIMIT 1`);
    const plan = await one<{ id: number }>(`INSERT INTO production_plans (plan_date, file_name, uploaded_by) VALUES ('2026-12-07', 't', $1) RETURNING id`, [u!.id]);
    await q(`INSERT INTO production_plan_items (plan_id, machine, pn, shifts, planned_qty) VALUES ($1, '12', '10009990001', '{1}', '{300,0,0}'), ($1, '12', '10009990002', '{2}', '{0,0,0}')`, [plan!.id]);
    // segunda 07/12, 1º turno: 06h e 07h já terminaram às 08h10; uma delas foi lançada
    await lider.post('/api/producao/lancamento', { machine: '12', start: '2026-12-07T06:00:00-03:00', items: [{ pn: '10009990001', good: 60 }] }).catch(() => null);
    const day = DateTime.fromISO('2026-12-07', { zone });
    const miss = await missingHours({ from: day.startOf('day'), to: day.endOf('day'), zone, shifts, units: ['12'], now: DateTime.fromISO('2026-12-07T08:10:00', { zone }) });
    const launched6 = (await q(`SELECT 1 FROM production_entries WHERE machine = '12' AND period_start = '2026-12-07T09:00:00Z'`)).length > 0;
    expect(miss.map((m) => DateTime.fromISO(m.start).setZone(zone).toFormat('HH:mm'))).toEqual(launched6 ? ['07:00'] : ['06:00', '07:00']);
    expect(miss[0]).toMatchObject({ machine: '12', shift: shifts[0].name });
  });

  it('código 11 itens PA: o que falta sai do tempo planejado (fora do OEE)', async () => {
    const s5 = DateTime.fromISO(start).plus({ hours: 4 }).toISO()!;
    const r = await lider.post('/api/producao/lancamento', { machine: '12', start: s5, items: [{ pn: '10009990001', good: 40 }], stops: { 11: 20 } });
    expect(r.status).toBe(201);
    expect(r.body.entries[0]).toMatchObject({ breakMin: 20, plannedMin: 40, stopMin: 0, status: 'meta' });
    const o = await gestor.get(`/api/producao/oee?from=2026-11-25&to=2026-11-25&machine=12`);
    expect(o.body.offOeeByReason).toEqual(expect.arrayContaining([{ reason: '11 Itens PA (reposição)', min: 20 }]));
  });

  it('cabeçote duplo: OS de máquina vale para os dois lados, de dispositivo só para o lado aberto; líder completa a ordem', async () => {
    const prod = await areaId('producao');
    const h = DateTime.fromISO(start).plus({ hours: 5 });
    const at = (m: number) => h.plus({ minutes: m }).toJSDate();
    for (const m of ['17A', '17B']) expect((await gestor.put('/api/producao/padroes', { machine: m, pn: `1000999${m}`, cycleSeconds: 60, cavities: 1 })).status).toBe(200);
    const os = await operador.post('/api/os', { areaId: prod, location: 'maquina', assetRef: '17A', component: 'maquina', kind: 'mecanica', machineStopped: true, description: 'Vazamento' });
    expect(os.status).toBe(201);
    await q(`UPDATE work_orders SET opened_at = $2, finished_at = $3, status = 'finalizada' WHERE id = $1`, [os.body.id, at(0), at(20)]);
    const dev = await operador.post('/api/os', { areaId: prod, location: 'maquina', assetRef: '17A', component: 'dispositivo', kind: 'mecanica', machineStopped: true, description: 'Trim die' });
    expect(dev.status).toBe(201);
    await q(`UPDATE work_orders SET opened_at = $2, finished_at = $3, status = 'finalizada' WHERE id = $1`, [dev.body.id, at(20), at(30)]);

    // 17B: only the machine OS (20 min); the leader completes it with +15 min (the machine came back later)
    const b = await lider.post('/api/producao/lancamento', { machine: '17B', start: h.toISO(), items: [{ pn: '100099917B', good: 25 }], extra: { [os.body.code]: 15 } });
    expect(b.status).toBe(201);
    expect(b.body.entries[0]).toMatchObject({ stopMin: 35, status: 'justificada' });
    expect(b.body.entries[0].stops.map((x: any) => [x.ref, Math.round(x.minutes)])).toEqual([[os.body.code, 20], [`${os.body.code}#lider`, 15]]);
    // 17A: both orders (30 min)
    const a = await lider.post('/api/producao/lancamento', { machine: '17A', start: h.toISO(), items: [{ pn: '100099917A', good: 30 }] });
    expect(a.body.entries[0]).toMatchObject({ stopMin: 30, status: 'justificada' });

    const o = await gestor.get(`/api/producao/oee?from=2026-11-25&to=2026-11-25&machine=17B`);
    expect(o.body.complements).toEqual([expect.objectContaining({ machine: '17B', ref: os.body.code, source: 'manutencao', min: 15 })]);
    expect(o.body.byMachine[0].losses.find((l: any) => l.key === 'manutencao').min).toBe(35);
  });

  it('OS aberta com a máquina funcionando só conta se o líder marcar', async () => {
    const prod = await areaId('producao');
    const h = DateTime.fromISO(start).plus({ hours: 6 });
    const os = await operador.post('/api/os', { areaId: prod, location: 'maquina', assetRef: '12', component: 'maquina', kind: 'mecanica', machineStopped: false, description: 'Barulho' });
    expect(os.status).toBe(201);
    await q(`UPDATE work_orders SET opened_at = $2, finished_at = $3, status = 'finalizada' WHERE id = $1`, [os.body.id, h.plus({ minutes: 10 }).toJSDate(), h.plus({ minutes: 30 }).toJSDate()]);
    const turno = await lider.get(`/api/producao/teste/turno?date=2026-11-25&shift=2`);
    expect(turno.body.stops.find((x: any) => x.ref === os.body.code)).toMatchObject({ optional: true, machine: '12' });
    const r1 = await lider.post('/api/producao/lancamento', { machine: '12', start: h.toISO(), items: [{ pn: '10009990001', good: 40 }] });
    expect(r1.body.entries[0]).toMatchObject({ stopMin: 0 });
    const r2 = await lider.post('/api/producao/lancamento', { machine: '12', start: h.toISO(), items: [{ pn: '10009990001', good: 40 }], included: [os.body.code] });
    expect(r2.body.entries[0]).toMatchObject({ stopMin: 20, status: 'justificada' });
  });
});

