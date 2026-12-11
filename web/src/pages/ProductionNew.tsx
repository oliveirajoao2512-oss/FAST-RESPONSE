import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Ban, CheckCircle2, ChevronDown, ChevronRight, Clock, Plus, Users, Wrench, X } from 'lucide-react';
import { DateTime } from 'luxon';
import { useMemo, useState, type ReactNode } from 'react';
import { Button, cx, Empty, ErrorBox, Input, Modal, Segmented, Spinner } from '../components/ui';
import { errorMessage, get, post, qs } from '../lib/api';
import { useStaff } from './ProductionStaff';
import { tz } from '../lib/format';
import { cargaMatch, nearestPns, placeComplement } from '@shared/production';

/**
 * Novo apontamento (João, 03/12/2026; official the same afternoon). Reads the real plan, setups and OS/OA of the shift;
 * each hour × machine is saved by POST /api/producao/lancamento into production_entries (Conferência, OEE and panels
 * read it). Screens: "Plano do turno" (mirror of the PCP plan) and "Lançar" (hour → machine → good, scrap per letter,
 * stops). The hour closes when good + scrap + pieces lost in stops reach the meta; refeição comes out of the meta.
 */

// ---------------------------------------------------------------- data from the server
interface PlanLine { machine: string; pn: string; qty: number | null; operators: number | null; critical: boolean; seq: number | null; note: string | null; startTime: string | null; dueAt: string | null; cycleSeconds: number | null; cavities: number | null }
interface FullLine { machine: string; pn: string; shifts: number[]; startTime: string | null; dueAt: string | null; cycleSeconds: number | null; cavities: number; op: string | null; qty: (number | null)[]; operators: (number | null)[]; critical: boolean; seq: number | null; note: string | null }
interface HourRow { machine: string; pn: string; source: string; cycleSeconds: number | null; cavities: number | null; perHour: number | null; critical: boolean; seq: number | null }
interface Stop { machine: string; source: 'manutencao' | 'ajuste' | 'setup'; ref: string; label: string; start: number; end: number; optional?: boolean }
interface ShiftData {
  date: string; shift: { index: number; name: string }; start: string; end: string; now: string; current: { date: string; index: number } | null;
  plan: { date: string; uploadedAt: string; by: string; sameDay: boolean } | null;
  machines: { code: string; key: string }[]; assemblies: { code: string; key: string }[];
  planLines: PlanLine[]; fullPlan: FullLine[]; hours: { start: string; rows: HourRow[] }[]; stops: Stop[];
  standards: { machine: string; pn: string; cycleSeconds: number; cavities: number }[];
  entries: { id: string; machine: string; key: string; pn: string; start: string; good: number; scrap: Record<string, number>; stops: Record<string, number>; extra?: Record<string, number>; included?: string[]; ignored: string[]; noProgram: boolean; origin: string }[];
  told: { key: string; pn: string; cycle: number | null; cavities: number }[];
}

// ---------------------------------------------------------------- João's lists (03/12/2026)
const STOP_CODES = [
  { code: 2, name: 'Refeição', oee: false, hint: 'sai da meta' },
  { code: 3, name: 'Falta de energia', oee: false },
  { code: 4, name: 'Falta de embalagem', oee: true },
  { code: 5, name: 'Falta de componente', oee: true },
  { code: 6, name: 'Ajuste início de produção', oee: true },
  { code: 7, name: 'Try out', oee: false },
  { code: 8, name: 'Falta de mão de obra', oee: true },
  { code: 9, name: 'Falta de matéria-prima', oee: true },
  { code: 10, name: 'Máquina não atinge o ciclo', oee: true, auto: 'ritmo', hint: 'o que faltar vira perda de ritmo' },
  { code: 11, name: 'Itens PA (reposição)', oee: false, auto: 'fora', hint: 'o que faltar sai do OEE' },
  { code: 12, name: 'Aguardando processo', oee: true },
  { code: 13, name: 'Aguardando manutenção', oee: true },
] as const;
const DEFECTS_SOPRO: [string, string][] = [['A', 'Contaminação'], ['B', 'Excesso de material interno'], ['C', 'Dimensões fora do especificado'], ['D', 'Deformação de peças / travas / orelhas'], ['E', 'Corte de faca pelo operador'], ['F', 'Danificadas pelo trim die'], ['G', 'Contração excessiva'], ['H', 'Parison grudando na peça'], ['I', 'Riscos externos excessivos'], ['J', 'Apresentando colapso'], ['K', 'Excesso de rebarbas / bocal'], ['L', 'Schimidt gap / Konegen gap / oil canning'], ['M', 'Peso fora do especificado'], ['N', 'Defeitos na área de transição'], ['O', 'Problemas com o molde'], ['P', 'Datadores ilegíveis'], ['Q', 'Falha no sopro / murcha'], ['R', 'Abrindo na linha de fechamento'], ['S', 'Rachadura externa no bocal menor']];
const DEFECTS_MONTAGEM: [string, string][] = [['A', 'Contaminação / furo'], ['B', 'Marcas de dispositivo / acabamento'], ['C', 'Corte irregular'], ['D', 'Danificado no dispositivo'], ['E', 'Falha de solda'], ['F', 'Estanqueidade'], ['G', 'Corte de faca'], ['H', 'Furos / estampo fora'], ['I', 'Rebarbas dos estampos'], ['J', 'Abrindo linha após corte'], ['K', 'Componente'], ['L', 'Teste de qualidade'], ['M', 'Ajuste de processo / manutenção']];

// ---------------------------------------------------------------- test entries (browser only)
interface PnEntry { pn: string; good: string; scrap: Record<string, number> }
interface Entry { pns: PnEntry[]; stops: Record<number, number>; ignored: string[]; noProgram: boolean; at: string; extra?: Record<string, number>; included?: string[] }
interface Local { entries: Record<string, Entry>; told: Record<string, { pn: string; cycle: number; cav: number }>; crew: number | null }
interface Actions {
  launch: (code: string, start: string, e: Entry, lines: Line[]) => Promise<void>;
  tell: (code: string, t: { pn: string; cycle: number; cav: number }) => void;
  crew: (n: number) => Promise<void>;
}

/** what was launched in the shift, as the screens use it (one Entry per hour × machine) */
function fromServer(d: ShiftData, extraTold: Local['told'], crew: number | null): Local {
  const entries: Record<string, Entry> = {};
  for (const x of d.entries) {
    const h = d.hours.findIndex((hh) => +new Date(hh.start) === +new Date(x.start));
    if (h < 0) continue;
    const k = ekey(h, x.machine);
    const cur = entries[k] ?? { pns: [], stops: Object.fromEntries(Object.entries(x.stops).map(([c, v]) => [Number(c), v])), extra: x.extra ?? {}, included: x.included ?? [], ignored: x.ignored, noProgram: x.noProgram, at: x.start };
    if (!x.noProgram) cur.pns.push({ pn: x.pn, good: String(x.good), scrap: x.scrap });
    entries[k] = cur;
  }
  const told: Local['told'] = {};
  for (const t of d.told) {
    if (d.planLines.some((l) => mk(l.machine) === t.key)) continue;
    const std = d.standards.find((s) => s.pn === t.pn && mk(s.machine) === t.key) ?? d.standards.find((s) => s.pn === t.pn);
    const cycle = t.cycle ?? std?.cycleSeconds;
    if (cycle) told[t.key] = { pn: t.pn, cycle, cav: t.cycle ? t.cavities : std?.cavities ?? 1 };
  }
  return { entries, told: { ...told, ...extraTold }, crew };
}

const mk = (s: string) => s.toUpperCase().replace(/\s+/g, '');
const nf = (n: number) => Math.floor(n + 1e-9).toLocaleString('pt-BR');
const hhmm = (iso: string) => DateTime.fromISO(iso).setZone(tz()).toFormat('HH:mm');
const hourLabel = (iso: string) => { const d = DateTime.fromISO(iso).setZone(tz()); return `${d.toFormat('HH:mm')}–${d.plus({ hours: 1 }).toFormat('HH:mm')}`; };
const ekey = (h: number, machine: string) => `${h}|${mk(machine)}`;

interface Line { pn: string; perHour: number | null; critical: boolean; seq: number | null; told?: boolean; cycle?: number; cav?: number }

/** minutes of [a, b) covered by the union of the intervals */
function coveredMin(list: { start: number; end: number }[], a: number, b: number) {
  const cut = list.map((s) => [Math.max(a, s.start), Math.min(b, s.end)] as const).filter(([x, y]) => y > x).sort((p, q) => p[0] - q[0]);
  let total = 0, cs = -1, ce = -1;
  for (const [x, y] of cut) {
    if (x > ce) { if (ce > cs) total += ce - cs; cs = x; ce = y; } else ce = Math.max(ce, y);
  }
  if (ce > cs) total += ce - cs;
  return Math.round(total / 60000);
}

/** the hour's balance for each PN: meta (without the meal) = good + scrap + pieces lost in stops + what is missing */
function balance(lines: Line[], e: Pick<Entry, 'pns' | 'stops'>, autoMin: number) {
  const meal = Number(e.stops[2]) || 0;
  const coded = Object.entries(e.stops).filter(([c]) => c !== '2' && c !== '10' && c !== '11').reduce((a, [, v]) => a + (Number(v) || 0), 0);
  // code 10: the machine ran slower than the cycle; code 11: PA item (worn tooling). Whatever is missing is explained,
  // no minutes asked: 10 as rhythm loss (in the OEE), 11 as time out of the OEE
  const slowMark = e.stops[10] != null || e.stops[11] != null;
  const stopMin = Math.min(60 - meal, autoMin + coded);
  return lines.map((l, i) => {
    const p = e.pns[i] ?? { good: '', scrap: {} };
    const rate = (l.perHour ?? 0) / 60;
    const meta = Math.floor(rate * (60 - meal) + 1e-9);
    const good = Number(p.good) || 0;
    const scrap = Object.values(p.scrap).reduce((a, v) => a + (Number(v) || 0), 0);
    // pieces are whole, minutes are not (João, 11/12/2026: 59,8 min of stops left "falta 1 pç"): less than one piece
    // short of the stops' time is not a missing piece
    const lostExact = rate * Math.max(0, stopMin);
    const lost = Math.min(meta, Math.round(lostExact));
    const gap = Math.max(0, Math.floor(meta - good - scrap - lostExact + 1e-9));
    const slow = slowMark ? gap : 0;
    const missing = gap - slow;
    const state = !l.perHour ? 'sem_ciclo' : p.good === '' ? 'vazio' : good >= meta ? 'ok' : missing === 0 ? 'justificado' : 'falta';
    return { pn: l.pn, meta, good, scrap, lost, slow, missing, state, stopMin, meal, rate, overflow: autoMin + coded + meal > 60, pa: e.stops[11] != null };
  });
}
/** minutes a PA hour leaves out of the OEE: the slowest PN's missing pieces at its rate (rounded up) */
const paMinutes = (bal: ReturnType<typeof balance>) => Math.min(60, Math.max(0, ...bal.map((x) => (x.rate > 0 ? Math.ceil(x.slow / x.rate) : 0))));

// ---------------------------------------------------------------- page
export type NewTab = 'plano' | 'lancar';

/** standalone page (kept for the old link) */
export default function ProductionNewPage() {
  const [tab, setTab] = useState<NewTab>('plano');
  return <NewProduction tab={tab} onTab={setTab} />;
}

/** the new plan + entry screens; `embedded` = inside the Produção page, which draws the tabs itself */
export function NewProduction({ tab, onTab: setTab, embedded, readOnly }: { tab: NewTab; onTab: (t: NewTab) => void; embedded?: boolean; readOnly?: boolean }) {
  const [sel, setSel] = useState<{ date?: string; shift?: number }>({});
  const q = useQuery<ShiftData>({ queryKey: ['producao', 'teste', sel.date ?? '', sel.shift ?? 0], queryFn: () => get(`/api/producao/teste/turno${qs({ date: sel.date, shift: sel.shift })}`), refetchInterval: 300_000 });
  const d = q.data;
  const staff = useStaff(d?.date, !!d);
  const [extraTold, setExtraTold] = useState<Local['told']>({});
  const crew = d ? staff.data?.shifts[d.shift.index - 1]?.headcount ?? null : null;
  const local = useMemo(() => (d ? fromServer(d, extraTold, crew) : { entries: {}, told: {}, crew: null }), [d, extraTold, crew]);
  const act: Actions = {
    launch: async (code, start, e, lines) => {
      await post('/api/producao/lancamento', {
        machine: code, start, noProgram: e.noProgram, ignored: e.ignored, extra: e.extra ?? {}, included: e.included ?? [],
        stops: Object.fromEntries(Object.entries(e.stops).filter(([c, v]) => c === '10' || c === '11' || Number(v) > 0).map(([c, v]) => [c, c === '10' ? 1 : c === '11' ? Math.max(1, Number(v) || 0) : v])),
        items: lines.map((l, i) => ({ pn: l.pn, good: Number(e.pns[i]?.good) || 0, scrap: e.pns[i]?.scrap ?? {}, cycleSeconds: l.told ? l.cycle : undefined, cavities: l.told ? l.cav : undefined })),
      });
      await q.refetch();
    },
    tell: (code, t) => setExtraTold((x) => ({ ...x, [mk(code)]: t })),
    crew: async (n) => { await post('/api/producao/mao-de-obra', { date: d!.date, shift: d!.shift.index, operators: n }); await staff.refetch(); },
  };

  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;
  if (!d) return null;

  return (
    <div className={cx('space-y-4', !embedded && 'mx-auto max-w-6xl')}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          {!embedded && <h1 className="text-2xl font-bold text-gray-900">Apontamento de produção</h1>}
          <p className={cx('text-gray-500', embedded ? 'text-base font-medium text-gray-700' : 'text-sm')}>
            {DateTime.fromISO(d.date).toFormat('dd/MM')} · {d.shift.name} · {hhmm(d.start)}–{hhmm(d.end)}
            {d.plan ? <> · plano do PCP enviado por {d.plan.by}{!d.plan.sameDay && <b className="text-amber-700"> (de {DateTime.fromISO(d.plan.date).toFormat('dd/MM')})</b>}</> : <b className="text-red-700"> · sem plano do PCP</b>}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input type="date" className="!w-40" value={d.date} onChange={(e) => setSel({ ...sel, date: e.target.value || undefined })} aria-label="Data do turno" />
          <Segmented value={String(d.shift.index)} onChange={(v) => setSel({ ...sel, shift: Number(v) })} options={[1, 2, 3].map((n) => ({ value: String(n), label: `${n}º turno` }))} />
        </div>
      </div>

      {!embedded && <div className="flex items-center justify-between gap-3 border-b border-gray-200">
        <div className="flex gap-1" role="tablist">
          {([['plano', 'Plano do turno'], ['lancar', 'Lançar produção']] as const).map(([v, t]) => (
            <button key={v} role="tab" aria-selected={tab === v} onClick={() => setTab(v)}
              className={cx('-mb-px border-b-2 px-4 py-2.5 text-sm font-semibold', tab === v ? 'border-brand-600 text-brand-700' : 'border-transparent text-gray-500 hover:text-gray-800')}>{t}</button>
          ))}
        </div>
      </div>}

      {tab === 'plano'
        ? <PlanView d={d} local={local} act={act} onLaunch={readOnly ? undefined : () => setTab('lancar')} />
        : <LaunchView d={d} local={local} act={act} />}
    </div>
  );
}

// ---------------------------------------------------------------- Plano do turno
function PlanView({ d, local, act, onLaunch }: { d: ShiftData; local: Local; act: Actions; onLaunch?: () => void }) {
  const [crew, setCrew] = useState('');
  const groups = useMemo(() => {
    const by = new Map<string, PlanLine[]>();
    for (const l of d.planLines) by.set(l.machine, [...(by.get(l.machine) ?? []), l]);
    const rank = (ls: PlanLine[]) => (ls.some((l) => l.critical) ? 0 : 1000) + Math.min(...ls.map((l) => l.seq ?? 500));
    return [...by.entries()].sort((a, b) => rank(a[1]) - rank(b[1]));
  }, [d.planLines]);
  const planned = new Set(groups.map(([m]) => mk(m)));
  const off = d.machines.filter((m) => !planned.has(m.key));
  const need = groups.reduce((a, [, ls]) => a + Math.max(0, ...ls.map((l) => l.operators ?? 0)), 0);
  const made = (machine: string, pn: string) => Object.entries(local.entries).filter(([key]) => key.endsWith(`|${mk(machine)}`))
    .reduce((a, [, e]) => a + (Number(e.pns.find((p) => p.pn === pn)?.good) || 0), 0);
  const crit = groups.filter(([, ls]) => ls.some((l) => l.critical)).length;

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-[1fr_1fr_1.4fr_auto]">
        <Stat label="Máquinas no plano" value={groups.length} />
        <Stat label="Críticas" value={crit} tone={crit ? 'red' : undefined} />
        <div className="rounded-xl border border-gray-200 bg-white px-4 py-3">
          <div className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-gray-500"><Users className="h-3.5 w-3.5" />Operadores</div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
            <span>pede <b className="text-lg tabular-nums">{nf(need)}</b></span>
            <span className="text-gray-300">|</span>
            {!onLaunch ? (
              <span>tem <b className="text-lg tabular-nums">{local.crew ?? '—'}</b>{local.crew != null && local.crew < need && <b className="ml-1 text-red-700">faltam {nf(need - local.crew)}</b>}</span>
            ) : local.crew != null && !crew ? (
              <button className="text-left" onClick={() => setCrew(String(local.crew))}>tem <b className="text-lg tabular-nums">{local.crew}</b>{local.crew < need ? <b className="ml-1 text-red-700">faltam {nf(need - local.crew)}</b> : <span className="ml-1 text-emerald-700">ok</span>}</button>
            ) : (
              <span className="flex items-center gap-1.5">tem <Input className="w-20" type="number" inputMode="numeric" min={0} value={crew} onChange={(e) => setCrew(e.target.value)} placeholder="?" aria-label="Operadores no turno" />
                <Button size="sm" kind="primary" disabled={crew === ''} onClick={async () => { await act.crew(Math.max(0, Number(crew))); setCrew(''); }}>Ok</Button></span>
            )}
          </div>
        </div>
        {onLaunch && <Button kind="primary" className="h-full min-h-[56px] px-6 text-base" onClick={onLaunch}>Lançar produção <ChevronRight className="h-5 w-5" /></Button>}
      </div>

      {d.fullPlan.length === 0 ? <Empty>O PCP ainda não enviou o plano deste dia.</Empty> : <PcpMirror d={d} made={made} />}
      {off.length > 0 && (
        <details className="rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-sm">
          <summary className="cursor-pointer font-semibold text-gray-700">Fora do plano neste turno ({off.length})</summary>
          <div className="mt-2 flex flex-wrap gap-1.5">{off.map((m) => <span key={m.key} className="rounded-md border border-gray-200 bg-white px-2 py-0.5 text-gray-500">{m.code}{local.told[m.key] && <span className="ml-1 font-mono text-xs text-gray-700">· {local.told[m.key].pn}</span>}</span>)}</div>
          <p className="mt-2 text-xs text-gray-500">Se alguma estiver rodando, lance por “Lançar produção”: o PN informado fica valendo até um setup.</p>
        </details>
      )}
    </div>
  );
}

const n1 = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
const PRIO = (l: FullLine) => (l.critical ? (/super/i.test(l.note ?? '') ? 'Super crítico' : 'Crítico') : 'Normal');

/** the PCP's "Planejamento diário" as the PCP sees it, same columns, read only; the leader's shift is highlighted */
function PcpMirror({ d, made }: { d: ShiftData; made: (machine: string, pn: string) => number }) {
  const t = d.shift.index - 1;
  const hl = (k: number) => (k === t ? 'bg-brand-50 font-semibold text-gray-900' : 'text-gray-600');
  return (
    <div className="overflow-x-auto rounded-2xl bg-white ring-1 ring-gray-200">
      <table className="w-full min-w-[1240px] text-sm">
        <thead className="sticky top-0 z-10 bg-gray-50 text-left text-[11px] uppercase tracking-wide text-gray-500">
          <tr>
            <th className="px-2 py-2">Máquina</th><th className="px-2">Part number</th><th className="px-2 text-center">Turnos</th>
            <th className="px-2 text-right">Ciclo · cav</th><th className="px-2 text-center">Quantidade T1 · T2 · T3</th><th className="px-2 text-center">MOD T1 · T2 · T3</th>
            <th className="px-2">Carregar até</th><th className="px-2">OP</th><th className="px-2 text-center">Seq.</th><th className="px-2">Prioridade</th><th className="px-2">Observação</th>
            <th className="px-2 text-right">Feito no {d.shift.index}º turno</th>
          </tr>
        </thead>
        <tbody>
          {d.fullPlan.map((r, i) => {
            const newMachine = i === 0 || mk(d.fullPlan[i - 1].machine) !== mk(r.machine);
            const stopped = !r.shifts.length;
            const ph = r.cycleSeconds ? (3600 / r.cycleSeconds) * (r.cavities || 1) : null;
            const prio = PRIO(r);
            const mine = r.shifts.includes(d.shift.index);
            return (
              <tr key={i} className={cx('align-top', newMachine && 'border-t border-gray-200', stopped ? 'text-gray-400' : prio === 'Super crítico' ? 'bg-red-50/60' : prio === 'Crítico' ? 'bg-orange-50/50' : '')}>
                <td className="px-2 py-2 font-bold text-gray-900">{newMachine ? r.machine : ''}</td>
                <td className="px-2 py-2 font-mono text-[13px]">{r.pn}</td>
                <td className="px-2 py-2">
                  <div className="flex justify-center gap-1">{[1, 2, 3].map((k) => <span key={k} className={cx('w-8 rounded-md py-0.5 text-center text-[11px] font-bold ring-1', r.shifts.includes(k) ? 'bg-brand-600 text-white ring-brand-600' : 'bg-white text-gray-300 ring-gray-200', k === d.shift.index && 'outline outline-2 outline-offset-1 outline-brand-300')}>T{k}</span>)}</div>
                  {stopped ? <div className="mt-0.5 text-center text-[10px]">parada</div> : r.startTime && <div className="mt-0.5 text-center text-[11px] font-semibold text-violet-800">começa às {r.startTime}</div>}
                </td>
                <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums">{r.cycleSeconds ? `${n1(r.cycleSeconds)} s · ${r.cavities}` : '—'}<div className="text-[10px] text-gray-500">{ph ? `${n1(ph)} pç/h` : 'sem ciclo'}</div></td>
                <td className="px-2 py-2"><div className="flex justify-center gap-1 tabular-nums">{[0, 1, 2].map((k) => <span key={k} className={cx('w-[4.2rem] rounded px-1 text-right', hl(k))}>{r.shifts.includes(k + 1) && r.qty[k] != null ? nf(r.qty[k]!) : '—'}</span>)}</div></td>
                <td className="px-2 py-2"><div className="flex justify-center gap-1 tabular-nums">{[0, 1, 2].map((k) => <span key={k} className={cx('w-9 rounded px-1 text-center', hl(k))}>{r.shifts.includes(k + 1) && r.operators[k] != null ? n1(r.operators[k]!) : '—'}</span>)}</div></td>
                <td className="whitespace-nowrap px-2 py-2">{r.dueAt ? DateTime.fromISO(r.dueAt).setZone(tz()).toFormat('dd/MM HH:mm') : '—'}</td>
                <td className="px-2 py-2">{r.op ?? '—'}</td>
                <td className={cx('px-2 py-2 text-center tabular-nums', r.seq != null && r.seq <= 10 && 'font-bold text-red-700')}>{r.seq ?? '—'}</td>
                <td className="px-2 py-2"><span className={cx('rounded px-1.5 py-0.5 text-xs font-semibold', prio === 'Super crítico' ? 'bg-red-600 text-white' : prio === 'Crítico' ? 'bg-orange-100 text-orange-800' : 'text-gray-500')}>{prio}</span></td>
                <td className="max-w-[16rem] px-2 py-2 text-xs">{r.note ?? ''}</td>
                <td className="px-2 py-2 text-right">{mine && r.qty[t] ? <ProgressMini done={made(r.machine, r.pn)} total={r.qty[t]!} /> : ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const times = (ls: PlanLine[]) => {
  const st = ls.find((l) => l.startTime)?.startTime;
  const due = ls.map((l) => l.dueAt).filter(Boolean).sort()[0];
  return [st && `começa ${st}`, due && `carregar até ${DateTime.fromISO(due).setZone(tz()).toFormat('HH:mm')}`].filter(Boolean).join(' · ');
};

function Stat({ label, value, tone }: { label: string; value: ReactNode; tone?: 'red' }) {
  return (
    <div className="rounded-xl border border-gray-200 bg-white px-4 py-3">
      <div className="text-xs font-medium uppercase tracking-wide text-gray-500">{label}</div>
      <div className={cx('mt-1 text-2xl font-bold tabular-nums', tone === 'red' ? 'text-red-700' : 'text-gray-900')}>{value}</div>
    </div>
  );
}
function Prio({ critical, seq }: { critical: boolean; seq: number | null }) {
  return <>
    {critical && <span className="rounded bg-red-600 px-1.5 py-px text-[10px] font-bold text-white">CRÍTICO</span>}
    {seq != null && <span className={cx('rounded px-1.5 py-px text-[10px] font-bold', seq <= 10 ? 'bg-red-100 text-red-800' : 'bg-gray-100 text-gray-600')}>#{seq}</span>}
  </>;
}
function ProgressMini({ done, total }: { done: number; total: number }) {
  const pct = Math.min(1, done / total);
  return (
    <span className="flex items-center gap-1.5 text-xs text-gray-500">
      <span className="h-1.5 w-16 overflow-hidden rounded-full bg-gray-100"><span className={cx('block h-full', pct >= 1 ? 'bg-emerald-500' : 'bg-brand-600')} style={{ width: `${pct * 100}%` }} /></span>
      <span className="tabular-nums">{nf(done)}/{nf(total)}</span>
    </span>
  );
}

// ---------------------------------------------------------------- Lançar
function LaunchView({ d, local, act }: { d: ShiftData; local: Local; act: Actions }) {
  const nowMs = +new Date(d.now);
  const currentIdx = d.hours.findIndex((h) => +new Date(h.start) <= nowMs && nowMs < +new Date(h.start) + 3600_000);
  const [hour, setHour] = useState(() => (currentIdx > 0 ? currentIdx - 1 : 0));
  const [open, setOpen] = useState<string | null>(null);
  const h = d.hours[hour];

  /** what each machine runs in this hour: the plan/setup rows, or the PN the leader told */
  const linesOf = (code: string): Line[] => {
    const rows = h?.rows.filter((r) => mk(r.machine) === mk(code)) ?? [];
    if (rows.length) return rows.map((r) => ({ pn: r.pn, perHour: r.perHour, critical: r.critical, seq: r.seq }));
    const t = local.told[mk(code)];
    return t ? [{ pn: t.pn, perHour: Math.floor((3600 / t.cycle) * t.cav * 10 + 1e-9) / 10, critical: false, seq: null, told: true, cycle: t.cycle, cav: t.cav }] : [];
  };
  // machines and assembly lines of the plan (João, 04/12: what is planned must be launched)
  const inPlan = [...d.machines, ...d.assemblies].filter((m) => h?.rows.some((r) => mk(r.machine) === m.key));
  const others = [...d.machines, ...d.assemblies].filter((m) => !inPlan.includes(m));
  const done = (code: string) => local.entries[ekey(hour, code)];
  const nDone = (i: number) => Object.keys(local.entries).filter((x) => x.startsWith(`${i}|`)).length;
  const nPlan = (i: number) => new Set(d.hours[i].rows.map((r) => mk(r.machine))).size;

  return (
    <div className="space-y-4">
      <section>
        <h2 className="mb-2 text-sm font-semibold text-gray-700">1. Escolha o horário</h2>
        <div className="flex gap-2 overflow-x-auto pb-1">
          {d.hours.map((x, i) => {
            const future = +new Date(x.start) > nowMs;
            const n = nDone(i), p = nPlan(i);
            return (
              <button key={x.start} onClick={() => setHour(i)} aria-pressed={hour === i}
                className={cx('min-w-[104px] shrink-0 rounded-xl border px-3 py-2 text-left', hour === i ? 'border-brand-600 bg-brand-50 ring-2 ring-brand-200' : 'border-gray-200 bg-white hover:border-gray-300', future && hour !== i && 'opacity-50')}>
                <div className="text-sm font-bold tabular-nums text-gray-900">{hourLabel(x.start)}</div>
                <div className={cx('text-xs', n && n >= p ? 'font-semibold text-emerald-700' : 'text-gray-500')}>{i === currentIdx ? 'agora · ' : ''}{n}/{p} lançadas</div>
              </button>
            );
          })}
        </div>
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold text-gray-700">2. Toque na máquina · {h ? hourLabel(h.start) : ''}</h2>
        {inPlan.length === 0 ? <Empty>Nenhuma máquina no plano nesta hora.</Empty> : (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
            {inPlan.map((m) => <MachineCard key={m.key} code={m.code} lines={linesOf(m.code)} entry={done(m.code)} stopMin={coveredMin(d.stops.filter((s) => s.machine === m.key && !s.optional), +new Date(h.start), +new Date(h.start) + 3600_000)} onClick={() => setOpen(m.code)} />)}
          </div>
        )}
      </section>

      {others.length > 0 && (
        <details className="rounded-xl border border-gray-200 bg-gray-50 px-4 py-3">
          <summary className="cursor-pointer text-sm font-semibold text-gray-700">Máquinas fora do plano e montagens ({others.length})</summary>
          <div className="mt-3 flex flex-wrap gap-2">
            {others.map((m) => (
              <button key={m.key} onClick={() => setOpen(m.code)} className={cx('rounded-lg border px-3 py-2 text-sm', done(m.code) ? 'border-emerald-300 bg-emerald-50 text-emerald-800' : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300')}>
                <b>{m.code}</b>{local.told[m.key] && <span className="ml-1 font-mono text-xs">· {local.told[m.key].pn}</span>}{done(m.code) && ' ✓'}
              </button>
            ))}
          </div>
        </details>
      )}

      {open && h && (
        <EntrySheet key={`${hour}|${open}`} d={d} hourIdx={hour} code={open} lines={linesOf(open)} local={local} act={act}
          isAssembly={d.assemblies.some((a) => a.code === open)} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}

function MachineCard({ code, lines, entry, stopMin, onClick }: { code: string; lines: Line[]; entry?: Entry; stopMin: number; onClick: () => void }) {
  const crit = lines.some((l) => l.critical);
  const seq = Math.min(...lines.map((l) => l.seq ?? 999));
  const status = entry ? (entry.noProgram ? 'sem' : entry.pns.every((p, i) => Number(p.good) >= Math.floor((lines[i]?.perHour ?? 0) + 1e-9)) ? 'ok' : 'just') : 'pend';
  return (
    <button onClick={onClick} className={cx('flex flex-col gap-1.5 rounded-xl border bg-white p-3 text-left transition hover:shadow-sm',
      status === 'ok' ? 'border-emerald-300 bg-emerald-50' : status === 'just' ? 'border-amber-300 bg-amber-50' : status === 'sem' ? 'border-gray-300 bg-gray-100' : 'border-gray-200',
      crit && 'border-l-4 border-l-red-600')}>
      <div className="flex items-start justify-between gap-2">
        <span className="text-2xl font-bold leading-none text-gray-900">{code}</span>
        {status === 'pend' ? <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-semibold text-gray-600">lançar</span>
          : status === 'ok' ? <CheckCircle2 className="h-5 w-5 text-emerald-600" />
          : status === 'just' ? <span className="rounded-full bg-amber-200 px-2 py-0.5 text-[11px] font-semibold text-amber-900">justificada</span>
          : <span className="rounded-full bg-gray-300 px-2 py-0.5 text-[11px] font-semibold text-gray-700">sem prog.</span>}
      </div>
      <div className="flex flex-wrap gap-1"><Prio critical={crit} seq={seq < 999 ? seq : null} /></div>
      {lines.map((l) => <div key={l.pn} className="truncate font-mono text-xs text-gray-700">{l.pn}</div>)}
      <div className="text-xs text-gray-500">meta <b className="text-gray-800">{lines[0]?.perHour ? nf(Math.floor(lines[0].perHour + 1e-9)) : '—'}</b> pç/h{lines.length > 1 ? ' cada' : ''}</div>
      {stopMin > 0 && <div className="flex items-center gap-1 text-xs font-medium text-amber-800"><Wrench className="h-3.5 w-3.5" />{stopMin} min parada (OS/OA/setup)</div>}
    </button>
  );
}

// ---------------------------------------------------------------- the entry sheet
function EntrySheet({ d, hourIdx, code, lines: given, local, act, isAssembly, onClose }: {
  d: ShiftData; hourIdx: number; code: string; lines: Line[]; local: Local; act: Actions; isAssembly: boolean; onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const h = d.hours[hourIdx];
  const a = +new Date(h.start), b = a + 3600_000;
  const key = ekey(hourIdx, code);
  const saved = local.entries[key];
  const [lines, setLines] = useState<Line[]>(given);
  const [e, setE] = useState<Entry>(() => saved && (saved.noProgram || saved.pns.length) ? { ...structuredClone(saved), pns: given.map((l) => saved.pns.find((p) => p.pn === l.pn) ?? { pn: l.pn, good: '', scrap: {} }) } : { pns: given.map((l) => ({ pn: l.pn, good: '', scrap: {} })), stops: {}, extra: {}, ignored: [], noProgram: false, at: '' });
  const [picker, setPicker] = useState<number | null>(null);
  const defects = isAssembly ? DEFECTS_MONTAGEM : DEFECTS_SOPRO;

  const found = d.stops.filter((s) => s.machine === mk(code) && s.end > a && s.start < b);
  // an order opened with the machine running counts only when the leader ticks it
  const isOn = (s: { ref: string; optional?: boolean }) => (s.optional ? (e.included ?? []).includes(s.ref) : !e.ignored.includes(s.ref));
  const used = found.filter(isOn);
  // the leader's complement of an order runs right after it closed (or from the hour's start), as the server counts it
  const complements: { start: number; end: number }[] = [];
  for (const s of used) {
    const min = e.extra?.[s.ref] ?? 0;
    if (min > 0) for (const [start, end] of placeComplement([...used, ...complements], a, b, s.end, min)) complements.push({ start, end });
  }
  const autoMin = coveredMin([...used, ...complements], a, b);
  const bal = balance(lines, e, autoMin);
  const ready = lines.length > 0 && bal.every((x) => x.state === 'ok' || x.state === 'justificado') && !bal[0]?.overflow;

  const finish = async (entry: Entry) => {
    setBusy(true); setErr(null);
    // code 11: the minutes out of the OEE are what the missing pieces take at the cycle, worked out here
    const sent = entry.stops[11] != null ? { ...entry, stops: { ...entry.stops, 11: Math.max(1, paMinutes(bal)) } } : entry;
    try { await act.launch(code, h.start, sent, lines); onClose(); } catch (x) { setErr(errorMessage(x)); } finally { setBusy(false); }
  };
  const future = a + 3600_000 > Date.now() + 10 * 60_000;
  const extraOf = (ref: string) => e.extra?.[ref] ?? 0;
  const setExtra = (ref: string, min: number) => { const { [ref]: _, ...rest } = e.extra ?? {}; setE({ ...e, extra: min > 0 ? { ...rest, [ref]: min } : rest }); };
  // minutes that would explain the pieces still missing (the slowest PN), within what is left of the hour
  const needMin = Math.max(0, Math.min(60 - (bal[0]?.meal ?? 0) - (bal[0]?.stopMin ?? 0),
    ...bal.map((x) => (x.rate > 0 && x.missing > 0 && x.state === 'falta' ? Math.ceil(x.missing / x.rate) : 0))));
  const setPn = (i: number, p: Partial<PnEntry>) => setE({ ...e, pns: e.pns.map((x, j) => (j === i ? { ...x, ...p } : x)) });

  if (!lines.length) {
    return <AskPn d={d} code={code} hourLabel={hourLabel(h.start)} onClose={onClose} onPick={(pn, cycle, cav) => {
      act.tell(code, { pn, cycle, cav });
      const l = { pn, perHour: Math.floor((3600 / cycle) * cav * 10 + 1e-9) / 10, critical: false, seq: null, told: true, cycle, cav };
      setLines([l]);
      setE({ ...e, pns: [{ pn, good: '', scrap: {} }] });
    }} />;
  }

  return (
    <Modal open wide onClose={onClose} title={<span className="flex flex-wrap items-center gap-2">Máquina {code} <span className="font-normal text-gray-500">· {hourLabel(h.start)}</span>{lines.length > 1 && <span className="rounded bg-gray-100 px-1.5 text-xs font-medium text-gray-600">{lines.length} PNs juntos</span>}</span>}
      footer={<>
        {err && <p className="mr-auto self-center text-sm font-medium text-red-700">{err}</p>}
        {future && <p className="mr-auto self-center text-sm text-gray-500">Esta hora ainda não terminou.</p>}
        <Button disabled={busy || future} onClick={() => finish({ ...e, noProgram: true })}><Ban className="h-4 w-4" />Sem programação nesta hora</Button>
        <Button kind="primary" loading={busy} disabled={!ready || future} onClick={() => finish({ ...e, noProgram: false })}>{saved ? 'Salvar correção' : 'Salvar hora'}</Button>
      </>}>
      <div className="space-y-5">
        {/* the balance, always on top */}
        <div className="space-y-2">
          {bal.map((x) => <BalanceBar key={x.pn} x={x} showPn={lines.length > 1} />)}
          {bal[0]?.overflow && <p className="flex items-center gap-1.5 text-sm font-semibold text-red-700"><AlertTriangle className="h-4 w-4" />As paradas somam mais de 60 minutos: confira.</p>}
        </div>

        {/* production per PN */}
        {lines.map((l, i) => {
          const p = e.pns[i];
          const letters = Object.entries(p.scrap);
          return (
            <section key={l.pn} className="rounded-xl border border-gray-200 p-4">
              <div className="mb-3 flex flex-wrap items-center gap-1.5">
                <span className="font-mono text-base font-semibold text-gray-900">{l.pn}</span><Prio critical={l.critical} seq={l.seq} />
                {l.told && <span className="text-xs text-gray-500">PN informado pelo líder</span>}
              </div>
              <div className="grid gap-4 sm:grid-cols-[200px_1fr]">
                <label className="block">
                  <span className="text-xs font-semibold uppercase tracking-wide text-gray-500">Peças boas</span>
                  <input type="number" inputMode="numeric" min={0} value={p.good} onChange={(ev) => setPn(i, { good: ev.target.value })} placeholder="0"
                    className="mt-1 w-full rounded-xl border border-gray-300 px-3 py-3 text-3xl font-bold tabular-nums text-gray-900 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-200" aria-label={`Peças boas ${l.pn}`} />
                </label>
                <div>
                  <span className="text-xs font-semibold uppercase tracking-wide text-gray-500">Refugo por defeito</span>
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    {letters.map(([L, n]) => (
                      <span key={L} className="flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 py-1 pl-2 pr-1 text-sm">
                        <b className="text-red-800">{L}</b><span className="max-w-[9rem] truncate text-xs text-red-900">{defects.find((x) => x[0] === L)?.[1]}</span>
                        <input type="number" inputMode="numeric" min={0} value={n || ''} aria-label={`Refugo ${L}`}
                          onChange={(ev) => setPn(i, { scrap: { ...p.scrap, [L]: Math.max(0, Number(ev.target.value) || 0) } })}
                          className="w-16 rounded-md border border-red-200 bg-white px-2 py-1 text-right tabular-nums" />
                        <button aria-label={`Tirar ${L}`} className="rounded p-0.5 text-red-700 hover:bg-red-100" onClick={() => { const { [L]: _, ...rest } = p.scrap; setPn(i, { scrap: rest }); }}><X className="h-4 w-4" /></button>
                      </span>
                    ))}
                    <Button size="sm" onClick={() => setPicker(picker === i ? null : i)}><Plus className="h-4 w-4" />Defeito{picker === i ? <ChevronDown className="h-4 w-4 rotate-180" /> : <ChevronDown className="h-4 w-4" />}</Button>
                  </div>
                  {picker === i && (
                    <div className="mt-2 grid grid-cols-1 gap-1 rounded-xl border border-gray-200 bg-gray-50 p-2 sm:grid-cols-2">
                      {defects.map(([L, t]) => (
                        <button key={L} disabled={L in p.scrap} onClick={() => { setPn(i, { scrap: { ...p.scrap, [L]: 0 } }); setPicker(null); }}
                          className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-white disabled:opacity-40">
                          <b className="w-5 text-center text-gray-900">{L}</b><span className="text-gray-700">{t}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </section>
          );
        })}

        {/* stops */}
        <section className="rounded-xl border border-gray-200 p-4">
          <h3 className="text-sm font-semibold text-gray-900">Paradas nesta hora{lines.length > 1 && <span className="font-normal text-gray-500"> · valem para todos os PNs</span>}</h3>
          <div className="mt-2 space-y-2">
            {found.length === 0 ? <p className="text-sm text-gray-500">O sistema não achou OS, OA nem setup com a máquina parada nesta hora.</p> : found.map((s) => {
              const on = isOn(s);
              const toggle = () => s.optional
                ? setE({ ...e, included: on ? (e.included ?? []).filter((r) => r !== s.ref) : [...(e.included ?? []), s.ref] })
                : setE({ ...e, ignored: on ? [...e.ignored, s.ref] : e.ignored.filter((r) => r !== s.ref) });
              return (
                <div key={s.ref} className="space-y-1.5">
                <label className={cx('flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2', on ? 'border-amber-300 bg-amber-50' : 'border-gray-200 bg-white opacity-70')}>
                  <input type="checkbox" className="h-5 w-5 accent-amber-600" checked={on} onChange={toggle} />
                  <span className="flex-1 text-sm"><b>{s.source === 'setup' ? 'Setup' : s.source === 'ajuste' ? 'OA' : 'OS'} · {coveredMin([s], a, b)} min</b><span className="block text-xs text-gray-600">{s.label} · {DateTime.fromMillis(s.start).setZone(tz()).toFormat('HH:mm')}–{s.end >= Date.now() - 60_000 ? 'aberta' : DateTime.fromMillis(s.end).setZone(tz()).toFormat('HH:mm')}</span>{s.optional && <span className="block text-xs font-medium text-amber-800">Aberta com a máquina funcionando: marque se a máquina parou.</span>}</span>
                  <span className="text-xs font-medium text-gray-600">{on ? 'conta' : 'não conta'}</span>
                </label>
                {on && s.source !== 'setup' && (extraOf(s.ref) > 0 ? (
                  <div className="ml-8 flex flex-wrap items-center gap-2 rounded-lg bg-amber-50/60 px-3 py-1.5 text-sm">
                    <span>A ordem fechou antes: complemento do líder</span>
                    <input type="number" inputMode="numeric" min={1} max={60} value={extraOf(s.ref) || ''} aria-label={`Complemento de ${s.ref} em minutos`}
                      onChange={(ev) => setExtra(s.ref, Math.max(0, Math.min(60, Number(ev.target.value) || 0)))}
                      className="w-16 rounded-md border border-amber-300 bg-white px-2 py-1 text-right tabular-nums" />
                    <span className="text-xs text-gray-500">min (conta como {s.source === 'ajuste' ? 'ajuste' : 'manutenção'})</span>
                    <button aria-label="Tirar complemento" className="rounded p-0.5 hover:bg-amber-100" onClick={() => setExtra(s.ref, 0)}><X className="h-4 w-4" /></button>
                  </div>
                ) : needMin > 0 && (
                  <button onClick={() => setExtra(s.ref, needMin)} className="ml-8 rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-sm font-medium text-amber-800 hover:bg-amber-50">
                    Completar {s.source === 'ajuste' ? 'a OA' : 'a OS'} com +{needMin} min
                  </button>
                ))}
                </div>
              );
            })}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {STOP_CODES.map((c) => {
              const v = e.stops[c.code];
              const active = v != null;
              if (active && 'auto' in c) return (
                <span key={c.code} className="flex items-center gap-1.5 rounded-lg border border-brand-300 bg-brand-50 py-1 pl-2 pr-1 text-sm">
                  <b>{c.code}</b>{c.name}<span className="text-xs text-gray-500">· {c.hint}</span>
                  <button aria-label={`Tirar ${c.name}`} className="rounded p-0.5 hover:bg-brand-100" onClick={() => { const { [c.code]: _, ...rest } = e.stops; setE({ ...e, stops: rest }); }}><X className="h-4 w-4" /></button>
                </span>
              );
              return active ? (
                <span key={c.code} className="flex items-center gap-1.5 rounded-lg border border-brand-300 bg-brand-50 py-1 pl-2 pr-1 text-sm">
                  <b>{c.code}</b>{c.name}
                  <input type="number" inputMode="numeric" min={0} max={60} value={v || ''} placeholder="min" aria-label={`${c.name} em minutos`}
                    onChange={(ev) => setE({ ...e, stops: { ...e.stops, [c.code]: Math.max(0, Math.min(60, Number(ev.target.value) || 0)) } })}
                    className="w-16 rounded-md border border-brand-200 bg-white px-2 py-1 text-right tabular-nums" />
                  <span className="text-xs text-gray-500">min</span>
                  <button aria-label={`Tirar ${c.name}`} className="rounded p-0.5 hover:bg-brand-100" onClick={() => { const { [c.code]: _, ...rest } = e.stops; setE({ ...e, stops: rest }); }}><X className="h-4 w-4" /></button>
                </span>
              ) : (
                <button key={c.code} onClick={() => {
                  // 10 and 11 explain the same missing pieces: only one of them
                  const { 10: _a, 11: _b, ...rest } = e.stops;
                  setE({ ...e, stops: { ...('auto' in c ? rest : e.stops), [c.code]: 0 } });
                }}
                  className="rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-sm text-gray-700 hover:border-gray-300">
                  <b className="mr-1">{c.code}</b>{c.name}{'hint' in c && c.hint ? <span className="ml-1 text-xs text-gray-400">({c.hint})</span> : !c.oee && <span className="ml-1 text-xs text-gray-400">(fora do OEE)</span>}
                </button>
              );
            })}
          </div>
        </section>
      </div>
    </Modal>
  );
}

function BalanceBar({ x, showPn }: { x: ReturnType<typeof balance>[number]; showPn: boolean }) {
  const total = Math.max(x.meta, x.good + x.scrap + x.lost + x.slow, 1);
  const seg = (n: number, cls: string, label: string) => n > 0 && <div className={cx('h-full', cls)} style={{ width: `${(n / total) * 100}%` }} title={`${label}: ${n}`} />;
  return (
    <div className="rounded-xl bg-gray-50 p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="text-sm text-gray-600">{showPn && <span className="mr-2 font-mono font-semibold text-gray-900">{x.pn}</span>}Meta da hora <b className="text-2xl tabular-nums text-gray-900">{x.meta}</b> pç{x.meal > 0 && <span className="ml-1 text-xs">(−{x.meal} min de refeição)</span>}</div>
        <div className={cx('flex items-center gap-1 text-sm font-semibold', x.state === 'ok' ? 'text-emerald-700' : x.state === 'justificado' ? 'text-amber-700' : x.state === 'falta' ? 'text-red-700' : 'text-gray-500')}>
          {x.state === 'ok' ? <><CheckCircle2 className="h-4 w-4" />Bateu a meta</> : x.state === 'justificado' ? <><CheckCircle2 className="h-4 w-4" />Justificado</>
            : x.state === 'falta' ? <><AlertTriangle className="h-4 w-4" />Faltam {x.missing} pç sem motivo{x.rate > 0 && <span className="font-normal"> · ≈ {Math.ceil(x.missing / x.rate - 1e-9)} min de parada</span>}</> : x.state === 'sem_ciclo' ? 'PN sem ciclo na carga máquina' : <><Clock className="h-4 w-4" />Informe as peças boas</>}
        </div>
      </div>
      <div className="mt-2 flex h-3 overflow-hidden rounded-full bg-gray-200">
        {seg(x.good, 'bg-emerald-500', 'Boas')}{seg(x.scrap, 'bg-red-500', 'Refugo')}{seg(x.lost, 'bg-amber-400', 'Paradas')}{seg(x.slow, 'bg-yellow-300', x.pa ? 'Itens PA' : 'Ciclo lento')}
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-4 text-xs text-gray-600">
        <span><i className="mr-1 inline-block h-2 w-2 rounded-full bg-emerald-500" />boas <b>{x.good}</b></span>
        <span><i className="mr-1 inline-block h-2 w-2 rounded-full bg-red-500" />refugo <b>{x.scrap}</b></span>
        <span><i className="mr-1 inline-block h-2 w-2 rounded-full bg-amber-400" />perdidas em paradas <b>{x.lost}</b> <span className="text-gray-400">({x.stopMin} min)</span></span>
        {x.slow > 0 && x.state !== 'vazio' && <span><i className="mr-1 inline-block h-2 w-2 rounded-full bg-yellow-300" />{x.pa ? 'itens PA (código 11, fora do OEE)' : 'ciclo lento (código 10)'} <b>{x.slow}</b></span>}
        {x.missing > 0 && x.state !== 'vazio' && <span className="text-red-700">sem motivo <b>{x.missing}</b>{x.rate > 0 && <> ({Math.ceil(x.missing / x.rate - 1e-9)} min)</>}</span>}
      </div>
    </div>
  );
}

function AskPn({ d, code, hourLabel: hl, onClose, onPick }: { d: ShiftData; code: string; hourLabel: string; onClose: () => void; onPick: (pn: string, cycle: number, cav: number) => void }) {
  const known = d.standards.filter((s) => mk(s.machine) === mk(code));
  const [pn, setPn] = useState('');
  // only the machine's carga máquina (João, 07/12/2026): a PN typed wrong shows the closest ones to tap
  const hit = cargaMatch(pn, known.map((s) => s.pn));
  const std = hit ? known.find((s) => s.pn === hit) : known.length ? undefined : d.standards.find((s) => s.pn.toUpperCase() === pn.trim().toUpperCase());
  const near = !hit && known.length ? nearestPns(pn, known.map((s) => s.pn)) : [];
  const [cycle, setCycle] = useState('');
  const [cav, setCav] = useState('1');
  const ok = pn.trim() && (std || (!known.length && Number(cycle) > 0));
  return (
    <Modal open onClose={onClose} title={`Máquina ${code} · ${hl}`}
      footer={<Button kind="primary" disabled={!ok} onClick={() => std ? onPick(std.pn, std.cycleSeconds, std.cavities || 1) : onPick(pn.trim().toUpperCase(), Number(cycle), Number(cav) || 1)}>Continuar</Button>}>
      <div className="space-y-4">
        <p className="text-sm text-gray-600">Esta máquina está fora do plano neste turno. Qual PN está rodando? Ele fica valendo nas próximas horas até um setup mudar a máquina.</p>
        {known.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {known.slice(0, 12).map((s) => (
              <button key={s.pn} onClick={() => setPn(s.pn)} className={cx('rounded-lg border px-2.5 py-1.5 text-sm', pn === s.pn ? 'border-brand-500 bg-brand-50' : 'border-gray-200 hover:border-gray-300')}>
                <span className="font-mono">{s.pn}</span><span className="ml-1 text-xs text-gray-500">{s.cycleSeconds} s · {s.cavities} cav</span>
              </button>
            ))}
          </div>
        )}
        <label className="block text-sm font-medium text-gray-700">PN<Input value={pn} onChange={(e) => setPn(e.target.value)} placeholder="ex.: 10001055914" className="mt-1 font-mono" /></label>
        {pn.trim() && (std ? <p className="text-sm text-emerald-700">Carga máquina: {std.cycleSeconds} s · {std.cavities} cavidade(s).</p> : known.length ? (
          <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">
            <p className="font-semibold">Este PN não está na carga máquina da {code}.{near.length ? ' Você quis dizer:' : ' Escolha um PN da lista acima.'}</p>
            {near.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5">{near.map((x) => (
              <button key={x} type="button" onClick={() => setPn(x)} className="rounded-lg bg-emerald-50 px-2.5 py-1.5 font-mono text-sm font-bold text-emerald-800 ring-1 ring-emerald-300 hover:bg-emerald-100">{x}</button>
            ))}</div>}
            <p className="mt-1 text-xs text-red-700">Se o PN estiver certo, peça ao PCP para incluir em Carga máquina.</p>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-sm font-medium text-gray-700">Ciclo (s)<Input type="number" min={1} value={cycle} onChange={(e) => setCycle(e.target.value)} className="mt-1" /></label>
            <label className="block text-sm font-medium text-gray-700">Cavidades<Input type="number" min={1} value={cav} onChange={(e) => setCav(e.target.value)} className="mt-1" /></label>
            <p className="col-span-2 text-xs text-gray-500">PN sem carga máquina: informe o ciclo só para o teste.</p>
          </div>
        ))}
      </div>
    </Modal>
  );
}
