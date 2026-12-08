import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { q } from '../src/db.js';
import { invalidateConfig } from '../src/settings.js';
import { Client, createUser, setup } from './helpers.js';

describe('Configurações → PCP: pessoas liberadas uma a uma (líder de Logística)', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  let bruno: Client, admin: Client, id: string;

  beforeAll(async () => {
    ctx = await setup();
    await q(`INSERT INTO areas (name, slug) VALUES ('Logística', 'logistica') ON CONFLICT DO NOTHING`);
    const u = await createUser('Lider Logistica', 'lider', 'logistica');
    id = u.id;
    bruno = await new Client(ctx.app).login(u.email);
    admin = await ctx.c('admin');
  });
  afterAll(async () => { await q(`DELETE FROM settings WHERE key = 'config'`); invalidateConfig(); await ctx.app.close(); });

  it('sem liberação não vê; liberado vê Produção e programa o PCP, mas não lança', async () => {
    expect((await bruno.get('/api/producao/teste/turno')).status).toBe(403);
    expect((await bruno.get('/api/pcp/programa')).status).toBe(403);
    expect((await bruno.get('/api/auth/me')).body.user.pcpGranted).toBe(false);

    const cfg = (await admin.get('/api/admin/settings')).body;
    const config = cfg.config ?? cfg;
    expect((await admin.put('/api/admin/settings', { config: { ...config, pcp: { ...config.pcp, users: [id] } } })).status).toBe(200);

    expect((await bruno.get('/api/auth/me')).body.user.pcpGranted).toBe(true);
    for (const url of ['/api/producao/teste/turno', '/api/producao/opcoes', '/api/producao/oee', '/api/producao/painel', '/api/producao/mao-de-obra', '/api/pcp/programa']) {
      expect([url, (await bruno.get(url)).status]).toEqual([url, 200]);
    }
    expect((await bruno.post('/api/producao/lancamento', { machine: '12', start: '2026-11-25T08:00:00-03:00', items: [{ pn: 'X1', good: 1 }] })).status).toBe(403);
    expect((await bruno.post('/api/producao/mao-de-obra', { date: '2026-11-25', shift: 1, operators: 3 })).status).toBe(403);
  });

  it('liberado para lançar: lança produção como um líder de Produção', async () => {
    const cfg = (await admin.get('/api/admin/settings')).body.config;
    expect((await admin.put('/api/admin/settings', { config: { ...cfg, pcp: { ...cfg.pcp, launchers: [id] } } })).status).toBe(200);
    expect((await bruno.get('/api/auth/me')).body.user.prodLauncher).toBe(true);
    expect((await bruno.post('/api/producao/mao-de-obra', { date: '2026-11-25', shift: 1, operators: 3 })).status).not.toBe(403);
  });

  it('liberado nos indicadores: vê OS, OA e produção, sem programar o PCP', async () => {
    const u = await createUser('Gestor Processos Ind', 'gestor', 'processos');
    const jose = await new Client(ctx.app).login(u.email);
    expect((await jose.get('/api/os/analytics')).status).toBe(403);
    expect((await jose.get('/api/producao/painel')).status).toBe(403);
    const cfg = (await admin.get('/api/admin/settings')).body.config;
    expect((await admin.put('/api/admin/settings', { config: { ...cfg, pcp: { ...cfg.pcp, indicators: [u.id] } } })).status).toBe(200);
    expect((await jose.get('/api/auth/me')).body.user.indicatorsGranted).toBe(true);
    for (const url of ['/api/os/analytics', '/api/oa/analytics', '/api/producao/painel', '/api/producao/oee']) {
      expect([url, (await jose.get(url)).status]).toEqual([url, 200]);
    }
    expect((await jose.get('/api/pcp/programa')).status).toBe(403);
  });
});
