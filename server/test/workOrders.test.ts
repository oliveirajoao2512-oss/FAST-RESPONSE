import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { woTimes, workedMs } from '../../shared/maintenance.js';
import { one, q } from '../src/db.js';
import { resetMaintenanceAreaCache } from '../src/routes/workOrders.js';
import { areaId, Client, createUser, setup } from './helpers.js';

let ctx: Awaited<ReturnType<typeof setup>>;
let admin: Client, gestor: Client, liderMan: Client, operador: Client, gerenteMan: Client, joao: Client, pedro: Client;
let prod: number;
let joaoId: string, pedroId: string;

beforeAll(async () => {
  ctx = await setup();
  resetMaintenanceAreaCache();
  [admin, gestor, liderMan, operador] = await Promise.all((['admin', 'gestor', 'liderMan', 'operador'] as const).map((k) => ctx.c(k)));
  const gm = await createUser('Gerente Manutencao', 'gestor', 'manutencao');
  const j = await createUser('Joao Manutentor', 'manutentor', null);
  const p = await createUser('Pedro Manutentor', 'manutentor', null);
  joaoId = j.id;
  pedroId = p.id;
  [gerenteMan, joao, pedro] = await Promise.all([gm, j, p].map((u) => new Client(ctx.app).login(u.email)));
  prod = await areaId('producao');
});
afterAll(async () => {
  await ctx.app.close();
});

const open = (cl: Client, extra: Record<string, unknown> = {}) =>
  cl.post('/api/os', { areaId: prod, location: 'maquina', assetRef: '17A', component: 'maquina', kind: 'mecanica', machineStopped: false, description: 'Vazamento de óleo no cilindro', ...extra });
const detail = async (id: string) => (await operador.get(`/api/os/${id}`)).body;

describe('tempos', () => {
  it('desconta pausas do tempo trabalhado', () => {
    const h = (n: number) => new Date(Date.UTC(2026, 9, 22, n));
    expect(workedMs({ from: h(8), to: h(12) }, [{ from: h(9), to: h(10) }])).toBe(3 * 3600_000);
    const t = woTimes({ opened_at: h(7), first_accepted_at: h(8), finished_at: h(12) }, [{ from: h(9), to: h(10) }]);
    expect(t).toEqual({ waitMs: 3600_000, workMs: 3 * 3600_000, pausedMs: 3600_000, totalMs: 5 * 3600_000 });
  });
});

describe('acesso do manutentor', () => {
  it('vê só as OS: o resto do sistema é recusado no servidor', async () => {
    expect((await joao.get('/api/auth/me')).status).toBe(200);
    expect((await joao.get('/api/os')).status).toBe(200);
    expect((await joao.get('/api/notifications')).status).toBe(200);
    for (const url of ['/api/issues', '/api/dashboard', '/api/meta', '/api/ranking', '/api/quality/ncs', '/api/assets', '/api/admin/users']) {
      const r = await joao.get(url);
      expect(r.status, url).toBe(403);
      expect(r.body.erro).toMatch(/somente às Ordens de Manutenção/);
    }
    expect((await joao.post('/api/issues', { title: 'x', areaId: prod, priority: 'media' })).status).toBe(403);
  });

  it('não pode ser responsável por pendência', async () => {
    const r = await gestor.post('/api/issues', { title: 'Teste', areaId: prod, priority: 'media', assigneeId: joaoId });
    expect(r.status).toBe(400);
  });
});

describe('fluxo da OS', () => {
  let id: string;

  it('qualquer usuário abre; número e horário são automáticos', async () => {
    const r = await open(operador);
    expect(r.status).toBe(201);
    expect(r.body.code).toMatch(/^OS-\d{4}-00001$/);
    id = r.body.id;
    const d = await detail(id);
    expect(d).toMatchObject({ status: 'aberta', priority: 'normal', opened_by_name: 'Operador Producao', area_name: 'Produção', workers: [] });
    expect(d.events.map((e: any) => e.action)).toEqual(['abriu']);
  });

  it('todos veem todas as OS', async () => {
    for (const cl of [operador, joao, liderMan, gestor]) expect((await cl.get('/api/os')).body.map((o: any) => o.id)).toContain(id);
  });

  it('máquina parada vira crítica e avisa a manutenção', async () => {
    const r = await open(operador, { assetRef: '2', machineStopped: true });
    const d = await detail(r.body.id);
    expect(d.priority).toBe('critica');
    const notes = (await pedro.get('/api/notifications')).body;
    expect(notes[0]).toMatchObject({ type: 'os_aberta', work_order_id: r.body.id, code: d.code });
    // the queue puts it first
    expect((await joao.get('/api/os')).body[0].id).toBe(r.body.id);
  });

  it('quem não é da manutenção não aceita nem prioriza', async () => {
    expect((await operador.post(`/api/os/${id}/aceitar`)).status).toBe(403);
    expect((await joao.post(`/api/os/${id}/prioridade`, { priority: 'alta' })).status).toBe(403);
    expect((await gestor.post(`/api/os/${id}/prioridade`, { priority: 'alta' })).status).toBe(403); // gestor de outra área
  });

  it('gerente e líder de manutenção priorizam, fixam no topo e indicam', async () => {
    expect((await gerenteMan.post(`/api/os/${id}/prioridade`, { priority: 'alta', pinned: true })).status).toBe(200);
    expect((await joao.get('/api/os')).body[0].id).toBe(id);
    expect((await liderMan.post(`/api/os/${id}/indicar`, { userId: joaoId })).status).toBe(200);
    const d = await detail(id);
    expect(d).toMatchObject({ priority: 'alta', pinned: true, suggested_name: 'Joao Manutentor' });
    expect((await joao.get('/api/notifications')).body[0].type).toBe('os_indicada');
  });

  it('aceitar mostra quem está atuando e avisa quem abriu', async () => {
    expect((await joao.post(`/api/os/${id}/aceitar`)).status).toBe(200);
    const d = await detail(id);
    expect(d.status).toBe('em_atendimento');
    expect(d.workers.map((w: any) => w.name)).toEqual(['Joao Manutentor']);
    expect(d.first_accepted_at).toBeTruthy();
    expect(d.suggested_to).toBeNull();
    const n = (await operador.get('/api/notifications')).body[0];
    expect(n).toMatchObject({ type: 'os_aceita', title: expect.stringContaining('Joao Manutentor está atuando') });
    expect((await joao.post(`/api/os/${id}/aceitar`)).status).toBe(422);
  });

  it('mais de um manutentor atua; passar só vale quando o outro aceita', async () => {
    expect((await pedro.post(`/api/os/${id}/aceitar`)).status).toBe(200);
    expect((await detail(id)).workers).toHaveLength(2);
    expect((await pedro.post(`/api/os/${id}/devolver`, { motivo: 'Chamado em outra máquina' })).status).toBe(200);
    let d = await detail(id);
    expect(d.status).toBe('em_atendimento');
    expect(d.workers.map((w: any) => w.name)).toEqual(['Joao Manutentor']);

    expect((await joao.post(`/api/os/${id}/passar`, { userId: pedroId })).status).toBe(200);
    d = await detail(id);
    expect(d).toMatchObject({ transfer_to_name: 'Pedro Manutentor', transfer_from_name: 'Joao Manutentor' });
    expect(d.workers.map((w: any) => w.name)).toEqual(['Joao Manutentor']);
    expect((await pedro.post(`/api/os/${id}/recusar`)).status).toBe(200);
    expect((await detail(id)).transfer_to).toBeNull();

    await joao.post(`/api/os/${id}/passar`, { userId: pedroId });
    expect((await pedro.post(`/api/os/${id}/aceitar`)).status).toBe(200);
    d = await detail(id);
    expect(d.workers.map((w: any) => w.name)).toEqual(['Pedro Manutentor']);
    expect(d.transfer_to).toBeNull();
  });

  it('pausa com motivo e retoma; o tempo pausado fica à parte', async () => {
    expect((await pedro.post(`/api/os/${id}/pausar`, {})).status).toBe(400);
    expect((await pedro.post(`/api/os/${id}/pausar`, { motivo: 'Aguardando peça' })).status).toBe(200);
    let d = await detail(id);
    expect(d.status).toBe('pausada');
    expect(d.pauses[0]).toMatchObject({ reason: 'Aguardando peça', to: null });
    expect((await joao.post(`/api/os/${id}/retomar`)).status).toBe(403); // Joao already left
    expect((await pedro.post(`/api/os/${id}/retomar`)).status).toBe(200);
    d = await detail(id);
    expect(d.status).toBe('em_atendimento');
    expect(d.pauses[0].to).toBeTruthy();
  });

  it('o último a devolver volta a OS para a fila', async () => {
    const r = await open(operador, { location: 'montagem', assetRef: '0013.01' });
    await joao.post(`/api/os/${r.body.id}/aceitar`);
    expect((await joao.post(`/api/os/${r.body.id}/devolver`, { motivo: 'Precisa de eletricista' })).status).toBe(200);
    const d = await detail(r.body.id);
    expect(d.status).toBe('aberta');
    expect(d.workers).toEqual([]);
  });

  it('finalizar pede o serviço, fecha os tempos e vai para o histórico', async () => {
    expect((await pedro.post(`/api/os/${id}/finalizar`, { servico: '' })).status).toBe(400);
    expect((await pedro.post(`/api/os/${id}/finalizar`, { servico: 'Troca do retentor do cilindro', material: 'Retentor 40mm' })).status).toBe(200);
    const d = await detail(id);
    expect(d).toMatchObject({ status: 'finalizada', service_done: 'Troca do retentor do cilindro', material: 'Retentor 40mm', finished_by_name: 'Pedro Manutentor', workers: [], pinned: false });
    expect(d.times.totalMs).toBeGreaterThanOrEqual(0);
    expect(d.hoursByWorker.map((w: any) => w.name).sort()).toEqual(['Joao Manutentor', 'Pedro Manutentor']);
    expect(d.events.map((e: any) => e.action)).toEqual(
      ['abriu', 'priorizou', 'indicou', 'aceitou', 'entrou', 'saiu', 'passou', 'recusou', 'passou', 'assumiu', 'pausou', 'retomou', 'finalizou']);
    expect((await operador.get('/api/os')).body.map((o: any) => o.id)).not.toContain(id);
    expect((await operador.get('/api/os?view=finalizadas')).body.map((o: any) => o.id)).toContain(id);
    expect((await operador.get('/api/os?view=finalizadas&q=retentor')).body).toHaveLength(1);
    expect((await pedro.post(`/api/os/${id}/aceitar`)).status).toBe(422);
    const n = (await operador.get('/api/notifications')).body[0];
    expect(n.type).toBe('os_finalizada');
  });

  it('o histórico é imutável', async () => {
    await expect(q('DELETE FROM work_order_events WHERE work_order_id = $1', [id])).rejects.toThrow(/imutáveis/);
    await expect(q('DELETE FROM work_orders WHERE id = $1', [id])).rejects.toThrow(/imutáveis/);
  });

  it('indicadores e exportação para gerência', async () => {
    expect((await operador.get('/api/os/report')).status).toBe(403);
    // gestores of other areas do not see the maintenance dashboard
    expect((await gestor.get('/api/os/report')).status).toBe(403);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/os/export.xlsx', headers: { cookie: gestor.cookie } })).statusCode).toBe(403);
    const r = await gerenteMan.get('/api/os/report');
    expect(r.status).toBe(200);
    expect(r.body.totals).toMatchObject({ opened: 3, finished: 1 });
    expect(r.body.now).toMatchObject({ aberta: 2, criticas: 1 });
    expect(r.body.assets.map((a: any) => a.label)).toContain('17A');
    expect(r.body.byCategory[0]).toMatchObject({ key: 'mecanica', label: 'Mecânica' });
    expect(r.body.heat.flat().reduce((a: number, b: number) => a + b, 0)).toBe(3);
    const filtered = await gerenteMan.get('/api/os/report?asset=99Z');
    expect(filtered.body.totals.opened).toBe(0);
    expect(r.body.workers.map((w: any) => w.name)).toContain('Pedro Manutentor');
    const x = await ctx.app.inject({ method: 'GET', url: '/api/os/export.xlsx', headers: { cookie: gerenteMan.cookie } });
    expect(x.statusCode).toBe(200);
    expect(x.rawPayload.subarray(0, 2).toString()).toBe('PK');
  });

  it('comprovante em PDF para qualquer usuário', async () => {
    const x = await ctx.app.inject({ method: 'GET', url: `/api/os/${id}/comprovante.pdf`, headers: { cookie: operador.cookie } });
    expect(x.statusCode).toBe(200);
    expect(x.headers['content-type']).toBe('application/pdf');
    expect(x.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('somente o administrador exclui definitivamente (para testes)', async () => {
    const code = (await detail(id)).code;
    expect((await gerenteMan.post(`/api/os/${id}/purge`, { confirm: code })).status).toBe(403);
    expect((await admin.post(`/api/os/${id}/purge`, { confirm: 'errado' })).status).toBe(400);
    expect((await admin.post(`/api/os/${id}/purge`, { confirm: code })).status).toBe(200);
    expect(await one('SELECT id FROM work_orders WHERE id = $1', [id])).toBeUndefined();
    expect((await q('SELECT id FROM notifications WHERE work_order_id = $1', [id])).length).toBe(0);
  });
});

describe('administrador: visualizar como outro perfil', () => {
  const as = (cl: Client, view: string) => Object.assign(new Client(ctx.app), { cookie: `${cl.cookie}; fr_view_as=${view}` });

  it('vê com as permissões do perfil escolhido, somente leitura', async () => {
    const man = as(admin, 'manutentor');
    const me = (await man.get('/api/auth/me')).body.user;
    expect(me).toMatchObject({ role: 'manutentor', preview: true, name: 'Admin Teste' });
    expect((await man.get('/api/os')).status).toBe(200);
    expect((await man.get('/api/issues')).status).toBe(403);
    const w = await man.post('/api/os', { areaId: prod, location: 'maquina', assetRef: '1A', component: 'maquina', kind: 'outros', machineStopped: false, description: 'teste' });
    expect(w.status).toBe(403);
    expect(w.body.erro).toMatch(/somente leitura/);

    const col = as(admin, `colaborador:${prod}`);
    expect((await col.get('/api/auth/me')).body.user).toMatchObject({ role: 'colaborador', area: { slug: 'producao' } });
    expect((await col.get('/api/admin/users')).status).toBe(403);
    expect((await col.get('/api/issues')).status).toBe(200);
  });

  it('só vale para administrador e para perfis conhecidos', async () => {
    expect((await as(operador, 'gestor').get('/api/auth/me')).body.user).toMatchObject({ role: 'colaborador' });
    expect((await as(operador, 'gestor').get('/api/admin/audit')).status).toBe(403);
    expect((await as(admin, 'superuser').get('/api/auth/me')).body.user.role).toBe('admin');
  });
});

describe('manutenção programada com aprovação do gestor de Manutenção', () => {
  const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
  let gestorMan: Client, gestorManId: string;
  beforeAll(async () => {
    const u = await createUser('Gestor Manutencao', 'gestor', 'manutencao');
    gestorManId = u.id;
    gestorMan = await new Client(ctx.app).login(u.email);
  });

  it('abre com data e horas, vai para o gestor de Manutenção e não entra na fila', async () => {
    expect((await open(operador, { scheduled: true, machineStopped: undefined })).status).toBe(400); // sem data
    expect((await open(operador, { scheduled: true, plannedStart: inDays(-2), plannedHours: 4 })).status).toBe(400); // no passado
    expect((await operador.post('/api/oa', { areaId: prod, location: 'maquina', assetRef: '5', reason: 6, description: 'x', scheduled: true, plannedStart: inDays(3), plannedHours: 2 })).status).toBe(400);
    const r = await open(operador, { scheduled: true, plannedStart: inDays(3), plannedHours: 6, machineStopped: undefined, description: 'Troca das resistências' });
    expect(r.status).toBe(201);
    const o = await detail(r.body.id);
    expect(o).toMatchObject({ status: 'em_analise', scheduled: true, planned_hours: 6, machine_stopped: false, priority: 'normal' });
    expect((await gestorMan.get('/api/os/options')).body.canAnalyze).toBe(true);
    expect((await operador.get('/api/os/options')).body.canAnalyze).toBe(false);
    const n = await one<{ n: number }>(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND type = 'os_programada'`, [gestorManId]);
    expect(n!.n).toBe(1);
    const acc = await joao.post(`/api/os/${r.body.id}/aceitar`);
    expect(acc.status).toBe(422);
    expect(acc.body.erro).toMatch(/aprovação do gestor de Manutenção/);
  });

  it('só o gestor de Manutenção aprova; aprovada com outra data, entra na fila e conta a espera a partir da data', async () => {
    const r = await open(operador, { scheduled: true, plannedStart: inDays(5), plannedHours: 3 });
    const id = r.body.id;
    expect((await liderMan.post(`/api/os/${id}/analisar`, { decisao: 'aprovar', plannedStart: inDays(6), plannedHours: 3 })).status).toBe(403);
    const lg = await createUser('Lider Logistica', 'lider', 'logistica');
    expect((await (await new Client(ctx.app).login(lg.email)).post(`/api/os/${id}/analisar`, { decisao: 'aprovar', plannedStart: inDays(6), plannedHours: 3 })).status).toBe(403);
    const ok = await gestorMan.post(`/api/os/${id}/analisar`, { decisao: 'aprovar', plannedStart: inDays(6), plannedHours: 4, obs: 'Antecipar produção' });
    expect(ok.status).toBe(200);
    const o = await detail(id);
    expect(o).toMatchObject({ status: 'programada', planned_hours: 4, analysis_note: 'Antecipar produção', analyzed_by_name: 'Gestor Manutencao' });
    expect(new Date(o.planned_start).getTime()).toBeGreaterThan(new Date(o.requested_start).getTime());
    expect(o.times.waitMs).toBe(0);
    expect(o.events.map((e: any) => e.action)).toContain('aprovou');
    expect((await gestorMan.post(`/api/os/${id}/analisar`, { decisao: 'recusar', motivo: 'x' })).status).toBe(422);
    const n = await one<{ n: number }>(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND type = 'os_programada' AND work_order_id = $2`, [joaoId, id]);
    expect(n!.n).toBe(1);
    // the team starts it; returning it puts it back as planned
    expect((await joao.post(`/api/os/${id}/aceitar`)).status).toBe(200);
    expect((await detail(id)).status).toBe('em_atendimento');
    expect((await joao.post(`/api/os/${id}/devolver`, { motivo: 'Produção pediu mais um dia' })).status).toBe(200);
    expect((await detail(id)).status).toBe('programada');
  });

  it('recusada sai da fila, vai para as finalizadas e fica fora dos indicadores', async () => {
    const r = await open(operador, { scheduled: true, plannedStart: inDays(2), plannedHours: 8 });
    const id = r.body.id;
    expect((await gestorMan.post(`/api/os/${id}/analisar`, { decisao: 'recusar', motivo: '' })).status).toBe(400);
    expect((await gestorMan.post(`/api/os/${id}/analisar`, { decisao: 'recusar', motivo: 'Pedido urgente do cliente nesta semana' })).status).toBe(200);
    const o = await detail(id);
    expect(o).toMatchObject({ status: 'recusada', analysis_note: 'Pedido urgente do cliente nesta semana' });
    expect((await operador.get('/api/os')).body.some((x: any) => x.id === id)).toBe(false);
    expect((await operador.get('/api/os?view=finalizadas')).body.some((x: any) => x.id === id)).toBe(true);
    expect((await joao.post(`/api/os/${id}/aceitar`)).status).toBe(422);
    const rep = (await liderMan.get('/api/os/report')).body;
    const opened = rep.totals.opened;
    const all = await one<{ n: number }>(`SELECT count(*)::int AS n FROM work_orders WHERE domain = 'manutencao' AND status NOT IN ('em_analise','recusada')`);
    expect(opened).toBeLessThanOrEqual(all!.n);
    const n = await one<{ n: number }>(`SELECT count(*)::int AS n FROM notifications WHERE type = 'os_programada' AND work_order_id = $1 AND title LIKE '%recusada%'`, [id]);
    expect(n!.n).toBeGreaterThan(0);
  });
});

describe('onde foi o problema na máquina', () => {
  it('quem finaliza corrige se a máquina ficou parada, e fica no histórico', async () => {
    const tec = await new Client(ctx.app).login((await createUser('Tiago Manutentor', 'manutentor', null)).email);
    const r = await open(operador, { assetRef: '8' });
    expect(r.status).toBe(201);
    expect((await tec.post(`/api/os/${r.body.id}/aceitar`)).status).toBe(200);
    expect((await tec.post(`/api/os/${r.body.id}/finalizar`, { servico: 'Troca do sensor', maquinaParada: true })).status).toBe(200);
    const o = await detail(r.body.id);
    expect(o.machine_stopped).toBe(true);
    expect(o.events.some((e: any) => e.action === 'parada_corrigida')).toBe(true);
  });
  it('OS em máquina exige máquina, dispositivo ou trim die; montagem e ajuste não', async () => {
    expect((await open(operador, { component: undefined })).status).toBe(400);
    const r = await open(operador, { component: 'trim_die', description: 'Trim die desalinhado' });
    expect(r.status).toBe(201);
    expect((await detail(r.body.id)).component).toBe('trim_die');
    const m = await open(operador, { location: 'montagem', assetRef: '0013.01', component: 'dispositivo' });
    expect(m.status).toBe(201);
    expect((await detail(m.body.id)).component).toBeNull();
    const rep = (await gerenteMan.get('/api/os/report?component=trim_die')).body;
    expect(rep.totals.opened).toBeGreaterThanOrEqual(1);
    expect(rep.byComponent.map((c: any) => c.label)).toEqual(['Trim die']);
  });
  it('histórico importado (só com a data) não entra na tabela por turno nem no mapa de horários', async () => {
    const before = (await gerenteMan.get('/api/os/report')).body;
    const u = await one<{ id: string }>(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`);
    // two days ago, but never before the start of the month (the report's default period): the test failed on the 1st
    const inThisMonth = new Date(Math.max(Date.now() - 2 * 86400_000, new Date(new Date().getFullYear(), new Date().getMonth(), 1, 12).getTime()));
    await one(`INSERT INTO work_orders (domain, number, code, opened_by, area_id, asset_ref, location_type, component, kind, machine_stopped, description, status, opened_at, first_accepted_at, finished_at, imported, legacy_number)
      VALUES ('manutencao', nextval('work_order_number_seq'), 'OS-H-0001', $1, $2, 'D464', NULL, 'dispositivo', 'mecanica', false, 'importada', 'finalizada', $3, $3, $3::timestamptz + interval '20 minutes', true, '209682')`, [u!.id, prod, inThisMonth]);
    const after = (await gerenteMan.get('/api/os/report')).body;
    expect(after.totals.opened).toBe(before.totals.opened + 1);
    const sum = (r: any) => r.byShift.reduce((a: number, t: any) => a + t.n, 0);
    expect(sum(after)).toBe(sum(before));
    expect(after.heat.flat().reduce((a: number, b: number) => a + b, 0)).toBe(before.heat.flat().reduce((a: number, b: number) => a + b, 0));
  });
});
