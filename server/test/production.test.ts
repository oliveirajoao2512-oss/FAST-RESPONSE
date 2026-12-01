import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkProduction, clipStops, productionAccess, UNJUSTIFIED_MESSAGE } from '../../shared/production.js';
import { q } from '../src/db.js';
import { setCycleProducts } from '../src/routes/production.js';
import { parsePlanCycles, planMachineKey } from '../src/services/productionPlanImport.js';
import { readXlsx, writeXlsx } from '../src/services/xlsx.js';
import { resetMaintenanceAreaCache } from '../src/routes/workOrders.js';
import { setSetupFetcher, toRow } from '../src/services/setups.js';
import { areaId, Client, createUser, setup } from './helpers.js';

const MIN = 60_000;
const H = 3_600_000;

describe('cálculo da conferência (exemplos do João)', () => {
  const hour = { start: 0, end: H, cycleSeconds: 60, cavities: 1 };
  const maint = (min: number, at = 0) => ({ source: 'manutencao' as const, ref: 'OS-1', label: 'OS-1', start: at, end: at + min * MIN });

  it('60 peças em 1 h com ciclo de 60 s: meta atingida', () => {
    const r = checkProduction({ ...hour, quantity: 60, stops: [] });
    expect(r).toMatchObject({ status: 'meta', expected: 60, ratePerHour: 60, lossPieces: 0, lossMin: 0, unjustifiedMin: 0 });
  });

  it('50 peças e 10 min de manutenção: a conta fecha', () => {
    const r = checkProduction({ ...hour, quantity: 50, stops: [maint(10)] });
    expect(r).toMatchObject({ status: 'justificada', lossPieces: 10, lossMin: 10, stopMin: 10, justifiedMin: 10, unjustifiedMin: 0 });
  });

  it('20 peças e 10 min de manutenção: 30 min sem justificativa', () => {
    const r = checkProduction({ ...hour, quantity: 20, stops: [maint(10)] });
    expect(r).toMatchObject({ status: 'divergencia', lossMin: 40, justifiedMin: 10, unjustifiedMin: 30, unjustifiedPieces: 30 });
  });

  it('a mesma perda em minutos vale peças diferentes conforme ciclo e cavidades', () => {
    const r = checkProduction({ start: 0, end: H, cycleSeconds: 30, cavities: 2, quantity: 200, stops: [] });
    expect(r).toMatchObject({ ratePerHour: 240, expected: 240, lossPieces: 40, lossMin: 10 });
  });

  it('paradas simultâneas contam uma vez só', () => {
    const stops = [maint(20, 0), { source: 'setup' as const, ref: 's', label: 'Setup', start: 10 * MIN, end: 30 * MIN }, maint(5, 50 * MIN)];
    const c = clipStops(stops, 0, H);
    expect(c.totalMin).toBe(35);
    expect(c.stops.map((s) => s.overlapMinutes)).toEqual([0, 10, 0]);
    const r = checkProduction({ ...hour, quantity: 25, stops });
    expect(r).toMatchObject({ stopMin: 35, lossMin: 35, unjustifiedMin: 0, status: 'justificada' });
  });

  it('parada fora do período não conta; a que atravessa conta só a parte de dentro', () => {
    const r = checkProduction({ ...hour, quantity: 50, stops: [maint(30, -40 * MIN), maint(10, 2 * H)] });
    expect(r.stopMin).toBe(0);
    expect(r.stops).toHaveLength(0);
    const r2 = checkProduction({ ...hour, quantity: 50, stops: [maint(15, -5 * MIN)] });
    expect(r2.stopMin).toBe(10);
  });

  it('sinaliza produção acima do padrão e paradas maiores que a perda', () => {
    expect(checkProduction({ ...hour, quantity: 80, stops: [] }).aboveStandard).toBe(true);
    const r = checkProduction({ ...hour, quantity: 60, stops: [maint(30)] });
    expect(r).toMatchObject({ status: 'meta', stopsExceedLoss: true });
  });

  it('pausa de refeição sai do tempo planejado', () => {
    const r = checkProduction({ ...hour, quantity: 50, breakMin: 10, stops: [] });
    expect(r).toMatchObject({ periodMin: 60, breakMin: 10, plannedMin: 50, expected: 50, lossMin: 0, status: 'meta' });
  });

  it('sem ciclo padrão não inventa meta', () => {
    const r = checkProduction({ start: 0, end: H, cycleSeconds: null, cavities: null, quantity: 10, stops: [maint(10)] });
    expect(r).toMatchObject({ status: 'sem_padrao', expected: null, stopMin: 10 });
  });
});

describe('apontamento e conferência (API)', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  let lider: Client, admin: Client, operador: Client, liderMan: Client, gestorProd: Client, mec: Client;
  let prod: number;
  const base = Math.floor((Date.now() - 6 * H) / H) * H; // a whole hour, six hours ago

  beforeAll(async () => {
    ctx = await setup();
    resetMaintenanceAreaCache();
    lider = await ctx.c('liderProd');
    admin = await ctx.c('admin');
    operador = await ctx.c('operador');
    liderMan = await ctx.c('liderMan');
    gestorProd = await new Client(ctx.app).login((await createUser('Gestor Producao', 'gestor', 'producao')).email);
    mec = await new Client(ctx.app).login((await createUser('Mecanico Um', 'manutentor', null)).email);
    prod = await areaId('producao');
    setSetupFetcher(async () => []);
    productionAccess.adminOnly = false; // the rules for when it is released
  });
  afterAll(async () => { productionAccess.adminOnly = true; setSetupFetcher(null); await ctx.app.close(); });

  const iso = (ms: number) => new Date(ms).toISOString();
  const report = (c: Client, machine: string, pn: string, from: number, to: number, quantity: number) =>
    c.post('/api/producao/apontamentos', { machine, pn, start: iso(from), end: iso(to), quantity });

  it('em prévia: só o administrador', async () => {
    productionAccess.adminOnly = true;
    try {
      expect((await admin.get('/api/producao/opcoes')).status).toBe(200);
      for (const c of [lider, gestorProd, operador]) expect((await c.get('/api/producao/opcoes')).status).toBe(403);
    } finally { productionAccess.adminOnly = false; }
  });

  it('só liderança de Produção, plant manager e administrador', async () => {
    expect((await lider.get('/api/producao/opcoes')).status).toBe(200);
    expect((await admin.get('/api/producao/opcoes')).status).toBe(200);
    for (const c of [operador, liderMan, mec]) expect((await c.get('/api/producao/opcoes')).status).toBe(403);
  });

  it('ciclo padrão: gestor de Produção cadastra, líder não', async () => {
    expect((await lider.put('/api/producao/padroes', { machine: '12', pn: 'pn-a', cycleSeconds: 60, cavities: 1 })).status).toBe(403);
    expect((await gestorProd.put('/api/producao/padroes', { machine: '12', pn: 'pn-a', cycleSeconds: 60, cavities: 1 })).status).toBe(200);
    expect((await gestorProd.put('/api/producao/padroes', { machine: 'X99', pn: 'pn-a', cycleSeconds: 60 })).status).toBe(400);
    const o = (await lider.get('/api/producao/opcoes')).body;
    expect(o.standards).toMatchObject([{ machine: '12', pn: 'PN-A', cycleSeconds: 60, cavities: 1, source: 'manual' }]);
    expect(o.canEditStandards).toBe(false);
  });

  it('confronta com a OS de máquina parada e aponta o tempo sem justificativa', async () => {
    // OS with the machine stopped for 10 minutes inside the hour
    const os = await operador.post('/api/os', { areaId: prod, location: 'maquina', assetRef: '12', component: 'maquina', kind: 'mecanica', machineStopped: true, description: 'Vazamento' });
    expect(os.status).toBe(201);
    await q(`UPDATE work_orders SET opened_at = $2, finished_at = $3, status = 'finalizada' WHERE id = $1`, [os.body.id, new Date(base + 20 * MIN), new Date(base + 30 * MIN)]);

    expect((await report(lider, '12', 'PN-A', base, base + H, 20)).status).toBe(201);
    const r = (await lider.get(`/api/producao/conferencia?from=${new Date(base).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`)).body;
    const e = r.entries.find((x: any) => x.machine === '12');
    expect(e).toMatchObject({
      pn: 'PN-A', leader: 'Lider Producao', expected: 60, quantity: 20, lossMin: 40, stopMin: 10, justifiedMin: 10, unjustifiedMin: 30,
      unjustifiedPieces: 30, status: 'divergencia', message: UNJUSTIFIED_MESSAGE, standardFrom: 'maquina',
    });
    expect(e.stops).toMatchObject([{ source: 'manutencao', ref: os.body.code, minutes: 10 }]);
    expect(r.totals).toMatchObject({ entries: 1, pendingReason: 1 });

    // the leader explains it; the alert stays in the numbers but no longer asks for a reason
    expect((await lider.post(`/api/producao/apontamentos/${e.id}/motivo`, { reason: 'Falta de operador no começo do turno' })).status).toBe(200);
    const r2 = (await lider.get(`/api/producao/conferencia?from=${new Date(base).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`)).body;
    expect(r2.entries[0]).toMatchObject({ status: 'divergencia', reason: 'Falta de operador no começo do turno', reasonBy: 'Lider Producao', message: null });
    expect(r2.totals.pendingReason).toBe(0);
  });

  it('pausa de refeição informada pelo líder entra na conferência e não pode passar do período', async () => {
    expect((await lider.post('/api/producao/apontamentos', { machine: '14', pn: 'PN-A', start: iso(base), end: iso(base + H), quantity: 10, breakMinutes: 60 })).status).toBe(400);
    expect((await lider.post('/api/producao/apontamentos', { machine: '14', pn: 'PN-A', start: iso(base), end: iso(base + H), quantity: 30, breakMinutes: 30 })).status).toBe(201);
    const r = (await lider.get(`/api/producao/conferencia?machine=14&from=${new Date(base).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`)).body;
    // PN-A only has a cycle on machine 12 (60 s): 30 min planned = 30 pieces
    expect(r.entries[0]).toMatchObject({ breakMin: 30, plannedMin: 30, expected: 30, status: 'meta', standardFrom: 'outra_maquina' });
  });

  it('não aceita dois apontamentos da mesma máquina no mesmo período', async () => {
    const r = await report(lider, '12', 'PN-A', base + 30 * MIN, base + 90 * MIN, 10);
    expect(r.status).toBe(409);
    expect(r.body.erro).toMatch(/já tem apontamento/);
    expect((await report(lider, '12', 'PN-A', base + H, base + 2 * H, 60)).status).toBe(201);
  });

  it('valida período e máquina', async () => {
    expect((await report(lider, '12', 'PN-A', base + 3 * H, base + 2 * H, 10)).status).toBe(400);
    expect((await report(lider, '12', 'PN-A', base - 20 * H, base - 3 * H, 10)).status).toBe(400);
    expect((await report(lider, '12', 'PN-A', Date.now() + H, Date.now() + 2 * H, 10)).status).toBe(400);
    expect((await report(lider, 'X99', 'PN-A', base - 2 * H, base - H, 10)).status).toBe(400);
  });

  it('setup do Controle de Setup justifica; sobreposição com OS conta uma vez', async () => {
    await gestorProd.put('/api/producao/padroes', { machine: '20', pn: 'PN-B', cycleSeconds: 30, cavities: 2 });
    setSetupFetcher(async () => [toRow({ id: 'st1', maquina: '20', pn: 'PN-B', status: 'Finalizado', inicio_timestamp: base + 2 * H, fim_timestamp: base + 2 * H + 20 * MIN, inicio_producao_timestamp: base + 2 * H + 30 * MIN })!]);
    const os = await operador.post('/api/os', { areaId: prod, location: 'maquina', assetRef: '20', component: 'maquina', kind: 'eletrica', machineStopped: true, description: 'Sensor' });
    await q(`UPDATE work_orders SET opened_at = $2, finished_at = $3, status = 'finalizada' WHERE id = $1`, [os.body.id, new Date(base + 2 * H + 20 * MIN), new Date(base + 2 * H + 40 * MIN)]);
    // 1 h at 240 pc/h (4 per minute): 80 pieces = 160 short = 40 min lost; setup 30 min + OS 20 min overlapping 10 = 40 min
    expect((await report(lider, '20', 'PN-B', base + 2 * H, base + 3 * H, 80)).status).toBe(201);
    const r = (await admin.get(`/api/producao/conferencia?machine=20&from=${new Date(base).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`)).body;
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]).toMatchObject({ expected: 240, lossMin: 40, stopMin: 40, unjustifiedMin: 0, status: 'justificada' });
    expect(r.entries[0].stops.map((s: any) => [s.source, s.minutes, s.overlapMinutes])).toEqual([['setup', 30, 0], ['manutencao', 20, 10]]);
    expect(r.setup).toEqual({ ok: true, error: null });
  });

  it('PN sem ciclo na máquina usa o de outra máquina e avisa; sem ciclo nenhum, não calcula meta', async () => {
    expect((await report(lider, '22', 'PN-B', base + 3 * H, base + 4 * H, 200)).status).toBe(201);
    expect((await report(lider, '23', 'PN-Z', base + 3 * H, base + 4 * H, 50)).status).toBe(201);
    const r = (await lider.get(`/api/producao/conferencia?from=${new Date(base).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`)).body;
    expect(r.entries.find((e: any) => e.machine === '22')).toMatchObject({ standardFrom: 'outra_maquina', standardMachine: '20', expected: 240 });
    expect(r.entries.find((e: any) => e.machine === '23')).toMatchObject({ status: 'sem_padrao', expected: null });
    // once the standard exists the old report uses it, and says so
    await gestorProd.put('/api/producao/padroes', { machine: '23', pn: 'PN-Z', cycleSeconds: 60 });
    const r2 = (await lider.get(`/api/producao/conferencia?machine=23&from=${new Date(base).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`)).body;
    expect(r2.entries[0]).toMatchObject({ standardFrom: 'atual', expected: 60, status: 'divergencia' });
  });

  it('mudar o ciclo depois não reescreve o histórico', async () => {
    await gestorProd.put('/api/producao/padroes', { machine: '12', pn: 'PN-A', cycleSeconds: 30, cavities: 1 });
    const r = (await lider.get(`/api/producao/conferencia?machine=12&from=${new Date(base).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`)).body;
    expect(r.entries.every((e: any) => e.cycleSeconds === 60)).toBe(true);
  });

  it('correção: quem apontou corrige, outro líder não; o valor anterior fica na auditoria', async () => {
    const [e] = await q<{ id: string }>(`SELECT id FROM production_entries WHERE machine = '22'`);
    const body = { machine: '22', pn: 'PN-B', start: iso(base + 3 * H), end: iso(base + 4 * H), quantity: 230 };
    const outro = await new Client(ctx.app).login((await createUser('Lider Prod Dois', 'lider', 'producao')).email);
    expect((await outro.patch(`/api/producao/apontamentos/${e.id}`, body)).status).toBe(403);
    expect((await lider.patch(`/api/producao/apontamentos/${e.id}`, body)).status).toBe(200);
    const [a] = await q<any>(`SELECT data FROM audit_events WHERE action = 'producao.corrigir' AND entity_id = $1`, [e.id]);
    expect(a.data.antes.quantity).toBe(200);
  });

  it('Controle de Setup fora do ar: a conferência sai sem os setups e avisa', async () => {
    setSetupFetcher(async () => { throw new Error('Controle de Setup respondeu 503'); });
    const r = await lider.get(`/api/producao/conferencia?machine=20&from=${new Date(base).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`);
    expect(r.status).toBe(200);
    expect(r.body.setup).toMatchObject({ ok: false });
    setSetupFetcher(async () => []);
  });

  it('importa os ciclos do Controle de Ciclo sem sobrescrever os digitados', async () => {
    setCycleProducts(async () => [
      { pn: 'PN-A', machine: '12', cycle: 45 }, // typed by hand above: kept
      { pn: 'PN-C', machine: '8', cycle: 50 },
      { pn: 'PN-D', machine: 'INJ', cycle: 20 }, // machine not registered
      { pn: 'PN-E', machine: '8', cycle: 0 },
      { pn: 'PN-F', machine: 'INJEÇÃO 120T', cycle: 40 },
    ]);
    const r = await gestorProd.post('/api/producao/padroes/importar-ciclo');
    expect(r.body).toMatchObject({ total: 5, added: 2, kept: 1, skipped: ['PN-D (máq. INJ)', 'PN-E (máq. 8)'] });
    const [a] = await q<any>(`SELECT cycle_seconds::float AS c, source FROM production_standards WHERE pn = 'PN-A' AND machine = '12'`);
    expect(a).toEqual({ c: 30, source: 'manual' });
    expect((await q<any>(`SELECT machine FROM production_standards WHERE pn = 'PN-F'`))[0].machine).toBe('INJETORA 120 T');
    expect((await lider.post('/api/producao/padroes/importar-ciclo')).status).toBe(403);
  });

  it('importa ciclo e cavidades da planilha do PCP (planejamento vence a base; digitado à mão fica)', async () => {
    const c = (v: string | number | null) => ({ v });
    const buf = writeXlsx([
      { name: 'BASE att 23-09', rows: [
        ['DESCRIÇÃO', 'PN NEO', 'CLIENTE', 'MÁQUINA\nPADRÃO', 'CICLO', 'CAVIDADE'].map(c),
        ['Duto', 10009990001, 'X', '8', 60, 2].map(c),
        ['Duto 2', 10009990002, 'X', '10', 50, 1].map(c),
        ['Mangueira', 10009990003, 'X', 'Comprado', 76, 1].map(c),
        ['Peça A', 10009990005, 'X', '12', 99, 1].map(c),
      ] },
      { name: 'PLANEJAMENTO', rows: [
        [c('Planejamento Diário')],
        ['Máquinas', 'T1', 'T2', 'T3', 'PART NUMBER', 'Tempo \nCiclo', 'CAV', 'PEÇAS\nPOR HORA'].map(c),
        ['MC-10', 1, 1, 1, 10009990002, 45, 1, 80].map(c),
        ['MC-INJ 120', 1, 1, 1, 8109990009, 40, 8, 720].map(c),
        ['MC-15', 2, 2, 2, 10009990010, 70, 1, 102].map(c),
        ['ZONA 01 (GRUPO 1)', null, null, null, null, null, null, null].map(c),
      ] },
    ]);
    await gestorProd.put('/api/producao/padroes', { machine: '12', pn: '10009990005', cycleSeconds: 30, cavities: 1 });
    const parsed = parsePlanCycles(readXlsx(buf));
    expect(parsed.sheets).toEqual(['BASE att 23-09', 'PLANEJAMENTO']);
    expect(parsed.mismatches).toMatchObject([{ machine: 'MC-15', pn: '10009990010', perHour: 102 }]);
    expect(planMachineKey('MC-02')).toBe('2');
    expect(planMachineKey('Injeção 470T')).toBe('INJETORA470T');

    const send = async (commit: 0 | 1) => {
      const boundary = '----frtest' + Date.now();
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="PLANEJAMENTO.xlsm"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        buf, Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const r = await ctx.app.inject({ method: 'POST', url: `/api/producao/padroes/importar-planilha?commit=${commit}`, payload: body,
        headers: { cookie: gestorProd.cookie, 'x-requested-with': 'fast-response', 'content-type': `multipart/form-data; boundary=${boundary}` } });
      return { status: r.statusCode, body: r.json() };
    };
    const preview = await send(0);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ total: 6, added: 4, manual: 1, outside: [{ machine: 'Comprado', n: 1 }] });
    expect((await q<any>(`SELECT 1 FROM production_standards WHERE pn = '10009990001'`))).toHaveLength(0);
    expect((await send(1)).status).toBe(200);
    const rows = await q<any>(`SELECT machine, pn, cycle_seconds::float AS c, cavities, source FROM production_standards WHERE pn LIKE '%999000%' ORDER BY pn, machine`);
    expect(rows).toEqual(expect.arrayContaining([
      { machine: '8', pn: '10009990001', c: 60, cavities: 2, source: 'planilha_pcp' },
      { machine: '10', pn: '10009990002', c: 45, cavities: 1, source: 'planilha_pcp' },
      { machine: 'INJETORA 120 T', pn: '8109990009', c: 40, cavities: 8, source: 'planilha_pcp' },
      { machine: '12', pn: '10009990005', c: 30, cavities: 1, source: 'manual' },
    ]));
    // a second run changes nothing
    expect((await send(0)).body).toMatchObject({ added: 0, updated: 0, same: 4 });
  });

  it('ordem aberta com a máquina rodando passa a contar como parada quando o líder confirma', async () => {
    const t = base - 5 * H;
    const os = await operador.post('/api/os', { areaId: prod, location: 'maquina', assetRef: '12', component: 'maquina', kind: 'mecanica', machineStopped: false, description: 'Barulho no motor' });
    expect(os.status).toBe(201);
    await q(`UPDATE work_orders SET opened_at = $2, finished_at = $3, status = 'finalizada' WHERE id = $1`, [os.body.id, new Date(t + 10 * MIN), new Date(t + 40 * MIN)]);
    expect((await report(lider, '12', 'PN-A', t, t + H, 30)).status).toBe(201);
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const conf = async () => (await lider.get(`/api/producao/conferencia?machine=12&from=${day(t - 30 * H)}&to=${day(Date.now() + 30 * H)}`)).body.entries
      .find((e: any) => +new Date(e.start) === t);
    expect((await conf()).stopMin).toBe(0);
    expect((await operador.post('/api/producao/ordem-parou', { ref: os.body.code })).status).toBe(403);
    expect((await lider.post('/api/producao/ordem-parou', { ref: os.body.code })).status).toBe(200);
    expect((await conf())).toMatchObject({ stopMin: 30, justifiedMin: 30 });
    const ev = await q<any>(`SELECT action, data FROM work_order_events WHERE work_order_id = $1 AND action = 'parada_corrigida'`, [os.body.id]);
    expect(ev[0].data).toMatchObject({ de: 'rodando', para: 'parada' });
  });

  it('co-produtos: importa a lista, só gestor edita e o tempo da máquina conta uma vez no OEE', async () => {
    const c = (v: string | number | null) => ({ v });
    const buf = writeXlsx([{ name: 'Lista Co-Produtos', rows: [
      ['COD_PRINCIPAL', 'COD_SECUNDARIO', 'QUANTIDADE'].map(c),
      [c('CO-MAIN'), c('CO-SEC'), c(-1)],
      [c(10009990301), c(10009990302), c(-1)],
      [c('CO-MAIN'), c('CO-SEC'), c(-1)],
    ] }]);
    const send = async (cl: Client, commit: 0 | 1) => {
      const boundary = '----frco' + Date.now();
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="co.xlsx"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        buf, Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const r = await ctx.app.inject({ method: 'POST', url: `/api/producao/coprodutos/importar?commit=${commit}`, payload: body,
        headers: { cookie: cl.cookie, 'x-requested-with': 'fast-response', 'content-type': `multipart/form-data; boundary=${boundary}` } });
      return { status: r.statusCode, body: r.json() };
    };
    expect((await send(lider, 1)).status).toBe(403);
    expect((await send(gestorProd, 0)).body).toEqual({ found: 2, added: 2, same: 0 });
    expect((await q('SELECT 1 FROM coproducts'))).toHaveLength(0);
    expect((await send(gestorProd, 1)).body).toEqual({ found: 2, added: 2, same: 0 });
    expect((await send(gestorProd, 1)).body).toEqual({ found: 2, added: 0, same: 2 });
    expect((await lider.get('/api/producao/coprodutos')).body.items).toEqual([{ main: '10009990301', co: '10009990302' }, { main: 'CO-MAIN', co: 'CO-SEC' }]);
    expect((await lider.post('/api/producao/coprodutos', { main: 'X1', co: 'X2' })).status).toBe(403);
    expect((await gestorProd.post('/api/producao/coprodutos', { main: 'x1', co: 'X1' })).status).toBe(400);

    for (const pn of ['CO-MAIN', 'CO-SEC']) await gestorProd.put('/api/producao/padroes', { machine: '14', pn, cycleSeconds: 60, cavities: 1 });
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const url = `/api/producao/oee?machine=14&from=${day(base - 30 * H)}&to=${day(Date.now() + 30 * H)}`;
    const planned = async () => (await admin.get(url)).body.byMachine.find((m: any) => m.key === '14')?.plannedMin ?? 0;
    const p0 = await planned();
    const t0 = base - 3 * H;
    expect((await report(lider, '14', 'CO-MAIN', t0, t0 + H, 60)).status).toBe(201);
    expect((await report(lider, '14', 'CO-SEC', t0, t0 + H, 60)).status).toBe(201);
    expect(await planned()).toBe(p0 + 60);
    const o = (await admin.get(url)).body;
    expect(o.byPn.some((x: any) => x.key === 'CO-SEC')).toBe(true);
    const conf = (await admin.get(`/api/producao/conferencia?machine=14&from=${day(t0 - 30 * H)}&to=${day(Date.now() + 30 * H)}`)).body;
    expect(conf.entries.find((e: any) => e.pn === 'CO-SEC').coOf).toBe('CO-MAIN');
    const mainE = conf.entries.find((e: any) => e.pn === 'CO-MAIN');
    expect(mainE.coOf).toBeNull();
    // the reason of the main PN goes to its co-product of the same hour
    expect((await lider.post(`/api/producao/apontamentos/${mainE.id}/motivo`, { reason: 'Falta de operador', kind: 'ritmo' })).body).toMatchObject({ coproducts: 1 });
    expect((await q<any>(`SELECT gap_reason FROM production_entries WHERE pn = 'CO-SEC'`))[0].gap_reason).toBe('Falta de operador');

    // removing the pair, each PN counts its own time again
    expect((await gestorProd.req('DELETE', '/api/producao/coprodutos?main=CO-MAIN&co=CO-SEC')).status).toBe(200);
    expect((await gestorProd.req('DELETE', '/api/producao/coprodutos?main=CO-MAIN&co=CO-SEC')).status).toBe(400);
    expect(await planned()).toBe(p0 + 120);
  });
});
