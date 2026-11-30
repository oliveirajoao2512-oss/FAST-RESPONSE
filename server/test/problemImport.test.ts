import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseProblems } from '../src/services/problemImport.js';
import { dateToSerial, readXlsx, writeXlsx, type OutCell } from '../src/services/xlsx.js';
import { areaId, Client, createUser, setup } from './helpers.js';

let ctx: Awaited<ReturnType<typeof setup>>;
let admin: Client, operador: Client;

beforeAll(async () => {
  ctx = await setup();
  [admin, operador] = await Promise.all([ctx.c('admin'), ctx.c('operador')]);
  await createUser('Gerente Processos', 'gestor', 'processos');
  await createUser('Gerente Manutencao', 'gestor', 'manutencao');
});
afterAll(async () => { await ctx.app.close(); });

const t = (v: string | number | null, s = 0): OutCell => ({ v, s });
const sheet = () => writeXlsx([{ name: 'Planilha1', rows: [
  ['Data', 'Part number', 'Maquina', 'Problema', 'Responsavel ', 'Ação ', 'Data finalização', 'Finalizado '].map((h) => t(h)),
  [t(dateToSerial('2024-10-15'), 1), t(10001072614), t(null), t('Furo na peça'), t('Pessoa A / Pessoa B'), t('Corrigir molde'), t(dateToSerial('2024-10-21'), 1), t('finalizado')],
  [t('16/10'), t(null), t(11), t('varão enroscando'), t('Pessoa C'), t('testar gripper'), t(dateToSerial('2024-11-08'), 1), t('finalizado')],
  [t(dateToSerial('2024-10-18'), 1), t(null), t(17), t('Prensa hidraulica desceu durante o set-up'), t('Pessoa D'), t('Acionado fornecedor'), t('23/11'), t('finalizado')],
  [t('28/10'), t('100010499/500'), t(21), t('Furo na peça grande'), t('Pessoa E'), t('Alteração no molde'), t(null), t(null)],
] }]);

function upload(c: Client, buf: Buffer, commit: boolean, areas?: Record<number, number>) {
  const boundary = '----frtest' + Date.now();
  const parts = [
    areas ? Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="areas"\r\n\r\n${JSON.stringify(areas)}\r\n`) : Buffer.alloc(0),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="problemas.xlsx"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    buf,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ];
  return ctx.app.inject({
    method: 'POST', url: `/api/admin/issues/import?commit=${commit ? 1 : 0}`, payload: Buffer.concat(parts),
    headers: { cookie: c.cookie, 'x-requested-with': 'fast-response', 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
}

describe('importação da planilha "Problemas Diário"', () => {
  it('lê datas em série e "dd/mm" (ano da linha anterior), status e área sugerida', () => {
    const { rows } = parseProblems(readXlsx(sheet()));
    expect(rows).toHaveLength(4);
    expect(rows[1]).toMatchObject({ openedOn: '2024-10-16', machine: '11', finished: true });
    expect(rows[2]).toMatchObject({ finishedOn: '2024-11-23', suggestedArea: 'manutencao' });
    expect(rows[3]).toMatchObject({ openedOn: '2024-10-28', pn: '100010499/500', finished: false, finishedOn: null });
  });

  it('só administrador importa; prévia não grava', async () => {
    expect((await upload(operador, sheet(), false)).statusCode).toBe(403);
    const r = await upload(admin, sheet(), false);
    expect(r.statusCode).toBe(200);
    expect(r.json().rows).toHaveLength(4);
    expect((await ctx.q('SELECT count(*)::int n FROM issues'))[0].n).toBe(0);
  });

  it('grava com as datas reais: finalizados concluídos no dia, aberto fica sem responsável para os gerentes', async () => {
    const man = await areaId('manutencao');
    const r = await upload(admin, sheet(), true, { 5: man });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ created: 4, finished: 3, skipped: 0 });
    const rows = await ctx.q<any>(`SELECT i.*, a.slug, u.name AS resp FROM issues i JOIN areas a ON a.id = i.area_id LEFT JOIN users u ON u.id = i.assignee_id ORDER BY opened_at`);
    expect(rows[0].code).toMatch(/^FR-2024-/);
    expect(rows[0]).toMatchObject({ status: 'concluida', slug: 'processos', resp: 'Gerente Processos' });
    expect(rows[0].completed_at.toISOString().slice(0, 10)).toBe('2024-10-21');
    expect(rows[0].description).toContain('Responsável na planilha: Pessoa A / Pessoa B');
    expect(rows[2]).toMatchObject({ status: 'concluida', slug: 'manutencao' });
    expect(rows[3]).toMatchObject({ status: 'aguardando_responsavel', slug: 'manutencao', assignee_id: null, asset_ref: 'Máquina 21' });
    expect(rows[3].opened_at.toISOString().slice(0, 10)).toBe('2024-10-28');
    // nobody is notified about old problems
    expect((await ctx.q('SELECT count(*)::int n FROM notifications'))[0].n).toBe(0);
  });

  it('importar de novo não duplica', async () => {
    const r = await upload(admin, sheet(), true);
    expect(r.json()).toMatchObject({ created: 0, skipped: 4 });
  });
});
