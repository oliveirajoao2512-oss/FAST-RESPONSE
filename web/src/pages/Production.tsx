import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, Clock, Download, Factory, Info, Pencil, Save, Trash2, Upload } from 'lucide-react';
import { DateTime } from 'luxon';
import { useEffect, useMemo, useState } from 'react';
import {
  CHECK_STATUS, canReportProduction, NO_PROGRAM_REASON, PRODUCTION_TOLERANCE_MIN, OTHER_STOP_GROUPS, SCRAP_REASONS, STOP_SOURCE_LABEL, checkProduction, type GapKind, machineKey, type CheckStatus, type StopSource,
} from '@shared/production';
import { normalizePn } from '@shared/maintenance';
import { shiftOf } from '@shared/shifts';
import { api, errorMessage, get, patch, post, put, qs } from '../lib/api';
import { tz } from '../lib/format';
import { useMe } from '../lib/session';
import { OeeDashboard } from './ProductionOee';
import { NewProduction } from './ProductionNew';
import { HeadcountBar, StaffDeliveryCard, useStaff } from './ProductionStaff';
import { Button, Card, cx, Empty, ErrorBox, Field, Input, Modal, Segmented, Select, Spinner } from '../components/ui';

/**
 * Produção (stage 1, João 27/11/2026): the leader reports pieces per machine and period, and the conferência shows
 * whether the stops already registered (OS, OA with the machine stopped, setups) explain what was not produced.
 */

interface Standard { machine: string; pn: string; cycleSeconds: number; cavities: number; source: 'manual' | 'controle_ciclo' | 'planilha_pcp'; updatedAt: string; description: string | null }
export interface Options {
  machines: string[]; standards: Standard[]; shifts: any[]; timezone: string; canEditStandards: boolean;
  last: { machine: string; pn: string; periodEnd: string }[];
}
interface Stop { source: StopSource; sourceLabel: string; ref: string; label: string; start: string; end: string; minutes: number; overlapMinutes: number }
interface Entry {
  id: string; machine: string; pn: string; shift: string | null; start: string; end: string; leader: string; note: string | null;
  /** co-product of this main PN in the same shots: its machine time is counted by the main PN */
  coOf?: string | null;
  cycleSeconds: number | null; cavities: number | null; standardFrom: 'maquina' | 'outra_maquina' | 'atual' | null; standardMachine: string | null;
  reason: string | null; reasonBy: string | null; reasonAt: string | null; message: string | null; canEdit: boolean;
  gapKind: GapKind | null; scrapPieces: number | null; otherStopMinutes: number | null; otherStopReason: string | null; breakStart?: string | null; breakEnd?: string | null;
  status: CheckStatus; periodMin: number; breakMin: number; plannedMin: number; ratePerHour: number | null; expected: number | null; quantity: number;
  lossPieces: number | null; lossMin: number | null; stopMin: number; justifiedMin: number | null; unjustifiedMin: number | null;
  unjustifiedPieces: number | null; aboveStandard: boolean; stopsExceedLoss: boolean; stops: Stop[];
}
interface Conference {
  from: string; to: string; setup: { ok: boolean; error: string | null } | null;
  totals: { entries: number; expected: number; quantity: number; lossMin: number; stopMin: number; justifiedMin: number; unjustifiedMin: number; unjustifiedPieces: number; byStatus: Record<CheckStatus, number>; pendingReason: number };
  entries: Entry[];
}

const zone = () => tz();
const hm = (d: string) => DateTime.fromISO(d, { zone: zone() }).toFormat('HH:mm');
const dm = (d: string) => DateTime.fromISO(d, { zone: zone() }).toFormat('dd/MM');
const n0 = (n: number | null | undefined) => (n == null ? '—' : Math.floor(n + 1e-9).toLocaleString('pt-BR'));
const min = (m: number | null | undefined) => {
  if (m == null) return '—';
  const r = Math.round(m);
  return r < 60 ? `${r} min` : `${Math.floor(r / 60)} h ${String(r % 60).padStart(2, '0')}`;
};
const cycleText = (s: { cycleSeconds: number; cavities: number }) =>
  `${String(s.cycleSeconds).replace('.', ',')} s${s.cavities > 1 ? ` · ${s.cavities} cavidades` : ''} · ${Math.floor((3600 / s.cycleSeconds) * s.cavities + 1e-9)} pç/h`;

const TONE: Record<'gray' | 'green' | 'blue' | 'red', string> = {
  gray: 'bg-gray-100 text-gray-700 ring-gray-300',
  green: 'bg-emerald-50 text-emerald-800 ring-emerald-300',
  blue: 'bg-sky-50 text-sky-800 ring-sky-300',
  red: 'bg-red-50 text-red-800 ring-red-300',
};
function StatusTag({ s }: { s: CheckStatus }) {
  const c = CHECK_STATUS[s];
  return <span className={cx('inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold ring-1', TONE[c.tone])}>{c.label}</span>;
}

type Tab = 'apontar' | 'conferencia' | 'oee' | 'planejamento';
const TAB_KEY = 'fr-producao-aba';

export function ProductionPage() {
  const me = useMe();
  const opts = useQuery<Options>({ queryKey: ['producao', 'opcoes'], queryFn: () => get('/api/producao/opcoes') });
  const [day, setDay] = useState(() => DateTime.now().setZone(zone()).toISODate()!);
  const [tab, setTabState] = useState<Tab>(() => {
    try { return (localStorage.getItem(TAB_KEY) as Tab) || 'planejamento'; } catch { return 'apontar'; }
  });
  const setTab = (t: Tab) => { setTabState(t); try { localStorage.setItem(TAB_KEY, t); } catch { /* private mode */ } };
  if (opts.isLoading) return <Spinner />;
  if (opts.error) return <ErrorBox error={opts.error} onRetry={() => opts.refetch()} />;
  const o = opts.data!;
  // released people (Configurações → PCP) only look: no Lançar produção
  const launch = canReportProduction(me, me.area?.slug, me.prodLauncher);
  const shown: Tab = !launch && tab === 'apontar' ? 'planejamento' : tab;
  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="flex items-center gap-2 text-xl font-bold text-gray-900"><Factory className="h-5 w-5 text-brand-600" />Produção</h1>
        <Segmented<Tab> value={shown} onChange={setTab} options={[
          { value: 'planejamento', label: 'Planejamento' },
          ...(launch ? [{ value: 'apontar' as Tab, label: 'Lançar produção' }] : []),
          { value: 'conferencia', label: 'Conferência' },
          { value: 'oee', label: 'OEE' },
        ]} />
      </header>
      {(shown === 'apontar' || shown === 'planejamento') && <NewProduction embedded readOnly={!launch} tab={shown === 'apontar' ? 'lancar' : 'plano'} onTab={(t) => setTab(t === 'lancar' ? 'apontar' : 'planejamento')} />}
      {shown === 'conferencia' && (
        <>
          <ConferenceView day={day} setDay={setDay} machines={o.machines} options={o} />
          {launch && <details className="rounded-xl border border-gray-200 bg-white px-4 py-2 text-sm">
            <summary className="cursor-pointer font-medium text-gray-600">Apontar um período fora da grade de horas</summary>
            <div className="mt-3"><ManualReport o={o} onSaved={(d) => setDay(d)} /></div>
          </details>}
        </>
      )}
      {shown === 'oee' && <OeeDashboard machines={o.machines} />}

    </div>
  );
}

/* ------------------------------------------------------------------ apontar */

interface FormState { machine: string; pn: string; date: string; from: string; to: string; quantity: string; breakMin: string; note: string }

function suggestPeriod(o: Options, machine: string): Pick<FormState, 'date' | 'from' | 'to'> {
  const now = DateTime.now().setZone(zone());
  const end = now.minute < 10 ? now.startOf('hour') : now.set({ second: 0, millisecond: 0 }).set({ minute: now.minute - (now.minute % 5) });
  const last = o.last.find((l) => machineKey(l.machine) === machineKey(machine));
  let start = end.minus({ hours: 1 }).startOf('hour');
  if (last) {
    const le = DateTime.fromISO(last.periodEnd, { zone: zone() });
    if (le < end && end.diff(le, 'hours').hours <= 12) start = le;
  }
  return { date: start.toISODate()!, from: start.toFormat('HH:mm'), to: end.toFormat('HH:mm') };
}

/** the period in absolute time; an end before the start means it crossed midnight (3º turno) */
function periodOf(f: Pick<FormState, 'date' | 'from' | 'to'>) {
  if (!f.date || !/^\d\d:\d\d$/.test(f.from) || !/^\d\d:\d\d$/.test(f.to)) return null;
  const a = DateTime.fromISO(`${f.date}T${f.from}`, { zone: zone() });
  let b = DateTime.fromISO(`${f.date}T${f.to}`, { zone: zone() });
  if (b <= a) b = b.plus({ days: 1 });
  return { start: a, end: b };
}

/** reporting outside the hour round: a machine that is not in the plan, or another period */
function ManualReport({ o, onSaved }: { o: Options; onSaved: (day: string) => void }) {
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <button onClick={() => setOpen(true)} className="flex w-full items-center justify-between rounded-xl border border-dashed border-gray-300 bg-white px-4 py-3 text-left text-sm text-gray-600 hover:border-brand-400">
        <span><b className="text-gray-800">Apontamento avulso</b> · máquina fora do planejamento ou outro horário</span><ChevronDown className="h-4 w-4" />
      </button>
    );
  }
  return <ReportForm o={o} onSaved={onSaved} onClose={() => setOpen(false)} />;
}

function ReportForm({ o, onSaved, onClose }: { o: Options; onSaved: (day: string) => void; onClose?: () => void }) {
  const qc = useQueryClient();
  const blank = (machine = ''): FormState => ({ machine, pn: '', ...suggestPeriod(o, machine), quantity: '', breakMin: '', note: '' });
  const [f, setF] = useState<FormState>(() => blank());
  const [saved, setSaved] = useState<string | null>(null);
  const set = (p: Partial<FormState>) => { setSaved(null); setF((x) => ({ ...x, ...p })); };

  const pickMachine = (machine: string) => {
    const last = o.last.find((l) => machineKey(l.machine) === machineKey(machine));
    const forMachine = o.standards.filter((s) => machineKey(s.machine) === machineKey(machine));
    set({ machine, ...suggestPeriod(o, machine), pn: last?.pn ?? (forMachine.length === 1 ? forMachine[0].pn : '') });
  };
  const pn = normalizePn(f.pn) ?? '';
  const std = useMemo(() => {
    const same = o.standards.find((s) => machineKey(s.machine) === machineKey(f.machine) && s.pn === pn);
    return same ? { ...same, other: false } : (() => { const x = o.standards.find((s) => s.pn === pn); return x ? { ...x, other: true } : null; })();
  }, [o.standards, f.machine, pn]);
  const pnOptions = useMemo(() => {
    const mine = o.standards.filter((s) => machineKey(s.machine) === machineKey(f.machine));
    const rest = o.standards.filter((s) => machineKey(s.machine) !== machineKey(f.machine));
    return [...mine, ...rest].filter((s, i, a) => a.findIndex((x) => x.pn === s.pn) === i);
  }, [o.standards, f.machine]);
  const period = periodOf(f);
  const qty = f.quantity === '' ? null : Number(f.quantity);
  const preview = period && std
    ? checkProduction({ start: period.start.toMillis(), end: period.end.toMillis(), quantity: qty ?? 0, cycleSeconds: std.cycleSeconds, cavities: std.cavities, breakMin: Number(f.breakMin) || 0, stops: [] })
    : null;
  const shift = period ? shiftOf(period.start.toJSDate(), o.shifts, zone()) : null;

  const save = useMutation({
    mutationFn: () => post('/api/producao/apontamentos', {
      machine: f.machine, pn: f.pn, start: period!.start.toISO(), end: period!.end.toISO(), quantity: qty, breakMinutes: Number(f.breakMin) || 0, note: f.note || null,
    }),
    onSuccess: () => {
      setSaved(`Máquina ${f.machine}: ${qty} peças de ${f.from} a ${f.to} salvas.`);
      onSaved(f.date);
      qc.invalidateQueries({ queryKey: ['producao'] });
      setF((x) => ({ ...x, quantity: '', breakMin: '', note: '' }));
    },
  });
  // after saving, the next period of the same machine starts where this one ended
  useEffect(() => { if (f.machine && saved) setF((x) => ({ ...x, ...suggestPeriod(o, x.machine) })); }, [o]); // eslint-disable-line react-hooks/exhaustive-deps

  const ready = f.machine && pn && period && qty != null && Number.isInteger(qty) && qty >= 0;
  return (
    <Card title="Apontamento avulso" actions={onClose && <Button size="sm" kind="ghost" onClick={onClose}>Fechar</Button>}>
      <div className="space-y-3">
        <div>
          <div className="mb-1 text-sm font-medium text-gray-700">Máquina</div>
          <div className="flex flex-wrap gap-1.5">
            {o.machines.map((m) => (
              <button key={m} onClick={() => pickMachine(m)}
                className={cx('min-w-[3rem] rounded-lg border px-2.5 py-2 text-sm font-semibold', f.machine === m ? 'border-brand-600 bg-brand-600 text-white' : 'border-gray-300 bg-white text-gray-800 hover:border-brand-400')}>
                {m}
              </button>
            ))}
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[1.4fr_1fr_0.7fr_0.7fr_1fr]">
          <Field label="PN produzido" required hint={std ? `Ciclo padrão ${cycleText(std)}${std.other ? ` (da máquina ${std.machine})` : ''}` : pn ? 'Sem ciclo padrão: a meta não será calculada' : undefined}>
            <Input list="pn-producao" value={f.pn} onChange={(e) => set({ pn: e.target.value })} placeholder="Ex.: 10001054733" autoComplete="off" />
            <datalist id="pn-producao">
              {pnOptions.map((s) => <option key={s.pn} value={s.pn}>{s.description ?? ''}</option>)}
            </datalist>
          </Field>
          <Field label="Data" required><Input type="date" value={f.date} onChange={(e) => set({ date: e.target.value })} /></Field>
          <Field label="De" required><Input type="time" value={f.from} onChange={(e) => set({ from: e.target.value })} /></Field>
          <Field label="Até" required><Input type="time" value={f.to} onChange={(e) => set({ to: e.target.value })} /></Field>
          <Field label="Peças produzidas" required>
            <Input type="number" inputMode="numeric" min={0} step={1} value={f.quantity} onChange={(e) => set({ quantity: e.target.value })} className="text-lg font-semibold" />
          </Field>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-600">
          {period && <span>{period.end.diff(period.start, 'minutes').minutes} min{Number(f.breakMin) > 0 ? ` − ${Number(f.breakMin)} min de refeição` : ''}{shift ? ` · ${shift}` : ''}{period.end.day !== period.start.day ? ' · passa da meia-noite' : ''}</span>}
          {preview && <span>Meta do período: <b className="text-gray-900">{n0(preview.expected)} peças</b></span>}
          {preview && qty != null && preview.lossMin! > PRODUCTION_TOLERANCE_MIN && (
            <span className="text-amber-700">Faltam {n0(preview.lossPieces)} peças ({min(preview.lossMin)}). A conferência vai procurar paradas registradas.</span>
          )}
          {preview && qty != null && preview.aboveStandard && <span className="text-amber-700">Acima do que o ciclo permite: confira o período e a quantidade.</span>}
        </div>
        <div className="grid gap-3 sm:grid-cols-[12rem_1fr]">
        <Field label="Pausa de refeição (min)" hint="Se a máquina parou para o almoço nesse período">
          <Input type="number" inputMode="numeric" min={0} step={5} value={f.breakMin} onChange={(e) => set({ breakMin: e.target.value })} placeholder="0" />
        </Field>
        <Field label="Observação (opcional)"><Input value={f.note} onChange={(e) => set({ note: e.target.value })} maxLength={500} placeholder="Ex.: troca de bobina de embalagem" /></Field>
        </div>
        {save.error && <p className="text-sm text-red-700">{errorMessage(save.error)}</p>}
        {saved && <p className="flex items-center gap-1.5 text-sm text-emerald-700"><CheckCircle2 className="h-4 w-4" />{saved}</p>}
        <div className="flex justify-end">
          <Button kind="primary" disabled={!ready} loading={save.isPending} onClick={() => save.mutate()}><Save className="h-4 w-4" />Salvar apontamento</Button>
        </div>
      </div>
    </Card>
  );
}

/* ------------------------------------------------------------------ conferência */

type Cell = 'ok' | 'just' | 'bad' | 'off' | 'nostd';
const CELL: Record<Cell, { cls: string; label: string }> = {
  ok: { cls: 'bg-emerald-500 text-white', label: 'Bateu a meta' },
  just: { cls: 'bg-amber-400 text-amber-950', label: 'Justificado' },
  bad: { cls: 'bg-red-600 text-white', label: 'Sem justificativa' },
  off: { cls: 'bg-gray-300 text-gray-700', label: 'Sem programação' },
  nostd: { cls: 'bg-white text-gray-500 ring-1 ring-inset ring-gray-300', label: 'Sem ciclo' },
};
const cellOf = (e: Entry): Cell => (e.otherStopReason === 'Máquina sem programação' ? 'off' : e.status === 'meta' ? 'ok' : e.status === 'sem_padrao' ? 'nostd' : e.status === 'justificada' || e.reason ? 'just' : 'bad');
const RANK: Record<Cell, number> = { bad: 4, just: 3, nostd: 2, ok: 1, off: 0 };

/**
 * Conferência (João, 03/12/2026: "muito poluída"): one board per shift, machines × hours, each hour a colored square
 * with the pieces made; the detail (stops, reason, correction) opens only when the hour is touched.
 */
function ConferenceView({ day, setDay, machines, options }: { day: string; setDay: (d: string) => void; machines: string[]; options: Options }) {
  const [shift, setShift] = useState('');
  const [onlyBad, setOnlyBad] = useState(false);
  const [open, setOpen] = useState<Entry[] | null>(null);
  const query = useQuery<Conference>({
    queryKey: ['producao', 'conferencia', day],
    queryFn: () => get(`/api/producao/conferencia${qs({ from: day, to: day })}`),
  });
  const d = query.data;
  const shiftNames: string[] = [...options.shifts.map((x: { name: string }) => x.name), ...(d?.entries.some((e) => !e.shift) ? ['Sem turno'] : [])];
  const all = d?.entries ?? [];
  const made = all.reduce((a, e) => a + e.quantity, 0), meta = all.reduce((a, e) => a + (e.expected ?? 0), 0);
  const bad = all.filter((e) => cellOf(e) === 'bad');
  const order = (m: string) => { const i = machines.findIndex((x) => x.toUpperCase().replace(/\s+/g, '') === m.toUpperCase().replace(/\s+/g, '')); return i < 0 ? 999 : i; };
  // keep the open detail in sync after a reason is saved
  const openNow = open && d ? open.map((o) => d.entries.find((e) => e.id === o.id) ?? o) : open;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="w-40"><Input type="date" aria-label="Dia" value={day} onChange={(e) => e.target.value && setDay(e.target.value)} /></div>
        <Segmented<string> value={shift} onChange={setShift} options={[{ value: '', label: 'Todos' }, ...shiftNames.map((n) => ({ value: n, label: n }))]} />
        <label className="ml-auto flex items-center gap-2 text-sm text-gray-700"><input type="checkbox" className="h-4 w-4 accent-red-600" checked={onlyBad} onChange={(e) => setOnlyBad(e.target.checked)} />Só o que falta justificar</label>
      </div>

      {query.isLoading ? <Spinner /> : query.error ? <ErrorBox error={query.error} onRetry={() => query.refetch()} /> : d && (
        all.length === 0 ? <Empty>Nenhum apontamento em {DateTime.fromISO(day).toFormat('dd/MM/yyyy')}.</Empty> : <>
          <div className="grid grid-cols-3 gap-3">
            <div className="rounded-xl border border-gray-200 bg-white px-4 py-3"><div className="text-xs text-gray-500">Produziu / meta</div><div className="text-xl font-bold tabular text-gray-900">{n0(made)} <span className="text-sm font-normal text-gray-500">/ {n0(meta)} pç</span></div></div>
            <div className="rounded-xl border border-gray-200 bg-white px-4 py-3"><div className="text-xs text-gray-500">Atingimento</div><div className="text-xl font-bold tabular text-gray-900">{meta ? `${Math.round((made / meta) * 100)}%` : '—'}</div></div>
            <button onClick={() => setOnlyBad((v) => !v)} className={cx('rounded-xl border px-4 py-3 text-left', bad.length ? 'border-red-300 bg-red-50' : 'border-gray-200 bg-white')}>
              <div className="text-xs text-gray-500">Horas sem justificativa</div><div className={cx('text-xl font-bold tabular', bad.length ? 'text-red-700' : 'text-emerald-700')}>{bad.length || 'Nenhuma'}</div>
            </button>
          </div>
          {d.setup && !d.setup.ok && <p className="flex items-center gap-2 text-sm text-amber-800"><AlertTriangle className="h-4 w-4" />O Controle de Setup não respondeu: setups fora desta conferência.</p>}

          {shiftNames.filter((sn) => !shift || sn === shift).map((sn) => {
            const ofShift = all.filter((e) => (e.shift ?? 'Sem turno') === sn);
            if (!ofShift.length) return null;
            const hours = [...new Set(ofShift.map((e) => hm(e.start)))].sort((a, b) => {
              const first = shifts0(options, sn);
              const k = (h: string) => (h < first ? `1${h}` : `0${h}`);
              return k(a).localeCompare(k(b));
            });
            const byMachine = new Map<string, Entry[]>();
            for (const e of ofShift) byMachine.set(e.machine, [...(byMachine.get(e.machine) ?? []), e]);
            let rows = [...byMachine.entries()].sort((a, b) => order(a[0]) - order(b[0]));
            if (onlyBad) rows = rows.filter(([, es]) => es.some((e) => cellOf(e) === 'bad'));
            const q2 = ofShift.reduce((a, e) => a + e.quantity, 0), m2 = ofShift.reduce((a, e) => a + (e.expected ?? 0), 0);
            return (
              <section key={sn} className="rounded-2xl bg-white ring-1 ring-gray-200">
                <header className="flex flex-wrap items-baseline justify-between gap-2 border-b border-gray-100 px-4 py-2.5">
                  <h3 className="text-base font-bold text-gray-900">{sn}</h3>
                  <span className="text-sm text-gray-500">{n0(q2)} / {n0(m2)} pç{m2 ? ` · ${Math.round((q2 / m2) * 100)}%` : ''}</span>
                </header>
                {rows.length === 0 ? <p className="px-4 py-3 text-sm text-emerald-700">Tudo justificado neste turno.</p> : (
                  <div className="overflow-x-auto px-2 py-2">
                    <table className="text-sm">
                      <thead><tr className="text-[11px] text-gray-500">
                        <th className="px-2 py-1 text-left font-medium">Máquina</th>
                        {hours.map((h) => <th key={h} className="px-0.5 py-1 font-medium tabular">{h}</th>)}
                        <th className="px-2 py-1 text-right font-medium">Feito / meta</th>
                      </tr></thead>
                      <tbody>
                        {rows.map(([m, es]) => {
                          const tq = es.reduce((a, e) => a + e.quantity, 0), tm = es.reduce((a, e) => a + (e.expected ?? 0), 0);
                          return (
                            <tr key={m}>
                              <td className="whitespace-nowrap px-2 py-0.5 font-bold text-gray-900">{m}</td>
                              {hours.map((h) => {
                                const at = es.filter((e) => hm(e.start) === h);
                                if (!at.length) return <td key={h} className="px-0.5 py-0.5"><div className="h-9 w-12 rounded-md bg-gray-50" /></td>;
                                const c = at.map(cellOf).sort((x, y) => RANK[y] - RANK[x])[0];
                                const qty = at.reduce((a, e) => a + e.quantity, 0);
                                return (
                                  <td key={h} className="px-0.5 py-0.5">
                                    <button onClick={() => setOpen(at)} title={`${m} · ${h} · ${CELL[c].label}`}
                                      className={cx('h-9 w-12 rounded-md text-xs font-semibold tabular transition hover:scale-105', CELL[c].cls)}>{c === 'off' ? '—' : n0(qty)}</button>
                                  </td>
                                );
                              })}
                              <td className="whitespace-nowrap px-2 py-0.5 text-right tabular text-gray-700"><b className="text-gray-900">{n0(tq)}</b> / {n0(tm)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            );
          })}
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600">
            {(['ok', 'just', 'bad', 'off', 'nostd'] as Cell[]).map((c) => <span key={c} className="flex items-center gap-1.5"><i className={cx('inline-block h-3 w-3 rounded', CELL[c].cls)} />{CELL[c].label}</span>)}
            <span className="text-gray-400">· toque na hora para ver o detalhe</span>
          </div>
        </>
      )}

      {openNow && (
        <Modal open wide onClose={() => setOpen(null)} title={`Máquina ${openNow[0].machine} · ${hm(openNow[0].start)}–${hm(openNow[0].end)}`}>
          <ul className="space-y-3">{openNow.map((e) => <EntryCard key={e.id} e={e} options={options} />)}</ul>
        </Modal>
      )}
    </div>
  );
}

/** the start time of a shift (to order the hours of the 3º turno across midnight) */
function shifts0(o: Options, name: string): string {
  return (o.shifts.find((x: { name: string; start: string }) => x.name === name)?.start as string | undefined) ?? '00:00';
}

function Totals({ t }: { t: Conference['totals'] }) {
  if (!t.entries) return null;
  const pct = t.expected ? Math.round((t.quantity / t.expected) * 100) : null;
  const items: [string, string, string?][] = [
    ['Deveria produzir', `${n0(t.expected)} pç`],
    ['Produziu', `${n0(t.quantity)} pç`, pct != null ? `${pct}% da meta` : undefined],
    ['Tempo de perda', min(t.lossMin)],
    ['Paradas registradas', min(t.stopMin)],
    ['Justificado', min(t.justifiedMin)],
    ['Sem justificativa', min(t.unjustifiedMin), t.unjustifiedPieces ? `${n0(t.unjustifiedPieces)} peças` : undefined],
  ];
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
      {items.map(([label, value, sub], i) => (
        <div key={label} className={cx('rounded-lg border px-3 py-2', i === 5 && t.unjustifiedMin > 0 ? 'border-red-200 bg-red-50' : 'border-gray-200 bg-gray-50')}>
          <div className="text-xs text-gray-500">{label}</div>
          <div className={cx('text-lg font-bold tabular', i === 5 && t.unjustifiedMin > 0 ? 'text-red-700' : 'text-gray-900')}>{value}</div>
          <div className="h-4 text-xs text-gray-500">{sub ?? ''}</div>
        </div>
      ))}
    </div>
  );
}

/** the period as a bar: produced, loss explained by stops, loss without explanation */
function PeriodBar({ e }: { e: Entry }) {
  if (e.expected == null || !e.periodMin) return null;
  const lossMin = e.lossMin ?? 0;
  const prodMin = Math.max(0, e.plannedMin - lossMin);
  const seg = (m: number) => `${(m / e.periodMin) * 100}%`;
  return (
    <div>
      <div className="flex h-3 overflow-hidden rounded-full bg-gray-100" aria-hidden>
        {prodMin >= 0.5 && <div className="bg-emerald-500" style={{ width: seg(prodMin) }} />}
        {(e.justifiedMin ?? 0) >= 0.5 && <div className="border-l-2 border-white bg-sky-400" style={{ width: seg(e.justifiedMin ?? 0) }} />}
        {(e.unjustifiedMin ?? 0) >= 0.5 && <div className="border-l-2 border-white bg-red-500" style={{ width: seg(e.unjustifiedMin ?? 0) }} />}
        {e.breakMin >= 0.5 && <div className="border-l-2 border-white bg-gray-300" style={{ width: seg(e.breakMin) }} />}
      </div>
      <div className="mt-1 flex flex-wrap gap-x-4 text-xs text-gray-600">
        <span className="flex items-center gap-1"><i className="h-2 w-2 rounded-full bg-emerald-500" />Produzindo {min(prodMin)}</span>
        {(e.justifiedMin ?? 0) >= 0.5 && <span className="flex items-center gap-1"><i className="h-2 w-2 rounded-full bg-sky-400" />Parada registrada {min(e.justifiedMin)}</span>}
        {(e.unjustifiedMin ?? 0) >= 0.5 && <span className="flex items-center gap-1"><i className="h-2 w-2 rounded-full bg-red-500" />Sem justificativa {min(e.unjustifiedMin)}</span>}
        {e.breakMin >= 0.5 && <span className="flex items-center gap-1"><i className="h-2 w-2 rounded-full bg-gray-300" />Refeição {min(e.breakMin)}</span>}
      </div>
    </div>
  );
}

/** the reason of an explained gap in a few words (João, 04/12/2026: "mostre o motivo" instead of "Diferença justificada") */
function whyText(e: Entry) {
  const parts: string[] = [];
  // minutes per kind: an order and the leader's complement of it add up under one name
  const by = new Map<string, number>();
  for (const st of e.stops) if (st.minutes > 0) {
    const k = st.source === 'outro' ? st.label : st.sourceLabel;
    by.set(k, (by.get(k) ?? 0) + st.minutes);
  }
  for (const [k, m] of by) parts.push(`${k} ${min(m)}`);
  if (!e.stops.some((st) => st.source === 'outro') && e.otherStopMinutes && e.otherStopReason) parts.push(`${e.otherStopReason} ${min(e.otherStopMinutes)}`);
  if (e.reason) parts.push(e.reason);
  else if (e.scrapPieces) parts.push(`refugo ${n0(e.scrapPieces)} pç`);
  return [...new Set(parts)].join(' · ');
}
function EntryCard({ e, options, compact }: { e: Entry; options: Options; compact?: boolean }) {
  const [open, setOpen] = useState(e.status === 'divergencia' && (!compact || !e.reason));
  const [editing, setEditing] = useState(false);
  return (
    <li className={cx('rounded-xl border bg-white', e.status === 'divergencia' && !e.reason ? 'border-red-300' : 'border-gray-200')}>
      <button className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-left" onClick={() => setOpen((v) => !v)}>
        <span className="text-base font-bold text-gray-900">Máq. {e.machine}</span>
        <span className="text-sm text-gray-700">PN {e.pn}{e.coOf && <span className="ml-1.5 rounded bg-sky-100 px-1.5 text-xs font-semibold text-sky-800" title="O tempo da máquina conta pelo PN principal">co-produto de {e.coOf}</span>}</span>
        <span className="flex items-center gap-1 text-sm text-gray-500"><Clock className="h-3.5 w-3.5" />{hm(e.start)}–{hm(e.end)}{e.shift ? ` · ${e.shift}` : ''}</span>
        <span className="text-sm text-gray-500">{e.leader}</span>
        <span className="ml-auto flex items-center gap-3">
          <span className="text-sm tabular text-gray-700"><b className="text-gray-900">{n0(e.quantity)}</b> / {n0(e.expected)} pç</span>
          {e.aboveStandard && <span className="whitespace-nowrap rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-800 ring-1 ring-amber-300" title="Produção acima do que o ciclo padrão permite">acima do ciclo</span>}
          {e.status === 'justificada' && whyText(e) ? <span className="max-w-[28rem] rounded-full bg-sky-50 px-2.5 py-0.5 text-xs font-semibold text-sky-800 ring-1 ring-sky-300">{whyText(e)}</span> : <StatusTag s={e.status} />}
          <ChevronDown className={cx('h-4 w-4 text-gray-400 transition-transform', open && 'rotate-180')} />
        </span>
      </button>
      {open && (
        <div className="space-y-3 border-t border-gray-100 px-4 py-3">
          {e.message && (
            <p className="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-sm font-semibold text-red-800"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{e.message}</p>
          )}
          <PeriodBar e={e} />
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-4">
            <Item k="Ciclo padrão" v={e.cycleSeconds ? cycleText({ cycleSeconds: e.cycleSeconds, cavities: e.cavities ?? 1 }) : 'não cadastrado'}
              hint={e.standardFrom === 'outra_maquina' ? `ciclo da máquina ${e.standardMachine}` : e.standardFrom === 'atual' ? 'cadastrado depois do apontamento' : undefined} />
            <Item k="Deveria produzir" v={`${n0(e.expected)} pç em ${min(e.plannedMin)}`} hint={e.breakMin > 0 ? `período ${min(e.periodMin)} − refeição ${min(e.breakMin)}` : undefined} />
            <Item k="Produziu" v={`${n0(e.quantity)} pç`} hint={e.lossPieces ? `faltaram ${n0(e.lossPieces)} pç = ${min(e.lossMin)}` : undefined} />
            <Item k="Paradas registradas" v={min(e.stopMin)} hint={e.stops.some((s) => s.overlapMinutes > 0) ? 'sobreposição contada uma vez' : undefined} />
            <Item k="Justificado" v={min(e.justifiedMin)} />
            <Item k="Sem justificativa" v={min(e.unjustifiedMin)} hint={e.unjustifiedPieces ? `${n0(e.unjustifiedPieces)} peças` : undefined} strong={(e.unjustifiedMin ?? 0) > PRODUCTION_TOLERANCE_MIN} />
          </dl>
          {e.stopsExceedLoss && (
            <p className="flex items-start gap-2 text-sm text-amber-800"><Info className="mt-0.5 h-4 w-4 shrink-0" />As paradas registradas somam mais do que a perda: alguma ordem pode ter ficado aberta depois de a máquina voltar a produzir.</p>
          )}
          {e.aboveStandard && (
            <p className="flex items-start gap-2 text-sm text-amber-800"><Info className="mt-0.5 h-4 w-4 shrink-0" />Produção acima do que o ciclo padrão permite: confira o ciclo, as cavidades ou o período.</p>
          )}
          <div>
            <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">Paradas encontradas no período</div>
            {e.stops.length === 0 ? <p className="text-sm text-gray-500">Nenhuma OS, OA ou setup com a máquina parada nesse horário.</p> : (
              <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 text-sm">
                {e.stops.map((s) => (
                  <li key={s.source + s.ref} className="flex flex-wrap items-baseline gap-x-3 px-3 py-1.5">
                    <span className={cx('rounded px-1.5 text-xs font-semibold', s.source === 'setup' ? 'bg-violet-100 text-violet-800' : s.source === 'ajuste' ? 'bg-orange-100 text-orange-800' : s.source === 'outro' ? 'bg-cyan-100 text-cyan-800' : 'bg-blue-100 text-blue-800')}>{s.sourceLabel}</span>
                    <span className="min-w-0 flex-1 break-words text-gray-800">{s.label}</span>
                    <span className="tabular text-gray-500">{dm(s.start)} {hm(s.start)}–{hm(s.end)}</span>
                    <span className="tabular font-semibold text-gray-900">{min(s.minutes)} no período{s.overlapMinutes > 0 ? ` (${min(s.overlapMinutes)} simultâneos)` : ''}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {e.note && <p className="text-sm text-gray-600"><b>Observação:</b> {e.note}</p>}
          {(e.status === 'divergencia' || e.reason || e.otherStopMinutes) && <GapReason e={e} />}
          {e.canEdit && (
            <div className="flex justify-end">
              <Button size="sm" kind="ghost" onClick={() => setEditing(true)}><Pencil className="h-3.5 w-3.5" />Corrigir apontamento</Button>
            </div>
          )}
        </div>
      )}
      {editing && <EditEntry e={e} options={options} onClose={() => setEditing(false)} />}
    </li>
  );
}

function Item({ k, v, hint, strong }: { k: string; v: string; hint?: string; strong?: boolean }) {
  return (
    <div>
      <dt className="text-xs text-gray-500">{k}</dt>
      <dd className={cx('font-semibold tabular', strong ? 'text-red-700' : 'text-gray-900')}>{v}</dd>
      {hint && <dd className="text-xs text-gray-500">{hint}</dd>}
    </div>
  );
}

function EditEntry({ e, options, onClose }: { e: Entry; options: Options; onClose: () => void }) {
  const qc = useQueryClient();
  const s = DateTime.fromISO(e.start, { zone: zone() });
  const en = DateTime.fromISO(e.end, { zone: zone() });
  const [f, setF] = useState({ machine: e.machine, pn: e.pn, date: s.toISODate()!, from: s.toFormat('HH:mm'), to: en.toFormat('HH:mm'), quantity: String(e.quantity), breakMin: String(e.breakMin || ''), note: e.note ?? '' });
  const period = periodOf(f);
  const save = useMutation({
    mutationFn: () => patch(`/api/producao/apontamentos/${e.id}`, { machine: f.machine, pn: f.pn, start: period!.start.toISO(), end: period!.end.toISO(), quantity: Number(f.quantity), breakMinutes: Number(f.breakMin) || 0, note: f.note || null }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['producao'] }); onClose(); },
  });
  return (
    <Modal open onClose={onClose} title={`Corrigir apontamento da máquina ${e.machine}`}
      footer={<><Button onClick={onClose}>Cancelar</Button><Button kind="primary" loading={save.isPending} disabled={!period || f.quantity === ''} onClick={() => save.mutate()}>Salvar correção</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Máquina"><Select value={f.machine} onChange={(x) => setF({ ...f, machine: x.target.value })}>{options.machines.map((m) => <option key={m}>{m}</option>)}</Select></Field>
        <Field label="PN"><Input value={f.pn} onChange={(x) => setF({ ...f, pn: x.target.value })} /></Field>
        <Field label="Data"><Input type="date" value={f.date} onChange={(x) => setF({ ...f, date: x.target.value })} /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="De"><Input type="time" value={f.from} onChange={(x) => setF({ ...f, from: x.target.value })} /></Field>
          <Field label="Até"><Input type="time" value={f.to} onChange={(x) => setF({ ...f, to: x.target.value })} /></Field>
        </div>
        <Field label="Peças produzidas"><Input type="number" min={0} value={f.quantity} onChange={(x) => setF({ ...f, quantity: x.target.value })} /></Field>
        <Field label="Pausa de refeição (min)"><Input type="number" min={0} value={f.breakMin} onChange={(x) => setF({ ...f, breakMin: x.target.value })} /></Field>
        <Field label="Observação" className="sm:col-span-2"><Input value={f.note} onChange={(x) => setF({ ...f, note: x.target.value })} /></Field>
      </div>
      <p className="mt-2 text-xs text-gray-500">O valor anterior fica guardado na auditoria.</p>
      {save.error && <p className="mt-2 text-sm text-red-700">{errorMessage(save.error)}</p>}
    </Modal>
  );
}

/* ------------------------------------------------------------------ ciclos padrão */

/** carga máquina: which PN runs on which machine, with cycle and cavities (also the PCP's "Carga máquina" tab) */
export function StandardsSection({ o, title = 'Ciclos padrão por máquina e PN', alwaysOpen = false }: { o: Options; title?: string; alwaysOpen?: boolean }) {
  const qc = useQueryClient();
  const [openState, setOpen] = useState(alwaysOpen);
  const open = alwaysOpen || openState;
  const remove = useMutation({
    mutationFn: (s: { machine: string; pn: string }) => api('DELETE', `/api/producao/padroes${qs({ machine: s.machine, pn: s.pn })}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['producao'] }),
  });
  const [filter, setFilter] = useState('');
  const [pcp, setPcp] = useState(false);
  const [form, setForm] = useState({ machine: '', pn: '', cycleSeconds: '', cavities: '1' });
  const saveStd = useMutation({
    mutationFn: () => put('/api/producao/padroes', { machine: form.machine, pn: form.pn, cycleSeconds: Number(form.cycleSeconds.replace(',', '.')), cavities: Number(form.cavities) }),
    onSuccess: () => { setForm({ machine: form.machine, pn: '', cycleSeconds: '', cavities: '1' }); qc.invalidateQueries({ queryKey: ['producao'] }); },
  });
  const importCycle = useMutation({
    mutationFn: () => post<{ total: number; added: number; updated: number; kept: number; skipped: string[] }>('/api/producao/padroes/importar-ciclo'),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['producao'] }),
  });
  const term = filter.trim().toUpperCase();
  const rows = o.standards.filter((s) => !term || s.pn.includes(term) || machineKey(s.machine) === machineKey(term) || (s.description ?? '').toUpperCase().includes(term));
  return (
    <>
    {pcp && <PcpImportModal onClose={() => setPcp(false)} />}
    <Card title={<button className="flex items-center gap-2" onClick={() => setOpen((v) => !v)}>{title} <span className="rounded-full bg-gray-100 px-2 text-xs text-gray-600">{o.standards.length}</span>{!alwaysOpen && <ChevronDown className={cx('h-4 w-4 text-gray-400', open && 'rotate-180')} />}</button>}
      actions={open && o.canEditStandards ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" kind="primary" onClick={() => setPcp(true)}><Upload className="h-3.5 w-3.5" />Importar planilha do PCP</Button>
          <Button size="sm" loading={importCycle.isPending} onClick={() => importCycle.mutate()}><Download className="h-3.5 w-3.5" />Trazer do Controle de Ciclo</Button>
        </div>
      ) : undefined}>
      {!open ? (
        <p className="text-sm text-gray-500">A meta usa o ciclo padrão do PN naquela máquina. Sem ciclo cadastrado, o apontamento é salvo, mas a meta não é calculada.</p>
      ) : (
        <div className="space-y-3">
          {importCycle.data && (
            <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
              Controle de Ciclo: {importCycle.data.total} produtos lidos · {importCycle.data.added} novos · {importCycle.data.updated} atualizados · {importCycle.data.kept} sem mudança.
              {importCycle.data.skipped.length > 0 && ` ${importCycle.data.skipped.length} ficaram de fora (máquina fora do cadastro ou sem ciclo): ${importCycle.data.skipped.slice(0, 8).join(', ')}${importCycle.data.skipped.length > 8 ? '…' : ''}`}
              {' '}Cavidades vêm como 1: ajuste onde a máquina faz mais de uma peça por ciclo.
            </p>
          )}
          {importCycle.error && <p className="text-sm text-red-700">{errorMessage(importCycle.error)}</p>}
          {o.canEditStandards && (
            <div className="grid items-end gap-2 sm:grid-cols-[0.8fr_1.4fr_0.8fr_0.6fr_auto]">
              <Field label="Máquina"><Select value={form.machine} onChange={(e) => setForm({ ...form, machine: e.target.value })}><option value="">—</option>{o.machines.map((m) => <option key={m}>{m}</option>)}</Select></Field>
              <Field label="PN"><Input value={form.pn} onChange={(e) => setForm({ ...form, pn: e.target.value })} /></Field>
              <Field label="Ciclo (s)"><Input inputMode="decimal" value={form.cycleSeconds} onChange={(e) => setForm({ ...form, cycleSeconds: e.target.value })} /></Field>
              <Field label="Cavidades"><Input type="number" min={1} max={64} value={form.cavities} onChange={(e) => setForm({ ...form, cavities: e.target.value })} /></Field>
              <Button kind="primary" loading={saveStd.isPending} disabled={!form.machine || !form.pn || !Number(form.cycleSeconds.replace(',', '.'))} onClick={() => saveStd.mutate()}>Salvar</Button>
            </div>
          )}
          {saveStd.error && <p className="text-sm text-red-700">{errorMessage(saveStd.error)}</p>}
          {remove.error && <p className="text-sm text-red-700">{errorMessage(remove.error)}</p>}
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filtrar por máquina, PN ou descrição" />
          {rows.length === 0 ? <Empty>Nenhum ciclo padrão {term ? 'nesse filtro' : 'cadastrado ainda'}.</Empty> : (
            <div className="max-h-96 overflow-auto rounded-lg border border-gray-200">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-gray-50 text-left text-xs text-gray-500"><tr><th className="px-3 py-2">Máquina</th><th className="px-3 py-2">PN</th><th className="px-3 py-2">Ciclo</th><th className="px-3 py-2">Origem</th>{o.canEditStandards && <th />}</tr></thead>
                <tbody className="divide-y divide-gray-100">
                  {rows.map((s) => (
                    <tr key={s.machine + s.pn} className={o.canEditStandards ? 'cursor-pointer hover:bg-gray-50' : ''}
                      onClick={() => o.canEditStandards && setForm({ machine: s.machine, pn: s.pn, cycleSeconds: String(s.cycleSeconds).replace('.', ','), cavities: String(s.cavities) })}>
                      <td className="px-3 py-1.5 font-semibold">{s.machine}</td>
                      <td className="px-3 py-1.5">{s.pn}{s.description && <span className="block text-xs text-gray-500">{s.description}</span>}</td>
                      <td className="px-3 py-1.5 tabular">{cycleText(s)}</td>
                      <td className="px-3 py-1.5 text-xs text-gray-500">{s.source === 'controle_ciclo' ? 'Controle de Ciclo' : s.source === 'planilha_pcp' ? 'Planilha do PCP' : 'digitado'}</td>
                      {o.canEditStandards && (
                        <td className="px-2 py-1.5 text-right">
                          <button type="button" title="Tirar este PN desta máquina" disabled={remove.isPending}
                            onClick={(e) => { e.stopPropagation(); if (window.confirm(`Tirar o PN ${s.pn} da máquina ${s.machine}? O ciclo dele nesta máquina deixa de valer (os apontamentos já feitos não mudam).`)) remove.mutate(s); }}
                            className="rounded p-1 text-gray-400 hover:bg-red-50 hover:text-red-700"><Trash2 className="h-4 w-4" /></button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Card>
    </>
  );
}

interface PcpPreview {
  sheets: string[]; total: number; added: number; updated: number; same: number; manual: number;
  outside: { machine: string; n: number }[];
  mismatches: { machine: string; pn: string; cycleSeconds: number; cavities: number; perHour: number }[];
  examples: { machine: string; pn: string; cycleSeconds: number; cavities: number; before: { cycleSeconds: number; cavities: number; source: string } | null }[];
}
/** standard cycles and cavities from the PCP spreadsheet "PLANEJAMENTO APONTAMENTO …": check first, then import */
function PcpImportModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<PcpPreview | null>(null);
  const [done, setDone] = useState<PcpPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const send = async (commit: boolean) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    setBusy(true); setError(null);
    try {
      const r = await post<PcpPreview>(`/api/producao/padroes/importar-planilha?commit=${commit ? 1 : 0}`, fd);
      if (commit) { setDone(r); qc.invalidateQueries({ queryKey: ['producao'] }); } else setPreview(r);
    } catch (e) { setError(errorMessage(e)); setPreview(null); } finally { setBusy(false); }
  };
  const p = done ?? preview;
  return (
    <Modal open onClose={onClose} title="Importar ciclos da planilha do PCP" wide
      footer={done ? <Button kind="primary" onClick={onClose}>Fechar</Button> : <>
        <Button onClick={onClose}>Cancelar</Button>
        {preview ? <Button kind="primary" loading={busy} disabled={!preview.added && !preview.updated} onClick={() => send(true)}>Importar {preview.added + preview.updated}</Button>
          : <Button kind="primary" loading={busy} disabled={!file} onClick={() => send(false)}>Conferir planilha</Button>}
      </>}>
      <div className="space-y-3 text-sm">
        <p className="text-gray-600">Envie a planilha "PLANEJAMENTO APONTAMENTO" (.xlsm). São lidas as abas com máquina, part number, ciclo e cavidade (a base de produtos e o planejamento do dia; o planejamento vence, porque é a máquina usada de fato). Ciclo digitado à mão não é trocado. Nada é apagado.</p>
        {!done && <input type="file" accept=".xlsx,.xlsm" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null); }} />}
        {error && <p className="text-red-700">{error}</p>}
        {p && (
          <div className="space-y-2 rounded-lg border border-gray-200 bg-gray-50 p-3">
            {done && <p className="flex items-center gap-1.5 font-semibold text-emerald-700"><CheckCircle2 className="h-4 w-4" />Importado.</p>}
            <p><b>{p.total}</b> linhas de ciclo nas abas {p.sheets.join(' e ')}: <b>{p.added}</b> novos, <b>{p.updated}</b> com ciclo ou cavidade diferente, {p.same} iguais{p.manual ? `, ${p.manual} digitados à mão (mantidos)` : ''}.</p>
            {p.examples.length > 0 && (
              <div>
                <div className="text-xs font-semibold uppercase text-gray-500">Mudanças (exemplos)</div>
                <ul className="text-xs">{p.examples.map((x) => (
                  <li key={x.machine + x.pn}>Máq. {x.machine} · {x.pn}: {x.before ? `${x.before.cycleSeconds} s × ${x.before.cavities}` : 'novo'} → <b>{x.cycleSeconds} s × {x.cavities}</b></li>
                ))}</ul>
              </div>
            )}
            {p.mismatches.length > 0 && (
              <p className="text-xs text-amber-800">Na planilha, "peças por hora" não bate com ciclo × cavidades em: {p.mismatches.map((m) => `${m.machine} PN ${m.pn} (${m.cycleSeconds} s × ${m.cavities} = ${Math.floor((3600 / m.cycleSeconds) * m.cavities + 1e-9)}/h, planilha ${m.perHour}/h)`).join('; ')}. Usei ciclo × cavidades.</p>
            )}
            {p.outside.length > 0 && (
              <p className="text-xs text-gray-500">Fora das máquinas cadastradas (não entram): {p.outside.map((o) => `${o.machine} (${o.n})`).join(', ')}.</p>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ rodada da hora */

interface RoundRow {
  machine: string; pn: string; source: 'plano' | 'setup'; op: string | null;
  setup: { status: string; startedAt: string; user: string | null } | null;
  cycleSeconds: number | null; cavities: number | null; perHour: number | null; entry: Entry | null;
  /** horário de carregamento do PCP */
  dueAt?: string | null;
  /** the plan as the leader sees it: priority sequence (1 = most urgent), "crítico", "começa às", the shift's quantity */
  seq?: number | null; critical?: boolean; note?: string | null; startTime?: string | null;
  plannedShift?: number | null; producedShift?: number;
  /** stops already registered on the machine in the hour (OS/OA with the machine stopped, setups) */
  stops?: { source: StopSource; ref: string; label: string; start: number; end: number }[];
  /** OS/OA in the hour with the machine running: they do not explain lost pieces */
  running?: { source: StopSource; ref: string; label: string; start: number; end: number }[];
  /** meal told in an earlier hour of the machine that reaches into this one */
  meal?: { start: string; end: string } | null;
  /** co-produtos: the main PN this one comes out with, or the co-products that come out with this one */
  coOf?: string | null;
  coProducts?: string[];
}
interface Round {
  start: string; end: string; shift: { name: string; index: number; date: string } | null;
  plan: { date: string; uploadedAt: string; by: string; sameDay: boolean } | null;
  setup: { ok: boolean; error: string | null } | null;
  rows: RoundRow[]; extra: Entry[]; pending: number; isLatest: boolean;
}
/** "11:40"–"12:10" told in the hour that starts at `ref` → real instants (the 3º turno crosses midnight) */
function mealInterval(m: { from: string; to: string }, ref: string) {
  const base = DateTime.fromISO(ref, { zone: zone() });
  const at = (t: string) => {
    const [h, mi] = t.split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(mi)) return null;
    let d = base.set({ hour: h, minute: mi, second: 0, millisecond: 0 });
    if (d < base.minus({ hours: 12 })) d = d.plus({ days: 1 });
    if (d > base.plus({ hours: 12 })) d = d.minus({ days: 1 });
    return d;
  };
  const a = at(m.from), b0 = at(m.to);
  if (!a || !b0) return null;
  const b = b0 <= a ? b0.plus({ days: 1 }) : b0;
  if (b.diff(a, 'hours').hours > 4) return null;
  return { start: a.toJSDate(), end: b.toJSDate() };
}
const rowKey = (r: { machine: string; pn: string }) => `${r.machine}|${r.pn}`;

interface PlanPreview {
  date: string; fileName: string; machinesPerShift: number[];
  running: { machine: string; pn: string; shifts: number[] }[]; stopped: string[]; outside: string[];
  cycles: { added: number; updated: number; same: number; manual: number; mismatches: { machine: string; pn: string }[] };
}
function PlanUploadModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [date, setDate] = useState('');
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const send = async (commit: boolean) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    setBusy(true); setError(null);
    try {
      const r = await post<PlanPreview>(`/api/producao/planejamento${qs({ commit: commit ? 1 : 0, date: date || undefined })}`, fd);
      setPreview(r);
      if (!date) setDate(r.date);
      if (commit) { setDone(true); qc.invalidateQueries({ queryKey: ['producao'] }); }
    } catch (e) { setError(errorMessage(e)); setPreview(null); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} title="Planejamento do dia (PCP)" wide
      footer={done ? <Button kind="primary" onClick={onClose}>Fechar</Button> : <>
        <Button onClick={onClose}>Cancelar</Button>
        {preview ? <Button kind="primary" loading={busy} onClick={() => send(true)}>Usar este planejamento</Button>
          : <Button kind="primary" loading={busy} disabled={!file} onClick={() => send(false)}>Conferir planilha</Button>}
      </>}>
      <div className="space-y-3 text-sm">
        <p className="text-gray-600">Envie a planilha "PLANEJAMENTO APONTAMENTO" do dia (.xlsm). A aba PLANEJAMENTO diz o PN de cada máquina em cada turno (T1, T2, T3; "X" = não roda). Pode enviar de novo quando o plano mudar: vale o último envio do dia. Os ciclos e cavidades também são atualizados.</p>
        {!done && (
          <div className="flex flex-wrap items-end gap-3">
            <input type="file" accept=".xlsx,.xlsm" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null); setDate(''); }} />
            <Field label="Dia do planejamento" hint="Lido do nome do arquivo; troque se precisar"><Input type="date" value={date} onChange={(e) => { setDate(e.target.value); setPreview(null); }} /></Field>
          </div>
        )}
        {error && <p className="text-red-700">{error}</p>}
        {preview && (
          <div className="space-y-2 rounded-lg border border-gray-200 bg-gray-50 p-3">
            {done && <p className="flex items-center gap-1.5 font-semibold text-emerald-700"><CheckCircle2 className="h-4 w-4" />Planejamento de {DateTime.fromISO(preview.date).toFormat('dd/MM/yyyy')} em uso.</p>}
            <p>Dia <b>{DateTime.fromISO(preview.date).toFormat('dd/MM/yyyy')}</b>: {preview.machinesPerShift.map((n, i) => `${n} máquinas no ${i + 1}º turno`).join(' · ')}.</p>
            <ul className="grid gap-x-4 text-xs sm:grid-cols-2">
              {preview.running.map((x) => <li key={x.machine + x.pn}>Máq. <b>{x.machine}</b> · {x.pn} · T{x.shifts.join(', T')}</li>)}
            </ul>
            {preview.stopped.length > 0 && <p className="text-xs text-gray-500">Paradas no plano (X): {preview.stopped.join(', ')}.</p>}
            {preview.outside.length > 0 && <p className="text-xs text-gray-500">Fora das máquinas cadastradas: {preview.outside.join(', ')}.</p>}
            <p className="text-xs text-gray-600">Ciclos: {preview.cycles.added} novos, {preview.cycles.updated} atualizados, {preview.cycles.same} iguais{preview.cycles.manual ? `, ${preview.cycles.manual} digitados à mão mantidos` : ''}.</p>
          </div>
        )}
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ tablet: a hora, máquina por máquina */

/** quick answers, the same the Controle de Setup offers for a stop after the setup */
/** a mouse means a computer with a keyboard: there the field takes focus; on the tablet the on-screen keypad is used */
const hasKeyboard = () => { try { return window.matchMedia('(pointer: fine)').matches; } catch { return false; } };
const QUICK_REASONS = ['Falta de M.O', 'Falta de embalagem', 'Falta de componente', 'Refeição', 'Manutenção', 'Ajuste de processo'];

/**
 * The hour, one machine + PN at a time (João, 27/11/2026): the system brings the machine and the PN, the leader types
 * the pieces, the system compares with the meta and the stops, the leader answers the reason when the time is not
 * justified, and only then the next machine comes. No list on the screen.
 */
function TabletRound({ onNeedPlan }: { onNeedPlan: () => void }) {
  const [end, setEnd] = useState<string | null>(null);
  const [cur, setCur] = useState<string | null>(null);
  const round = useQuery<Round>({
    queryKey: ['producao', 'rodada', end],
    queryFn: () => get(`/api/producao/rodada${qs({ end: end ?? undefined })}`),
  });
  const d = round.data;
  const rows = d?.rows ?? [];
  const done = rows.filter((r) => r.entry).length;
  const staff = useStaff(d?.shift?.date, !!d?.shift);
  const staffShift = d?.shift ? staff.data?.shifts[d.shift.index - 1] : undefined;
  const uncovered = new Set((staffShift?.machines ?? []).filter((m) => !m.covered).map((m) => m.machine));
  // João, 01/12/2026: the leader picks the machine on a grid (like the panel) and it opens to report; null = the grid
  const row = cur ? rows.find((r) => rowKey(r) === cur) ?? null : null;
  const index = row ? rows.indexOf(row) : -1;
  const go = (hours: number) => { if (d) { setCur(null); setEnd(DateTime.fromISO(d.end, { zone: zone() }).plus({ hours }).toISO()); } };
  // after a machine: its other PN still to report, else back to the grid
  const sameMachine = row ? rows.filter((r) => r.machine === row.machine) : [];
  const next = () => {
    const other = sameMachine.find((r) => r !== row && !r.entry);
    setCur(other ? rowKey(other) : null);
  };
  const open = (machine: string) => {
    const own = rows.filter((r) => r.machine === machine);
    setCur(rowKey(own.find((r) => !r.entry) ?? own[0]));
  };

  if (round.isLoading) return <Spinner />;
  if (round.error) return <ErrorBox error={round.error} onRetry={() => round.refetch()} />;
  if (!d) return null;
  const counts = (s: CheckStatus) => rows.filter((r) => r.entry?.status === s).length;
  return (
    <section className="mx-auto max-w-2xl space-y-3">
      <div className="rounded-xl border border-gray-200 bg-white px-4 py-3">
        <div className="flex items-center gap-3">
          <Button onClick={() => go(-1)} aria-label="Hora anterior" className="!px-3 !py-3"><ChevronLeft className="h-6 w-6" /></Button>
          <div className="min-w-0 flex-1 text-center">
            <HourPicker end={d.end} onPick={(iso) => { setCur(null); setEnd(iso); }} />
            <div className="text-sm text-gray-500">{d.shift ? d.shift.name : 'fora do turno'}{d.isLatest ? ' · última hora fechada' : ''}</div>
          </div>
          <Button onClick={() => go(1)} disabled={d.isLatest} aria-label="Próxima hora" className="!px-3 !py-3"><ChevronRight className="h-6 w-6" /></Button>
        </div>
        {rows.length > 0 && (
          <div className="mt-2">
            <div className="mb-1 flex justify-between text-sm text-gray-600"><span>{done} de {rows.length} apontadas</span>
              {d.plan && !d.plan.sameDay && <span className="text-amber-700">planejamento de {DateTime.fromISO(d.plan.date).toFormat('dd/MM')}</span>}</div>
            <div className="h-2 overflow-hidden rounded-full bg-gray-100"><div className="h-full bg-brand-600" style={{ width: `${(done / rows.length) * 100}%` }} /></div>
          </div>
        )}
      </div>

      {!d.shift ? (
        <Empty>Essa hora está fora dos turnos.</Empty>
      ) : !d.plan ? (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-6 text-center">
          <p className="text-lg font-semibold text-amber-900">Nenhum planejamento do PCP para este dia.</p>
          <p className="mb-3 text-sm text-amber-800">Importe a planilha do dia para as máquinas virem prontas.</p>
          <Button kind="primary" onClick={onNeedPlan}><Upload className="h-4 w-4" />Ir para Planejamento</Button>
        </div>
      ) : rows.length === 0 ? (
        <Empty>Nenhuma máquina planejada para este turno.</Empty>
      ) : !row ? (
        <>
          {done === rows.length
            ? <p className="flex items-center justify-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 py-3 text-lg font-bold text-emerald-700"><CheckCircle2 className="h-6 w-6" />Hora completa · {counts('meta')} na meta · {counts('justificada')} justificadas · {counts('divergencia')} não justificadas</p>
            : <p className="text-center text-sm text-gray-600">Escolha o horário no topo e toque na máquina para lançar.</p>}
          {d.shift && staff.data && <HeadcountBar staff={staff.data} shift={d.shift.index} />}
          <MachineGrid rows={rows} onPick={open} uncovered={uncovered} />
        </>
      ) : (
        <>
          <Button onClick={() => setCur(null)} className="!py-3"><ChevronLeft className="h-5 w-5" />Todas as máquinas</Button>
          <Step key={rowKey(row) + d.end} r={row} round={d} position={sameMachine.indexOf(row) + 1} total={sameMachine.length}
            nextLabel={sameMachine.some((r) => r !== row && !r.entry) ? 'Próximo PN desta máquina' : 'Voltar às máquinas'}
            onNext={next} onBack={sameMachine.indexOf(row) > 0 ? () => setCur(rowKey(sameMachine[sameMachine.indexOf(row) - 1])) : undefined} onSaved={() => setCur(rowKey(row))} />
        </>
      )}
    </section>
  );
}

/**
 * João, 01/12/2026: the leader picks which hour to report (for now any closed hour of the last 24 h), on top of the
 * machine grid. The arrows still move one hour at a time.
 */
function HourPicker({ end, onPick }: { end: string; onPick: (iso: string) => void }) {
  const latest = DateTime.now().setZone(zone()).startOf('hour');
  const opts = Array.from({ length: 24 }, (_, i) => latest.minus({ hours: i }));
  const cur = DateTime.fromISO(end, { zone: zone() });
  const has = opts.some((o) => +o === +cur);
  const label = (e: DateTime) => `${e.minus({ hours: 1 }).toFormat('HH:mm')}–${e.toFormat('HH:mm')}${e.hasSame(latest, 'day') ? '' : ` (${e.minus({ hours: 1 }).toFormat('dd/MM')})`}`;
  return (
    <select aria-label="Horário a lançar" value={cur.toISO() ?? ''} onChange={(x) => onPick(x.target.value)}
      className="w-full rounded-lg border-0 bg-transparent text-center text-2xl font-bold tabular text-gray-900 focus:ring-2 focus:ring-brand-500">
      {!has && <option value={cur.toISO() ?? ''}>{label(cur)}</option>}
      {opts.map((o) => <option key={+o} value={o.toISO() ?? ''}>{label(o)}</option>)}
    </select>
  );
}

/** one machine + PN: type the pieces, see the comparison, save, answer the reason, next */
/** the machines of the hour as cards, like the panel: gray = still to report; green / amber / red = result */
/** priority of a machine's lines: "crítico" first, then the PCP sequence (1 = most urgent), then no priority */
const rankOf = (ls: RoundRow[]) => Math.min(...ls.map((r) => (r.critical ? 0 : 0.5) + (r.seq ?? 100)));
const nf = (n: number) => Math.floor(n + 1e-9).toLocaleString('pt-BR');

/**
 * The machines of the hour as cards, like the panel, carrying the PCP plan (João, 01/12/2026): the leader reports and
 * also sees what is critical, the priority, the times ("começa às", "carregar até") and programado × feito in the shift.
 */
function MachineGrid({ rows, onPick, uncovered }: { rows: RoundRow[]; onPick: (machine: string) => void; uncovered?: Set<string> }) {
  const [sort, setSort] = useState<'maquina' | 'prioridade'>(() => { try { return localStorage.getItem('fr.grid.sort') === 'prioridade' ? 'prioridade' : 'maquina'; } catch { return 'maquina'; } });
  const pick = (v: 'maquina' | 'prioridade') => { setSort(v); try { localStorage.setItem('fr.grid.sort', v); } catch { /* ignore */ } };
  let machines = [...new Set(rows.map((r) => r.machine))];
  if (sort === 'prioridade') machines = [...machines].sort((a, b) => rankOf(rows.filter((r) => r.machine === a)) - rankOf(rows.filter((r) => r.machine === b)));
  const tone = (ls: RoundRow[]) => {
    if (ls.some((r) => !r.entry)) return ls.some((r) => r.entry) ? 'partial' : 'todo';
    return ls.some((r) => r.entry!.status === 'divergencia') ? 'divergencia' : ls.some((r) => r.entry!.status === 'justificada') ? 'justificada' : 'meta';
  };
  const style = {
    todo: 'bg-white ring-gray-200 hover:ring-brand-400', partial: 'bg-white ring-brand-300 hover:ring-brand-500',
    meta: 'bg-emerald-50 ring-emerald-300', justificada: 'bg-amber-50 ring-amber-300', divergencia: 'bg-red-50 ring-red-300',
  } as const;
  const label = { todo: 'Lançar', partial: 'Falta PN', meta: 'Na meta', justificada: 'Justificado', divergencia: 'Não justificado' } as const;
  const chip = { todo: 'bg-brand-600 text-white', partial: 'bg-brand-100 text-brand-800', meta: 'bg-emerald-600 text-white', justificada: 'bg-amber-500 text-white', divergencia: 'bg-red-600 text-white' } as const;
  const own = rows.filter((r) => !r.coOf);
  const planned = own.reduce((a, r) => a + (r.plannedShift ?? 0), 0);
  const produced = own.reduce((a, r) => a + (r.producedShift ?? 0), 0);
  const urgent = new Set(rows.filter((r) => r.critical || (r.seq != null && r.seq <= 10)).map((r) => r.machine)).size;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-sm text-gray-700">
        <span><b className="tabular text-gray-900">{machines.length}</b> máquinas no plano</span>
        {urgent > 0 && <span className="font-semibold text-red-700">{urgent} com prioridade</span>}
        {planned > 0 && <span>turno: <b className="tabular text-gray-900">{nf(produced)}</b> de {nf(planned)} pç programadas</span>}
        <div className="ml-auto flex overflow-hidden rounded-lg border border-gray-300 text-xs font-semibold">
          {(['maquina', 'prioridade'] as const).map((v) => (
            <button key={v} type="button" onClick={() => pick(v)} className={cx('px-3 py-1.5', sort === v ? 'bg-gray-900 text-white' : 'bg-white text-gray-700')}>
              {v === 'maquina' ? 'Por máquina' : 'Por prioridade'}
            </button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {machines.map((m) => {
          const ls = rows.filter((r) => r.machine === m);
          const t = tone(ls);
          const meta = ls.reduce((a, r) => a + (r.cycleSeconds && !r.coOf ? (3600 / r.cycleSeconds) * (r.cavities ?? 1) : 0), 0);
          const made = ls.filter((r) => r.entry && !r.coOf).reduce((a, r) => a + (r.entry!.quantity ?? 0), 0);
          const urgentCard = ls.some((r) => r.critical || (r.seq != null && r.seq <= 10));
          return (
            <button key={m} type="button" onClick={() => onPick(m)} className={cx('flex min-h-[8.5rem] flex-col rounded-2xl p-3 text-left ring-2 transition', style[t], urgentCard && t === 'todo' && 'ring-red-300')}>
              <div className="flex items-start justify-between gap-2">
                <span className="text-3xl font-bold leading-none text-gray-900">{m}</span>
                <span className={cx('rounded-full px-2 py-0.5 text-xs font-bold', chip[t])}>{label[t]}</span>
              </div>
              <div className="mt-2 space-y-1.5">
                {ls.map((r) => {
                  const pct = r.plannedShift ? Math.min(100, ((r.producedShift ?? 0) / r.plannedShift) * 100) : 0;
                  return (
                    <div key={r.pn} className="min-w-0">
                      <div className="flex items-center gap-1 font-mono text-xs text-gray-600">
                        {r.entry ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" /> : <span className="h-3.5 w-3.5 shrink-0 rounded-full border-2 border-gray-300" />}
                        <span className="truncate">{r.pn}</span>
                        {r.critical && <span className="shrink-0 rounded bg-red-600 px-1 font-sans text-[10px] font-bold text-white">CRÍTICO</span>}
                        {r.seq != null && <span className={cx('shrink-0 rounded px-1 font-sans text-[10px] font-bold', r.seq <= 10 ? 'bg-red-100 text-red-800' : 'bg-gray-100 text-gray-700')} title="Prioridade do PCP (1 = mais urgente)">#{r.seq}</span>}
                      </div>
                      {!r.coOf && r.plannedShift ? (
                        <div className="mt-0.5 pl-[1.125rem]">
                          <div className="flex justify-between text-[11px] text-gray-500"><span>turno</span><span className="tabular"><b className="text-gray-800">{nf(r.producedShift ?? 0)}</b> / {nf(r.plannedShift)}</span></div>
                          <div className="h-1 overflow-hidden rounded-full bg-gray-200"><div className="h-full bg-brand-500" style={{ width: `${pct}%` }} /></div>
                        </div>
                      ) : null}
                      {(r.startTime || r.dueAt) && (
                        <div className="mt-0.5 flex flex-wrap gap-1 pl-[1.125rem] text-[10px] font-semibold">
                          {r.startTime && <span className="rounded bg-sky-100 px-1 text-sky-800">começa {r.startTime}</span>}
                          {r.dueAt && <span className="rounded bg-orange-100 px-1 text-orange-800">carregar até {hm(r.dueAt)}</span>}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              <div className="mt-auto pt-2 text-sm text-gray-600">
                {ls.some((r) => r.entry) ? <><b className="text-gray-900 tabular">{Math.round(made)}</b>{meta ? ` de ${Math.floor(meta + 1e-9)}` : ''} pç na hora</> : meta ? <>meta <b className="text-gray-900 tabular">{Math.floor(meta + 1e-9)}</b> pç/h</> : <span className="text-amber-700">sem ciclo</span>}
                {ls.some((r) => r.setup && r.setup.status !== 'Finalizado') && <span className="ml-1 rounded bg-violet-100 px-1 text-[11px] font-semibold text-violet-800">em setup</span>}
                {uncovered?.has(m) && <span className="ml-1 rounded bg-red-100 px-1 text-[11px] font-semibold text-red-800" title="Pela prioridade do PCP e os operadores informados, esta máquina fica sem operador">sem operador</span>}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Step({ r, round, position, total, nextLabel = 'Próxima máquina', onNext, onBack, onSaved }: { r: RoundRow; round: Round; position: number; total: number; nextLabel?: string; onNext: () => void; onBack?: () => void; onSaved: () => void }) {
  const qc = useQueryClient();
  const [qty, setQty] = useState('');
  // meal by its times (it does not always start on the hour); one told in the previous hour comes filled in
  // meal and stops are the machine's: another PN of the machine already reported in the hour brings them (and they
  // cannot be told differently here)
  const sib = round.rows.find((o) => o !== r && o.machine === r.machine && o.entry)?.entry ?? null;
  const [meal, setMeal] = useState<{ from: string; to: string } | null>(() =>
    sib?.breakStart && sib.breakEnd ? { from: hm(sib.breakStart), to: hm(sib.breakEnd) } : r.meal ? { from: hm(r.meal.start), to: hm(r.meal.end) } : null);
  const mealIso = meal ? mealInterval(meal, round.start) : null;
  // the machine stood still part of the hour for a reason with no OS/OA/setup (João: it can produce some and stop)
  const [stop, setStop] = useState<{ reason: string; min: string } | null>(() =>
    sib?.otherStopMinutes && sib.otherStopReason !== NO_PROGRAM_REASON ? { reason: sib.otherStopReason ?? '', min: String(sib.otherStopMinutes) } : null);
  const stopMinN = stop && stop.reason ? Number(stop.min) || 0 : 0;
  const brk = mealIso ? Math.round(Math.max(0, Math.min(+mealIso.end, +new Date(round.end)) - Math.max(+mealIso.start, +new Date(round.start))) / 60_000) : 0;
  const [err, setErr] = useState<string | null>(null);
  const e = r.entry;
  const press = (k: string) => setQty((cur) => (k === '⌫' ? cur.slice(0, -1) : k === 'C' ? '' : (cur + k).replace(/^0+(?=\d)/, '').slice(0, 6)));
  // co-products of this PN still to report in the hour: same shots, so they go with the same quantity (João, 01/12/2026)
  const coRows = round.rows.filter((o) => o !== r && o.machine === r.machine && !o.entry && (r.coProducts ?? []).includes(o.pn));
  const [withCo, setWithCo] = useState(true);
  // nothing programmed on the machine in the hour: planned time off for all its PNs still to report, not scrap
  const pending = round.rows.filter((o) => o.machine === r.machine && !o.entry);
  const noProgram = useMutation({
    mutationFn: () => post<{ saved: number; errors: { erro: string }[] }>('/api/producao/rodada', {
      start: round.start, end: round.end,
      items: pending.map((x) => ({ machine: x.machine, pn: x.pn, quantity: 0, otherStopMinutes: Math.round((+new Date(round.end) - +new Date(round.start)) / 60_000), otherStopReason: NO_PROGRAM_REASON })),
    }),
    onSuccess: async (x) => { setErr(x.errors[0]?.erro ?? null); onSaved(); await qc.invalidateQueries({ queryKey: ['producao'] }); },
  });
  const save = useMutation({
    mutationFn: () => {
      const common = { quantity: Number(qty), breakMinutes: brk, ...(mealIso ? { breakStart: mealIso.start.toISOString(), breakEnd: mealIso.end.toISOString() } : {}), ...(stopMinN > 0 ? { otherStopMinutes: stopMinN, otherStopReason: stop!.reason } : {}) };
      return post<{ saved: number; errors: { erro: string }[] }>('/api/producao/rodada', {
        start: round.start, end: round.end, items: [r, ...(withCo ? coRows : [])].map((x) => ({ machine: x.machine, pn: x.pn, ...common })),
      });
    },
    onSuccess: async (x) => { setErr(x.errors[0]?.erro ?? null); onSaved(); await qc.invalidateQueries({ queryKey: ['producao'] }); },
  });
  const meta = r.perHour != null ? Math.floor((r.perHour * (60 - brk)) / 60) : null;
  // the procedure: an unjustified time needs its reason before moving on
  const blocked = !!e && e.status === 'divergencia' && !e.reason;
  useEffect(() => {
    if (!e || blocked) return;
    const onKey = (x: KeyboardEvent) => { if (x.key === 'Enter' && !(x.target instanceof HTMLInputElement)) onNext(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [e, blocked, onNext]);

  return (
    <div className="overflow-hidden rounded-xl border-2 border-gray-200 bg-white">
      <div className="flex items-start justify-between gap-3 border-b border-gray-100 px-5 py-4">
        <div>
          <div className="text-4xl font-bold leading-none text-gray-900">Máq. {r.machine}</div>
          <div className="mt-2 text-xl font-semibold text-gray-700">PN {r.pn}</div>
          <div className="mt-1 flex flex-wrap gap-2 text-sm text-gray-500">
            {meta != null ? <span>meta da hora <b className="text-gray-800">{n0(meta)} pç</b></span> : <span className="text-amber-700">sem ciclo padrão</span>}
            {r.source === 'setup' && <span className="rounded bg-violet-100 px-1.5 text-xs font-semibold leading-5 text-violet-800">PN do último setup</span>}
            {r.coOf && <span className="rounded bg-sky-100 px-1.5 text-xs font-semibold leading-5 text-sky-800">co-produto de {r.coOf}</span>}
            {r.dueAt && <span className="rounded bg-amber-100 px-1.5 text-xs font-semibold leading-5 text-amber-900" title="Horário de carregamento informado pelo PCP">carregar até {DateTime.fromISO(r.dueAt).setZone(tz()).toFormat(DateTime.fromISO(r.dueAt).setZone(tz()).hasSame(DateTime.now().setZone(tz()), 'day') ? 'HH:mm' : "dd/MM 'às' HH:mm")}</span>}
            {r.setup && r.setup.status !== 'Finalizado' && <span className="rounded bg-violet-100 px-1.5 text-xs font-semibold leading-5 text-violet-800">em setup desde {hm(r.setup.startedAt)}</span>}
          </div>
        </div>
        <span className="shrink-0 rounded-full bg-gray-100 px-3 py-1 text-sm font-semibold text-gray-600">{position} de {total}</span>
      </div>

      <div className="space-y-4 p-5">
        <RunningOrders r={r} />
        {e ? (
          <MachineResult e={e} />
        ) : (
          <>
            <label className="flex items-center justify-between gap-3 rounded-xl border-2 border-brand-600 px-4 py-3 focus-within:ring-4 focus-within:ring-brand-100">
              <span className="text-base text-gray-600">Peças produzidas</span>
              <input autoFocus={hasKeyboard()} inputMode="numeric" pattern="[0-9]*" autoComplete="off" aria-label="Peças produzidas" placeholder="0"
                value={qty} onChange={(x) => setQty(x.target.value.replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, 6))}
                onKeyDown={(x) => { if (x.key === 'Enter' && qty !== '' && !save.isPending && (!stop || (stop.reason && Number(stop.min) > 0))) save.mutate(); }}
                className="w-40 min-w-0 bg-transparent text-right text-5xl font-bold tabular text-gray-900 outline-none placeholder:text-gray-300" />
            </label>
            {qty !== '' && <LivePreview r={r} round={round} qty={qty} brk={brk} other={stopMinN > 0 ? { minutes: stopMinN, reason: stop!.reason, ref: 'novo' } : null} />}
            {coRows.length > 0 && (
              <label className="flex items-start gap-3 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-base text-sky-900">
                <input type="checkbox" checked={withCo} onChange={(x) => setWithCo(x.target.checked)} className="mt-1 h-5 w-5" />
                <span>Salvar também o{coRows.length > 1 ? 's' : ''} co-produto{coRows.length > 1 ? 's' : ''} <b>{coRows.map((o) => o.pn).join(', ')}</b> com a mesma quantidade
                  <span className="block text-sm text-sky-700">saem na mesma batida; se algum teve quantidade diferente, desmarque e aponte separado</span></span>
              </label>
            )}
            {sib ? (
              <p className="rounded-xl bg-gray-50 px-4 py-3 text-sm text-gray-700">Refeição e paradas já informadas nesta hora para a máquina {r.machine} (PN {sib.pn}): valem para este PN também. Para mudar, corrija na Conferência.</p>
            ) : (
            <>
            <div>
              <div className="mb-1.5 text-sm font-medium text-gray-700">Parou para refeição nesta hora?</div>
              <div className="grid grid-cols-2 gap-2">
                {[false, true].map((on) => (
                  <button key={String(on)} onClick={() => setMeal(on ? (meal ?? { from: hm(round.start), to: DateTime.fromISO(round.start, { zone: zone() }).plus({ minutes: 30 }).toFormat('HH:mm') }) : null)}
                    className={cx('rounded-xl border-2 py-3 text-lg font-semibold', !!meal === on ? 'border-brand-600 bg-brand-600 text-white' : 'border-gray-300 bg-white text-gray-800')}>
                    {on ? 'Sim' : 'Não'}
                  </button>
                ))}
              </div>
              {meal && (
                <div className="mt-2 flex flex-wrap items-end gap-3 rounded-xl bg-gray-50 p-3">
                  <label className="text-sm text-gray-600">Início<Input type="time" value={meal.from} onChange={(x) => setMeal({ ...meal, from: x.target.value })} className="mt-0.5 !w-32 text-lg font-semibold" /></label>
                  <label className="text-sm text-gray-600">Fim<Input type="time" value={meal.to} onChange={(x) => setMeal({ ...meal, to: x.target.value })} className="mt-0.5 !w-32 text-lg font-semibold" /></label>
                  <p className="pb-2 text-sm text-gray-700">
                    {mealIso ? <>conta <b>{brk} min</b> nesta hora{+mealIso.end > +new Date(round.end) ? '; o resto vai para a próxima hora' : ''}</> : <span className="text-red-700">o fim precisa ser depois do início</span>}
                    {r.meal && <span className="block text-xs text-gray-500">informada na hora anterior</span>}
                  </p>
                </div>
              )}
            </div>
            <div>
              <div className="mb-1.5 text-sm font-medium text-gray-700">Parou por falta de algo ou ajuste sem OA nesta hora?</div>
              <div className="grid grid-cols-2 gap-2">
                {[false, true].map((on) => (
                  <button key={String(on)} onClick={() => setStop(on ? (stop ?? { reason: '', min: '' }) : null)}
                    className={cx('rounded-xl border-2 py-3 text-lg font-semibold', !!stop === on ? 'border-brand-600 bg-brand-600 text-white' : 'border-gray-300 bg-white text-gray-800')}>
                    {on ? 'Sim' : 'Não'}
                  </button>
                ))}
              </div>
              {stop && (r.stops ?? []).length > 0 && <div className="mt-2"><DuplicateStopNote stops={r.stops!} /></div>}
              {stop && <div className="mt-2"><StopPicker reason={stop.reason} setReason={(x) => setStop({ ...stop, reason: x })} minutes={stop.min} setMinutes={(x) => setStop({ ...stop, min: x })} big /></div>}
            </div>
            {qty === '' && (
              <button onClick={() => { if (window.confirm(`A máquina ${r.machine} ficou sem programação a hora toda? A hora sai do tempo planejado${pending.length > 1 ? ` (para os ${pending.length} PNs dela)` : ''}, sem refugo.`)) noProgram.mutate(); }}
                disabled={noProgram.isPending} className="w-full rounded-xl border-2 border-dashed border-gray-300 py-3 text-base font-semibold text-gray-600">
                Máquina sem programação nesta hora
              </button>
            )}
            </>
            )}
            <div className="grid grid-cols-3 gap-2">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'].map((k) => (
                <button key={k} onClick={() => press(k)} aria-label={k === '⌫' ? 'Apagar' : k === 'C' ? 'Limpar' : k}
                  className="rounded-xl border border-gray-300 bg-white py-4 text-3xl font-semibold text-gray-900 active:bg-gray-100">{k}</button>
              ))}
            </div>
            {(err || save.error) && <p className="text-sm text-red-700">{err ?? errorMessage(save.error)}</p>}
          </>
        )}
      </div>

      <div className="flex gap-2 border-t border-gray-100 p-3">
        {onBack && <Button onClick={onBack} aria-label="Máquina anterior" className="!px-3 !py-4"><ChevronLeft className="h-5 w-5" /></Button>}
        {e ? (
          <Button kind="primary" disabled={blocked} onClick={onNext} className="flex-1 !py-4 text-lg">
            {blocked ? 'Informe o motivo para seguir' : <>{nextLabel}<ChevronRight className="h-5 w-5" /></>}
          </Button>
        ) : (
          <>
            <Button onClick={onNext} className="!py-4">Voltar</Button>
            <Button kind="primary" disabled={qty === '' || (!!stop && !(stop.reason && Number(stop.min) > 0))} loading={save.isPending} onClick={() => save.mutate()} className="flex-1 !py-4 text-lg">
              <Save className="h-5 w-5" />Salvar e comparar
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * OS/OA of the machine in the hour opened as "machine running": they do not explain lost pieces. When the machine did
 * stop, the leader says so here and the order counts as a stop (João, 01/12/2026).
 */
function RunningOrders({ r }: { r: RoundRow }) {
  const qc = useQueryClient();
  const stop = useMutation({
    mutationFn: (ref: string) => post('/api/producao/ordem-parou', { ref }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['producao'] }),
  });
  if (!r.running?.length) return null;
  return (
    <div className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-3">
      {r.running.map((o) => (
        <div key={o.ref} className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 text-sm text-amber-900"><b>{o.label}</b><span className="block text-xs text-amber-800">{hm(new Date(o.start).toISOString())}–{hm(new Date(o.end).toISOString())} · aberta com a máquina rodando: não conta como parada</span></p>
          <Button size="sm" loading={stop.isPending && stop.variables === o.ref}
            onClick={() => { if (window.confirm(`A máquina ${r.machine} ficou parada durante a ${o.ref}? O tempo dela passa a contar como parada (fica registrado no histórico da ordem).`)) stop.mutate(o.ref); }}>
            Essa ordem parou a máquina
          </Button>
        </div>
      ))}
      {stop.error && <p className="text-sm text-red-700">{errorMessage(stop.error)}</p>}
    </div>
  );
}

/** a stop told by hand while an OS/OA/setup already stopped the machine in the hour: it may be the same one */
function DuplicateStopNote({ stops }: { stops: { source: StopSource; ref: string; label: string }[] }) {
  return (
    <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-300">
      Já conta como parada nesta hora: <b>{stops.map((s) => s.ref.startsWith('informada') ? s.label : `${STOP_SOURCE_LABEL[s.source]} ${s.ref}`).join(', ')}</b>. Informe aqui só uma parada <b>diferente</b> dessa, para não contar duas vezes.
    </p>
  );
}

/** while the leader types: meta × real against the stops already registered in the hour, before saving */
function LivePreview({ r, round, qty, brk, other }: { r: RoundRow; round: Round; qty: string | undefined; brk: number; other?: { minutes: number; reason: string; ref: string } | null }) {
  const start = DateTime.fromISO(round.start).toMillis(), end = DateTime.fromISO(round.end).toMillis();
  const stops = r.stops ?? [];
  const c = qty ? checkProduction({ start, end, quantity: Number(qty), cycleSeconds: r.cycleSeconds, cavities: r.cavities, stops, breakMin: brk, otherStop: other }) : null;
  const clipped = c?.stops ?? checkProduction({ start, end, quantity: 0, cycleSeconds: null, cavities: null, stops }).stops;
  const tone = c ? { meta: 'bg-emerald-50 text-emerald-900 ring-emerald-300', justificada: 'bg-sky-50 text-sky-900 ring-sky-300', divergencia: 'bg-red-50 text-red-900 ring-red-300', sem_padrao: 'bg-gray-50 text-gray-700 ring-gray-200' }[c.status] : 'bg-white text-gray-700 ring-gray-200';
  return (
    <div className={cx('rounded-lg px-3 py-2 text-sm ring-1', tone)}>
      {c && c.status !== 'sem_padrao' && (
        <p className="font-semibold">
          {c.status === 'meta' ? `Na meta: ${n0(c.quantity)} de ${n0(c.expected)} pç.`
            : `Faltaram ${n0(c.lossPieces)} pç (${min(c.lossMin)}). ` + (c.justifiedMin ? `Paradas explicam ${min(c.justifiedMin)}` : 'Nenhuma parada registrada explica') + (c.status === 'divergencia' ? `; ${min(c.unjustifiedMin)} sem parada = ${n0(c.unjustifiedPieces)} pç de refugo.` : '.')}
        </p>
      )}
      {clipped.length > 0 ? (
        <ul className="mt-0.5 space-y-0.5">
          {clipped.map((s) => (
            <li key={s.source + s.ref} className="flex gap-2">
              <span className={cx('rounded px-1.5 text-xs font-semibold', s.source === 'setup' ? 'bg-violet-100 text-violet-800' : s.source === 'ajuste' ? 'bg-orange-100 text-orange-800' : s.source === 'outro' ? 'bg-cyan-100 text-cyan-800' : 'bg-blue-100 text-blue-800')}>{STOP_SOURCE_LABEL[s.source]}</span>
              <span className="min-w-0 flex-1 truncate">{s.label}</span><span className="tabular">{min(s.minutes)} parada</span>
            </li>
          ))}
        </ul>
      ) : <p className="text-gray-500">Nenhuma parada registrada nesta máquina nesta hora.</p>}
      {c && clipped.reduce((t, s) => t + s.minutes, 0) > c.stopMin + 0.5 && (
        <p className="mt-0.5 text-xs">Paradas ao mesmo tempo contam uma vez só: {min(c.stopMin)} parada no total nesta hora.</p>
      )}
    </div>
  );
}

/** what the conferência says about one PN of the machine, in big type for the tablet */
function MachineResult({ e }: { e: Entry }) {
  const tone = CHECK_STATUS[e.status].tone;
  const banner = { green: 'bg-emerald-600', blue: 'bg-sky-600', red: 'bg-red-600', gray: 'bg-gray-500' }[tone];
  return (
    <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
      <div className={cx('flex items-center justify-between px-4 py-2 text-white', banner)}>
        <span className="font-semibold">PN {e.pn}</span>
        <span className="font-bold">{CHECK_STATUS[e.status].label}</span>
      </div>
      <div className="space-y-3 p-4">
        <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
          <div><div className="text-xs text-gray-500">Produziu</div><div className="text-4xl font-bold tabular text-gray-900">{n0(e.quantity)}</div></div>
          <div><div className="text-xs text-gray-500">Meta</div><div className="text-4xl font-bold tabular text-gray-400">{n0(e.expected)}</div></div>
          {e.breakMin > 0 && <div className="text-sm text-gray-500">refeição {min(e.breakMin)}</div>}
          {e.aboveStandard && <span className="rounded-full bg-amber-50 px-2 py-0.5 text-sm font-semibold text-amber-800 ring-1 ring-amber-300">acima do ciclo: confira o número</span>}
        </div>
        <PeriodBar e={e} />
        {e.stops.length > 0 && (
          <ul className="space-y-1 text-sm">
            {e.stops.map((s) => (
              <li key={s.source + s.ref} className="flex gap-2">
                <span className={cx('rounded px-1.5 text-xs font-semibold', s.source === 'setup' ? 'bg-violet-100 text-violet-800' : s.source === 'ajuste' ? 'bg-orange-100 text-orange-800' : s.source === 'outro' ? 'bg-cyan-100 text-cyan-800' : 'bg-blue-100 text-blue-800')}>{s.sourceLabel}</span>
                <span className="min-w-0 flex-1 truncate text-gray-700">{s.label}</span>
                <span className="font-semibold tabular">{min(s.minutes)}</span>
              </li>
            ))}
          </ul>
        )}
        {(e.status === 'divergencia' || e.reason || e.otherStopMinutes) && <GapReason e={e} big />}
      </div>
    </div>
  );
}

/** the plant's stop codes (áreas de apoio, ajustes) and how many minutes the machine stood still */
function StopPicker({ reason, setReason, minutes, setMinutes, all, big }: { reason: string; setReason: (r: string) => void; minutes: string; setMinutes: (m: string) => void; all?: number; big?: boolean }) {
  const chip = (on: boolean) => cx('rounded-lg border-2 text-left font-semibold leading-tight', big ? 'px-2.5 py-2 text-sm' : 'px-2 py-1 text-xs', on ? 'border-sky-700 bg-sky-700 text-white' : 'border-sky-200 bg-white text-sky-900');
  return (
    <div className="space-y-2 rounded-lg bg-white p-2.5 ring-1 ring-sky-100">
      {OTHER_STOP_GROUPS.map((g) => (
        <div key={g.group}>
          <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">{g.group}</div>
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
            {g.reasons.map((r) => <button key={r} onClick={() => setReason(r)} className={chip(reason === r)}>{r}</button>)}
          </div>
        </div>
      ))}
      <label className="flex flex-wrap items-center gap-2 text-sm text-gray-700">Ficou parada
        <Input inputMode="numeric" value={minutes} onChange={(x) => setMinutes(x.target.value.replace(/\D/g, '').slice(0, 3))} className="!w-20 text-right text-base font-semibold" />
        min
        {all != null && all > 0 && <button onClick={() => setMinutes(String(Math.round(all)))} className="rounded-md border border-gray-300 px-2 py-1 text-xs font-semibold text-gray-700">todo o tempo ({Math.round(all)} min)</button>}
      </label>
    </div>
  );
}

/**
 * Time lost with no registered stop (João, 27/11/2026). First the leader says whether the machine stopped for
 * something with no OS/OA/setup (no raw material, packaging, an adjustment…), with its code and minutes; what is
 * left is turned into pieces at the standard cycle and becomes scrap, with its defect code.
 */
function GapReason({ e, big }: { e: Entry; big?: boolean }) {
  const qc = useQueryClient();
  const [edit, setEdit] = useState(!e.reason);
  // the gap before any told stop: what the leader is explaining now
  const told = e.stops.find((s) => s.source === 'outro')?.minutes ?? 0;
  const gapMin = (e.unjustifiedMin ?? 0) + told;
  const perMin = (e.ratePerHour ?? 0) / 60;
  const [stopped, setStopped] = useState<boolean>(!!e.otherStopMinutes);
  const [stopReason, setStopReason] = useState(e.otherStopReason ?? '');
  const [stopMin, setStopMin] = useState(String(e.otherStopMinutes ?? ''));
  const [defect, setDefect] = useState(e.gapKind === 'refugo' ? e.reason ?? '' : '');
  const usedStop = stopped ? Math.min(gapMin, Number(stopMin) || 0) : 0;
  const leftMin = Math.max(0, gapMin - usedStop);
  const needsScrap = leftMin > PRODUCTION_TOLERANCE_MIN;
  const scrapPieces = needsScrap ? Math.round(leftMin * perMin) : 0;
  const save = useMutation({
    mutationFn: () => post(`/api/producao/apontamentos/${e.id}/motivo`, {
      stopMinutes: usedStop > 0 ? Math.round(usedStop) : 0, stopReason: usedStop > 0 ? stopReason : null,
      kind: 'refugo', scrapPieces, reason: needsScrap ? defect : null,
    }),
    onSuccess: () => { setEdit(false); qc.invalidateQueries({ queryKey: ['producao'] }); },
  });
  if (!edit) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg bg-gray-50 px-3 py-2 text-sm">
        <div className="min-w-0 space-y-0.5">
          {e.otherStopMinutes ? <div><b>Parada:</b> {e.otherStopReason} · {min(told || e.otherStopMinutes)}</div> : null}
          {e.gapKind === 'refugo' && e.scrapPieces ? <div><b>Refugo: {n0(e.scrapPieces)} pç</b> · {e.reason}</div> : null}
          {!e.otherStopMinutes && e.gapKind !== 'refugo' && <div><b>{e.gapKind === 'ritmo' ? 'Peças não produzidas' : 'Motivo'}</b> · {e.reason}</div>}
          {e.reasonBy && <span className="block text-xs text-gray-500">{e.reasonBy}{e.reasonAt ? ` · ${DateTime.fromISO(e.reasonAt, { zone: zone() }).toFormat('dd/MM HH:mm')}` : ''}</span>}
        </div>
        {e.canEdit && <Button size="sm" kind="ghost" onClick={() => setEdit(true)}>Alterar</Button>}
      </div>
    );
  }
  // only the codes of the lists (João, 01/12/2026: a stop had been typed as the defect)
  const ok = (!stopped || (stopReason.length >= 3 && usedStop > 0)) && (!needsScrap || SCRAP_REASONS.includes(defect));
  // a stop of an OS/OA/setup already counted in the hour: the one told here must be another one
  const registered = e.stops.filter((s) => s.source !== 'outro');
  const chip = (on: boolean) => cx('rounded-lg border-2 text-left font-semibold leading-tight', big ? 'px-2.5 py-2 text-sm' : 'px-2 py-1 text-xs', on ? 'border-red-600 bg-red-600 text-white' : 'border-red-200 bg-white text-red-900');
  return (
    <div className="space-y-3 rounded-xl border-2 border-red-200 bg-red-50 p-3">
      <p className={cx('font-semibold text-red-800', big ? 'text-base' : 'text-sm')}>
        {min(gapMin)} sem OS, OA ou setup registrado ({n0(Math.round(gapMin * perMin))} peças).
      </p>

      <div className="space-y-2">
        <p className="text-sm font-medium text-gray-800">A máquina parou por algum destes motivos?</p>
        <div className="grid grid-cols-2 gap-2">
          {[false, true].map((on) => (
            <button key={String(on)} onClick={() => setStopped(on)}
              className={cx('rounded-lg border-2 py-2 text-sm font-semibold', stopped === on ? 'border-red-600 bg-white text-red-800 shadow-sm' : 'border-transparent text-red-700/70')}>
              {on ? 'Sim, parou' : 'Não parou'}
            </button>
          ))}
        </div>
        {stopped && registered.length > 0 && <DuplicateStopNote stops={registered} />}
        {stopped && <StopPicker reason={stopReason} setReason={setStopReason} minutes={stopMin} setMinutes={setStopMin} all={gapMin} big={big} />}
      </div>

      {needsScrap ? (
        <div className="space-y-2">
          <p className="text-sm font-semibold text-red-800">
            {stopped && usedStop > 0 ? `Restam ${min(leftMin)}` : `${min(leftMin)}`} = <span className="whitespace-nowrap">{n0(scrapPieces)} peças de refugo.</span> Qual foi o defeito?
          </p>
          <div className={cx('grid grid-cols-2 gap-1.5 overflow-y-auto rounded-lg bg-white p-2 sm:grid-cols-3', big ? 'max-h-72' : 'max-h-56')}>
            {SCRAP_REASONS.map((r) => <button key={r} onClick={() => setDefect(r)} className={chip(defect === r)}>{r}</button>)}
          </div>
        </div>
      ) : stopped && usedStop > 0 ? (
        <p className="text-sm font-semibold text-sky-800">A parada explica o tempo: não vira refugo.</p>
      ) : null}

      {save.error && <p className="text-sm text-red-700">{errorMessage(save.error)}</p>}
      <div className="flex justify-end gap-2">
        {e.reason && <Button size="sm" onClick={() => setEdit(false)}>Cancelar</Button>}
        <Button kind="primary" disabled={!ok} loading={save.isPending} onClick={() => save.mutate()}>Salvar</Button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ planejamento */

function PlanningPanel() {
  const [upload, setUpload] = useState(false);
  const today = DateTime.now().setZone(zone()).toISODate()!;
  const plan = useQuery<any>({ queryKey: ['producao', 'planejamento', today], queryFn: () => get(`/api/producao/planejamento${qs({ date: today })}`) });
  const p = plan.data?.plan;
  const items: { machine: string; pn: string; shifts: number[]; op: string | null }[] = plan.data?.items ?? [];
  return (
    <Card title="Planejamento do dia (PCP)" actions={<Button kind="primary" onClick={() => setUpload(true)}><Upload className="h-4 w-4" />Importar planilha do dia</Button>}>
      {upload && <PlanUploadModal onClose={() => setUpload(false)} />}
      {plan.isLoading ? <Spinner /> : !p ? (
        <p className="text-sm text-amber-800">Nenhum planejamento para hoje. Importe a planilha "PLANEJAMENTO APONTAMENTO" do dia: as máquinas e PNs de cada turno passam a vir prontos na tela do líder.</p>
      ) : (
        <div className="space-y-3 text-sm">
          <p className={p.sameDay ? 'text-gray-600' : 'text-amber-700'}>
            {p.sameDay ? 'Em uso hoje:' : 'Sem planejamento de hoje. Em uso:'} planejamento de <b>{DateTime.fromISO(p.date).toFormat('dd/MM/yyyy')}</b>, enviado por {p.by} às {DateTime.fromISO(p.uploadedAt, { zone: zone() }).toFormat('dd/MM HH:mm')}
            {p.fileName ? ` (${p.fileName})` : ''}. {plan.data.machinesPerShift.map((n: number, i: number) => `${n} máquinas no T${i + 1}`).join(' · ')}.
          </p>
          <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
            {items.map((i) => (
              <div key={i.machine + i.pn} className={cx('flex items-center gap-2 rounded-lg border px-3 py-1.5', i.shifts.length ? 'border-gray-200' : 'border-dashed border-gray-200 text-gray-400')}>
                <b className="min-w-[2.5rem] shrink-0 whitespace-nowrap">{i.machine}</b>
                <span className="min-w-0 flex-1 truncate">{i.pn}</span>
                {[1, 2, 3].map((t) => <span key={t} className={cx('rounded px-1 text-xs font-semibold', i.shifts.includes(t) ? 'bg-brand-600 text-white' : 'bg-gray-100 text-gray-400')}>T{t}</span>)}
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
