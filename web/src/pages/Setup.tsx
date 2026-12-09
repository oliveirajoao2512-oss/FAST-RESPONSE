import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CalendarClock, CheckCircle2, ClipboardList, Download, FileSpreadsheet, History, Hourglass, MessageSquare, Play, Timer, Wrench, X } from 'lucide-react';
import { DateTime } from 'luxon';
import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import { nearestPns } from '@shared/production';
import { AFTER_SETUP_STOPS, SETUP_CHECKLIST, SETUP_STATE_LABEL, TOOL_DELAY_REASONS, type SetupState } from '@shared/pcp';
import { Button, Card as UiCard, cx, Empty, ErrorBox, Input, Kpi, Modal, Segmented, Select, Spinner, Textarea } from '../components/ui';
import { errorMessage, get, post, qs, withSlot } from '../lib/api';
import { tz } from '../lib/format';
import { useMe } from '../lib/session';

/** the ficha técnica of the machine and PN, shown to the setup team when the change is done (João, 09/12/2026) */
const SetupFicha = lazy(() => import('./Fichas').then((m) => ({ default: m.SetupFicha })));

/**
 * Setup inside Fast Response (João, 30/11/2026), in place of the separate "Controle de Setup" app: the tool changes the
 * PCP's program needs arrive here with the planned time and the expected duration; the team starts them, finishes with
 * the checklist (justification above 2h30) and tells when production started. Same steps as the old app.
 */

interface SetupItem {
  id: string; machine: string; pn: string; fromPn: string | null; status: SetupState; source: 'pcp' | 'manual' | 'controle_setup';
  planDate: string | null; plannedShift: number | null; plannedAt: string | null; estimatedMin: number | null; seq: number | null;
  startedAt: string | null; finishedAt: string | null; productionAt: string | null; operatorName: string | null; responsible: string | null;
  toolDelay: boolean; toolReason: string | null; toolJustification: string | null; stopAfter: string | null; note: string | null;
  setupMin: number | null; waitMin: number | null; totalMin: number | null;
}
interface Board { now: string; targetMin: number; programmed: SetupItem[]; active: SetupItem[]; done: SetupItem[]; machines: string[]; canCancel: boolean; imported: number }
interface Hist { from: string; to: string; rows: SetupItem[]; targetMin: number; filters: { machines: string[]; operators: string[] }; kpis: { n: number; avgMin: number | null; late: number; waitMin: number }; byMachine: { machine: string; n: number; avgMin: number; late: number }[] }

const hm = (m: number | null | undefined) => (m == null ? '—' : m >= 60 ? `${Math.floor(m / 60)}h${String(Math.round(m % 60)).padStart(2, '0')}` : `${Math.round(m)} min`);
const at = (iso: string | null) => (iso ? DateTime.fromISO(iso).setZone(tz()).toFormat('dd/MM HH:mm') : '—');
const since = (iso: string | null, now: number) => (iso ? Math.max(0, Math.round((now - +new Date(iso)) / 60000)) : 0);

function useNow(ms = 30_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

/** Indicadores → Desempenho de setup (João, 01/12/2026: moved from the Setup screen) */
export function SetupDashboardPage() {
  return (
    <div className="space-y-4">
      <div>
        <p className="text-xs font-bold uppercase tracking-wide text-brand-700">Indicadores</p>
        <h1 className="text-2xl font-bold">Desempenho de setup</h1>
        <p className="text-sm text-gray-500">Tempos, ranking e motivos por máquina, PN e operador. Todos os blocos respondem aos filtros.</p>
      </div>
      <SetupDashboard />
    </div>
  );
}

export function SetupPage() {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold"><Wrench className="h-6 w-6 text-violet-700" />Setup</h1>
          <p className="text-sm text-gray-500">Inicie a troca e o cronômetro corre aqui. As trocas que o PCP programa ficam em "Setups do PCP".</p>
        </div>
      </div>
      <BoardView />
    </div>
  );
}

function BoardView() {
  const me = useMe();
  const qc = useQueryClient();
  const r = useQuery<Board>({ queryKey: ['producao', 'setup', 'quadro'], queryFn: () => get('/api/setup/quadro') });
  const now = useNow(1000);
  const [modal, setModal] = useState<null | { kind: 'start' | 'finish' | 'production' | 'cancel' | 'import' | 'pcp' | 'note'; s?: SetupItem }>(null);
  const [ficha, setFicha] = useState<null | { machine: string; pn: string }>(null);
  const fichas = me.role === 'admin' || !!me.fichasReleased;
  const refresh = () => qc.invalidateQueries({ queryKey: ['producao', 'setup'] });
  if (r.error) return <ErrorBox error={r.error} onRetry={() => r.refetch()} />;
  const d = r.data;
  if (!d) return <Spinner />;
  const running = d.active.filter((s) => s.status === 'em_andamento');
  const waiting = d.active.filter((s) => s.status === 'aguardando_producao');
  const today = [...d.active, ...d.done];
  const timed = d.done.filter((s) => s.setupMin != null);
  const avg = timed.length ? timed.reduce((a, s) => a + s.setupMin!, 0) / timed.length : null;
  const pcpToday = d.programmed.filter((s) => !s.plannedAt || DateTime.fromISO(s.plannedAt).setZone(tz()).toISODate()! <= DateTime.now().setZone(tz()).toISODate()!).length;
  return (
    <div className="space-y-5 pb-16">
      <StartPanel machines={d.machines} programmed={d.programmed} busyMachines={d.active.map((s) => s.machine)} onDone={refresh} />

      {(running.length > 0 || waiting.length > 0) && (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {running.map((s) => {
            const el = since(s.startedAt, now);
            const late = el > d.targetMin;
            return (
              <Card key={s.id} tone={late ? 'red' : 'violet'} machine={s.machine} badge="Em troca">
                <PnLine s={s} />
                <div className={cx('font-mono text-4xl font-bold tabular', late ? 'text-red-700' : 'text-violet-800')}>{clock(now - +new Date(s.startedAt!))}</div>
                <p className="text-xs text-gray-600">Início {at(s.startedAt)}{s.operatorName ? ` · ${s.operatorName}` : ''}{s.estimatedMin ? ` · previsto ${hm(s.estimatedMin)}` : ''}</p>
                {late && <p className="flex items-center gap-1 text-xs font-medium text-red-700"><AlertTriangle size={13} />Passou de 2h30: ao finalizar, informe o motivo.</p>}
                <Button kind="primary" className="w-full" onClick={() => setModal({ kind: 'finish', s })}><CheckCircle2 size={16} />Finalizar troca</Button>
                {fichas && <Button size="sm" kind="ghost" className="w-full" onClick={() => setFicha({ machine: s.machine, pn: s.pn })}><FileSpreadsheet size={15} />Ver ficha técnica</Button>}
              </Card>
            );
          })}
          {waiting.map((s) => (
            <Card key={s.id} tone="amber" machine={s.machine} badge="Aguardando produção">
              <PnLine s={s} />
              <div className="font-mono text-4xl font-bold tabular text-amber-800">{clock(now - +new Date(s.finishedAt!))}</div>
              <p className="text-xs text-gray-600">Troca em {hm(s.setupMin)} · máquina parada desde {at(s.finishedAt)}</p>
              <Button kind="primary" className="w-full" onClick={() => setModal({ kind: 'production', s })}><Play size={16} />Produção iniciou</Button>
              {fichas && <Button size="sm" kind="ghost" className="w-full" onClick={() => setFicha({ machine: s.machine, pn: s.pn })}><FileSpreadsheet size={15} />Ver ficha técnica</Button>}
            </Card>
          ))}
        </div>
      )}

      <section className="space-y-3 rounded-2xl bg-white p-4 ring-1 ring-gray-100">
        <h2 className="flex items-center gap-1.5 text-base font-semibold"><CalendarClock size={16} className="text-brand-700" />Acompanhamento do dia · {DateTime.now().setZone(tz()).toFormat('dd/MM/yyyy')}</h2>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Kpi label="Setups hoje" value={today.length} icon={<CheckCircle2 size={16} />} hint={`${d.done.length} concluído(s)`} />
          <Kpi label="Em troca" value={running.length} tone={running.length ? 'info' : 'default'} icon={<Wrench size={16} />} hint="troca de ferramenta" />
          <Kpi label="Aguard. produção" value={waiting.length} tone={waiting.length ? 'warn' : 'default'} icon={<Hourglass size={16} />} hint="máquina parada" />
          <Kpi label="Tempo médio" value={avg == null ? '—' : clock(avg * 60000)} tone={avg != null && avg > d.targetMin ? 'danger' : 'default'} icon={<Timer size={16} />} hint="troca de ferramenta, concluídos hoje" />
        </div>
        {!today.length ? <Empty>Nenhum setup hoje ainda.</Empty> : <DayTable rows={today} target={d.targetMin} now={now} onNote={(s) => setModal({ kind: 'note', s })} />}
      </section>

      {me.role === 'admin' && <div><Button size="sm" kind="ghost" onClick={() => setModal({ kind: 'import' })}><History size={15} />{d.imported ? `Histórico importado do app antigo (${d.imported})` : 'Importar histórico do Controle de Setup'}</Button></div>}

      <button type="button" onClick={() => setModal({ kind: 'pcp' })}
        className="fixed bottom-5 right-5 z-30 inline-flex items-center gap-2 rounded-full bg-brand-600 py-3 pl-5 pr-3 text-sm font-bold uppercase tracking-wide text-white shadow-lg hover:bg-brand-700">
        <ClipboardList size={18} />Setups do PCP
        <span className={cx('grid h-7 min-w-7 place-items-center rounded-full px-1.5 text-sm tabular', pcpToday ? 'bg-white text-brand-700' : 'bg-brand-500 text-white')}>{d.programmed.length}</span>
      </button>

      {modal?.kind === 'pcp' && (
        <Modal open wide onClose={() => setModal(null)} title={`Setups programados pelo PCP (${d.programmed.length})`}>
          <ProgrammedList d={d} now={now} onStart={(s) => setModal({ kind: 'start', s })} onCancel={(s) => setModal({ kind: 'cancel', s })} />
        </Modal>
      )}
      {modal?.kind === 'start' && modal.s && <StartModal s={modal.s} onClose={() => setModal(null)} onDone={refresh} />}
      {modal?.kind === 'finish' && modal.s && <FinishModal s={modal.s} target={d.targetMin} onClose={() => setModal(null)}
        onDone={() => { refresh(); if (fichas) setFicha({ machine: modal.s!.machine, pn: modal.s!.pn }); }} />}
      {ficha && <Suspense fallback={null}><SetupFicha machine={ficha.machine} pn={ficha.pn} onClose={() => setFicha(null)} /></Suspense>}
      {modal?.kind === 'production' && modal.s && <ProductionModal s={modal.s} onClose={() => setModal(null)} onDone={refresh} />}
      {modal?.kind === 'cancel' && modal.s && <CancelModal s={modal.s} onClose={() => setModal(null)} onDone={refresh} />}
      {modal?.kind === 'note' && modal.s && <NoteModal s={modal.s} onClose={() => setModal(null)} onDone={refresh} />}
      {modal?.kind === 'import' && <ImportModal onClose={() => setModal(null)} onDone={refresh} />}
    </div>
  );
}

/** the old app's "Iniciar ajuste": machine, PN and operator, and the clock starts; a change the PCP programmed is used */
function StartPanel({ machines, programmed, busyMachines, onDone }: { machines: string[]; programmed: SetupItem[]; busyMachines: string[]; onDone: () => void }) {
  const [machine, setMachine] = useState('');
  const [pn, setPn] = useState('');
  const [op, setOp] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mk = (m: string) => m.trim().toUpperCase().replace(/\s+/g, '');
  const fromPcp = programmed.filter((s) => machine && mk(s.machine) === mk(machine));
  const inUse = !!machine && busyMachines.some((m) => mk(m) === mk(machine));
  // the machine's carga máquina: the PN must be one of them (the server refuses others)
  const carga = useQuery<{ pns: string[] }>({ queryKey: ['setup', 'carga', machine], queryFn: () => get(`/api/setup/carga${qs({ machine })}`), enabled: !!machine, staleTime: 300_000 });
  // the closest PNs of the machine's carga máquina (João, 04/12/2026: typed 10001031804 → suggest 10001031807)
  const near = useMemo(() => nearestPns(pn, [...new Set([...fromPcp.flatMap((s) => s.pn.split('/').map((x) => x.trim())), ...(carga.data?.pns ?? [])])]), [pn, carga.data, fromPcp]);
  const pnOk = !machine || !carga.data || pn.length < 2 || fromPcp.some((s) => s.pn === pn) || carga.data.pns.some((x) => x.toUpperCase() === pn.toUpperCase() || x.toUpperCase().replace(/^(\d{8,})[A-Z]{1,2}$/, '$1') === pn.toUpperCase().replace(/^(\d{8,})[A-Z]{1,2}$/, '$1'));
  const start = async () => {
    setBusy(true); setError(null);
    try { await post('/api/setup', { machine, pn, operatorName: op || null }); setMachine(''); setPn(''); onDone(); } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  return (
    <section className="overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-gray-100">
      <div className="h-1 bg-gradient-to-r from-brand-500 to-brand-400" />
      <div className="space-y-4 p-5">
        <div className="text-center">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-brand-50 px-3 py-1 text-xs font-bold uppercase tracking-wide text-brand-700 ring-1 ring-brand-200"><span className="h-2 w-2 rounded-full bg-brand-500" />Novo setup de máquina</span>
          <h2 className="mt-2 text-2xl font-bold">Iniciar setup</h2>
          <p className="text-sm text-gray-500">Selecione a máquina e o PN para iniciar o cronômetro de setup.</p>
        </div>
        <div className="grid gap-3 md:grid-cols-[1fr_1fr_1fr_auto] md:items-end">
          <label className="block text-xs font-bold uppercase tracking-wide text-gray-600">Máquina
            <Select value={machine} onChange={(e) => { setMachine(e.target.value); setError(null); }} className="mt-1 w-full !py-2.5 text-base normal-case">
              <option value="">Selecione a máquina</option>{machines.map((m) => <option key={m} value={m}>{m}</option>)}
            </Select>
          </label>
          <label className="block text-xs font-bold uppercase tracking-wide text-gray-600">PN que vai entrar
            <Input value={pn} list="setup-carga" onChange={(e) => setPn(e.target.value.replace(/[.\s]/g, ''))} className={cx('mt-1 w-full !py-2.5 font-mono text-base', !pnOk && '!border-red-400')} placeholder="ex.: 10001084814" />
            <datalist id="setup-carga">{(carga.data?.pns ?? []).map((x) => <option key={x} value={x} />)}</datalist>
            {!pnOk && (
              <span className="mt-1 block text-xs font-semibold normal-case text-red-700">
                Este PN não está na carga máquina da {machine}.{near.length ? ' Você quis dizer:' : ' Confira o número.'}
                {near.length > 0 && <span className="mt-1 flex flex-wrap gap-1.5">{near.map((x) => (
                  <button key={x} type="button" onClick={() => { setPn(x); setError(null); }} className="rounded-lg bg-emerald-50 px-2.5 py-1.5 font-mono text-sm font-bold text-emerald-800 ring-1 ring-emerald-300 hover:bg-emerald-100">{x}</button>
                ))}</span>}
              </span>
            )}
          </label>
          <label className="block text-xs font-bold uppercase tracking-wide text-gray-600">Operador <span className="font-normal normal-case text-gray-400">(opcional)</span>
            <Input value={op} onChange={(e) => setOp(e.target.value)} className="mt-1 w-full !py-2.5 text-base normal-case" />
          </label>
          <Button kind="primary" className="!py-3 text-base" loading={busy} disabled={!machine || pn.length < 2 || inUse || !pnOk} onClick={start}><Play size={18} />Iniciar cronômetro</Button>
        </div>
        {inUse && <p className="text-sm font-medium text-amber-800">A máquina {machine} já está em setup. Finalize a troca dela antes de iniciar outra.</p>}
        {fromPcp.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl bg-violet-50 px-3 py-2 text-sm text-violet-900 ring-1 ring-violet-200">
            <ClipboardList size={15} />Programado pelo PCP nesta máquina:
            {fromPcp.map((s) => (
              <button key={s.id} type="button" onClick={() => setPn(s.pn)} className={cx('rounded-lg px-2 py-0.5 font-mono font-semibold ring-1', pn === s.pn ? 'bg-violet-600 text-white ring-violet-600' : 'bg-white ring-violet-300 hover:bg-violet-100')}>
                {s.pn}{s.plannedAt ? ` · ${at(s.plannedAt)}` : ''}
              </button>
            ))}
          </div>
        )}
        {error && <p className="text-sm text-red-700">{error}</p>}
      </div>
    </section>
  );
}

function ProgrammedList({ d, now, onStart, onCancel }: { d: Board; now: number; onStart: (s: SetupItem) => void; onCancel: (s: SetupItem) => void }) {
  if (!d.programmed.length) return <Empty>Nenhuma troca programada. Elas aparecem quando o PCP publica um planejamento com troca de PN.</Empty>;
  return (
    <ul className="divide-y divide-gray-100 overflow-hidden rounded-xl ring-1 ring-gray-100">
      {d.programmed.map((s) => {
        const overdue = s.plannedAt && +new Date(s.plannedAt) < now;
        return (
          <li key={s.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <div className="w-28 shrink-0">
              <div className={cx('text-sm font-semibold tabular', overdue ? 'text-red-700' : 'text-gray-900')}>{at(s.plannedAt)}</div>
              <div className="text-[11px] text-gray-500">{s.plannedShift ? `${s.plannedShift}º turno` : ''}{overdue ? ' · atrasado' : ''}</div>
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 font-semibold">Máquina {s.machine}
                {s.seq && <span title="Sequência de prioridade do PCP (1 = mais urgente)" className={cx('rounded px-1.5 text-[11px] font-semibold tabular', s.seq <= 10 ? 'bg-red-50 text-red-700 ring-1 ring-red-200' : 'bg-gray-100 text-gray-600')}>prioridade {s.seq}</span>}
              </div>
              <PnLine s={s} />
            </div>
            <div className="text-xs text-gray-500">previsto {hm(s.estimatedMin)}</div>
            <div className="flex gap-2">
              {d.canCancel && <Button size="sm" onClick={() => onCancel(s)}><X size={14} />Cancelar</Button>}
              <Button size="sm" kind="primary" onClick={() => onStart(s)}><Play size={14} />Iniciar</Button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** today's setups as in the old app: machine, PN, operator, times, tool change, waiting for production, status */
function DayTable({ rows, target, now, onNote }: { rows: SetupItem[]; target: number; now: number; onNote?: (s: SetupItem) => void }) {
  const t = (iso: string | null) => (iso ? DateTime.fromISO(iso).setZone(tz()).toFormat('HH:mm:ss') : null);
  return (
    <div className="overflow-x-auto rounded-xl ring-1 ring-gray-100">
      <table className="w-full min-w-[860px] text-sm">
        <thead className="bg-gray-50 text-left text-[11px] uppercase tracking-wide text-gray-500">
          <tr><th className="px-3 py-2">Máquina</th><th className="px-3">Código PN</th><th className="px-3">Operador</th><th className="px-3">Horários</th>
            <th className="px-3 text-center">Troca ferramenta</th><th className="px-3 text-center">Aguard. produção</th><th className="px-3 text-center">Status</th>{onNote && <th className="px-3 text-right">Ações</th>}</tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {rows.map((s) => {
            const troca = s.startedAt ? (s.finishedAt ? +new Date(s.finishedAt) : now) - +new Date(s.startedAt) : null;
            const wait = s.finishedAt ? (s.productionAt ? +new Date(s.productionAt) : now) - +new Date(s.finishedAt) : null;
            const late = troca != null && troca / 60000 > target;
            return (
              <tr key={s.id} className="align-middle">
                <td className="px-3 py-2.5"><span className="inline-grid min-w-10 place-items-center rounded-lg bg-gray-900 px-2 py-1 text-sm font-bold text-white">{s.machine}</span></td>
                <td className="px-3">
                  <div className="font-mono font-semibold">{s.pn}</div>
                  {late && <span className="mt-0.5 inline-flex items-center gap-1 rounded bg-red-50 px-1.5 text-[11px] font-semibold text-red-700 ring-1 ring-red-200"><AlertTriangle size={11} />&gt; 2h30</span>}
                  {s.note && <div className="mt-0.5 max-w-[14rem] truncate text-[11px] text-gray-500" title={s.note}>{s.note}</div>}
                </td>
                <td className="px-3">{s.operatorName ?? s.responsible ?? '—'}</td>
                <td className="px-3 font-mono text-[11px] leading-4">
                  <div className="text-gray-600">Troca: {t(s.startedAt) ?? '—'}</div>
                  {s.finishedAt && <div className="text-gray-600">Fim: {t(s.finishedAt)}</div>}
                  {s.productionAt && <div className="font-semibold text-emerald-700">Prod: {t(s.productionAt)}</div>}
                </td>
                <td className={cx('px-3 text-center font-mono font-semibold tabular', late ? 'text-red-700' : 'text-gray-900')}>{troca == null ? '—' : clock(troca)}</td>
                <td className="px-3 text-center font-mono font-semibold tabular text-sky-800">{wait == null ? '—' : clock(wait)}</td>
                <td className="px-3 text-center"><span className={cx('rounded-full px-2.5 py-0.5 text-xs font-semibold', STATE_CHIP[s.status])}>{s.status === 'finalizado' ? 'Concluído' : s.status === 'em_andamento' ? 'Em troca' : SETUP_STATE_LABEL[s.status]}</span></td>
                {onNote && <td className="px-3 text-right"><button type="button" title="Observação" onClick={() => onNote(s)} className="rounded-lg p-1.5 text-emerald-700 hover:bg-emerald-50"><MessageSquare size={17} /></button></td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
const STATE_CHIP: Record<SetupState, string> = {
  programado: 'bg-gray-100 text-gray-700', em_andamento: 'bg-violet-100 text-violet-800', aguardando_producao: 'bg-amber-100 text-amber-900',
  finalizado: 'bg-emerald-100 text-emerald-800', cancelado: 'bg-gray-100 text-gray-500',
};
/** HH:MM:SS of a duration in ms */
const clock = (ms: number) => {
  const t = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(t / 3600)).padStart(2, '0')}:${String(Math.floor((t % 3600) / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
};

function NoteModal({ s, onClose, onDone }: { s: SetupItem; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState(s.note ?? '');
  const a = useAction(onDone, onClose);
  return (
    <Modal open onClose={onClose} title={`Observação · Máquina ${s.machine}`}
      footer={<><Button onClick={onClose}>Voltar</Button><Button kind="primary" loading={a.busy} onClick={() => a.run(`/api/setup/${s.id}/observacao`, { note })}>Salvar</Button></>}>
      <div className="space-y-3 text-sm">
        <PnLine s={s} />
        <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={4} placeholder="ex.: faltou garra, esperando a manutenção" autoFocus />
        {a.error && <p className="text-red-700">{a.error}</p>}
      </div>
    </Modal>
  );
}

function Section({ title, icon, count, children }: { title: string; icon: ReactNode; count: number; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="flex items-center gap-1.5 text-base font-semibold">{icon}{title}<span className="rounded-full bg-gray-100 px-2 text-xs font-medium text-gray-600">{count}</span></h2>
      {children}
    </section>
  );
}

function Card({ tone, machine, badge, children }: { tone: 'violet' | 'red' | 'amber'; machine: string; badge: string; children: ReactNode }) {
  const ring = { violet: 'ring-violet-200', red: 'ring-red-300', amber: 'ring-amber-300' }[tone];
  const chip = { violet: 'bg-violet-100 text-violet-800', red: 'bg-red-100 text-red-800', amber: 'bg-amber-100 text-amber-900' }[tone];
  return (
    <div className={cx('space-y-2 rounded-2xl bg-white p-4 ring-2', ring)}>
      <div className="flex items-center justify-between gap-2"><span className="text-lg font-bold">Máquina {machine}</span><span className={cx('rounded-full px-2.5 py-0.5 text-xs font-semibold', chip)}>{badge}</span></div>
      {children}
    </div>
  );
}

const PnLine = ({ s }: { s: SetupItem }) => (
  <p className="text-sm">{s.fromPn ? <><span className="font-mono text-gray-500">{s.fromPn}</span> → </> : null}<span className="font-mono font-semibold">{s.pn}</span>{s.source === 'manual' && <span className="ml-1.5 text-[11px] text-gray-500">(fora do plano)</span>}</p>
);

function useAction(onDone: () => void, onClose: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (url: string, body: unknown) => {
    setBusy(true); setError(null);
    try { await post(url, body); onDone(); onClose(); } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  return { busy, error, run };
}

function StartModal({ s, onClose, onDone }: { s: SetupItem; onClose: () => void; onDone: () => void }) {
  const [op, setOp] = useState('');
  const a = useAction(onDone, onClose);
  return (
    <Modal open onClose={onClose} title={`Iniciar setup · Máquina ${s.machine}`}
      footer={<><Button onClick={onClose}>Voltar</Button><Button kind="primary" loading={a.busy} onClick={() => a.run(`/api/setup/${s.id}/iniciar`, { operatorName: op || null })}><Play size={15} />Iniciar agora</Button></>}>
      <div className="space-y-3 text-sm">
        <PnLine s={s} />
        <label className="block">Quem está fazendo (opcional)<Input value={op} onChange={(e) => setOp(e.target.value)} className="mt-1 w-full" autoFocus /></label>
        {a.error && <p className="text-red-700">{a.error}</p>}
      </div>
    </Modal>
  );
}

function FinishModal({ s, target, onClose, onDone }: { s: SetupItem; target: number; onClose: () => void; onDone: () => void }) {
  const [ans, setAns] = useState<Record<string, boolean | undefined>>({});
  const [reason, setReason] = useState('');
  const [text, setText] = useState('');
  const [now, setNowProd] = useState(false);
  const el = since(s.startedAt, Date.now());
  const late = el > target;
  const allYes = SETUP_CHECKLIST.every((c) => ans[c.key] === true);
  const anyNo = SETUP_CHECKLIST.some((c) => ans[c.key] === false);
  const a = useAction(onDone, onClose);
  const ready = allYes && (!late || (reason && (reason !== 'Outro motivo operacional' || text.trim())));
  return (
    <Modal open onClose={onClose} title={`Finalizar troca · Máquina ${s.machine}`}
      footer={<><Button onClick={onClose}>Voltar</Button><Button kind="primary" loading={a.busy} disabled={!ready}
        onClick={() => a.run(`/api/setup/${s.id}/finalizar`, { checklist: Object.fromEntries(SETUP_CHECKLIST.map((c) => [c.key, ans[c.key] === true])), toolReason: late ? reason : null, toolJustification: late ? text || null : null, productionNow: now })}>
        <CheckCircle2 size={15} />Finalizar</Button></>}>
      <div className="space-y-4 text-sm">
        <p className="text-gray-600">Tempo de troca: <b>{hm(el)}</b>{s.estimatedMin ? ` (previsto ${hm(s.estimatedMin)})` : ''}.</p>
        <div className="space-y-2">
          <div className="text-xs font-semibold uppercase text-gray-500">Checklist obrigatório</div>
          {SETUP_CHECKLIST.map((c) => (
            <div key={c.key} className="flex items-center justify-between gap-3 rounded-lg bg-gray-50 px-3 py-2">
              <span>{c.label}</span>
              <div className="flex gap-1">
                {[true, false].map((v) => (
                  <button key={String(v)} type="button" onClick={() => setAns({ ...ans, [c.key]: v })}
                    className={cx('rounded-lg px-3 py-1.5 text-sm font-semibold ring-1', ans[c.key] === v ? (v ? 'bg-emerald-600 text-white ring-emerald-600' : 'bg-red-600 text-white ring-red-600') : 'bg-white text-gray-600 ring-gray-200')}>{v ? 'Sim' : 'Não'}</button>
                ))}
              </div>
            </div>
          ))}
          {anyNo && <p className="text-xs font-medium text-red-700">Com alguma resposta "Não" o setup não pode ser liberado. Resolva e responda de novo.</p>}
        </div>
        {late && (
          <div className="space-y-2 rounded-lg bg-red-50 p-3 ring-1 ring-red-200">
            <div className="text-xs font-semibold uppercase text-red-800">Passou de 2h30: qual foi o motivo?</div>
            <Select value={reason} onChange={(e) => setReason(e.target.value)} className="w-full"><option value="">Escolha…</option>{TOOL_DELAY_REASONS.map((r) => <option key={r}>{r}</option>)}</Select>
            <Textarea value={text} onChange={(e) => setText(e.target.value)} placeholder={reason === 'Outro motivo operacional' ? 'Descreva o motivo (obrigatório)' : 'Detalhe (opcional)'} />
          </div>
        )}
        <label className="flex items-center gap-2"><input type="checkbox" checked={now} onChange={(e) => setNowProd(e.target.checked)} />A produção já começou (0 min aguardando)</label>
        {a.error && <p className="text-red-700">{a.error}</p>}
      </div>
    </Modal>
  );
}

function ProductionModal({ s, onClose, onDone }: { s: SetupItem; onClose: () => void; onDone: () => void }) {
  const [stop, setStop] = useState('');
  const [detail, setDetail] = useState('');
  const a = useAction(onDone, onClose);
  return (
    <Modal open onClose={onClose} title={`Produção iniciou · Máquina ${s.machine}`}
      footer={<><Button onClick={onClose}>Voltar</Button><Button kind="primary" loading={a.busy} onClick={() => a.run(`/api/setup/${s.id}/producao`, { stopAfter: stop || null, detail: detail || null })}><Play size={15} />Confirmar</Button></>}>
      <div className="space-y-3 text-sm">
        <p className="text-gray-600">Máquina aguardando desde {at(s.finishedAt)} ({hm(since(s.finishedAt, Date.now()))}).</p>
        <label className="block">Máquina iniciou mas parou por:
          <Select value={stop} onChange={(e) => setStop(e.target.value)} className="mt-1 w-full"><option value="">Nenhuma parada (produção segue normal)</option>{AFTER_SETUP_STOPS.map((r) => <option key={r}>{r}</option>)}</Select>
        </label>
        {stop && <Input value={detail} onChange={(e) => setDetail(e.target.value)} placeholder="Detalhe (opcional)" className="w-full" />}
        {a.error && <p className="text-red-700">{a.error}</p>}
      </div>
    </Modal>
  );
}

function CancelModal({ s, onClose, onDone }: { s: SetupItem; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const a = useAction(onDone, onClose);
  return (
    <Modal open onClose={onClose} title={`Cancelar setup programado · Máquina ${s.machine}`}
      footer={<><Button onClick={onClose}>Voltar</Button><Button kind="danger" loading={a.busy} disabled={reason.trim().length < 3} onClick={() => a.run(`/api/setup/${s.id}/cancelar`, { reason })}>Cancelar setup</Button></>}>
      <div className="space-y-3 text-sm">
        <PnLine s={s} />
        <label className="block">Por quê?<Input value={reason} onChange={(e) => setReason(e.target.value)} className="mt-1 w-full" placeholder="ex.: máquina continua no PN atual" autoFocus /></label>
        <p className="text-xs text-gray-500">Se a troca saiu do planejamento, basta publicar o planejamento de novo: o setup é cancelado sozinho.</p>
        {a.error && <p className="text-red-700">{a.error}</p>}
      </div>
    </Modal>
  );
}

function ImportModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [since, setSince] = useState('2025-01-01');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ read: number; added: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true); setError(null);
    try { setRes(await post('/api/setup/importar-controle', { since })); onDone(); } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} title="Importar histórico do Controle de Setup"
      footer={res ? <Button kind="primary" onClick={onClose}>Fechar</Button> : <><Button onClick={onClose}>Cancelar</Button><Button kind="primary" loading={busy} onClick={run}>Importar</Button></>}>
      <div className="space-y-3 text-sm">
        <p className="text-gray-600">Traz as trocas finalizadas do app antigo para cá. Elas alimentam o tempo previsto de cada máquina e o histórico. Pode rodar de novo: só entra o que é novo. O app antigo não é alterado.</p>
        {!res && <label className="block">Desde<Input type="date" value={since} onChange={(e) => setSince(e.target.value)} className="mt-1" /></label>}
        {res && <p className="font-medium text-emerald-800">{res.read} trocas lidas, {res.added} novas trazidas.</p>}
        {error && <p className="text-red-700">{error}</p>}
      </div>
    </Modal>
  );
}

type DPeriod = 'hoje' | '7d' | 'mes' | 'anterior' | 'custom';
const DPERIODS: { value: DPeriod; label: string }[] = [
  { value: 'hoje', label: 'Hoje' }, { value: '7d', label: '7 dias' }, { value: 'mes', label: 'Este mês' }, { value: 'anterior', label: 'Mês anterior' }, { value: 'custom', label: 'Outro' },
];
function dRange(p: DPeriod) {
  const n = DateTime.now().setZone(tz());
  const f = (x: DateTime) => x.toISODate()!;
  if (p === 'hoje') return { from: f(n), to: f(n) };
  if (p === '7d') return { from: f(n.minus({ days: 6 })), to: f(n) };
  if (p === 'mes') return { from: f(n.startOf('month')), to: f(n) };
  const prev = n.minus({ months: 1 });
  return { from: f(prev.startOf('month')), to: f(prev.endOf('month')) };
}
type Metric = 'avg' | 'n' | 'total' | 'wait';
const METRICS: Record<Metric, { label: string; fmt: (v: number) => string }> = {
  avg: { label: 'Tempo médio de setup', fmt: (v) => hm(v) },
  n: { label: 'Quantidade de setups', fmt: (v) => String(v) },
  total: { label: 'Horas em setup (soma)', fmt: (v) => hm(v) },
  wait: { label: 'Aguardando produção (média)', fmt: (v) => hm(v) },
};

/** Desempenho de setup (the old app's dashboard, in our pattern): every block answers the filters */
function SetupDashboard() {
  const [period, setPeriod] = useState<DPeriod>('hoje');
  const [custom, setCustom] = useState(() => dRange('mes'));
  const [machine, setMachine] = useState('');
  const [pn, setPn] = useState('');
  const [operator, setOperator] = useState('');
  const [status, setStatus] = useState('');
  const [late, setLate] = useState(false);
  const [metric, setMetric] = useState<Metric>('avg');
  const [by, setBy] = useState<'machine' | 'pn' | 'operator'>('machine');
  const [worst, setWorst] = useState(true);
  const [reasons, setReasons] = useState<'parada' | 'ferramenta'>('parada');
  const range = period === 'custom' ? custom : dRange(period);
  const params = { ...range, machine: machine || undefined, pn: pn.trim() || undefined, operator: operator || undefined, status: status || undefined, late: late ? '1' : undefined };
  const r = useQuery<Hist>({ queryKey: ['producao', 'setup', 'dash', params], queryFn: () => get(`/api/setup/historico${qs(params)}`) });
  const filtered = !!(machine || pn || operator || status || late);
  const d = r.data;

  const stats = useMemo(() => {
    if (!d) return null;
    const ok = (m: number | null) => m != null && m > 0 && m < 720;
    const timed = d.rows.filter((s) => ok(s.setupMin));
    const waits = d.rows.filter((s) => ok(s.waitMin));
    const total = timed.reduce((a, s) => a + s.setupMin!, 0);
    const keyOf = (s: SetupItem) => (by === 'machine' ? s.machine : by === 'pn' ? s.pn : s.operatorName ?? s.responsible ?? 'Sem operador');
    const groups = new Map<string, { n: number; min: number; timed: number; wait: number; waitN: number; late: number }>();
    for (const s of d.rows) {
      const g = groups.get(keyOf(s)) ?? groups.set(keyOf(s), { n: 0, min: 0, timed: 0, wait: 0, waitN: 0, late: 0 }).get(keyOf(s))!;
      g.n++;
      if (ok(s.setupMin)) { g.min += s.setupMin!; g.timed++; if (s.setupMin! > d.targetMin) g.late++; }
      if (ok(s.waitMin)) { g.wait += s.waitMin!; g.waitN++; }
    }
    const value = (g: { n: number; min: number; timed: number; wait: number; waitN: number }) =>
      metric === 'avg' ? (g.timed ? g.min / g.timed : 0) : metric === 'n' ? g.n : metric === 'total' ? g.min : g.waitN ? g.wait / g.waitN : 0;
    const ranking = [...groups].map(([k, g]) => ({ key: k, label: by === 'machine' ? `Máq. ${k}` : k, value: value(g), extra: `${g.n} setup(s)${g.late ? ` · ${g.late} > 2h30` : ''}` }))
      .filter((x) => x.value > 0).sort((a, b) => (worst ? b.value - a.value : a.value - b.value)).slice(0, 10);
    const byMachine = [...new Set(timed.map((s) => s.machine))].map((m) => {
      const l = timed.filter((s) => s.machine === m);
      return { machine: m, avg: l.reduce((a, s) => a + s.setupMin!, 0) / l.length, n: l.length };
    }).sort((a, b) => b.avg - a.avg);
    const longest = timed.slice().sort((a, b) => b.setupMin! - a.setupMin!)[0] ?? null;
    const count = (list: (string | null)[]) => {
      const m = new Map<string, number>();
      for (const x of list) if (x) m.set(x, (m.get(x) ?? 0) + 1);
      return [...m].map(([key, n]) => ({ key, label: key, value: n, extra: '' })).sort((a, b) => b.value - a.value);
    };
    return {
      timed, total, longest, topMachine: byMachine[0] ?? null, ranking,
      avg: timed.length ? total / timed.length : null,
      waitAvg: waits.length ? waits.reduce((a, s) => a + s.waitMin!, 0) / waits.length : null,
      lateN: timed.filter((s) => s.setupMin! > d.targetMin).length,
      open: d.rows.filter((s) => s.status !== 'finalizado').length,
      stops: count(d.rows.map((s) => s.stopAfter)),
      tools: count(d.rows.filter((s) => (s.setupMin ?? 0) > d.targetMin).map((s) => s.toolReason ?? 'Sem motivo informado')),
    };
  }, [d, by, metric, worst]);

  const clear = () => { setMachine(''); setPn(''); setOperator(''); setStatus(''); setLate(false); };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white p-3">
        <div>
          <span className="mb-0.5 block text-xs text-gray-600">Período</span>
          <Segmented value={period} onChange={(p) => { if (p === 'custom') setCustom(range); setPeriod(p); }} options={DPERIODS} />
        </div>
        {period === 'custom' && (
          <>
            <label className="text-xs text-gray-600">De<Input type="date" value={custom.from} max={custom.to} onChange={(e) => e.target.value && setCustom({ ...custom, from: e.target.value })} className="mt-0.5 w-40" /></label>
            <label className="text-xs text-gray-600">Até<Input type="date" value={custom.to} min={custom.from} onChange={(e) => e.target.value && setCustom({ ...custom, to: e.target.value })} className="mt-0.5 w-40" /></label>
          </>
        )}
        <label className="text-xs text-gray-600">Máquina
          <Select value={machine} onChange={(e) => setMachine(e.target.value)} className="mt-0.5 w-36"><option value="">Todas</option>{d?.filters.machines.map((m) => <option key={m}>{m}</option>)}</Select>
        </label>
        <label className="text-xs text-gray-600">PN<Input value={pn} onChange={(e) => setPn(e.target.value)} placeholder="Buscar PN" className="mt-0.5 w-40 font-mono" /></label>
        <label className="text-xs text-gray-600">Operador
          <Select value={operator} onChange={(e) => setOperator(e.target.value)} className="mt-0.5 w-44"><option value="">Todos</option>{d?.filters.operators.map((m) => <option key={m}>{m}</option>)}</Select>
        </label>
        <label className="text-xs text-gray-600">Status
          <Select value={status} onChange={(e) => setStatus(e.target.value)} className="mt-0.5 w-44">
            <option value="">Todos</option><option value="finalizado">Concluído</option><option value="em_andamento">Em troca</option><option value="aguardando_producao">Aguardando produção</option>
          </Select>
        </label>
        <label className="flex items-center gap-2 self-center text-sm"><input type="checkbox" checked={late} onChange={(e) => setLate(e.target.checked)} />Somente acima de 2h30</label>
        {filtered && <Button kind="ghost" size="sm" onClick={clear}>Limpar filtros</Button>}
        <a href={withSlot(`/api/setup/export.xlsx${qs(params)}`)} className="ml-auto"><Button><Download size={16} />Exportar Excel</Button></a>
      </div>

      {r.error ? <ErrorBox error={r.error} onRetry={() => r.refetch()} /> : !d || !stats ? <Spinner /> : (<>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
          <Kpi label="Setups" value={d.rows.length} hint={`${d.rows.length - stats.open} finalizado(s) · ${stats.open} em aberto`} />
          <Kpi label="Tempo médio de setup" value={hm(stats.avg)} tone={stats.avg != null && stats.avg > d.targetMin ? 'danger' : 'default'} hint="meta: 2h30 por troca" />
          <Kpi label="Horas em setup" value={hm(stats.total)} hint="troca de ferramenta (soma)" />
          <Kpi label="Aguardando produção" value={hm(stats.waitAvg)} tone={stats.waitAvg ? 'warn' : 'default'} hint="média por setup, depois da troca" />
          <Kpi label="Acima de 2h30" value={stats.timed.length ? `${Math.round((stats.lateN / stats.timed.length) * 100)}%` : '—'} tone={stats.lateN ? 'danger' : 'ok'} hint={`${stats.lateN} setup(s) fora da meta`} onClick={stats.lateN ? () => setLate(true) : undefined} />
        </div>

        {(stats.topMachine || stats.longest) && (
          <div className="grid gap-3 md:grid-cols-2">
            {stats.topMachine && (
              <button type="button" onClick={() => setMachine(stats.topMachine!.machine)} className="rounded-xl border border-red-200 bg-red-50/50 p-4 text-left hover:bg-red-50">
                <div className="text-xs font-bold uppercase tracking-wide text-red-700">Maior tempo médio</div>
                <div className="mt-1 flex items-baseline justify-between"><span className="text-xl font-bold">Máquina {stats.topMachine.machine}</span><span className="font-semibold text-red-700 tabular">{hm(stats.topMachine.avg)}</span></div>
                <div className="text-xs text-gray-500">{stats.topMachine.n} setup(s) · clique para filtrar</div>
              </button>
            )}
            {stats.longest && (
              <div className="rounded-xl border border-sky-200 bg-sky-50/50 p-4">
                <div className="text-xs font-bold uppercase tracking-wide text-sky-800">Setup mais longo</div>
                <div className="mt-1 flex items-baseline justify-between"><span className="text-xl font-bold">Máquina {stats.longest.machine}</span><span className="font-semibold text-sky-800 tabular">{hm(stats.longest.setupMin)}</span></div>
                <div className="text-xs text-gray-500">{at(stats.longest.startedAt)} · PN {stats.longest.pn}{stats.longest.toolReason ? ` · ${stats.longest.toolReason}` : ''}</div>
              </div>
            )}
          </div>
        )}

        <div className="grid gap-4 xl:grid-cols-[3fr_2fr]">
          <UiCard title="Ranking">
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <Select value={metric} onChange={(e) => setMetric(e.target.value as Metric)} className="w-56">{(Object.keys(METRICS) as Metric[]).map((m) => <option key={m} value={m}>{METRICS[m].label}</option>)}</Select>
              <Segmented value={worst ? 'p' : 'm'} onChange={(v) => setWorst(v === 'p')} options={[{ value: 'p', label: 'Piores' }, { value: 'm', label: 'Melhores' }]} />
              <Segmented value={by} onChange={setBy} options={[{ value: 'machine', label: 'Máquina' }, { value: 'pn', label: 'PN' }, { value: 'operator', label: 'Operador' }]} />
            </div>
            <Bars data={stats.ranking} fmt={METRICS[metric].fmt} target={metric === 'avg' ? d.targetMin : undefined}
              onPick={(k) => (by === 'machine' ? setMachine(k) : by === 'pn' ? setPn(k) : setOperator(k))} empty="Nenhum setup com tempo no período." />
            {metric === 'avg' && stats.ranking.length > 0 && <p className="mt-2 text-xs text-gray-500">A linha tracejada é a meta de 2h30. Clique numa barra para filtrar.</p>}
          </UiCard>
          <UiCard title="Principais motivos">
            <div className="mb-3"><Segmented value={reasons} onChange={setReasons} options={[{ value: 'parada', label: 'Paradas depois do setup' }, { value: 'ferramenta', label: 'Ferramenta > 2h30' }]} /></div>
            <Bars data={reasons === 'parada' ? stats.stops : stats.tools} fmt={(v) => `${v}×`} empty={reasons === 'parada' ? 'Nenhuma parada depois do setup no período.' : 'Nenhuma troca acima de 2h30 no período.'} />
          </UiCard>
        </div>

        <UiCard title={`Setups do período (${d.rows.length})`}>
          {d.rows.length ? <DayTable rows={d.rows} target={d.targetMin} now={Date.now()} /> : <Empty>Nenhum setup com esses filtros.</Empty>}
        </UiCard>
      </>)}
    </div>
  );
}

/** horizontal bars, one hue; a dashed line at the target when there is one */
function Bars({ data, fmt, target, onPick, empty }: { data: { key: string; label: string; value: number; extra: string }[]; fmt: (v: number) => string; target?: number; onPick?: (k: string) => void; empty: string }) {
  if (!data.length) return <p className="text-sm text-gray-500">{empty}</p>;
  const max = Math.max(...data.map((x) => x.value), target ?? 0);
  return (
    <ul className="space-y-1.5">
      {data.map((x) => (
        <li key={x.key}>
          <button type="button" disabled={!onPick} onClick={() => onPick?.(x.key)} title={onPick ? 'Filtrar por este item' : undefined}
            className={cx('grid w-full grid-cols-[minmax(0,9rem)_1fr] items-center gap-3 rounded-md px-1 py-0.5 text-left text-sm sm:grid-cols-[minmax(0,13rem)_1fr]', onPick && 'hover:bg-gray-50')}>
            <span className="truncate text-gray-800" title={x.label}>{x.label}</span>
            <span className="relative flex items-center gap-2">
              <span className="relative h-4 flex-1">
                <span className="absolute inset-y-0 left-0 rounded-r" style={{ width: `${Math.max(2, (x.value / max) * 100)}%`, background: target && x.value > target ? '#d03b3b' : '#ea6a1f' }} />
                {target ? <span className="absolute inset-y-[-3px] border-l-2 border-dashed border-gray-500" style={{ left: `${(target / max) * 100}%` }} /> : null}
              </span>
              <span className="w-32 whitespace-nowrap text-xs tabular text-gray-700"><b className="text-gray-900">{fmt(x.value)}</b>{x.extra && <span className="text-gray-500"> · {x.extra}</span>}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
