import { DateTime } from 'luxon';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activeLines, lineFinish, lineStart, mountedAfter, priorityFromNote, setupNeeds, shiftQty, timeToMin } from '../../shared/pcp.js';
import { one, q } from '../src/db.js';
import { assemblyOf } from '../src/routes/pcp.js';
import { roundPlan } from '../src/routes/productionRound.js';
import { setSetupFetcher } from '../src/services/setups.js';
import { getConfig } from '../src/settings.js';
import { Client, createUser, setup } from './helpers.js';

const ZONE = 'America/Sao_Paulo';
const line = (machine: string, pn: string, shifts: number[], extra: Record<string, unknown> = {}) => ({
  machine, pn, shifts, op: null, hours: [7, 7, 7].map((h, i) => (shifts.includes(i + 1) ? h : 0)), operators: [1, 1, 1],
  plannedQty: [0, 1, 2].map((i) => (shifts.includes(i + 1) ? shiftQty(60, 1, 7) : 0)), qtyManual: false, cycleSeconds: 60, cavities: 1, priority: 0, note: null, ...extra,
});

describe('regras do planejamento', () => {
  it('linha do plano que não é máquina acha a sua montagem', () => {
    const list = ['0539.01', '492 / 493.01', '10001069614', 'ROBO 1', 'CARBOW', '0516'];
    expect(assemblyOf('MONT', '10001053901', list)).toEqual({ code: '0539.01', created: false });
    expect(assemblyOf('MONT', '10001049301B', list)).toEqual({ code: '492 / 493.01', created: false });
    expect(assemblyOf('MONT', '10001069614', list)).toEqual({ code: '10001069614', created: false });
    expect(assemblyOf('MONT', '10001051601B', list)).toEqual({ code: '0516', created: false });
    expect(assemblyOf('ROBO 01', '8101003039', list)).toEqual({ code: 'ROBO 1', created: false });
    expect(assemblyOf('MONT', '10001031507', list)).toEqual({ code: '10001031507', created: true });
    expect(assemblyOf('WIP/HONDA', '10001064808', list)).toEqual({ code: 'WIP/HONDA 10001064808', created: true });
    expect(assemblyOf('wip/honda', '10001064808', [...list, 'WIP/HONDA 10001064808'])).toEqual({ code: 'WIP/HONDA 10001064808', created: false });
  });

  it('quantidade do turno como na planilha: peças/hora × horas × 0,82', () => {
    expect(shiftQty(60, 1, 7)).toBe(344);
    expect(shiftQty(40, 8, 7)).toBe(4132);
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
      { machine: '3', pn: 'C', fromPn: 'A', shift: 1, at: 360 },
      { machine: '15', pn: 'D', fromPn: 'B', shift: 2, at: 840 },
    ]);
  });

  it('previsão de término: quantidade ÷ (peças/h × 82%) pelos turnos da linha', () => {
    // 60 pç/h × 0,82 = 49,2 pç/h; 344,4 pç = 7 h → T1 inteiro (7 h produtivas em 8 h) (344 pç inteiras) termina às 13:59
    expect(lineFinish(line('10', 'A', [1]))).toEqual({ needHours: 7, at: 839 });
    // metade da quantidade, começando às 11h: 3,5 h de 3 h disponíveis no T1 (11-14 com 3 h) e o resto no T2
    const l = { ...line('10', 'B', [1, 2], { startTime: '11:00' }), hours: [3, 7, 0], plannedQty: [172.2, 0, 0], qtyManual: true };
    expect(lineFinish(l)).toEqual({ needHours: 3.5, at: 840 + Math.round((0.5 / 7) * 480) });
    expect(lineFinish({ ...l, plannedQty: [1000, 0, 0] })?.at).toBeNull();
  });

  it('"começa às": dois setups na mesma máquina no mesmo dia (11h e 21h)', () => {
    const ls = [line('10', 'A', [1]), line('10', 'B', [1, 2], { startTime: '11:00' }), line('10', 'C', [2, 3], { startTime: '21:00' })];
    expect(setupNeeds(ls, new Map([['10', ['A']]]), new Set(['10']))).toEqual([
      { machine: '10', pn: 'B', fromPn: 'A', shift: 1, at: 660 },
      { machine: '10', pn: 'C', fromPn: 'B', shift: 2, at: 1260 },
    ]);
    const at = (h: number) => activeLines(ls, h * 60, h * 60 + 60).map((l) => l.pn);
    expect([at(6), at(10), at(11), at(14), at(20), at(21), at(22), at(29)]).toEqual([['A'], ['A'], ['B'], ['B'], ['B'], ['C'], ['C'], ['C']]);
    expect(mountedAfter(ls).get('10')).toEqual(['C']);
    // depois da meia-noite (3º turno) e sábado com outro horário de turno
    expect(timeToMin('02:30')).toBe(1590);
    expect(lineStart(line('10', 'D', [3], { startTime: '02:30' }))).toBe(1590);
    expect(setupNeeds([line('10', 'A', [1]), line('10', 'B', [1, 2], { startTime: '09:00' })], new Map([['10', ['A']]]), new Set(['10']), [360, 660, 960]))
      .toEqual([{ machine: '10', pn: 'B', fromPn: 'A', shift: 1, at: 540 }]);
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
    // the assembly line of the plan goes to the leader's launch too (João, 04/12/2026), as a montagem named by its PN
    expect(pub.body).toMatchObject({ lines: 3, inPlan: 3, newAssemblies: ['10002001708'], setups: { created: 1, total: 1 } });
    // the plan the hour round and the panel read
    const plan = await q<any>(`SELECT i.machine, i.priority, i.planned_qty::float8[] AS qty FROM production_plan_items i JOIN production_plans p ON p.id = i.plan_id
      WHERE p.plan_date = $1 ORDER BY i.machine`, [date]);
    expect(plan.map((p) => p.machine)).toEqual(['10002001708', '20', '3']);
    expect(await one(`SELECT type, active FROM assets WHERE code = '10002001708'`)).toEqual({ type: 'montagem', active: true });
    expect(plan.find((p) => p.machine === '3')).toMatchObject({ priority: true, qty: [344, 344, 344] });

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

  it('"começa às": setups no horário certo, o mesmo PN duas vezes no dia e a rodada mostra o PN da hora', async () => {
    const d2 = d1.plus({ days: 7 }).toISODate()!; // a Wednesday; the day before has no program, so it starts from `date`
    const X = '10001077701', Y = '10001077702';
    const items = [
      line('3', X, [1, 2], { startTime: '11:00', dueAt: DateTime.fromISO(`${d2}T16:00`, { zone: ZONE }).toISO() }), line('3', Y, [2], { startTime: '15:00' }), line('3', X, [2, 3], { startTime: '21:00' }),
      line('20', '10001059901', [1, 2, 3]),
    ];
    const pub = await admin.post(`/api/pcp/programa/publicar?date=${d2}`, { items });
    expect(pub.status).toBe(200);
    expect(pub.body.setups).toMatchObject({ created: 3, total: 3 });
    const rows = await q<any>(`SELECT pn, from_pn, planned_shift, planned_at FROM setups WHERE plan_date = $1 AND status <> 'cancelado' ORDER BY planned_at`, [d2]);
    expect(rows.map((r) => [r.pn, r.from_pn, r.planned_shift, DateTime.fromJSDate(r.planned_at).setZone(ZONE).toFormat('HH:mm')])).toEqual([
      [X, '10001099999', 1, '11:00'], [Y, X, 2, '15:00'], [X, Y, 2, '21:00'],
    ]);
    expect((await admin.get(`/api/pcp/programa?date=${d2}`)).body.items[0].startTime).toBe('11:00');
    // publishing again keeps all three (two of them with the same PN)
    expect((await admin.post(`/api/pcp/programa/publicar?date=${d2}`, { items })).body.setups).toMatchObject({ created: 0, kept: 3, cancelled: 0 });
    // moving the last change to 22h keeps the setup and moves its time
    items[2] = line('3', X, [3], { startTime: '22:00' });
    expect((await admin.post(`/api/pcp/programa/publicar?date=${d2}`, { items })).body.setups).toMatchObject({ created: 0, kept: 3 });
    const last = await one<any>(`SELECT planned_at FROM setups WHERE plan_date = $1 AND status <> 'cancelado' ORDER BY planned_at DESC LIMIT 1`, [d2]);
    expect(DateTime.fromJSDate(last.planned_at).setZone(ZONE).toFormat('HH:mm')).toBe('22:00');

    // the hour round of that day (the endpoint only goes up to now, so the plan is read directly)
    const { shifts } = await getConfig();
    const pnAt = async (h: number) => {
      const end = DateTime.fromISO(d2, { zone: ZONE }).startOf('day').plus({ hours: h + 1 });
      return (await roundPlan(end, ZONE, shifts)).rows.filter((x) => x.machine === '3').map((x) => x.pn);
    };
    expect(await pnAt(10)).toEqual([]);
    expect(await pnAt(11)).toEqual([X]);
    const due = (await roundPlan(DateTime.fromISO(d2, { zone: ZONE }).startOf('day').plus({ hours: 12 }), ZONE, shifts)).rows.find((x) => x.machine === '3')!.dueAt;
    expect(DateTime.fromISO(due!).setZone(ZONE).toFormat('HH:mm')).toBe('16:00');
    expect(await pnAt(16)).toEqual([Y]);
    expect(await pnAt(22)).toEqual([X]);
    await q(`UPDATE setups SET status = 'cancelado' WHERE plan_date = $1`, [d2]);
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

  it('setup do dia: iniciar pela máquina usa o setup do PCP, observação, filtros e Excel', async () => {
    await q(`INSERT INTO setups (machine, pn, status, source, plan_date, planned_shift, planned_at, created_by)
             VALUES ('15', '10001055501', 'programado', 'pcp', $1, 1, now(), (SELECT id FROM users LIMIT 1))`, [date]);
    const prog = (await admin.get('/api/setup/quadro')).body.programmed.find((x: any) => x.machine === '15' && x.pn === '10001055501');
    expect(prog).toBeTruthy();
    {
      const started = await admin.post('/api/setup', { machine: prog.machine, pn: prog.pn, operatorName: 'Edson' });
      expect(started.body).toMatchObject({ id: prog.id, status: 'em_andamento', source: 'pcp', operatorName: 'Edson' });
      expect((await admin.post(`/api/setup/${prog.id}/observacao`, { note: 'faltou garra' })).body.note).toBe('faltou garra');
      const hist = (await admin.get(`/api/setup/historico?machine=${prog.machine}&status=em_andamento`)).body;
      expect(hist.rows.map((r: any) => r.id)).toEqual([prog.id]);
      expect(hist.filters.operators).toContain('Edson');
      expect((await admin.get('/api/setup/historico?late=1')).body.rows.every((r: any) => r.setupMin > 150)).toBe(true);
      await q(`UPDATE setups SET status = 'cancelado' WHERE id = $1`, [prog.id]);
    }
    const x = await admin.get('/api/setup/export.xlsx');
    expect(x.status).toBe(200);
    expect((await lider.get('/api/setup/export.xlsx')).status).toBe(403);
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
    // only a PN of the machine's carga máquina starts a setup
    expect((await st.post('/api/setup', { machine: '3', pn: '10001060099', operatorName: 'Setupista Teste' })).status).toBe(400);
    await q(`INSERT INTO production_standards (machine, pn, cycle_seconds, cavities, source) VALUES ('3', '10001060002', 60, 1, 'manual') ON CONFLICT DO NOTHING`);
    expect((await st.get('/api/setup/carga?machine=3')).body.pns).toContain('10001060002');
    const r = await st.post('/api/setup', { machine: '3', pn: '10001060002', operatorName: 'Setupista Teste' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'em_andamento', machine: '3' });
    await q(`UPDATE setups SET status = 'cancelado' WHERE id = $1`, [r.body.id]);
  });

  it('setup fora do plano entra como parada na conferência de produção', async () => {
    await q(`INSERT INTO production_standards (machine, pn, cycle_seconds, cavities, source) VALUES ('20', '10001060001', 60, 1, 'manual') ON CONFLICT DO NOTHING`);
    const r = await admin.post('/api/setup', { machine: '20', pn: '10001060001', operatorName: 'Setupista B' });
    expect(r.status).toBe(200);
    const { setupSnapshot } = await import('../src/services/setups.js');
    const snap = await setupSnapshot(Date.now() - 3600_000);
    expect(snap?.rows.some((x) => x.machine === '20' && x.status === 'Em andamento')).toBe(true);
  });
});

describe('linhas separadas por PN', () => {
  it('OS aberta na WIP/HONDA vale para cada PN dela', async () => {
    const { parentLineKey } = await import('../../shared/production.js');
    expect(parentLineKey('WIP/HONDA 10001076208M')).toBe('WIP/HONDA');
    expect(parentLineKey('WIP/HONDA')).toBeNull();
    expect(parentLineKey('ROBO 1')).toBeNull();
  });
});
