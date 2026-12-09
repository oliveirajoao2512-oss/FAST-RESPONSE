import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chartLines, diffValues, fichaMachineFor, samePn, withFichaDefaults, FICHA_CYCLE_TEXT, FICHA_WEIGHT_TEXT } from '../../shared/fichas.js';
import { evaluateFormula } from '../../shared/formula.js';
import { one, q } from '../src/db.js';
import { generateFicha, parseModel, readFichaValues } from '../src/services/fichaTemplate.js';
import { readXlsx } from '../src/services/xlsx.js';
import { invalidateConfig } from '../src/settings.js';
import { Client, createUser, setup } from './helpers.js';

const DIR = path.resolve(__dirname, '../src/fichas-modelos');
const MODEL_14 = fs.readFileSync(path.join(DIR, 'em branco 14, 15, 16, 23.xlsx'));

describe('Ficha técnica: fórmulas de tolerância', () => {
  it('avalia as fórmulas do modelo como o Excel', () => {
    const get = (_s: string | null, ref: string) => ({ O20: 180, AM20: 30, CF51: 0.5, X1: '-' } as Record<string, any>)[ref] ?? null;
    expect(evaluateFormula('=IF(ISNUMBER(O20), ROUND(IF(O20 < 10, O20 * 0.6, O20 * 0.95), -1), "-")', get)).toBe(170);
    expect(evaluateFormula('=IF(O20="-","-",IF(O20<=0,10,IF(O20<3,O20+10,IF(AND(O20>=3,O20<13),O20+10,IF(AND(O20>=13,O20<25),O20+15,IF(AND(O20>=25,O20<50),O20+20,IF(O20>=50,O20+25,"ERRO")))))))', get)).toBe(205);
    expect(evaluateFormula('=IF(AM20="-","-",IF(OR(AM20<0,AM20<5),0,IF(AM20<13,3,IF(AND(AM20>=13,AM20<25),AM20-10,IF(AND(AM20>=25,AM20<50),AM20-20,IF(AM20>=50,AM20-25, "ERRO"))))))', get)).toBe(10);
    expect(evaluateFormula('=IF(X1="-","-",X1+1)', get)).toBe('-');
    expect(evaluateFormula("='FT1 - Sopradora'!$O$20", (s, r) => (s === 'FT1 - Sopradora' && r === 'O20' ? 7 : null))).toBe(7);
  });
});

describe('Ficha técnica: modelos da empresa', () => {
  for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.xlsx'))) {
    it(`lê o modelo "${file}" e acha os campos e as tolerâncias`, () => {
      const m = parseModel(fs.readFileSync(path.join(DIR, file)));
      expect(m.layout.fields.length).toBeGreaterThan(60);
      expect(m.layout.fields.filter((f) => f.min && f.max).length).toBeGreaterThan(50);
      expect(m.layout.fields.some((f) => /^PART NUMBER/i.test(f.label))).toBe(true);
      expect(m.layout.auto.machine && m.layout.auto.date && m.layout.auto.revision).toBeTruthy();
    });
  }

  it('gera o Excel no mesmo modelo: só os valores mudam, check-list recalculado', () => {
    const m = parseModel(MODEL_14);
    const { values } = readFichaValues(m, MODEL_14);
    values.O20 = '200';
    const out = generateFicha(m, { values, machine: '15', dateSerial: 46365, revision: 2, history: [{ revision: 0, dateSerial: 46360, description: 'Primeira', by: 'Fulano' }], picture: null });
    const wb = readXlsx(out);
    const ft = wb.sheets.find((s) => s.name === 'FT1 - Sopradora')!;
    const cell = (s: typeof ft, ref: string) => s.rows.get(Number(ref.replace(/\D/g, '')))?.get(ref.replace(/\d/g, '').split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1);
    expect(cell(ft, 'O20')).toBe(200);
    expect(cell(ft, 'T20')).toBe(190);
    expect(cell(ft, 'T22')).toBe(225);
    expect(cell(ft, 'R4')).toBe('Máquina - 15');
    expect(cell(ft, 'CI106')).toBe(2);
    const cl = wb.sheets.find((s) => s.name === 'Check List1 (2)')!;
    expect(cell(cl, 'O21')).toBe(200);
    expect(cell(cl, 'R21')).toBe(190);
    const rev = wb.sheets.find((s) => s.name === 'Revisão')!;
    expect(cell(rev, 'C2')).toBe('Primeira');
    expect(cell(rev, 'C3') ?? null).toBe(null);
    // the rest of the package is the model's: same sheets, same pictures (the sample product picture is taken out)
    expect(wb.sheets.map((s) => s.name)).toEqual(['FT1 - Sopradora', 'Check List1 (2)', 'Check List2 (2)', 'Revisão', 'Rev Do documento ', 'Check List1 (2) - PRE-FECH.', 'Check List2 (2) - PRE-FECH.']);
  });

  it('acha o gráfico dos pontos e o check list do CQI no modelo', () => {
    const m = parseModel(MODEL_14);
    const g = chartLines(m.layout);
    expect(g).toHaveLength(1);
    expect(g[0].lines[0]).toEqual({ pos: 'BE20', value: 'BI20', item: '25' });
    expect(g[0].lines).toHaveLength(18);
    expect(m.layout.cqi!.slice(0, 2)).toEqual([{ ref: 'O20', label: '1 · ZONA 1 - ALIMENTAÇÃO', unit: '°C' }, { ref: 'O24', label: '2 · ZONA 2 - COMPRES. 1', unit: '°C' }]);
    expect(m.layout.cqi!.some((x) => x.ref === 'CF76')).toBe(true);
    // model 18: check list full of #REF! → the critical (shaded) fields
    const m18 = parseModel(fs.readFileSync(path.join(DIR, 'em branco 18.xlsx')));
    expect(m18.layout.cqi!.every((x) => m18.layout.fields.find((f) => f.ref === x.ref)?.critical)).toBe(true);
  });

  it('máquina da ficha, PN e textos padrão de ciclo e peso', () => {
    expect(fichaMachineFor('17A', ['17'])).toBe('17');
    expect(fichaMachineFor('INJETORA 120 T', ['120T'])).toBe('120T');
    expect(fichaMachineFor('MC-05', ['5', '15'])).toBe('5');
    expect(fichaMachineFor('1A', ['14', '15'])).toBe(null);
    expect(samePn('100.01.0598.01', '10001059801')).toBe(true);
    expect(samePn('100.01.0598.01 / 100.01.0599.01', '10001059901B')).toBe(true);
    expect(samePn('100.01.0598.01', '10001059802')).toBe(false);
    const m = parseModel(MODEL_14);
    expect(withFichaDefaults(m.layout, {})).toEqual({ BT8: FICHA_CYCLE_TEXT, CE8: FICHA_WEIGHT_TEXT });
    expect(withFichaDefaults(m.layout, { BT8: '50 s' }).BT8).toBe('50 s');
  });

  it('marca parâmetro que saiu da faixa da revisão anterior', () => {
    const m = parseModel(MODEL_14);
    const before = { O20: '180' };
    expect(diffValues(m.layout, before, { O20: '200' })[0]).toMatchObject({ ref: 'O20', before: '180', after: '200' });
    expect(diffValues(m.layout, before, { O20: '200' })[0].outOfPrevious).toBeUndefined();
    expect(diffValues(m.layout, before, { O20: '230' })[0]).toMatchObject({ outOfPrevious: true });
  });
});

describe('Ficha técnica: telas e permissões', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  let admin: Client, tecnico: Client, dyego: Client, outro: Client;
  let dyegoId: string;
  let modelId: number;

  beforeAll(async () => {
    ctx = await setup();
    admin = await ctx.c('admin');
    outro = await ctx.c('operador');
    const t = await createUser('Tecnico Processo', 'tecnico_processo', null);
    tecnico = await new Client(ctx.app).login(t.email);
    const d = await createUser('Dyego B', 'colaborador', 'processos');
    dyegoId = d.id;
    dyego = await new Client(ctx.app).login(d.email);
  });
  afterAll(async () => { await q(`DELETE FROM settings WHERE key = 'config'`); invalidateConfig(); await ctx.app.close(); });

  it('enquanto em desenvolvimento só o administrador vê', async () => {
    expect((await tecnico.get('/api/fichas')).status).toBe(403);
    expect((await outro.get('/api/fichas')).status).toBe(403);
    expect((await dyego.get('/api/fichas')).status).toBe(403);
    const r = await admin.get('/api/fichas');
    expect(r.status).toBe(200);
    expect(r.body.models.map((m: any) => m.name)).toContain('Sopradoras 14, 15, 16 e 23');
    modelId = r.body.models.find((m: any) => m.name === 'Sopradoras 14, 15, 16 e 23').id;
  });

  it('salva a ficha, cria revisões, avisa quem sobe pro SGI e gera o Excel', async () => {
    const cfg = (await admin.get('/api/admin/settings')).body.config;
    expect((await admin.put('/api/admin/settings', { config: { ...cfg, fichas: { released: true, notify: [dyegoId] } } })).status).toBe(200);
    expect((await tecnico.get('/api/fichas')).status).toBe(200);
    expect((await dyego.get('/api/fichas')).body.canSgi).toBe(true);
    expect((await dyego.get('/api/fichas')).body.canEdit).toBe(true); // Processos area
    expect((await outro.get('/api/fichas')).status).toBe(403);

    const list = (await tecnico.get('/api/fichas')).body;
    const vid = list.models.find((m: any) => m.id === modelId).version_id;
    const lay = (await tecnico.get(`/api/fichas/models/versions/${vid}/layout`)).body;
    expect(lay.parts.pn).toBe('I8');

    const bad = await tecnico.post('/api/fichas', { modelId, machine: '17', values: { I8: 'PN1' }, description: 'Elaboração', baseRevision: null, fichaId: null });
    expect(bad.status).toBe(400);
    const noPn = await tecnico.post('/api/fichas', { modelId, machine: '15', values: { O20: '180' }, description: 'Elaboração', baseRevision: null, fichaId: null });
    expect(noPn.status).toBe(400);

    const r0 = await tecnico.post('/api/fichas', { modelId, machine: '15', values: { I8: '100.01.0598.01', AG8: 'DUTO', O20: '180' }, description: 'Elaboração da ficha', baseRevision: null, fichaId: null });
    expect(r0.status).toBe(200);
    expect(r0.body.revision).toBe(0);
    const id = r0.body.id;
    const dup = await tecnico.post('/api/fichas', { modelId, machine: '15', values: { I8: '100.01.0598.01', O20: '180' }, description: 'x x x', baseRevision: null, fichaId: null });
    expect(dup.status).toBe(409);

    const r1 = await tecnico.post('/api/fichas', { modelId, machine: '15', values: { I8: '100.01.0598.01', AG8: 'DUTO', O20: '230' }, description: 'Zona 1 ajustada', baseRevision: 0, fichaId: id });
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({ revision: 1, outOfRange: 1 });
    // someone else saved in between
    const stale = await tecnico.post('/api/fichas', { modelId, machine: '15', values: { I8: '100.01.0598.01', O20: '231' }, description: 'Outra', baseRevision: 0, fichaId: id });
    expect(stale.status).toBe(409);
    const same = await tecnico.post('/api/fichas', { modelId, machine: '15', values: { I8: '100.01.0598.01', AG8: 'DUTO', O20: '230' }, description: 'Nada', baseRevision: 1, fichaId: id });
    expect(same.status).toBe(400);

    const notes = (await dyego.get('/api/notifications')).body;
    const list2 = Array.isArray(notes) ? notes : notes.items ?? notes.notifications;
    expect(list2.filter((n: any) => n.type === 'ficha_atualizada').length).toBe(2);
    expect(list2[0].link).toBe(`/fichas?id=${id}`);

    const f = (await dyego.get(`/api/fichas/${id}`)).body;
    expect(f.ficha.revision).toBe(1);
    expect(f.revisions.map((r: any) => r.revision)).toEqual([1, 0]);
    expect(f.revisions[0].changes[0]).toMatchObject({ ref: 'O20', before: '180', after: '230', outOfPrevious: true });

    const x = await ctx.app.inject({ method: 'GET', url: `/api/fichas/${id}/revisions/1/xlsx`, headers: { cookie: dyego.cookie } });
    expect(x.statusCode).toBe(200);
    const wb = readXlsx(x.rawPayload);
    const ft = wb.sheets[0];
    expect(ft.rows.get(20)?.get(14)).toBe(230);
    expect(ft.rows.get(8)?.get(8)).toBe('100.01.0598.01');

    expect((await tecnico.post(`/api/fichas/${id}/revisions/1/sgi`, { done: true })).status).toBe(403);
    expect((await dyego.post(`/api/fichas/${id}/revisions/1/sgi`, { done: true })).status).toBe(200);
    expect((await dyego.get('/api/fichas')).body.fichas[0].sgi_at).toBeTruthy();
  });

  it('puxa nome e cliente do PN, lista o que roda hoje e registra o CQI', async () => {
    const id = (await tecnico.get('/api/fichas')).body.fichas[0].id;
    const f = (await tecnico.get(`/api/fichas/${id}`)).body;
    expect(f.values.BT8).toBe(FICHA_CYCLE_TEXT);
    expect(f.values.CE8).toBe(FICHA_WEIGHT_TEXT);
    expect((await tecnico.get('/api/fichas/pn-info?pn=10001059801')).body).toMatchObject({ name: 'DUTO', source: 'ficha' });
    await q(`INSERT INTO part_numbers (code, description, customer) VALUES ('10001077701', 'TUBO AR', 'GM')`);
    expect((await tecnico.get('/api/fichas/pn-info?pn=100.01.0777.01')).body).toEqual({ name: 'TUBO AR', customer: 'GM', source: 'cadastro' });

    // the plan of today has machine 15 with the ficha's PN
    const adminId = (await one<{ id: string }>(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`))!.id;
    const plan = await one<{ id: number }>(`INSERT INTO production_plans (plan_date, uploaded_by) VALUES ((now() AT TIME ZONE 'America/Sao_Paulo')::date, $1) RETURNING id`, [adminId]);
    await q(`INSERT INTO production_plan_items (plan_id, machine, pn, shifts) VALUES ($1, '15', '10001059801', '{1,2,3}'), ($1, '15', '10001059901', '{1,2,3}'), ($1, '1A', '10001000001', '{1}')`, [plan!.id]);
    await q(`INSERT INTO setups (machine, pn, status, source, started_at, finished_at) VALUES ('15', '10001059801 / 10001059901', 'finalizado', 'manual', now() - interval '1 hour', now() - interval '10 minutes')`);
    const h = (await tecnico.get('/api/fichas/hoje')).body;
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0]).toMatchObject({ machine: '15', fichaMachine: '15', ficha: { id }, cqi: { due: 'setup', last: null } });
    // co-products of the same mould are one card
    expect(h.rows[0].pn).toBe('10001059801 / 10001059901');
    expect((await tecnico.get('/api/fichas/pn-info?pn=10001059801%20%2F%2010001059901')).body).toMatchObject({ name: 'DUTO' });

    const miss = await tecnico.post(`/api/fichas/${id}/cqi`, { machine: '15', kind: 'L', reason: 'setup', plantTemp: 28, readings: {} });
    expect(miss.status).toBe(400);
    const wrong = await tecnico.post(`/api/fichas/${id}/cqi`, { machine: '17A', kind: 'L', reason: 'setup', plantTemp: 28, readings: { O20: '230' } });
    expect(wrong.status).toBe(400);
    const items = (await tecnico.get(`/api/fichas/${id}`)).body;
    expect(items.values.O20).toBe('230');
    // only O20 has a nominal in this ficha: the CQI asks only for it
    const ok = await tecnico.post(`/api/fichas/${id}/cqi`, { machine: '15', kind: 'L', reason: 'setup', plantTemp: 28.5, readings: { O20: '260' }, note: 'Ajustado' });
    expect(ok.status).toBe(200);
    expect(ok.body.outOfRange).toBe(1);
    expect((await outro.post(`/api/fichas/${id}/cqi`, { machine: '15', kind: 'P', reason: 'turno', plantTemp: null, readings: { O20: '230' } })).status).toBe(403);
    const h2 = (await tecnico.get('/api/fichas/hoje')).body;
    expect(h2.rows[0].cqi.due).toBe(null);
    expect(h2.rows[0].cqi.last.by).toBe('Tecnico Processo');
    const list = (await dyego.get(`/api/fichas/${id}/cqi`)).body.rows;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ machine: '15', kind: 'L', reason: 'setup', plant_temp: 28.5, out_of_range: 1, note: 'Ajustado' });
    expect(list[0].readings[0]).toMatchObject({ ref: 'O20', nom: '230', min: 220, max: 255, value: '260', out: true });
    const old = (await dyego.get(`/api/fichas/${id}/cqi?from=2020-01-01&to=2020-01-31`)).body.rows;
    expect(old).toHaveLength(0);
    const notes = (await dyego.get('/api/notifications')).body;
    const all = Array.isArray(notes) ? notes : notes.items ?? notes.notifications;
    expect(all[0].title).toMatch(/CQI fora da tolerância/);

    // the setup team sees the ficha of the change (read only), not the list
    const s = await createUser('Setup Um', 'setupista', null);
    const setupista = await new Client(ctx.app).login(s.email);
    expect((await setupista.get('/api/fichas/para-setup?machine=15&pn=10001059801')).body).toEqual({ id });
    expect((await setupista.get(`/api/fichas/${id}`)).status).toBe(200);
    expect((await setupista.get('/api/fichas')).status).toBe(403);
    expect((await setupista.post(`/api/fichas/${id}/cqi`, { machine: '15', kind: 'P', reason: 'turno', plantTemp: null, readings: { O20: '230' } })).status).toBe(403);
    expect((await setupista.get('/api/fichas/para-setup?machine=16&pn=10001059801')).body).toEqual({ id: null });
  });

  it('administrador exclui uma ficha de teste', async () => {
    const r = await admin.post('/api/fichas', { modelId, machine: '14', values: { I8: '545.33', O20: '180' }, description: 'Teste', baseRevision: null, fichaId: null });
    expect(r.status).toBe(200);
    expect((await tecnico.req('DELETE', `/api/fichas/${r.body.id}`)).status).toBe(403);
    expect((await admin.req('DELETE', `/api/fichas/${r.body.id}`)).status).toBe(200);
    expect((await admin.get('/api/fichas')).body.fichas.some((f: any) => f.id === r.body.id)).toBe(false);
    // the same machine + PN can be made again
    expect((await admin.post('/api/fichas', { modelId, machine: '14', values: { I8: '545.33', O20: '180' }, description: 'De novo', baseRevision: null, fichaId: null })).status).toBe(200);
  });

  it('revisão salva não muda nem é apagada (banco)', async () => {
    const r = await one<{ id: number }>('SELECT id FROM ficha_revisions LIMIT 1');
    await expect(q(`UPDATE ficha_revisions SET description = 'x' WHERE id = $1`, [r!.id])).rejects.toThrow(/imutáveis/);
    await expect(q(`DELETE FROM ficha_revisions WHERE id = $1`, [r!.id])).rejects.toThrow(/imutáveis/);
  });

  it('administrador ajusta os campos do modelo', async () => {
    const list = (await admin.get('/api/fichas')).body;
    const vid = list.models.find((m: any) => m.id === modelId).version_id;
    expect((await tecnico.put(`/api/fichas/models/versions/${vid}/overrides`, { add: {}, remove: ['O20'] })).status).toBe(403);
    expect((await admin.put(`/api/fichas/models/versions/${vid}/overrides`, { add: { A1: 'text' }, remove: ['BE20'] })).status).toBe(200);
    const lay = (await admin.get(`/api/fichas/models/versions/${vid}/layout`)).body.layout;
    expect(lay.fields.some((f: any) => f.ref === 'BE20')).toBe(false);
    expect(lay.fields.some((f: any) => f.ref === 'A1')).toBe(true);
  });
});
