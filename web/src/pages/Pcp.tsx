import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CalendarRange, CheckCircle2, ChevronLeft, ChevronRight, Copy, FileSpreadsheet, Flame, Plus, RotateCcw, Send, Trash2, Wrench } from 'lucide-react';
import { DateTime } from 'luxon';
import { Link } from 'react-router-dom';
import { useEffect, useMemo, useState } from 'react';
import { StaffDeliveryCard } from './ProductionStaff';
import { DEFAULT_STARTS, lineFinish, lineStart, minToTime, shiftAtMin, piecesPerHour, PRIORITY_LABEL, setupNeeds, shiftQty, type DayStarts, type SetupNeed } from '@shared/pcp';
import { Button, cx, Empty, ErrorBox, Input, Modal, Select, Spinner } from '../components/ui';
import { errorMessage, get, post, put, qs } from '../lib/api';
import { tz } from '../lib/format';

/**
 * Planejamento diário (João, 30/11/2026): the PCP programs the day here instead of the spreadsheet. Same columns as
 * "PLANEJAMENTO APONTAMENTO" (machine, PN, shifts, hours, MOD, quantity, OP, observations), but the quantity follows the
 * standard cycle by itself, the day starts from the day before, and the setups the changes need show while typing.
 * Publishing makes it the plan of the day (hour round, panels) and sends the setups to the Setup tab.
 */

interface Item {
  machine: string; pn: string; op: string | null; shifts: number[]; hours: number[]; operators: number[]; plannedQty: number[];
  qtyManual: boolean; cycleSeconds: number | null; cavities: number; priority: number; seq?: number | null; dueAt: string | null; startTime?: string | null; note: string | null;
}
interface Program {
  date: string; weekday: number; defaultHours: number[]; starts?: DayStarts;
  program: { updatedAt: string; publishedAt: string | null; changed: boolean; updatedBy: string; publishedBy: string | null } | null;
  items: Item[];
  previous: { date: string; source: 'programa' | 'planilha'; mounted: Record<string, string[]> } | null;
  uploadedPlan: { at: string; who: string; file: string | null } | null;
  machines: string[];
  standards: { machine: string; pn: string; cycleSeconds: number; cavities: number }[];
}
type Row = Item & { key: string };

const WEEKDAY = ['', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado', 'domingo'];
const mk = (m: string) => m.trim().toUpperCase().replace(/\s+/g, '');
const n1 = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
const n0 = (v: number) => Math.floor(v + 1e-9).toLocaleString('pt-BR');
let seq = 0;
const withKey = (i: Item): Row => ({ ...i, key: `r${++seq}` });
const PRIO_STYLE = ['bg-white text-gray-700', 'bg-orange-50 text-orange-800 ring-orange-200', 'bg-red-50 text-red-800 ring-red-200'];

export function PcpPage() {
  const qc = useQueryClient();
  const [date, setDate] = useState(() => DateTime.now().setZone(tz()).toISODate()!);
  const r = useQuery<Program>({ queryKey: ['producao', 'pcp', date], queryFn: () => get(`/api/pcp/programa${qs({ date })}`) });
  const d = r.data;
  const [rows, setRows] = useState<Row[] | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [importing, setImporting] = useState(false);
  const [confirm, setConfirm] = useState(false);

  // the loaded program becomes the editable rows (only when nothing is being edited)
  useEffect(() => { if (d && !dirty) setRows(d.program ? d.items.map(withKey) : null); }, [d]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const std = useMemo(() => {
    const byMP = new Map<string, Program['standards'][number]>(), byP = new Map<string, Program['standards'][number]>();
    for (const s of d?.standards ?? []) { byMP.set(`${mk(s.machine)}|${s.pn.toUpperCase()}`, s); if (!byP.has(s.pn.toUpperCase())) byP.set(s.pn.toUpperCase(), s); }
    return {
      find: (m: string, pn: string) => byMP.get(`${mk(m)}|${pn.toUpperCase()}`) ?? byP.get(pn.toUpperCase()) ?? null,
      pnsOf: (m: string) => (d?.standards ?? []).filter((s) => mk(s.machine) === mk(m)).map((s) => s.pn),
      /** carga máquina: the PN is registered on this machine (null), only on others, or nowhere */
      fit: (m: string, pn: string): Fit | null => {
        if (byMP.has(`${mk(m)}|${pn.toUpperCase()}`)) return null;
        const others = (d?.standards ?? []).filter((s) => s.pn.toUpperCase() === pn.toUpperCase()).map((s) => s.machine);
        return others.length ? { kind: 'outra', others } : { kind: 'novo' };
      },
    };
  }, [d?.standards]);

  const machineOrder = useMemo(() => new Map((d?.machines ?? []).map((m, i) => [mk(m), i])), [d?.machines]);
  const needs: SetupNeed[] = useMemo(() => {
    if (!rows || !d?.previous) return [];
    return setupNeeds(rows, new Map(Object.entries(d.previous.mounted).map(([k, v]) => [mk(k), v])), new Set(d.machines.map(mk)), d.starts);
  }, [rows, d?.previous, d?.machines, d?.starts]);
  /** carga máquina of a running line on one of the plant's machines */
  const fitOf = (row: Row) => (row.pn && row.shifts.length && machineOrder.has(mk(row.machine)) ? std.fit(row.machine, row.pn) : null);
  const outOfLoad = (rows ?? []).filter((x) => fitOf(x)?.kind === 'outra');
  const [loadOk, setLoadOk] = useState(false);
  const release = async (row: Row) => {
    setBusy(`carga-${row.key}`);
    try {
      const r = await post<{ added: boolean; machine: string }>('/api/pcp/carga-maquina', { machine: row.machine, pn: row.pn, cycleSeconds: row.cycleSeconds, cavities: row.cavities });
      await qc.invalidateQueries({ queryKey: ['producao', 'pcp', date] });
      setMsg({ ok: true, text: `PN ${row.pn} liberado na máquina ${r.machine} (carga máquina).` });
    } catch (e) { setMsg({ ok: false, text: errorMessage(e) }); }
    setBusy(null);
  };
  // the change this line brings in (a machine and PN may change twice in a day: the one at the line's start)
  const needOf = (row: Row) => {
    const mine = needs.filter((n) => mk(n.machine) === mk(row.machine) && n.pn.split(' / ').includes(row.pn.toUpperCase()));
    return mine.find((n) => n.at === lineStart(row, d?.starts)) ?? (mine.length === 1 ? mine[0] : undefined);
  };
  const goTo = (to: string) => {
    if (to === date) return;
    if (dirty && !window.confirm('Há alterações não salvas neste dia. Trocar de dia e perder as alterações?')) return;
    setDirty(false); setRows(null); setMsg(null); setDate(to);
  };
  const today = DateTime.now().setZone(tz()).toISODate()!;
  const tomorrow = DateTime.now().setZone(tz()).plus({ days: 1 }).toISODate()!;

  const go = (days: number) => {
    if (dirty && !window.confirm('Há alterações não salvas neste dia. Trocar de dia e perder as alterações?')) return;
    setDirty(false); setRows(null); setMsg(null);
    setDate(DateTime.fromISO(date).plus({ days }).toISODate()!);
  };
  const edit = (next: Row[]) => { setRows(next); setDirty(true); setMsg(null); };
  const update = (key: string, patch: Partial<Item>) => {
    if (!rows || !d) return;
    edit(rows.map((x) => {
      if (x.key !== key) return x;
      let it = { ...x, ...patch };
      if (patch.pn !== undefined || patch.machine !== undefined) {
        const s = std.find(it.machine, it.pn);
        if (s) it = { ...it, cycleSeconds: s.cycleSeconds, cavities: s.cavities };
      }
      if (patch.shifts) it.hours = [0, 1, 2].map((i) => (it.shifts.includes(i + 1) ? (it.hours[i] || d.defaultHours[i] || 7) : 0));
      // "começa às": the shift it starts in only has the hours left until that shift ends
      if (patch.startTime !== undefined) {
        const st = d.starts ?? DEFAULT_STARTS;
        const s0 = lineStart(it, st), t = shiftAtMin(s0, st);
        const end = t === 1 ? st[1] : t === 2 ? st[2] : st[0] + 1440;
        if (!it.shifts.includes(t)) it.shifts = [...it.shifts, t].sort();
        it.hours = it.hours.map((h, i) => (i === t - 1 ? (patch.startTime ? Math.min(d.defaultHours[i] || 7, Math.round(((end - s0) / 60) * 10) / 10) : d.defaultHours[i] || 7) : h));
      }
      if (!it.qtyManual || patch.shifts || patch.startTime !== undefined) {
        const auto = it.hours.map((h, i) => (it.shifts.includes(i + 1) ? shiftQty(it.cycleSeconds, it.cavities, h) : 0));
        it.plannedQty = it.qtyManual ? it.plannedQty.map((v, i) => (it.shifts.includes(i + 1) ? v || auto[i] : 0)) : auto;
      }
      return it;
    }));
  };
  const blank = (machine = ''): Row => withKey({ machine, pn: '', op: null, shifts: [1, 2, 3].filter((t) => (d?.defaultHours[t - 1] ?? 0) > 0), hours: d?.defaultHours ?? [7, 7, 7],
    operators: [1, 1, 1], plannedQty: [0, 0, 0], qtyManual: false, cycleSeconds: null, cavities: 1, priority: 0, seq: null, dueAt: null, note: null });

  const startFromPrevious = async () => {
    setBusy('base');
    try {
      const b = await get<{ items: Item[]; from: { date: string } | null }>(`/api/pcp/programa/base${qs({ date })}`);
      if (!b.items.length) { setMsg({ ok: false, text: 'Não há dia anterior para copiar. Importe a planilha ou comece em branco.' }); return; }
      edit(b.items.map(withKey));
      setMsg({ ok: true, text: `Copiado de ${DateTime.fromISO(b.from!.date).toFormat('dd/MM')}. Confira as trocas e salve.` });
    } catch (e) { setMsg({ ok: false, text: errorMessage(e) }); } finally { setBusy(null); }
  };

  const save = async (publish: boolean) => {
    if (!rows) return;
    const bad = rows.find((x) => !x.machine.trim() || !x.pn.trim());
    if (bad) { setMsg({ ok: false, text: 'Toda linha precisa de máquina e part number. Apague as linhas vazias.' }); return; }
    setBusy(publish ? 'pub' : 'save'); setMsg(null);
    try {
      const items = rows.map(({ key, ...it }) => it); // eslint-disable-line @typescript-eslint/no-unused-vars
      if (publish) {
        const res = await post<{ inPlan: number; newAssemblies?: string[]; setups: { created: number; cancelled: number; total: number } }>(`/api/pcp/programa/publicar${qs({ date })}`, { items });
        setMsg({ ok: true, text: `Publicado. ${res.inPlan} linhas de máquina viraram o plano do dia${res.setups.total ? `; ${res.setups.total} setup(s) no quadro de Setup (${res.setups.created} novo(s)${res.setups.cancelled ? `, ${res.setups.cancelled} cancelado(s)` : ''})` : ''}.${res.newAssemblies?.length ? ` Atenção: criei montagem nova para ${res.newAssemblies.join(', ')} porque não achei no cadastro. Se ela já existe com outro nome, ajuste em Cadastros (senão as OS/OA abertas na montagem antiga não descontam no lançamento).` : ''}` });
      } else {
        await put(`/api/pcp/programa${qs({ date })}`, { items });
        setMsg({ ok: true, text: 'Rascunho salvo. Ainda não vale para a produção: publique quando estiver pronto.' });
      }
      setDirty(false);
      qc.invalidateQueries({ queryKey: ['producao'] });
    } catch (e) { setMsg({ ok: false, text: errorMessage(e) }); } finally { setBusy(null); setConfirm(false); }
  };

  const sorted = useMemo(() => rows ? [...rows] : null, [rows]);
  const totals = useMemo(() => {
    const t = [0, 1, 2].map((i) => ({ machines: new Set<string>(), qty: 0 }));
    for (const x of rows ?? []) for (const s of x.shifts) { t[s - 1].machines.add(mk(x.machine)); t[s - 1].qty += x.plannedQty[s - 1] || 0; }
    return t;
  }, [rows]);
  const noCycle = (rows ?? []).filter((x) => x.pn && x.shifts.length && !x.cycleSeconds).length;
  const prio = (rows ?? []).filter((x) => x.priority > 0).length;

  if (r.error) return <ErrorBox error={r.error} onRetry={() => r.refetch()} />;
  const day = DateTime.fromISO(date);
  const status = !d?.program ? null : !d.program.publishedAt ? 'rascunho' : d.program.changed ? 'alterado' : 'publicado';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold"><CalendarRange className="h-6 w-6 text-brand-600" />Planejamento diário</h1>
          <p className="text-sm text-gray-500">O PCP programa o dia aqui. Ao publicar, vira o plano dos tablets e dos painéis, e as trocas de PN vão para o Setup.</p>
        </div>
        <div className="flex items-center gap-1 rounded-xl bg-white p-1 ring-1 ring-gray-200">
          <button onClick={() => go(-1)} className="rounded-lg p-2 hover:bg-gray-100" aria-label="Dia anterior"><ChevronLeft size={18} /></button>
          <label className="px-2 text-center">
            <span className="block text-[11px] uppercase tracking-wide text-gray-500">{WEEKDAY[day.weekday]} · {day.toFormat('dd/MM')}</span>
            <input type="date" value={date} onChange={(e) => { if (!e.target.value) return; if (dirty && !window.confirm('Há alterações não salvas. Trocar de dia?')) return; setDirty(false); setRows(null); setDate(e.target.value); }}
              className="border-0 bg-transparent p-0 text-center text-base font-semibold focus:ring-0" />
          </label>
          <button onClick={() => go(1)} className="rounded-lg p-2 hover:bg-gray-100" aria-label="Próximo dia"><ChevronRight size={18} /></button>
          <div className="ml-1 flex gap-1 border-l border-gray-200 pl-2">
            {[[today, 'Hoje'], [tomorrow, 'Amanhã']].map(([v, label]) => (
              <button key={v} type="button" onClick={() => goTo(v)} aria-pressed={date === v}
                className={cx('rounded-lg px-3 py-1.5 text-sm font-semibold', date === v ? 'bg-brand-600 text-white' : 'text-gray-600 hover:bg-gray-100')}>{label}</button>
            ))}
          </div>
        </div>
      </div>

      {!d ? <Spinner /> : (<>
        <div className="flex flex-wrap items-center gap-2 rounded-2xl bg-white p-3 ring-1 ring-gray-100">
          {status === 'publicado' && <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-sm font-medium text-emerald-800"><CheckCircle2 size={15} />Publicado {DateTime.fromISO(d.program!.publishedAt!).setZone(tz()).toFormat("dd/MM 'às' HH:mm")} por {d.program!.publishedBy}</span>}
          {status === 'alterado' && <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-3 py-1 text-sm font-medium text-amber-800"><AlertTriangle size={15} />Alterado depois de publicar: publique de novo para valer</span>}
          {status === 'rascunho' && <span className="inline-flex items-center gap-1.5 rounded-full bg-gray-100 px-3 py-1 text-sm font-medium text-gray-700">Rascunho, ainda não publicado</span>}
          {dirty && <span className="rounded-full bg-blue-50 px-3 py-1 text-sm font-medium text-blue-800">Alterações não salvas</span>}
          {!d.program && d.uploadedPlan && <span className="text-sm text-gray-500">Este dia já tem a planilha enviada por {d.uploadedPlan.who}. Programar aqui substitui a planilha ao publicar.</span>}
          <div className="ml-auto flex flex-wrap gap-2">
            {rows && <Button size="sm" onClick={() => edit([...rows, blank()])}><Plus size={15} />Linha</Button>}
            {rows && d.previous && <Button size="sm" loading={busy === 'base'} onClick={() => { if (!dirty || window.confirm('Trocar o que está na tela pelo dia anterior?')) startFromPrevious(); }}><Copy size={15} />Copiar dia anterior</Button>}
            <Button size="sm" onClick={() => setImporting(true)}><FileSpreadsheet size={15} />Importar planilha</Button>
            {rows && <Button size="sm" loading={busy === 'save'} disabled={!dirty} onClick={() => save(false)}>Salvar rascunho</Button>}
            {rows && <Button size="sm" kind="primary" loading={busy === 'pub'} disabled={!rows.length} onClick={() => setConfirm(true)}><Send size={15} />Publicar</Button>}
          </div>
        </div>

        {msg && <p className={cx('rounded-xl px-4 py-2 text-sm ring-1', msg.ok ? 'bg-emerald-50 text-emerald-900 ring-emerald-200' : 'bg-red-50 text-red-800 ring-red-200')}>{msg.text}</p>}

        {!rows ? (
          <div className="grid gap-3 rounded-2xl bg-white p-6 ring-1 ring-gray-100 sm:grid-cols-3">
            <p className="sm:col-span-3 text-sm text-gray-600">Nada programado para {WEEKDAY[day.weekday]}, {day.toFormat('dd/MM')}. Como começar?</p>
            <StartCard icon={<Copy />} title="Copiar o dia anterior" text={d.previous ? `Traz as máquinas e PNs de ${DateTime.fromISO(d.previous.date).toFormat('dd/MM')} com as horas deste dia. Depois é só mudar o que trocou.` : 'Ainda não há dia anterior.'}
              disabled={!d.previous} busy={busy === 'base'} onClick={startFromPrevious} recommended />
            <StartCard icon={<FileSpreadsheet />} title="Importar a planilha" text="Lê a aba PLANEJAMENTO do arquivo de sempre e coloca aqui para conferir." onClick={() => setImporting(true)} />
            <StartCard icon={<Plus />} title="Começar em branco" text="Uma linha por máquina e PN." onClick={() => edit([blank()])} />
          </div>
        ) : (<>
          <section className="grid grid-cols-2 gap-px overflow-hidden rounded-2xl bg-gray-100 ring-1 ring-gray-100 sm:grid-cols-3 lg:grid-cols-6">
            {totals.map((t, i) => (d.defaultHours[i] > 0 || t.qty > 0) && (
              <div key={i} className="bg-white px-4 py-3">
                <div className="text-[11px] font-medium uppercase tracking-wide text-gray-500">{i + 1}º turno</div>
                <div className="text-xl font-semibold tabular">{n0(t.qty)} <span className="text-sm font-normal text-gray-500">pç</span></div>
                <div className="text-[11px] text-gray-500">{t.machines.size} máquinas/linhas</div>
              </div>
            ))}
            <div className="bg-white px-4 py-3">
              <div className="flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-gray-500"><Wrench size={12} />Setups</div>
              <div className="text-xl font-semibold tabular">{needs.length}</div>
              <div className="text-[11px] text-gray-500">{d.previous ? `trocas em relação a ${DateTime.fromISO(d.previous.date).toFormat('dd/MM')}` : 'sem dia anterior para comparar'}</div>
            </div>
            <div className="bg-white px-4 py-3">
              <div className="flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-gray-500"><Flame size={12} />Prioridades</div>
              <div className="text-xl font-semibold tabular">{prio}</div>
              <div className={cx('text-[11px]', noCycle ? 'text-amber-700' : 'text-gray-500')}>{noCycle ? `${noCycle} linha(s) sem ciclo padrão` : 'todas com ciclo padrão'}</div>
            </div>
          </section>

          {needs.length > 0 && (
            <div className="rounded-2xl bg-white p-4 ring-1 ring-gray-100">
              <h3 className="mb-2 flex items-center gap-1.5 text-sm font-semibold"><Wrench size={15} className="text-violet-700" />Trocas que vão para o Setup ao publicar</h3>
              <ul className="flex flex-wrap gap-2 text-xs">
                {needs.map((n) => (
                  <li key={`${n.machine}|${n.pn}|${n.at}`} className="rounded-lg bg-violet-50 px-2.5 py-1.5 text-violet-900 ring-1 ring-violet-200">
                    <b>Máq. {n.machine}</b> · {minToTime(n.at)} ({n.shift}º turno) · {n.fromPn} → <b>{n.pn}</b>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {outOfLoad.length > 0 && (
            <div className="rounded-2xl bg-amber-50 p-4 ring-1 ring-amber-200">
              <h3 className="mb-1 flex items-center gap-1.5 text-sm font-semibold text-amber-900"><AlertTriangle size={15} />Fora da carga máquina</h3>
              <p className="mb-2 text-xs text-amber-900">Estes PNs estão cadastrados em outra máquina. Confira se a máquina está certa; se a troca for de propósito, libere o PN nesta máquina (na linha) ou ajuste a <Link to="/carga-maquina" className="font-semibold underline">Carga máquina</Link>.</p>
              <ul className="flex flex-wrap gap-2 text-xs">
                {outOfLoad.map((x) => (
                  <li key={x.key} className="rounded-lg bg-white px-2.5 py-1.5 text-amber-900 ring-1 ring-amber-200">
                    <b>Máq. {x.machine}</b> · {x.pn} · cadastrado em {(fitOf(x) as Extract<Fit, { kind: 'outra' }>).others.join(', ')}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <ProgramTable date={date} starts={d.starts ?? DEFAULT_STARTS} rows={sorted!} machines={d.machines} machineOrder={machineOrder} pnsOf={std.pnsOf} needOf={needOf} fitOf={fitOf} onRelease={release} busy={busy}
            onChange={update} onRemove={(k) => edit(rows.filter((x) => x.key !== k))}
            onDuplicate={(row) => { const i = rows.findIndex((x) => x.key === row.key); const next = [...rows]; next.splice(i + 1, 0, { ...blank(row.machine), shifts: row.shifts, hours: row.hours, seq: row.seq ?? null }); edit(next); }} />
          {!rows.length && <Empty>Sem linhas. Use "+ Linha" ou copie o dia anterior.</Empty>}
        </>)}
      </>)}

      {importing && <ImportModal onClose={() => setImporting(false)} onLoaded={(items, fileDate) => {
        setImporting(false);
        edit(items.map(withKey));
        setMsg({ ok: true, text: `Planilha carregada${fileDate && fileDate !== date ? ` (o arquivo é de ${DateTime.fromISO(fileDate).toFormat('dd/MM')}, está sendo usado para ${day.toFormat('dd/MM')})` : ''}. Confira e publique.` });
      }} />}
      {confirm && rows && (
        <Modal open onClose={() => setConfirm(false)} title={`Publicar o planejamento de ${day.toFormat('dd/MM')}?`}
          footer={<><Button onClick={() => setConfirm(false)}>Voltar</Button><Button kind="primary" loading={busy === 'pub'} disabled={outOfLoad.length > 0 && !loadOk} onClick={() => save(true)}>Publicar</Button></>}>
          <ul className="list-disc space-y-1 pl-5 text-sm text-gray-700">
            <li>Vira o plano do dia: os tablets da produção e o painel passam a usar este programa.</li>
            <li>{needs.length ? `${needs.length} troca(s) de PN vão para o quadro de Setup com o horário previsto.` : 'Nenhuma troca de PN: nada vai para o Setup.'}</li>
            {noCycle > 0 && <li className="text-amber-800">{noCycle} linha(s) sem ciclo padrão ficam com quantidade zero se você não digitar.</li>}
            <li>Pode publicar de novo quantas vezes precisar: vale sempre a última publicação.</li>
          </ul>
          {outOfLoad.length > 0 && (
            <div className="mt-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-900 ring-1 ring-amber-200">
              <div className="mb-1 flex items-center gap-1.5 font-semibold"><AlertTriangle size={15} />{outOfLoad.length} PN(s) fora da carga máquina</div>
              <ul className="mb-2 list-disc pl-5 text-xs">{outOfLoad.map((x) => <li key={x.key}>Máq. {x.machine}: {x.pn} (cadastrado em {(fitOf(x) as Extract<Fit, { kind: 'outra' }>).others.join(', ')})</li>)}</ul>
              <label className="flex items-center gap-2 text-xs font-medium"><input type="checkbox" className="h-4 w-4 accent-brand-600" checked={loadOk} onChange={(e) => setLoadOk(e.target.checked)} />Conferi: essas máquinas estão certas</label>
            </div>
          )}
        </Modal>
      )}
      <StaffDeliveryCard date={date} />
    </div>
  );
}

function StartCard({ icon, title, text, onClick, disabled, busy, recommended }: { icon: React.ReactNode; title: string; text: string; onClick: () => void; disabled?: boolean; busy?: boolean; recommended?: boolean }) {
  return (
    <button disabled={disabled || busy} onClick={onClick}
      className={cx('flex flex-col items-start gap-2 rounded-xl p-4 text-left ring-1 transition disabled:opacity-50', recommended ? 'bg-brand-50 ring-brand-200 hover:bg-brand-100' : 'bg-gray-50 ring-gray-200 hover:bg-gray-100')}>
      <span className="text-brand-700">{icon}</span>
      <span className="font-semibold">{title}{recommended && <span className="ml-2 rounded bg-brand-600 px-1.5 py-0.5 text-[10px] font-bold uppercase text-white">recomendado</span>}</span>
      <span className="text-xs text-gray-600">{busy ? 'Carregando…' : text}</span>
    </button>
  );
}

type Fit = { kind: 'outra'; others: string[] } | { kind: 'novo' };

function ProgramTable({ date, starts, rows, machines, machineOrder, pnsOf, needOf, fitOf, onRelease, busy, onChange, onRemove, onDuplicate }: {
  date: string; starts: DayStarts; rows: Row[]; machines: string[]; machineOrder: Map<string, number>; pnsOf: (m: string) => string[]; needOf: (r: Row) => SetupNeed | undefined;
  fitOf: (r: Row) => Fit | null; onRelease: (r: Row) => void; busy: string | null;
  onChange: (key: string, p: Partial<Item>) => void; onRemove: (key: string) => void; onDuplicate: (r: Row) => void;
}) {
  const num = (v: string) => { const n = Number(v.replace(',', '.')); return Number.isFinite(n) && n >= 0 ? n : 0; };
  return (
    <div className="overflow-x-auto rounded-2xl bg-white ring-1 ring-gray-100">
      <datalist id="pcp-machines">{machines.map((m) => <option key={m} value={m} />)}<option value="MONT" /></datalist>
      <table className="w-full min-w-[1280px] text-sm">
        <thead className="sticky top-0 z-10 bg-gray-50 text-left text-[11px] uppercase tracking-wide text-gray-500">
          <tr>
            <th className="px-2 py-2">Máquina</th><th className="px-2">Part number</th><th className="px-2 text-center">Turnos</th>
            <th className="px-2 text-right">Ciclo · cav</th><th className="px-2 text-center">Horas T1 · T2 · T3</th><th className="px-2 text-center">Quantidade T1 · T2 · T3</th>
            <th className="px-2" title="Horário de carregamento: quando as peças precisam estar prontas. A produção vê no tablet.">Carregar até</th>
            <th className="px-2">OP</th><th className="px-2" title="Sequência de prioridade (1 = mais urgente), o número das colunas T1/T2/T3 da planilha">Seq.</th><th className="px-2">Prioridade</th><th className="px-2">Observação</th><th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const need = needOf(r);
            const fit = fitOf(r);
            const ph = piecesPerHour(r.cycleSeconds, r.cavities);
            const known = machineOrder.has(mk(r.machine));
            const newMachine = i === 0 || mk(rows[i - 1].machine) !== mk(r.machine);
            return (
              <tr key={r.key} className={cx('align-top', newMachine && 'border-t border-gray-200', r.priority === 2 ? 'bg-red-50/40' : r.priority === 1 ? 'bg-orange-50/40' : '')}>
                <td className="px-2 py-1.5">
                  <Input list="pcp-machines" value={r.machine} onChange={(e) => onChange(r.key, { machine: e.target.value })} className="h-9 !px-1.5 !py-1 text-[13px] !w-20 font-semibold" aria-label="Máquina" />
                  {r.machine && !known && <div className="mt-0.5 text-[10px] text-gray-400">fora das máquinas</div>}
                </td>
                <td className="px-2 py-1.5">
                  <datalist id={`pns-${r.key}`}>{pnsOf(r.machine).map((p) => <option key={p} value={p} />)}</datalist>
                  <Input list={`pns-${r.key}`} value={r.pn} onChange={(e) => onChange(r.key, { pn: e.target.value.trim() })} className="h-9 !px-1.5 !py-1 text-[13px] !w-[8.6rem] font-mono" aria-label="Part number" />
                  {need && <div className="mt-1 inline-flex items-center gap-1 rounded bg-violet-50 px-1.5 py-0.5 text-[10px] font-medium text-violet-800 ring-1 ring-violet-200"><Wrench size={10} />setup às {minToTime(need.at)} · sai {need.fromPn}</div>}
                  {fit && (
                    <div className={cx('mt-1 flex max-w-[11rem] flex-wrap items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ring-1', fit.kind === 'outra' ? 'bg-amber-50 text-amber-900 ring-amber-200' : 'bg-gray-50 text-gray-600 ring-gray-200')}>
                      {fit.kind === 'outra' ? <><AlertTriangle size={10} />roda em {fit.others.join(', ')}</> : 'PN sem carga máquina'}
                      {(fit.kind === 'outra' || r.cycleSeconds) && (
                        <button type="button" disabled={busy === `carga-${r.key}`} onClick={() => onRelease(r)} className="font-semibold underline decoration-dotted hover:no-underline disabled:opacity-50">
                          {fit.kind === 'outra' ? 'liberar aqui' : 'cadastrar'}
                        </button>
                      )}
                    </div>
                  )}
                </td>
                <td className="px-2 py-1.5">
                  <div className="flex justify-center gap-1">
                    {[1, 2, 3].map((t) => {
                      const on = r.shifts.includes(t);
                      return <button key={t} type="button" aria-pressed={on} onClick={() => onChange(r.key, { shifts: on ? r.shifts.filter((x) => x !== t) : [...r.shifts, t].sort() })}
                        className={cx('h-9 !px-1.5 !py-1 text-[13px] w-9 rounded-lg text-xs font-bold ring-1', on ? 'bg-brand-600 text-white ring-brand-600' : 'bg-white text-gray-400 ring-gray-200 hover:text-gray-700')}>T{t}</button>;
                    })}
                  </div>
                  {!r.shifts.length && <div className="mt-0.5 text-center text-[10px] text-gray-400">parada</div>}
                  {r.shifts.length > 0 && (
                    <label className="mt-1 flex items-center justify-center gap-1 whitespace-nowrap text-[10px] text-gray-500" title="Deixe vazio para começar no início do primeiro turno marcado. Com horário, a linha assume a máquina nessa hora (ex.: setup às 11h e outro às 21h na mesma máquina).">
                      começa às
                      <input type="time" value={r.startTime ?? ''} onChange={(e) => onChange(r.key, { startTime: e.target.value || null })}
                        className={cx('h-7 w-[6.5rem] rounded-md border-gray-200 px-1 py-0 text-[12px] tabular', r.startTime && 'font-semibold text-violet-800 ring-1 ring-violet-200')} aria-label="Começa às" />
                    </label>
                  )}
                </td>
                <td className="px-2 py-1.5 text-right">
                  <div className="flex justify-end gap-1">
                    <Input value={r.cycleSeconds ?? ''} inputMode="decimal" onChange={(e) => onChange(r.key, { cycleSeconds: num(e.target.value) || null })} className={cx('h-9 !px-1.5 !py-1 text-[13px] !w-16 text-right tabular', !r.cycleSeconds && r.shifts.length > 0 && 'ring-2 ring-amber-300')} aria-label="Ciclo (s)" placeholder="s" />
                    <Input value={r.cavities} inputMode="numeric" onChange={(e) => onChange(r.key, { cavities: Math.max(1, Math.round(num(e.target.value)) || 1) })} className="h-9 !px-1.5 !py-1 text-[13px] !w-12 text-right tabular" aria-label="Cavidades" />
                  </div>
                  <div className="mt-0.5 text-[10px] text-gray-500">{ph ? `${Math.floor(ph + 1e-9)} pç/h` : 'sem ciclo padrão'}</div>
                </td>
                <td className="px-2 py-1.5">
                  <div className="flex justify-center gap-1">
                    {[0, 1, 2].map((k) => <Input key={k} value={r.shifts.includes(k + 1) ? r.hours[k] : ''} disabled={!r.shifts.includes(k + 1)} inputMode="decimal"
                      onChange={(e) => { const h = [...r.hours]; h[k] = Math.min(12, num(e.target.value)); onChange(r.key, { hours: h }); }} className="h-9 !px-1.5 !py-1 text-[13px] !w-12 text-center tabular disabled:bg-gray-50" aria-label={`Horas T${k + 1}`} />)}
                  </div>
                </td>
                <td className="px-2 py-1.5">
                  <div className="flex items-center justify-center gap-1">
                    {[0, 1, 2].map((k) => <Input key={k} value={r.shifts.includes(k + 1) ? Math.floor(r.plannedQty[k] || 0).toLocaleString('pt-BR') : ''} disabled={!r.shifts.includes(k + 1)} inputMode="decimal"
                      onChange={(e) => { const qv = [...r.plannedQty]; qv[k] = num(e.target.value.replace(/\./g, '')); onChange(r.key, { plannedQty: qv, qtyManual: true }); }}
                      className={cx('h-9 !px-1.5 !py-1 text-[13px] !w-[4.4rem] text-right tabular disabled:bg-gray-50', r.qtyManual ? 'font-semibold text-gray-900' : 'text-gray-600')} aria-label={`Quantidade T${k + 1}`} />)}
                    {r.qtyManual && <button type="button" title="Voltar ao cálculo pelo ciclo" onClick={() => onChange(r.key, { qtyManual: false })} className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-700"><RotateCcw size={14} /></button>}
                  </div>
                  <div className="mt-0.5 text-center text-[10px] text-gray-500">{r.qtyManual ? 'digitada' : 'pelo ciclo × horas × 82%'}</div>
                </td>
                <td className="px-2 py-1.5"><DueCell r={r} date={date} starts={starts} onChange={(p) => onChange(r.key, p)} /></td>
                <td className="px-2 py-1.5"><Input value={r.op ?? ''} onChange={(e) => onChange(r.key, { op: e.target.value || null })} className="h-9 !px-1.5 !py-1 text-[13px] !w-[5.5rem]" aria-label="OP" /></td>
                <td className="px-2 py-1.5">
                  <Input inputMode="numeric" value={r.seq ?? ''} title="Sequência de prioridade: 1 = mais urgente; 1 a 10 ficam em vermelho"
                    onChange={(e) => { const v = Number(e.target.value.replace(/\D/g, '').slice(0, 2)); onChange(r.key, { seq: v >= 1 ? v : null }); }}
                    className={cx('h-9 !px-1 !py-1 text-[13px] !w-[3rem] text-center tabular', !!r.seq && r.seq <= 10 && 'font-semibold text-red-700 ring-1 ring-red-200')} aria-label="Sequência" />
                </td>
                <td className="px-2 py-1.5">
                  <Select value={r.priority} onChange={(e) => onChange(r.key, { priority: Number(e.target.value) })} className={cx('h-9 !py-1 !pl-1.5 !pr-7 text-[13px] !w-[7.6rem] ring-1', PRIO_STYLE[r.priority])} aria-label="Prioridade">
                    {PRIORITY_LABEL.map((l, k) => <option key={k} value={k}>{l}</option>)}
                  </Select>
                </td>
                <td className="px-2 py-1.5"><Input value={r.note ?? ''} onChange={(e) => onChange(r.key, { note: e.target.value || null })} className="h-9 !px-1.5 !py-1 text-[13px] !w-48" aria-label="Observação" placeholder="ex.: 2ª troca, falta embalagem" /></td>
                <td className="whitespace-nowrap px-2 py-1.5">
                  <button type="button" title="Outro PN na mesma máquina" onClick={() => onDuplicate(r)} className="rounded p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-700"><Plus size={15} /></button>
                  <button type="button" title="Apagar linha" onClick={() => onRemove(r.key)} className="rounded p-1.5 text-gray-400 hover:bg-red-50 hover:text-red-700"><Trash2 size={15} /></button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ImportModal({ onClose, onLoaded }: { onClose: () => void; onLoaded: (items: Item[], date: string | null) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    setBusy(true); setError(null);
    try {
      const r = await post<{ items: Item[]; date: string | null }>('/api/pcp/programa/planilha', fd);
      onLoaded(r.items, r.date);
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} title="Importar a planilha de planejamento"
      footer={<><Button onClick={onClose}>Cancelar</Button><Button kind="primary" loading={busy} disabled={!file} onClick={send}>Carregar na tela</Button></>}>
      <div className="space-y-3 text-sm">
        <p className="text-gray-600">Envie o arquivo "PLANEJAMENTO APONTAMENTO" (.xlsm). A aba PLANEJAMENTO vem para a tela: máquinas, PNs, turnos, horas, MOD, quantidades, OP e observações ("crítico" vira prioridade). Nada é salvo até você salvar ou publicar.</p>
        <input type="file" accept=".xlsx,.xlsm" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        {error && <p className="text-red-700">{error}</p>}
      </div>
    </Modal>
  );
}

/** horário de carregamento of a line, and when its pieces are predicted to be ready (late in red) */
function DueCell({ r, date, starts, onChange }: { r: Row; date: string; starts: DayStarts; onChange: (p: Partial<Item>) => void }) {
  const z = tz();
  const fin = lineFinish(r, starts);
  const finAt = fin?.at != null ? DateTime.fromISO(date, { zone: z }).startOf('day').plus({ minutes: fin.at }) : null;
  const due = r.dueAt ? DateTime.fromISO(r.dueAt).setZone(z) : null;
  const late = !!(due && fin && (finAt ? finAt > due : true));
  const fmt = (x: DateTime) => x.toFormat(x.toISODate() === date ? 'HH:mm' : "dd/MM HH:mm");
  return (
    <div className="w-[10.5rem]">
      <input type="datetime-local" value={due ? due.toFormat("yyyy-MM-dd'T'HH:mm") : ''} aria-label="Carregar até"
        onChange={(e) => onChange({ dueAt: e.target.value ? DateTime.fromISO(e.target.value, { zone: z }).toISO() : null })}
        className={cx('h-9 w-full rounded-lg border-gray-200 px-1.5 py-1 text-[12px] tabular', due && 'font-semibold', late && 'text-red-700 ring-1 ring-red-300')} />
      {fin && (
        <div className={cx('mt-0.5 text-[10px]', late ? 'font-semibold text-red-700' : 'text-gray-500')}
          title="Quantidade ÷ (peças por hora × 82%), contando as horas dos turnos marcados a partir do início da linha">
          {finAt ? `pronto ~${fmt(finAt)}` : 'não fecha nos turnos'} · {n1(fin.needHours)} h{late ? ' · atrasa' : ''}
        </div>
      )}
    </div>
  );
}
