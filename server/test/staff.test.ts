import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { productionAccess, staffCoverage } from '../../shared/production.js';
import { q } from '../src/db.js';
import { warnClosedDeliveries } from '../src/routes/productionStaff.js';
import { resetMaintenanceAreaCache } from '../src/routes/workOrders.js';
import { setSetupFetcher } from '../src/services/setups.js';
import { writeXlsx } from '../src/services/xlsx.js';
import { Client, createUser, setup } from './helpers.js';

describe('cobertura de operadores pela prioridade', () => {
  const lines = [
    { machine: '20', operators: 1, seq: 3, critical: false },
    { machine: '4', operators: 2, seq: 4, critical: false },
    { machine: '12', operators: 1, seq: 2, critical: false },
    { machine: '7', operators: 2, seq: null, critical: true },
  ];
  it('crítico primeiro, depois #1, #2…; quem não cabe fica sem operador e o resto continua', () => {
    const c = staffCoverage(lines, 4);
    expect(c.needed).toBe(6);
    expect(c.missing).toBe(2);
    expect(c.machines.map((m) => [m.machine, m.covered])).toEqual([['7', true], ['12', true], ['20', true], ['4', false]]);
  });
  it('sem número informado ninguém fica descoberto; com sobra mostra a sobra', () => {
    expect(staffCoverage(lines, null).machines.every((m) => m.covered)).toBe(true);
    expect(staffCoverage(lines, 8)).toMatchObject({ missing: 0, spare: 2 });
  });
});

describe('mão de obra e entrega do dia', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  let lider: Client, operador: Client;
  let gestorId: string;
  const DATE = '2026-11-25'; // quarta-feira passada: os três turnos já acabaram

  const c = (v: string | number | null) => ({ v });
  const planXlsx = () => writeXlsx([{
    name: 'PLANEJAMENTO', rows: [
      [c('Planejamento Diário')],
      ['Máquinas', 'T1', 'T2', 'T3', 'PART NUMBER', 'Tempo \nCiclo', 'CAV', 'MOD\nT1', 'MOD\nT2', 'MOD\nT3', 'QTDE\nT1', 'QTDE\nT2', 'QTDE\nT3', 'OBSERVAÇÕES'].map(c),
      ['MC-12', 1, 1, 'X', 10008880001, 60, 1, 2, 2, 0, 400, 400, 0, 'CRÍTICO'].map(c),
      ['MC-04', 2, 'X', 'X', 10008880002, 60, 1, 1, 0, 0, 300, 0, 0, null].map(c),
      ['MC-20', 15, 15, 15, 10008880003, 60, 1, 1, 1, 1, 300, 300, 300, null].map(c),
    ],
  }]);
  const upload = async (cl: Client) => {
    const boundary = '----frstaff' + Date.now();
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="PLANEJAMENTO.xlsm"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      planXlsx(), Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const r = await ctx.app.inject({ method: 'POST', url: `/api/producao/planejamento?commit=1&date=${DATE}`, payload: body,
      headers: { cookie: cl.cookie, 'x-requested-with': 'fast-response', 'content-type': `multipart/form-data; boundary=${boundary}` } });
    return r.statusCode;
  };

  beforeAll(async () => {
    ctx = await setup();
    resetMaintenanceAreaCache();
    lider = await ctx.c('liderProd');
    operador = await ctx.c('operador');
    gestorId = (await createUser('Gestor PCP', 'gestor', 'producao')).id;
    productionAccess.adminOnly = false;
    setSetupFetcher(async () => []);
  });
  afterAll(async () => { setSetupFetcher(null); await ctx.app.close(); });

  it('a MOD da planilha vai para o plano; o líder informa um número e o PCP vê quem fica sem operador', async () => {
    expect(await upload(lider)).toBe(200);
    expect((await operador.get(`/api/producao/mao-de-obra?date=${DATE}`)).status).toBe(403);
    let r = await lider.get(`/api/producao/mao-de-obra?date=${DATE}`);
    expect(r.status).toBe(200);
    expect(r.body.plan).toMatchObject({ sameDay: true, hasMod: true });
    expect(r.body.shifts[0]).toMatchObject({ needed: 4, headcount: null, missing: null });

    expect((await lider.post('/api/producao/mao-de-obra', { date: DATE, shift: 1, operators: -1 })).status).toBe(400);
    expect((await lider.post('/api/producao/mao-de-obra', { date: DATE, shift: 1, operators: 2 })).status).toBe(200);
    r = await lider.get(`/api/producao/mao-de-obra?date=${DATE}`);
    // crítico (máq. 12, 2 operadores) first: 4 and 20 are left without people
    expect(r.body.shifts[0]).toMatchObject({ needed: 4, headcount: 2, missing: 2 });
    expect(r.body.shifts[0].machines.filter((m: any) => !m.covered).map((m: any) => m.machine).sort()).toEqual(['20', '4']);
    // the last number told is the one in force
    await lider.post('/api/producao/mao-de-obra', { date: DATE, shift: 1, operators: 5 });
    r = await lider.get(`/api/producao/mao-de-obra?date=${DATE}`);
    expect(r.body.shifts[0]).toMatchObject({ headcount: 5, missing: 0, spare: 1 });
  });

  it('entrega do dia por PN e aviso ao PCP quando o crítico fecha', async () => {
    const leader = (await q<{ id: string }>(`SELECT id FROM users WHERE name = 'Lider Producao'`))[0].id;
    const add = (pn: string, h: number, qty: number) => q(
      `INSERT INTO production_entries (machine, pn, shift, period_start, period_end, quantity, leader_id)
       VALUES ('12', $1, '1º turno', $2::timestamptz, $2::timestamptz + interval '1 hour', $3, $4)`,
      [pn, `${DATE}T${String(h).padStart(2, '0')}:00:00-03:00`, qty, leader]);
    await add('10008880001', 7, 500);
    let r = await lider.get(`/api/producao/mao-de-obra?date=${DATE}`);
    const crit = r.body.delivery.find((d: any) => d.pn === '10008880001');
    expect(r.body.delivery[0].pn).toBe('10008880001');
    expect(crit).toMatchObject({ critical: true, planned: 800, produced: 500, remaining: 300, status: 'nao_fechou' });
    expect(await warnClosedDeliveries(DATE, ['10008880001'])).toBe(0);

    await add('10008880001', 8, 300);
    r = await lider.get(`/api/producao/mao-de-obra?date=${DATE}`);
    expect(r.body.delivery.find((d: any) => d.pn === '10008880001')).toMatchObject({ produced: 800, remaining: 0, status: 'fechou' });
    expect(await warnClosedDeliveries(DATE, ['10008880001'])).toBe(1);
    const notes = await q<{ title: string }>(`SELECT title FROM notifications WHERE user_id = $1 AND type = 'producao_meta'`, [gestorId]);
    expect(notes).toHaveLength(1);
    expect(notes[0].title).toMatch(/10008880001 fechou a quantidade de 25\/11: 800 de 800/);
    // once per PN and day
    await warnClosedDeliveries(DATE, ['10008880001']);
    expect(await q(`SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'producao_meta'`, [gestorId])).toHaveLength(1);
    // a PN with no priority does not warn
    await add('10008880003', 9, 900);
    expect(await warnClosedDeliveries(DATE, ['10008880003'])).toBe(0);
  });
});
