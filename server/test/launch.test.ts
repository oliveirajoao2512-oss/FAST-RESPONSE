import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { productionAccess } from '../../shared/production.js';
import { q } from '../src/db.js';
import { resetMaintenanceAreaCache } from '../src/routes/workOrders.js';
import { setSetupFetcher } from '../src/services/setups.js';
import { Client, createUser, setup } from './helpers.js';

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

  it('código 10 conta no OEE e o painel separa a parada por código', async () => {
    const s4 = DateTime.fromISO(start).plus({ hours: 3 }).toISO()!;
    const r = await lider.post('/api/producao/lancamento', { machine: '12', start: s4, items: [{ pn: '10009990001', good: 10 }], stops: { 10: 20, 8: 10, 2: 15 } });
    expect(r.status).toBe(201);
    expect(r.body.entries[0]).toMatchObject({ breakMin: 15, stopMin: 30, otherStopReason: '08 Falta de mão de obra (10 min) · 10 Máquina não atinge o ciclo (20 min)' });
    const o = await gestor.get(`/api/producao/oee?from=2026-11-25&to=2026-11-25&machine=12`);
    expect(o.status).toBe(200);
    const m = o.body.byMachine[0];
    expect(m.otherStopByReason).toEqual(expect.arrayContaining([{ reason: '10 Máquina não atinge o ciclo', min: 20 }, { reason: '08 Falta de mão de obra', min: 10 }]));
    expect(o.body.offOeeByReason).toEqual(expect.arrayContaining([{ reason: '02 Refeição', min: 15 }, { reason: '01 Sem programação', min: 60 }]));
    const c = await gestor.get(`/api/producao/conferencia?from=2026-11-25&to=2026-11-25&machine=12`);
    expect(c.body.entries.find((e: any) => e.start && new Date(e.start).toISOString() === new Date(s4).toISOString())).toMatchObject({ stopCodes: { 10: 20, 8: 10, 2: 15 }, noProgram: false });
  });
});

