import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeft, ChevronRight, Flame, Info, X } from 'lucide-react';
import { DateTime } from 'luxon';
import { useEffect, useState, type ReactNode } from 'react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { LAUNCH_STOP_CODES, OEE_TARGET } from '@shared/production';
import { Bars, Mini, Panel, PERIODS, Pick, rangeOf, type PeriodKey } from '../components/os/Analytics';
import { cx, Empty, ErrorBox, Input, Spinner } from '../components/ui';
import { get, qs } from '../lib/api';
import { tz } from '../lib/format';
import { LOSS_COLOR, ScrapDetail, Stacks, TimeSplit, Trend, type Oee } from './ProductionOee';

/**
 * Indicadores → Produção (João, 30/11/2026): the same kind of screen as the OS and OA dashboards, for the plant:
 * how much of the PCP's plan was made, what is missing, the priority PNs ("Super crítico"/"crítico" in OBSERVAÇÕES),
 * OEE, scrap and quality. Two reads: /api/producao/painel (plan × reported) and /api/producao/oee. Clicking a machine
 * opens its detail on the side, like in the OS/OA dashboards.
 */

interface PnLine { machine: string; pn: string; planned: number; produced: number; scrap: number; remaining: number; pct: number | null; priority: boolean; note: string | null; op: string | null; entries: number; outOfPlan: boolean; seq: number | null }
interface MachineRow { machine: string; planned: number; produced: number; scrap: number; remaining: number; pct: number | null; priority: boolean; seq: number | null; pns: PnLine[] }
interface PanelData {
  from: string; to: string; today: string;
  plans: { days: number; withPlan: number; withoutQty: number };
  kpis: { planned: number; produced: number; remaining: number; adherence: number | null; pct: number | null; scrap: number; scrapPct: number | null; outOfPlan: number; entries: number; pendingReason: number; priority: { n: number; done: number } };
  priority: PnLine[];
  byMachine: MachineRow[];
  byShift: { key: string; label: string; planned: number; produced: number; pct: number | null }[];
  series: { key: string; planned: number; produced: number; pct: number | null }[];
  heat: { machine: string; cells: { n: number; worst: number }[] }[];
  options: { machines: string[]; pns: string[]; shifts: { key: string; label: string }[] };
}

const ALL_FROM = '2026-11-27';
const C_PLAN = '#cbd2db';
const C_MADE = '#2a78d6';
const C_DONE = '#0f9d8a';
const C_LATE = '#d03b3b';
const C_PRIO = '#c2410c';
const n0 = (n: number) => Math.floor(n + 1e-9).toLocaleString('pt-BR');
const pc = (v: number | null | undefined, d = 0) => (v == null ? '—' : `${(v * 100).toLocaleString('pt-BR', { maximumFractionDigits: d })}%`);

export function ProductionPanel() {
  const [period, setPeriod] = useState<PeriodKey | 'tudo'>('hoje');
  const [pnText, setPnText] = useState('');
  const [custom, setCustom] = useState(() => rangeOf('hoje', { from: '', to: '' }));
  const [shift, setShift] = useState('');
  const [machine, setMachine] = useState('');
  const [pn, setPn] = useState('');
  const [prio, setPrio] = useState(false);
  // Máquina / Montagem (João, 10/12/2026): the whole panel, OEE included, only for that group
  const [grupo, setGrupo] = useState<'' | 'maquina' | 'montagem'>('');
  const [open, setOpen] = useState<string | null>(null);
  // "Todo o período" (João, 04/12/2026): since the first production report in the app
  const range = period === 'tudo' ? { from: ALL_FROM, to: DateTime.now().toISODate()! } : rangeOf(period, custom);
  const params = { ...range, shift: shift || undefined, machine: machine || undefined, pn: pn || undefined, priority: prio ? '1' : undefined, grupo: grupo || undefined };
  const r = useQuery<PanelData>({ queryKey: ['producao', 'painel', params], queryFn: () => get(`/api/producao/painel${qs(params)}`), placeholderData: keepPreviousData });
  const d = r.data;
  const shiftName = d?.options.shifts.find((s) => s.key === shift)?.label;
  const oeeParams = { ...range, shift: shiftName, machine: machine || undefined, pn: pn || undefined, grupo: grupo || undefined };
  const [scrapOpen, setScrapOpen] = useState<string | null>(null);
  const o = useQuery<Oee>({ queryKey: ['producao', 'oee', 'painel', oeeParams], queryFn: () => get(`/api/producao/oee${qs(oeeParams)}`), placeholderData: keepPreviousData });
  // the period is over: what was not made is late, not "still running"
  const closed = !!d && d.to < d.today;

  const chips: [string, string, () => void][] = [];
  if (shift) chips.push(['Turno', shiftName ?? shift, () => setShift('')]);
  if (machine) chips.push(['Máquina', machine, () => setMachine('')]);
  if (pn) chips.push(['PN', pn, () => { setPn(''); setPnText(''); }]);
  if (prio) chips.push(['Só', 'prioridades do PCP', () => setPrio(false)]);

  return (
    <div className="space-y-4">
      <section className="rounded-2xl bg-white p-3 ring-1 ring-gray-100">
        <div className="mb-2 inline-flex overflow-hidden rounded-lg ring-1 ring-gray-200" role="group" aria-label="Grupo">
          {([['', 'OEE geral'], ['maquina', 'Máquina'], ['montagem', 'Montagem']] as const).map(([v, l]) => (
            <button key={v} type="button" aria-pressed={grupo === v} onClick={() => { setGrupo(v); setMachine(''); }}
              className={cx('px-4 py-2 text-sm font-semibold', grupo === v ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50')}>{l}</button>
          ))}
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Pick label="Período" value={period} onChange={(v) => setPeriod(v as PeriodKey | 'tudo')} options={[...PERIODS.map((p) => [p.value, p.label] as [string, string]), ['tudo', 'Todo o período']]} all={false} />
          {period === 'custom' && (<>
            <label className="flex w-[calc(50%-4px)] flex-col text-[11px] font-medium text-gray-500 sm:w-auto">De<Input type="date" value={custom.from} max={custom.to} onChange={(e) => e.target.value && setCustom({ ...custom, from: e.target.value })} className="mt-0.5 w-full sm:w-36" /></label>
            <label className="flex w-[calc(50%-4px)] flex-col text-[11px] font-medium text-gray-500 sm:w-auto">Até<Input type="date" value={custom.to} min={custom.from} onChange={(e) => e.target.value && setCustom({ ...custom, to: e.target.value })} className="mt-0.5 w-full sm:w-36" /></label>
          </>)}
          <Pick label="Turno" value={shift} onChange={setShift} options={(d?.options.shifts ?? []).map((s) => [s.key, s.label])} />
          <Pick label="Máquina" value={machine} onChange={setMachine} options={(d?.options.machines ?? []).map((m) => [m, `Máquina ${m}`])} />
          <label className="flex w-full flex-col text-[11px] font-medium text-gray-500 sm:w-48">Part number (digite)
            <Input list="painel-pns" value={pnText} placeholder="ex.: 10001017631" className="mt-0.5 w-full font-mono"
              onChange={(e) => {
                const v = e.target.value.toUpperCase();
                setPnText(v);
                // applies as soon as the typed PN is a known one; any other PN applies with Enter or leaving the field
                if (!v.trim()) setPn('');
                else if ((d?.options.pns ?? []).includes(v.trim())) setPn(v.trim());
              }}
              onKeyDown={(e) => { if (e.key === 'Enter') setPn(pnText.trim()); }}
              onBlur={() => setPn(pnText.trim())} />
            <datalist id="painel-pns">{(d?.options.pns ?? []).map((p) => <option key={p} value={p} />)}</datalist>
          </label>
          <label className="mb-1 inline-flex h-10 items-center gap-2 rounded-lg px-2 text-sm text-gray-700 ring-1 ring-gray-200">
            <input type="checkbox" checked={prio} onChange={(e) => setPrio(e.target.checked)} /><Flame size={15} className="text-orange-700" />Só prioridades
          </label>
        </div>
        {(chips.length > 0 || r.isFetching) && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {chips.map(([l, v, clear]) => (
              <span key={l} className="inline-flex items-center gap-1 rounded-full bg-gray-900 py-0.5 pl-2.5 pr-1 text-xs font-medium text-white">
                {l}: {v}<button onClick={clear} aria-label={`Tirar filtro ${l}`} className="rounded-full p-0.5 hover:bg-white/20"><X size={12} /></button>
              </span>
            ))}
            {chips.length > 0 && <button onClick={() => { setShift(''); setMachine(''); setPn(''); setPnText(''); setPrio(false); }} className="text-xs font-medium text-gray-600 underline">Limpar filtros</button>}
            {r.isFetching && <span className="text-xs text-gray-400">atualizando…</span>}
          </div>
        )}
      </section>

      {r.error && <ErrorBox error={r.error} onRetry={() => r.refetch()} />}
      {!d && !r.error && <Spinner />}
      {d && (<>
        <PlanNotice d={d} missing={o.data?.totals.missingHours ?? 0} />
        <KpiStrip d={d} oee={o.data} closed={closed} />

        <div className="grid gap-4 xl:grid-cols-5">
          <Panel className="xl:col-span-3" title="Prioridades do PCP" sub={'peças marcadas como crítico nas observações do planejamento · clique para ver a máquina'}
            right={<Legendish closed={closed} />}>
            <PriorityList rows={d.priority} closed={closed} onPick={setOpen} />
          </Panel>
          <Panel className="xl:col-span-2" title="Para onde foi o tempo planejado" sub={o.data ? `OEE ${pc(o.data.totals.oee, 1)} · meta ${pc(OEE_TARGET)}${prio ? ' · todas as peças' : ''}` : undefined}>
            {o.data && o.data.totals.entries > 0 ? <TimeSplit planned={o.data.totals.plannedMin} good={o.data.totals.plannedMin - o.data.totals.lossMin} losses={o.data.losses} other={o.data.otherStopByReason} off={o.data.offOeeByReason} rhythm={o.data.rhythmByReason} scrap={o.data.scrapRows} />
              : o.isLoading ? <Spinner /> : <Empty>Nenhum apontamento com ciclo padrão.</Empty>}
          </Panel>
        </div>

        <div className="grid gap-4 xl:grid-cols-2">
          <Panel title="Plano × realizado por máquina" sub="barra cinza = planejado · clique numa máquina para ver as peças dela">
            <MachinePlan rows={d.byMachine} closed={closed} onPick={setOpen} />
          </Panel>
          <Panel title={d.series.length > 1 ? 'Cumprimento do plano dia a dia' : 'Cumprimento do plano por turno'} sub="peças planejadas × peças apontadas">
            <PlanChart d={d} />
          </Panel>
        </div>

        <div className="grid gap-4 xl:grid-cols-2">
          <Panel title="OEE por máquina" sub={`cada cor é uma perda · vermelho abaixo de ${pc(OEE_TARGET)}`}>
            {o.data ? <Stacks rows={o.data.byMachine} onPick={(k) => setOpen(k)} label={(k) => `Máq. ${k}`} /> : <Spinner />}
          </Panel>
          <Panel title="Refugo e qualidade" sub={`${n0(d.kpis.scrap)} peças refugadas · qualidade ${pc(o.data?.totals.quality, 1)}`}>
            {o.data && o.data.scrapByReason.length ? (
              <>
                <Bars rows={o.data.scrapByReason.map((x) => ({ key: x.reason, label: x.reason, v: x.pieces, text: `${n0(x.pieces)} pç`, color: LOSS_COLOR.refugo }))} onPick={o.data.scrapRows ? (k) => setScrapOpen(k) : undefined} />
                {!!o.data.scrapRows?.length && <button type="button" onClick={() => setScrapOpen('*')} className="mt-2 px-1.5 text-xs font-medium text-gray-600 underline hover:text-gray-900">Ver onde foi cada refugo (hora, máquina, PN)</button>}
                <ScrapDetail rows={o.data.scrapRows} reason={scrapOpen} onClose={() => setScrapOpen(null)} />
              </>
            ) : <Empty>Nenhum refugo no período.</Empty>}
          </Panel>
        </div>

        {o.data && o.data.series.some((s) => s.entries) && (
          <Panel title={o.data.bucket === 'hora' ? 'OEE hora a hora' : 'OEE dia a dia'} sub="Disponibilidade × Performance × Qualidade">
            <Trend d={o.data} />
          </Panel>
        )}

        {!!o.data?.complements?.length && (
          <Panel title="Ordens complementadas pelos líderes" sub="a OS/OA fechou antes da máquina voltar: o líder completou o tempo na hora lançada (a ordem não muda)">
            <Complements rows={o.data.complements} onPick={setOpen} />
          </Panel>
        )}

        <Panel title="Apontamentos hora a hora" sub="cada quadrado é uma hora apontada · verde na meta, azul justificada por parada, vermelho com tempo sem motivo">
          <HeatGrid d={d} onPick={setOpen} />
        </Panel>

        <p className="flex items-start gap-1.5 px-1 text-[11px] text-gray-500">
          <Info size={12} className="mt-0.5 shrink-0" />
          Planejado = QTDE T1/T2/T3 do último planejamento enviado de cada dia. Realizado = peças apontadas pelos líderes; o 3º turno conta para o dia em que começou.
          Aderência = peças feitas dentro do plano (o que passou do plano de um PN não cobre a falta de outro). Refugo inclui as horas com peças faltando ainda sem motivo.
        </p>
      </>)}

      {open && d && <MachineDrill machine={open} d={d} oee={o.data} closed={closed} shift={shiftName} pn={pn || undefined} onClose={() => setOpen(null)} />}
    </div>
  );
}

function PlanNotice({ d, missing: notLaunched }: { d: PanelData; missing: number }) {
  const missing = d.plans.days - d.plans.withPlan;
  if (!missing && !d.plans.withoutQty && !d.kpis.pendingReason && !notLaunched) return null;
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1 rounded-xl bg-amber-50 px-4 py-2 text-sm text-amber-900 ring-1 ring-amber-200">
      {missing > 0 && <span className="flex items-center gap-1.5"><AlertTriangle className="h-4 w-4" />{d.plans.days === 1 ? 'Este dia não tem planejamento enviado' : `${missing} de ${d.plans.days} dias sem planejamento enviado`}: o plano fica zerado.</span>}
      {d.plans.withoutQty > 0 && <span>{d.plans.withoutQty === 1 ? 'Um planejamento foi enviado' : `${d.plans.withoutQty} planejamentos foram enviados`} antes do painel existir, sem as quantidades: peça ao PCP para enviar de novo.</span>}
      {d.kpis.pendingReason > 0 && <span>{d.kpis.pendingReason} horas com peças faltando ainda sem motivo (contam como refugo).</span>}
      {notLaunched > 0 && <span className="font-medium">{notLaunched === 1 ? '1 hora planejada não foi lançada' : `${notLaunched} horas planejadas não foram lançadas`}: contam no OEE como tempo sem produção (veja na máquina).</span>}
    </div>
  );
}

function KpiStrip({ d, oee, closed }: { d: PanelData; oee?: Oee; closed: boolean }) {
  const k = d.kpis;
  const o = oee?.totals.oee ?? null;
  const items: [string, ReactNode, ReactNode, string?, boolean?][] = [
    ['Planejado', n0(k.planned), `${k.entries} horas apontadas`, C_PLAN],
    ['Produzido', n0(k.produced), k.planned ? `${pc(k.pct)} do plano${k.outOfPlan ? ` · ${n0(k.outOfPlan)} fora do plano` : ''}` : 'sem plano no período', C_MADE],
    [closed ? 'Ficou faltando' : 'Falta produzir', n0(k.remaining), k.priority.n ? `${k.priority.n - k.priority.done} de ${k.priority.n} prioridades abertas` : 'sem prioridade marcada', closed ? C_LATE : C_PRIO, closed && k.remaining > 0],
    ['Aderência ao plano', pc(k.adherence), 'peças dentro do plano'],
    [oee?.grupo === 'maquina' ? 'OEE Máquina' : oee?.grupo === 'montagem' ? 'OEE Montagem' : 'OEE geral', pc(o, 1), oee?.groups && !oee.grupo ? `máquina ${pc(oee.groups.find((g) => g.key === 'maquina')?.oee, 1)} · montagem ${pc(oee.groups.find((g) => g.key === 'montagem')?.oee, 1)}` : o == null ? 'sem apontamento com ciclo' : o >= OEE_TARGET ? `meta ${pc(OEE_TARGET)} atingida` : `meta ${pc(OEE_TARGET)}`, undefined, o != null && o < OEE_TARGET],
    ['Refugo', n0(k.scrap), `${pc(k.scrapPct, 1)} das peças · qualidade ${pc(oee?.totals.quality, 1)}`, LOSS_COLOR.refugo],
  ];
  return (
    <section className="grid grid-cols-2 gap-px overflow-hidden rounded-2xl bg-gray-100 ring-1 ring-gray-100 sm:grid-cols-3 xl:grid-cols-6">
      {items.map(([l, v, s, c, bad]) => (
        <div key={l} className="bg-white px-4 py-3.5">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-gray-500">{c && <span className="h-2 w-2 rounded-full" style={{ background: c }} />}{l}</div>
          <div className={cx('mt-1 text-2xl font-semibold tabular leading-tight sm:text-[28px]', bad ? 'text-red-700' : 'text-gray-900')}>{v}</div>
          <div className="mt-0.5 text-[11px] text-gray-500">{s}</div>
        </div>
      ))}
    </section>
  );
}

const fillOf = (pct: number | null, closed: boolean) => (pct != null && pct >= 1 ? C_DONE : closed && (pct ?? 0) < OEE_TARGET ? C_LATE : C_MADE);

function Legendish({ closed }: { closed: boolean }) {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-gray-500">
      <span className="flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-sm" style={{ background: C_DONE }} />plano feito</span>
      <span className="flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-sm" style={{ background: closed ? C_LATE : C_MADE }} />{closed ? 'ficou abaixo' : 'em andamento'}</span>
    </div>
  );
}

/** one line per priority PN: made / planned as a bar, what is missing on the right */
function PriorityList({ rows, closed, onPick }: { rows: PnLine[]; closed: boolean; onPick: (m: string) => void }) {
  if (!rows.length) return <Empty>Nenhuma peça marcada como crítica no planejamento deste período.</Empty>;
  return (
    <ul className="space-y-1">
      {rows.map((p) => (
        <li key={p.machine + p.pn}>
          <button onClick={() => onPick(p.machine)} title={p.note ?? undefined}
            className="group grid w-full grid-cols-[minmax(0,9rem)_1fr_auto] items-center gap-3 rounded-md px-1.5 py-1.5 text-left text-sm hover:bg-gray-50 sm:grid-cols-[minmax(0,13rem)_1fr_auto]">
            <span className="min-w-0">
              <span className="flex items-center gap-1 truncate font-medium text-gray-900"><Flame size={13} className="shrink-0 text-orange-700" />{p.pn}</span>
              <span className="block truncate text-[11px] text-gray-500">Máq. {p.machine}{p.note ? ` · ${p.note}` : ''}</span>
            </span>
            <Progress planned={p.planned} produced={p.produced} fill={fillOf(p.pct, closed)} />
            <span className="flex items-center gap-1 whitespace-nowrap text-right">
              <span className="tabular"><b className="text-gray-900">{n0(p.produced)}</b><span className="text-gray-500"> / {n0(p.planned)}</span></span>
              <span className={cx('w-20 text-[11px] tabular', p.remaining > 0 ? (closed ? 'text-red-700' : 'text-gray-600') : 'text-emerald-700')}>{p.remaining > 0 ? `faltam ${n0(p.remaining)}` : 'feito'}</span>
              <ChevronRight size={14} className="text-gray-300 group-hover:text-gray-500" />
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function Progress({ planned, produced, fill }: { planned: number; produced: number; fill: string }) {
  const w = planned > 0 ? Math.min(100, (produced / planned) * 100) : produced > 0 ? 100 : 0;
  return (
    <span className="relative h-5 rounded" style={{ background: planned > 0 ? '#eef0f3' : 'transparent' }} title={`${n0(produced)} de ${n0(planned)} peças`}>
      <span className="absolute inset-y-0 left-0 rounded transition-[width] duration-500 ease-out" style={{ width: `${Math.max(produced > 0 ? 2 : 0, w)}%`, background: fill }} />
      {planned > 0 && <span className="absolute inset-y-0 right-1.5 flex items-center text-[11px] font-semibold tabular text-gray-700">{pc(produced / planned)}</span>}
    </span>
  );
}

/** the PCP's priority sequence (1 = most urgent); 1 to 10 in red, like the spreadsheet */
function Seq({ n }: { n: number | null | undefined }) {
  if (!n) return null;
  return (
    <span title={`Sequência de prioridade do PCP: ${n}`} className={cx('ml-1 shrink-0 rounded px-1 text-[10px] font-semibold tabular', n <= 10 ? 'bg-red-50 text-red-700' : 'bg-gray-100 text-gray-600')}>
      #{n}
    </span>
  );
}

function MachinePlan({ rows, closed, onPick }: { rows: MachineRow[]; closed: boolean; onPick: (m: string) => void }) {
  if (!rows.length) return <Empty>Sem plano nem apontamento neste filtro.</Empty>;
  return (
    <ul className="space-y-1">
      {rows.map((m) => (
        <li key={m.machine}>
          <button onClick={() => onPick(m.machine)} className="group grid w-full grid-cols-[6rem_1fr_auto] items-center gap-3 rounded-md px-1.5 py-1 text-left text-sm hover:bg-gray-50 sm:grid-cols-[9.5rem_1fr_auto]">
            <span className="flex items-center gap-1 truncate text-gray-700">{m.priority && <Flame size={13} className="shrink-0 text-orange-700" />}Máq. {m.machine}<Seq n={m.seq} /></span>
            <Progress planned={m.planned} produced={m.produced} fill={fillOf(m.pct, closed)} />
            <span className="flex items-center gap-1 whitespace-nowrap text-right tabular">
              <b className="text-gray-900">{n0(m.produced)}</b><span className="text-gray-500">/ {m.planned ? n0(m.planned) : 'fora do plano'}</span>
              <ChevronRight size={14} className="text-gray-300 group-hover:text-gray-500" />
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function PlanChart({ d }: { d: PanelData }) {
  const daily = d.series.length > 1;
  const data = daily
    ? d.series.map((s) => ({ label: DateTime.fromISO(s.key).toFormat('dd/MM'), planned: s.planned, produced: s.produced, pct: s.pct }))
    : d.byShift.map((s) => ({ label: s.label, planned: s.planned, produced: s.produced, pct: s.pct }));
  if (!data.some((x) => x.planned || x.produced)) return <Empty>Sem plano nem apontamento neste filtro.</Empty>;
  return (
    <div className="h-[260px]">
      <ResponsiveContainer>
        <BarChart data={data} margin={{ top: 8, right: 8, left: -8, bottom: 0 }} barGap={2}>
          <CartesianGrid vertical={false} stroke="#f1f2f4" />
          <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={{ stroke: '#e5e7eb' }} interval="preserveStartEnd" minTickGap={8} />
          <YAxis tickFormatter={(v) => n0(v)} tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} />
          <Tooltip cursor={{ fill: '#f3f4f6' }} content={({ payload, label }) => {
            const p: any = payload?.[0]?.payload; if (!p) return null;
            return (
              <div className="rounded-lg bg-gray-900 px-3 py-2 text-xs text-white shadow-lg"><b>{label}</b>
                <div className="flex justify-between gap-4"><span>Planejado</span><b className="tabular">{n0(p.planned)}</b></div>
                <div className="flex justify-between gap-4"><span>Produzido</span><b className="tabular">{n0(p.produced)}</b></div>
                <div className="text-gray-400">{p.pct == null ? 'sem plano' : `${pc(p.pct)} do plano`}</div>
              </div>
            );
          }} />
          <Legend iconType="square" wrapperStyle={{ fontSize: 12 }} />
          <Bar name="Planejado" dataKey="planned" fill={C_PLAN} radius={[4, 4, 0, 0]} maxBarSize={34} isAnimationActive={false} />
          <Bar name="Produzido" dataKey="produced" fill={C_MADE} radius={[4, 4, 0, 0]} maxBarSize={34} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

const HEAT_COLOR = ['#f3f4f6', '#0f9d8a', '#2a78d6', '#d03b3b'];
const HEAT_HOURS = [...Array.from({ length: 18 }, (_, i) => i + 6), ...Array.from({ length: 6 }, (_, i) => i)];

function HeatGrid({ d, onPick }: { d: PanelData; onPick: (m: string) => void }) {
  if (!d.heat.length) return <Empty>Nenhuma hora apontada neste filtro.</Empty>;
  const many = d.series.length > 1;
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-separate" style={{ borderSpacing: 2 }}>
        <thead><tr><th />{HEAT_HOURS.map((h) => <th key={h} className="text-[10px] font-normal text-gray-400">{h}h</th>)}</tr></thead>
        <tbody>
          {d.heat.map((row) => (
            <tr key={row.machine}>
              <th className="whitespace-nowrap pr-2 text-left text-xs font-normal"><button onClick={() => onPick(row.machine)} className="text-gray-700 hover:underline">Máq. {row.machine}</button></th>
              {HEAT_HOURS.map((h) => {
                const c = row.cells[h];
                return <td key={h} title={c.n ? `${h}h: ${c.n} apontamento(s)` : `${h}h: sem apontamento`} className="h-6 min-w-[22px] rounded text-center text-[10px] font-semibold text-white" style={{ background: HEAT_COLOR[c.worst] }}>{many && c.n > 1 ? c.n : ''}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** side panel of one machine: its PNs (plan × real, priority, note), its OEE and where its time went */
function MachineDrill({ machine, d, oee, closed, shift, pn, onClose }: { machine: string; d: PanelData; oee?: Oee; closed: boolean; shift?: string; pn?: string; onClose: () => void }) {
  const [shown, setShown] = useState(false);
  useEffect(() => { const t = requestAnimationFrame(() => setShown(true)); return () => cancelAnimationFrame(t); }, []);
  const close = () => { setShown(false); setTimeout(onClose, 180); };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  const m = d.byMachine.find((x) => x.machine === machine);
  const o = oee?.byMachine.find((x) => x.key === machine);
  return (
    <div className="fixed inset-0 z-40" role="complementary" aria-label="Detalhes da máquina">
      <div className={cx('absolute inset-0 bg-gray-900/25 transition-opacity duration-200', shown ? 'opacity-100' : 'opacity-0')} onClick={close} />
      <aside className={cx('absolute inset-y-0 right-0 flex w-full max-w-[760px] flex-col bg-gray-50 shadow-2xl transition-transform duration-200 ease-out', shown ? 'translate-x-0' : 'translate-x-full')}>
        <header className="flex items-center gap-2 border-b border-gray-200 bg-white px-4 py-3 sm:px-6">
          <button onClick={close} className="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100" aria-label="Voltar"><ArrowLeft size={18} /></button>
          <h2 className="flex-1 text-lg font-semibold">Máquina {machine}</h2>
          <button onClick={close} className="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100" aria-label="Fechar"><X size={18} /></button>
        </header>
        <div className="flex-1 space-y-4 overflow-y-auto p-4 sm:p-6">
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-2xl bg-gray-100 ring-1 ring-gray-100 sm:grid-cols-4">
            {([['Planejado', n0(m?.planned ?? 0)], ['Produzido', `${n0(m?.produced ?? 0)}${m?.pct != null ? ` · ${pc(m.pct)}` : ''}`],
              [closed ? 'Ficou faltando' : 'Falta', n0(m?.remaining ?? 0)], ['OEE', pc(o?.oee, 1)]] as [string, string][]).map(([l, v]) => (
              <div key={l} className="bg-white px-4 py-3"><div className="text-[11px] font-medium uppercase tracking-wide text-gray-500">{l}</div><div className="text-xl font-semibold tabular">{v}</div></div>
            ))}
          </div>
          <Mini title="Peças desta máquina">
            {m?.pns.length ? (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="text-left text-[11px] uppercase tracking-wide text-gray-500"><th className="py-1">Part number</th><th className="text-right">Plano</th><th className="text-right">Feito</th><th className="text-right">Falta</th><th className="text-right">Refugo</th></tr></thead>
                  <tbody>
                    {m.pns.map((p) => (
                      <tr key={p.pn} className="border-t border-gray-100 align-top">
                        <td className="py-1.5 pr-2">
                          <div className="flex items-center gap-1 font-medium">{p.priority && <Flame size={13} className="text-orange-700" />}{p.pn}<Seq n={p.seq} /></div>
                          <div className="text-[11px] text-gray-500">{[p.op && `OP ${p.op}`, p.note, p.outOfPlan && 'fora do plano'].filter(Boolean).join(' · ')}</div>
                        </td>
                        <td className="text-right tabular">{n0(p.planned)}</td>
                        <td className="text-right tabular font-semibold">{n0(p.produced)}</td>
                        <td className={cx('text-right tabular', p.remaining > 0 && closed ? 'text-red-700' : '')}>{n0(p.remaining)}</td>
                        <td className="text-right tabular">{n0(p.scrap)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <Empty>Sem plano nem apontamento.</Empty>}
          </Mini>
          <Mini title="Para onde foi o tempo">
            {o ? <TimeSplit planned={o.plannedMin} good={o.plannedMin - o.lossMin} losses={o.losses} other={o.otherStopByReason} off={o.offOeeByReason} rhythm={o.rhythmByReason} scrap={oee?.scrapRows?.filter((r) => r.machine === machine)} /> : <Empty>Sem apontamento com ciclo padrão.</Empty>}
          </Mini>
          <Mini title="Hora a hora (o que o líder lançou)">
            <HourLog machine={machine} from={d.from} to={d.to} shift={shift} pn={pn} missing={(oee?.missing ?? []).filter((x) => x.machine === machine)} />
          </Mini>
        </div>
      </aside>
    </div>
  );
}

interface LogStop { source: string; sourceLabel: string; label: string; minutes: number }
interface LogEntry {
  id: string; machine: string; pn: string; shift: string | null; start: string; end: string; leader: string; quantity: number;
  expected: number | null; status: string; stops: LogStop[]; scrapPieces: number | null; reason: string | null; gapKind: string | null;
  breakMin: number | null; stopCodes: Record<string, number> | null; noProgram: boolean; coOf?: string | null; otherStopReason: string | null;
}
const LOG_STATUS: Record<string, [string, string]> = {
  meta: ['#0f9d8a', 'na meta'], justificada: ['#d99a00', 'falta explicada'], divergencia: ['#d03b3b', 'falta sem motivo'],
  sem_padrao: ['#9aa3ad', 'sem ciclo padrão'], sem_programacao: ['#9aa3ad', 'sem programação'], faltou: ['#d03b3b', 'hora não lançada'],
};
const codeLabel = (c: { code: number; name: string }) => `${String(c.code).padStart(2, '0')} ${c.name}`;

/** what each stop of the hour was, by the code the leader typed (OS/OA/setup found by the system come with their source) */
function stopsOf(e: LogEntry): string[] {
  const out: string[] = [];
  const codes = LAUNCH_STOP_CODES.filter((c) => (e.stopCodes?.[c.code] ?? 0) > 0);
  if (codes.length) for (const c of codes) out.push('auto' in c && c.auto === 'ritmo' ? `${codeLabel(c)} (falta vira perda de ritmo)` : `${codeLabel(c)} ${e.stopCodes![c.code]} min${c.oee ? '' : ' (fora do OEE)'}`);
  else if (e.breakMin) out.push(`Refeição / pausa ${Math.round(e.breakMin)} min (fora do OEE)`);
  for (const s of e.stops) {
    if (s.minutes < 0.5) continue;
    if (s.source === 'outro') { if (!codes.length) out.push(`${e.otherStopReason ?? s.label} ${Math.round(s.minutes)} min`); }
    else out.push(`${s.sourceLabel}: ${s.label} ${Math.round(s.minutes)} min`);
  }
  return out;
}

/** every reported hour of the machine in the period, with the hours missing inside each shift */
function HourLog({ machine, from, to, shift, pn, missing }: { machine: string; from: string; to: string; shift?: string; pn?: string; missing: { start: string; shift: string }[] }) {
  const r = useQuery<{ entries: LogEntry[] }>({ queryKey: ['producao', 'conferencia', 'maquina', machine, from, to], queryFn: () => get(`/api/producao/conferencia${qs({ from, to, machine })}`) });
  if (r.error) return <ErrorBox error={r.error} onRetry={() => r.refetch()} />;
  if (!r.data) return <Spinner />;
  const z = tz();
  const list = r.data.entries.filter((e) => (!shift || e.shift === shift) && (!pn || e.pn.toUpperCase() === pn.toUpperCase()))
    .sort((a, b) => +new Date(a.start) - +new Date(b.start) || a.pn.localeCompare(b.pn));
  if (!list.length && !missing.length) return <Empty>Nenhuma hora lançada nesta máquina no período.</Empty>;
  // launched hours and the planned hours nobody launched (they count in the OEE), grouped by shift
  type Row = { kind: 'e'; e: LogEntry; t: number; shift: string | null } | { kind: 'gap'; start: number; t: number; shift: string | null };
  const rows: Row[] = [
    ...list.map((e) => ({ kind: 'e' as const, e, t: +new Date(e.start), shift: e.shift })),
    ...missing.filter((m) => !shift || m.shift === shift).map((m) => ({ kind: 'gap' as const, start: +new Date(m.start), t: +new Date(m.start), shift: m.shift })),
  ].sort((a, b) => a.t - b.t);
  const groups: { title: string; rows: Row[]; made: number; meta: number; gaps: number }[] = [];
  let last: Row | null = null;
  for (const r of rows) {
    if (!last || last.shift !== r.shift || r.t - last.t > 10 * 3600e3) {
      groups.push({ title: `${DateTime.fromMillis(r.t, { zone: z }).toFormat('dd/MM')} · ${r.shift ?? 'fora do turno'}`, rows: [], made: 0, meta: 0, gaps: 0 });
    }
    const g = groups[groups.length - 1];
    g.rows.push(r);
    if (r.kind === 'e') { g.made += r.e.quantity; g.meta += r.e.expected ?? 0; } else g.gaps++;
    last = r;
  }
  const hh = (ms: number) => DateTime.fromMillis(ms, { zone: z }).toFormat('HH:mm');
  return (
    <div className="space-y-3">
      {groups.map((g) => (
        <div key={g.title}>
          <div className="mb-1 flex items-baseline gap-2 text-xs"><span className="font-semibold text-gray-800">{g.title}</span><span className="text-gray-500">{n0(g.made)} peças boas{g.meta ? ` de ${n0(g.meta)} na meta das horas lançadas` : ''}</span>{g.gaps > 0 && <span className="font-medium text-red-700">{g.gaps} {g.gaps === 1 ? 'hora não lançada' : 'horas não lançadas'}</span>}</div>
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead><tr className="text-left text-[11px] uppercase tracking-wide text-gray-500"><th className="py-1 pr-2">Hora</th><th className="pr-2">PN</th><th className="pr-2 text-right">Feito / meta</th><th className="pr-2 text-right">Refugo</th><th className="pr-2">Paradas e motivo</th><th>Líder</th></tr></thead>
              <tbody>
                {g.rows.map((row) => {
                  if (row.kind === 'gap') {
                    return (
                      <tr key={`gap-${row.start}`} className="border-t border-gray-100 bg-red-50/60 text-red-800">
                        <td className="py-1.5 pr-2 tabular">{hh(row.start)}</td>
                        <td colSpan={5} className="pr-2"><span className="inline-flex items-center gap-1.5"><i className="h-2 w-2 rounded-full" style={{ background: LOG_STATUS.faltou[0] }} />Hora planejada não lançada · conta no OEE como 60 min sem produção</span></td>
                      </tr>
                    );
                  }
                  const e = row.e;
                  const st = e.noProgram ? 'sem_programacao' : e.status;
                  const [color, label] = LOG_STATUS[st] ?? ['#9aa3ad', st];
                  const stops = e.noProgram ? ['01 Sem programação (fora do OEE)'] : stopsOf(e);
                  const scrapTxt = e.gapKind === 'refugo' && e.reason ? e.reason.replace(/^Refugo:\s*/, '') : null;
                  return (
                    <tr key={e.id} className="border-t border-gray-100 align-top">
                      <td className="whitespace-nowrap py-1.5 pr-2 tabular">
                        <span className="inline-flex items-center gap-1.5" title={label}><i className="h-2 w-2 rounded-full" style={{ background: color }} />{hh(+new Date(e.start))}</span>
                      </td>
                      <td className="whitespace-nowrap pr-2">{e.noProgram ? '—' : e.pn}{e.coOf && <div className="text-[11px] text-gray-500">co-produto</div>}</td>
                      <td className="whitespace-nowrap pr-2 text-right tabular"><b>{n0(e.quantity)}</b>{e.expected != null && !e.noProgram ? <span className="text-gray-500"> / {n0(e.expected)}</span> : null}</td>
                      <td className="pr-2 text-right tabular" title={scrapTxt ?? undefined}>{e.scrapPieces ? n0(e.scrapPieces) : '—'}</td>
                      <td className="pr-2 text-gray-700">
                        {stops.length ? stops.map((t) => <div key={t}>{t}</div>) : <span className="text-gray-400">—</span>}
                        {scrapTxt && <div className="text-[11px] text-gray-500">Refugo: {scrapTxt}</div>}
                        {e.reason && e.gapKind !== 'refugo' && <div className="text-[11px] text-gray-500">Motivo: {e.reason}</div>}
                        {st === 'divergencia' && !e.reason && <div className="text-[11px] font-medium text-red-700">falta sem motivo</div>}
                      </td>
                      <td className="whitespace-nowrap text-gray-600">{e.leader}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ))}
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-gray-500">
        {(['meta', 'justificada', 'divergencia', 'sem_programacao', 'faltou'] as const).map((k) => <span key={k} className="flex items-center gap-1"><i className="h-2 w-2 rounded-full" style={{ background: LOG_STATUS[k][0] }} />{LOG_STATUS[k][1]}</span>)}
      </div>
    </div>
  );
}

/** the leaders' complements of OS/OA time, per order: who closed early and how much the leader added */
function Complements({ rows, onPick }: { rows: NonNullable<Oee['complements']>; onPick: (m: string) => void }) {
  const z = tz();
  const total = rows.reduce((a, r) => a + r.min, 0);
  return (
    <div>
      <div className="mb-2 text-sm text-gray-600"><b className="tabular text-gray-900">{rows.length}</b> {rows.length === 1 ? 'hora' : 'horas'} · <b className="tabular text-gray-900">{n0(total)} min</b> acrescentados</div>
      <div className="overflow-x-auto">
        <table className="w-full text-[13px]">
          <thead><tr className="text-left text-[11px] uppercase tracking-wide text-gray-500"><th className="py-1 pr-2">Quando</th><th className="pr-2">Máquina</th><th className="pr-2">Ordem</th><th className="pr-2 text-right">+ líder</th><th>Líder</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.machine}|${r.start}|${r.ref}`} className="border-t border-gray-100">
                <td className="whitespace-nowrap py-1.5 pr-2 tabular">{DateTime.fromISO(r.start, { zone: z }).toFormat('dd/MM HH:mm')}</td>
                <td className="pr-2"><button onClick={() => onPick(r.machine)} className="hover:underline">Máq. {r.machine}</button></td>
                <td className="pr-2">{/^O[SA]/i.test(r.ref) ? r.ref : `${r.source === 'ajuste' ? 'OA' : 'OS'} ${r.ref}`}</td>
                <td className="pr-2 text-right tabular font-semibold">+{r.min} min</td>
                <td className="text-gray-600">{r.leader}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
