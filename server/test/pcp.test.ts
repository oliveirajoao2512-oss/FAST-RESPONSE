import { DateTime } from 'luxon';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mountedAfter, priorityFromNote, setupNeeds, shiftQty } from '../../shared/pcp.js';
import { q } from '../src/db.js';
import { setSetupFetcher } from '../src/services/setups.js';
import { Client, createUser, setup } from './helpers.js';

const ZONE = 'America/Sao_Paulo';
const line = (machine: string, pn: string, shifts: number[], extra: Record<string, unknown> = {}) => ({
  machine, pn, shifts, op: null, hours: [7, 7, 7].map((h, i) => (shifts.includes(i + 1) ? h : 0)), operators: [1, 1, 1],
  plannedQty: [0, 1, 2].map((i) => (shifts.includes(i + 1) ? shiftQty(60, 1, 7) : 0)), qtyManual: false, cycleSeconds: 60, cavities: 1, priority: 0, note: null, ...extra,
});

describe('regras do planejamento', () => {
  it('quantidade do turno como na planilha: peças/hora × horas × 0,82', () => {
    expect(shiftQty(60, 1, 7)).toBe(344.4);
    expect(shiftQty(40, 8, 7)).toBe(4132.8);
    expect(shiftQty(null, 1, 7)).toBe(0);
  });

  it('prioridade a partir das observações', () => {
    expect(priorityFromNote('SUPER CRÍTICO / RISCO DE RUPTURA')).toBe(2);
    expect(priorityFromNote('Usinar Duto - KLT PWT / CRITICO')).toBe(1);
    expect(priorityFromNote('2ª TROCA / BRASIL')).toBe(0);
  });

  it('setup quando a máquina muda de PN, inclusive no meio do dia; família de molde não gera troca', () => {
    const machines = new Set(['3', '4', '15', '20']);
    const before = mountedAfter([line('3', 'A', [1, 2, 3]), line('4', 'F1', [1]), line('4', 'F2', [1]), line('15', 'B', []), line('20', 'Z', [1])]);
    const needs = setupNeeds([
      line('3', 'C', [1, 2, 3]),              // troca no início do dia
      line('4', 'F1', [1, 2]), line('4', 'F2', [1, 2]), // mesma família: nada
      line('15', 'B', [1]), line('15', 'D', [2, 3]),     // estava parada com B montado; troca no 2º turno
      line('MONT', 'X', [1]),                 // linha de montagem: não é máquina
      line('22', 'Y', [1]),                   // sem informação do dia anterior: não dá para saber
    ], before, machines);
    expect(needs).toEqual([
      { machine: '3', pn: 'C', fromPn: 'A', shift: 1 },
      { machine: '15', pn: 'D', fromPn: 'B', shift: 2 },
    ]);
  });
});

describe('planejamento diário e setup', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  let admin: Client, lider: Client;
  // a Wednesday in the future, so nothing else in the database is on it
  let d1 = DateTime.now().setZone(ZONE).plus({ days: 10 }).startOf('day');
  while (d1.weekday !== 3) d1 = d1.plus({ days: 1 });
  const d0 = d1.minus({ days: 1 }).toISODate()!;
  const date = d1.toISODate()!;

  beforeAll(async () => {
    ctx = await setup();
    admin = await ctx.c('admin');
    lider = await ctx.c('liderProd');
    setSetupFetcher(async () => []);
  });
  afterAll(async () => { setSetupFetcher(null); await ctx.app.close(); });

  it('só o administrador enquanto é prévia', async () => {
    expect((await lider.get(`/api/pcp/programa?date=${date}`)).status).toBe(403);
    expect((await lider.get('/api/setup/quadro')).status).toBe(403);
    expect((await admin.get(`/api/pcp/programa?date=${date}`)).status).toBe(200);
  });

  it('publica o dia anterior, copia para o dia seguinte e o setup nasce da troca de PN', async () => {
    const day0 = [line('3', '10001044114', [1, 2, 3]), line('20', '10001059901', [1, 2, 3])];
    expect((await admin.post(`/api/pcp/programa/publicar?date=${d0}`, { items: day0 })).status).toBe(200);

    const base = (await admin.get(`/api/pcp/programa/base?date=${date}`)).body;
    expect(base.from).toEqual({ date: d0, source: 'programa' });
    expect(base.items).toHaveLength(2);

    const items = [
      line('3', '10001099999', [1, 2, 3], { priority: 2, note: 'SUPER CRÍTICO', seq: 4 }),
      line('20', '10001059901', [1, 2, 3]),
      line('MONT', '10002001708', [1]),
    ];
    expect((await admin.put(`/api/pcp/programa?date=${date}`, { items })).status).toBe(200);
    const draft = (await admin.get(`/api/pcp/programa?date=${date}`)).body;
    expect(draft.program).toMatchObject({ publishedAt: null, changed: true });
    expect(draft.items).toHaveLength(3);
    expect(draft.previous.mounted['3']).toEqual(['10001044114']);

    const pub = await admin.post(`/api/pcp/programa/publicar?date=${date}`, { items });
    expect(pub.status).toBe(200);
    expect(pub.body).toMatchObject({ lines: 3, inPlan: 2, setups: { created: 1, total: 1 } });
    // the plan the hour round and the panel read
    const plan = await q<any>(`SELECT i.machine, i.priority, i.planned_qty::float8[] AS qty FROM production_plan_items i JOIN production_plans p ON p.id = i.plan_id
      WHERE p.plan_date = $1 ORDER BY i.machine`, [date]);
    expect(plan.map((p) => p.machine)).toEqual(['20', '3']);
    expect(plan.find((p) => p.machine === '3')).toMatchObject({ priority: true, qty: [344.4, 344.4, 344.4] });

    const board = (await admin.get('/api/setup/quadro')).body;
    const s = board.programmed.find((x: any) => x.machine === '3');
    expect(s).toMatchObject({ pn: '10001099999', fromPn: '10001044114', plannedShift: 1, source: 'pcp', estimatedMin: 150, seq: 4 });
    expect(draft.items[0].seq).toBe(4);
    expect((await q<any>(`SELECT i.seq FROM production_plan_items i JOIN production_plans p ON p.id = i.plan_id WHERE p.plan_date = $1 AND i.machine = '3'`, [date]))[0].seq).toBe(4);
    expect(DateTime.fromISO(s.plannedAt).setZone(ZONE).toFormat('yyyy-MM-dd HH:mm')).toBe(`${date} 06:00`);

    // publishing again does not duplicate; taking the change out cancels the programmed setup
    expect((await admin.post(`/api/pcp/programa/publicar?date=${date}`, { items })).body.setups).toMatchObject({ created: 0, kept: 1 });
    const again = [line('3', '10001044114', [1, 2, 3]), items[1]];
    expect((await admin.post(`/api/pcp/programa/publicar?date=${date}`, { items: again })).body.setups).toMatchObject({ created: 0, cancelled: 1 });
    expect((await q(`SELECT status FROM setups WHERE machine = '3'`))[0]).toMatchObject({ status: 'cancelado' });
    await admin.post(`/api/pcp/programa/publicar?date=${date}`, { items });
  });

  it('setup: inicia, checklist e motivo acima de 2h30, aguarda e libera a produção', async () => {
    const board = (await admin.get('/api/setup/quadro')).body;
    const s = board.programmed.find((x: any) => x.machine === '3' && x.status === 'programado');
    expect((await admin.post(`/api/setup/${s.id}/iniciar`, { operatorName: 'Setupista A' })).body).toMatchObject({ status: 'em_andamento', operatorName: 'Setupista A' });
    // a second setup on the same machine is refused
    expect((await admin.post('/api/setup', { machine: '3', pn: '123456' })).status).toBe(409);
    expect((await admin.post(`/api/setup/${s.id}/finalizar`, { checklist: { molde: true, trefila: false, liberado: true } })).status).toBe(400);
    // it took 3 hours
    await q(`UPDATE setups SET started_at = now() - interval '3 hours' WHERE id = $1`, [s.id]);
    const ok = { molde: true, trefila: true, liberado: true };
    expect((await admin.post(`/api/setup/${s.id}/finalizar`, { checklist: ok })).body.erro).toMatch(/2h30/);
    const fin = await admin.post(`/api/setup/${s.id}/finalizar`, { checklist: ok, toolReason: 'Aquecimento ou equalização térmica da trefila' });
    expect(fin.body).toMatchObject({ status: 'aguardando_producao', toolDelay: true, setupMin: 180 });
    const prod = await admin.post(`/api/setup/${s.id}/producao`, { stopAfter: 'Falta de Embalagem' });
    expect(prod.body).toMatchObject({ status: 'finalizado', stopAfter: 'Falta de Embalagem' });
    const hist = (await admin.get('/api/setup/historico')).body;
    expect(hist.kpis).toMatchObject({ n: 1, avgMin: 180, late: 1 });
    // the next estimate for machine 3 uses its history
    const { estimateSetupMin } = await import('../src/routes/pcp.js');
    expect(await estimateSetupMin('3')).toBe(180);
  });

  it('carga máquina: libera um PN em outra máquina com o ciclo do PN', async () => {
    await q(`INSERT INTO production_standards (machine, pn, cycle_seconds, cavities, source) VALUES ('20', '10001077701', 50, 2, 'manual')`);
    const r = await admin.post('/api/pcp/carga-maquina', { machine: '3', pn: '10001077701' });
    expect(r.body).toMatchObject({ added: true, machine: '3', cycleSeconds: 50, cavities: 2 });
    expect((await admin.post('/api/pcp/carga-maquina', { machine: '3', pn: '10001077701' })).body.added).toBe(false);
    expect((await admin.post('/api/pcp/carga-maquina', { machine: '3', pn: '10009999999' })).status).toBe(400);
    expect((await admin.post('/api/pcp/carga-maquina', { machine: '3', pn: '10009999999', cycleSeconds: 40 })).body).toMatchObject({ added: true, cavities: 1 });
    expect((await lider.post('/api/pcp/carga-maquina', { machine: '3', pn: '10001077701' })).status).toBe(403);
  });

  it('liberação pelas Configurações (sem mexer no código) e carga máquina editável', async () => {
    expect((await lider.get('/api/setup/quadro')).status).toBe(403);
    expect((await admin.put('/api/admin/settings', { config: { pcp: { released: true } } })).status).toBe(200);
    expect((await lider.get('/api/setup/quadro')).status).toBe(200);
    expect((await lider.get(`/api/pcp/programa?date=${date}`)).status).toBe(403); // líder runs setups, does not program
    expect((await lider.get('/api/auth/me')).body.user.pcpReleased).toBe(true);
    await admin.put('/api/admin/settings', { config: { pcp: { released: false } } });
    expect((await lider.get('/api/setup/quadro')).status).toBe(403);
    // taking a PN off a machine
    await q(`INSERT INTO production_standards (machine, pn, cycle_seconds, cavities, source) VALUES ('20', '10001088801', 30, 1, 'manual')`);
    expect((await admin.req('DELETE', '/api/producao/padroes?machine=20&pn=10001088801')).status).toBe(200);
    expect((await admin.req('DELETE', '/api/producao/padroes?machine=20&pn=10001088801')).status).toBe(400);
  });

  it('perfil Setup: usa o quadro de Setup e abre OS/OA, sem o resto do sistema', async () => {
    const u = await createUser('Setupista Teste', 'setupista', null);
    const st = await new Client(ctx.app).login(u.email);
    expect((await st.get('/api/setup/quadro')).status).toBe(200);
    expect((await st.get('/api/os')).status).toBe(200);
    expect((await st.get('/api/oa')).status).toBe(200);
    expect((await st.get(`/api/pcp/programa?date=${date}`)).status).toBe(403);
    expect((await st.get('/api/issues')).status).toBe(403);
    const r = await st.post('/api/setup', { machine: '3', pn: '10001060002', operatorName: 'Setupista Teste' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'em_andamento', machine: '3' });
    await q(`UPDATE setups SET status = 'cancelado' WHERE id = $1`, [r.body.id]);
  });

  it('setup fora do plano entra como parada na conferência de produção', async () => {
    const r = await admin.post('/api/setup', { machine: '20', pn: '10001060001', operatorName: 'Setupista B' });
    expect(r.status).toBe(200);
    const { setupSnapshot } = await import('../src/services/setups.js');
    const snap = await setupSnapshot(Date.now() - 3600_000);
    expect(snap?.rows.some((x) => x.machine === '20' && x.status === 'Em andamento')).toBe(true);
  });
});
