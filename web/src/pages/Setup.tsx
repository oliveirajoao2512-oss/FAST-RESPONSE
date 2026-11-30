import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CalendarClock, CheckCircle2, Clock, History, Play, Plus, Wrench, X } from 'lucide-react';
import { DateTime } from 'luxon';
import { useEffect, useState, type ReactNode } from 'react';
import { AFTER_SETUP_STOPS, SETUP_CHECKLIST, SETUP_STATE_LABEL, TOOL_DELAY_REASONS, type SetupState } from '@shared/pcp';
import { Button, cx, Empty, ErrorBox, Input, Modal, Segmented, Select, Spinner, Textarea } from '../components/ui';
import { errorMessage, get, post, qs } from '../lib/api';
import { tz } from '../lib/format';
import { useMe } from '../lib/session';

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
interface Hist { from: string; to: string; rows: SetupItem[]; kpis: { n: number; avgMin: number | null; late: number; waitMin: number }; byMachine: { machine: string; n: number; avgMin: number; late: number }[] }

const hm = (m: number | null | undefined) => (m == null ? '—' : m >= 60 ? `${Math.floor(m / 60)}h${String(Math.round(m % 60)).padStart(2, '0')}` : `${Math.round(m)} min`);
const at = (iso: string | null) => (iso ? DateTime.fromISO(iso).setZone(tz()).toFormat('dd/MM HH:mm') : '—');
const since = (iso: string | null, now: number) => (iso ? Math.max(0, Math.round((now - +new Date(iso)) / 60000)) : 0);

function useNow(ms = 30_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

export function SetupPage() {
  const [tab, setTab] = useState<'quadro' | 'historico'>('quadro');
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold"><Wrench className="h-6 w-6 text-violet-700" />Setup</h1>
          <p className="text-sm text-gray-500">As trocas que o planejamento do PCP pede chegam aqui com o horário previsto. Inicie, finalize com o checklist e avise quando a produção começar.</p>
        </div>
        <Segmented value={tab} onChange={setTab} options={[{ value: 'quadro', label: 'Quadro' }, { value: 'historico', label: <span className="inline-flex items-center gap-1"><History size={14} />Histórico</span> }]} />
      </div>
      {tab === 'quadro' ? <BoardView /> : <HistoryView />}
    </div>
  );
}

function BoardView() {
  const me = useMe();
  const qc = useQueryClient();
  const r = useQuery<Board>({ queryKey: ['producao', 'setup', 'quadro'], queryFn: () => get('/api/setup/quadro') });
  const now = useNow();
  const [modal, setModal] = useState<null | { kind: 'start' | 'finish' | 'production' | 'cancel' | 'new' | 'import'; s?: SetupItem }>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['producao', 'setup'] });
  if (r.error) return <ErrorBox error={r.error} onRetry={() => r.refetch()} />;
  const d = r.data;
  if (!d) return <Spinner />;
  const running = d.active.filter((s) => s.status === 'em_andamento');
  const waiting = d.active.filter((s) => s.status === 'aguardando_producao');
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <Button kind="primary" onClick={() => setModal({ kind: 'new' })}><Plus size={16} />Setup fora do plano</Button>
        {me.role === 'admin' && <Button onClick={() => setModal({ kind: 'import' })}><History size={16} />{d.imported ? `Histórico importado (${d.imported})` : 'Importar histórico do Controle de Setup'}</Button>}
      </div>

      <Section title="Em andamento" icon={<Clock size={16} className="text-violet-700" />} count={running.length + waiting.length}>
        {!running.length && !waiting.length ? <Empty>Nenhuma troca acontecendo agora.</Empty> : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {running.map((s) => {
              const el = since(s.startedAt, now);
              const late = el > d.targetMin;
              return (
                <Card key={s.id} tone={late ? 'red' : 'violet'} machine={s.machine} badge={`Em andamento · ${hm(el)}`}>
                  <PnLine s={s} />
                  <p className="text-xs text-gray-600">Início {at(s.startedAt)}{s.operatorName ? ` · ${s.operatorName}` : ''}{s.estimatedMin ? ` · previsto ${hm(s.estimatedMin)}` : ''}</p>
                  {late && <p className="flex items-center gap-1 text-xs font-medium text-red-700"><AlertTriangle size={13} />Passou de 2h30: ao finalizar, informe o motivo.</p>}
                  <Button kind="primary" className="w-full" onClick={() => setModal({ kind: 'finish', s })}><CheckCircle2 size={16} />Finalizar troca</Button>
                </Card>
              );
            })}
            {waiting.map((s) => (
              <Card key={s.id} tone="amber" machine={s.machine} badge={`Aguardando produção · ${hm(since(s.finishedAt, now))}`}>
                <PnLine s={s} />
                <p className="text-xs text-gray-600">Troca em {hm(s.setupMin)} · máquina parada desde {at(s.finishedAt)}</p>
                <Button kind="primary" className="w-full" onClick={() => setModal({ kind: 'production', s })}><Play size={16} />Produção iniciou</Button>
              </Card>
            ))}
          </div>
        )}
      </Section>

      <Section title="Programados pelo PCP" icon={<CalendarClock size={16} className="text-brand-700" />} count={d.programmed.length}>
        {!d.programmed.length ? <Empty>Nenhuma troca programada. Elas aparecem quando o PCP publica um planejamento com troca de PN.</Empty> : (
          <ul className="divide-y divide-gray-100 overflow-hidden rounded-2xl bg-white ring-1 ring-gray-100">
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
                    {d.canCancel && <Button size="sm" onClick={() => setModal({ kind: 'cancel', s })}><X size={14} />Cancelar</Button>}
                    <Button size="sm" kind="primary" onClick={() => setModal({ kind: 'start', s })}><Play size={14} />Iniciar</Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      <Section title="Finalizados hoje" icon={<CheckCircle2 size={16} className="text-emerald-700" />} count={d.done.length}>
        {!d.done.length ? <Empty>Nenhuma troca finalizada hoje.</Empty> : <HistoryTable rows={d.done} target={d.targetMin} />}
      </Section>

      {modal?.kind === 'new' && <NewModal machines={d.machines} onClose={() => setModal(null)} onDone={refresh} />}
      {modal?.kind === 'start' && modal.s && <StartModal s={modal.s} onClose={() => setModal(null)} onDone={refresh} />}
      {modal?.kind === 'finish' && modal.s && <FinishModal s={modal.s} target={d.targetMin} onClose={() => setModal(null)} onDone={refresh} />}
      {modal?.kind === 'production' && modal.s && <ProductionModal s={modal.s} onClose={() => setModal(null)} onDone={refresh} />}
      {modal?.kind === 'cancel' && modal.s && <CancelModal s={modal.s} onClose={() => setModal(null)} onDone={refresh} />}
      {modal?.kind === 'import' && <ImportModal onClose={() => setModal(null)} onDone={refresh} />}
    </div>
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

function NewModal({ machines, onClose, onDone }: { machines: string[]; onClose: () => void; onDone: () => void }) {
  const [machine, setMachine] = useState('');
  const [pn, setPn] = useState('');
  const [op, setOp] = useState('');
  const a = useAction(onDone, onClose);
  return (
    <Modal open onClose={onClose} title="Iniciar setup fora do plano"
      footer={<><Button onClick={onClose}>Cancelar</Button><Button kind="primary" loading={a.busy} disabled={!machine || pn.length < 2} onClick={() => a.run('/api/setup', { machine, pn, operatorName: op || null })}><Play size={15} />Iniciar agora</Button></>}>
      <div className="space-y-3 text-sm">
        <label className="block">Máquina<Select value={machine} onChange={(e) => setMachine(e.target.value)} className="mt-1 w-full"><option value="">Escolha…</option>{machines.map((m) => <option key={m} value={m}>{m}</option>)}</Select></label>
        <label className="block">PN que vai entrar<Input value={pn} onChange={(e) => setPn(e.target.value.trim())} className="mt-1 w-full font-mono" placeholder="ex.: 10001084814" /></label>
        <label className="block">Quem está fazendo (opcional)<Input value={op} onChange={(e) => setOp(e.target.value)} className="mt-1 w-full" /></label>
        {a.error && <p className="text-red-700">{a.error}</p>}
      </div>
    </Modal>
  );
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

function HistoryView() {
  const [days, setDays] = useState(30);
  const from = DateTime.now().setZone(tz()).minus({ days: days - 1 }).toISODate()!;
  const r = useQuery<Hist>({ queryKey: ['producao', 'setup', 'historico', from], queryFn: () => get(`/api/setup/historico${qs({ from })}`) });
  if (r.error) return <ErrorBox error={r.error} onRetry={() => r.refetch()} />;
  const d = r.data;
  return (
    <div className="space-y-4">
      <Segmented value={String(days)} onChange={(v) => setDays(Number(v))} options={[{ value: '7', label: '7 dias' }, { value: '30', label: '30 dias' }, { value: '90', label: '90 dias' }]} />
      {!d ? <Spinner /> : (<>
        <section className="grid grid-cols-2 gap-px overflow-hidden rounded-2xl bg-gray-100 ring-1 ring-gray-100 lg:grid-cols-4">
          {([['Trocas', String(d.kpis.n)], ['Tempo médio', hm(d.kpis.avgMin)], ['Acima de 2h30', `${d.kpis.late}`], ['Máquina aguardando produção', hm(d.kpis.waitMin)]] as [string, string][]).map(([l, v]) => (
            <div key={l} className="bg-white px-4 py-3"><div className="text-[11px] font-medium uppercase tracking-wide text-gray-500">{l}</div><div className="text-2xl font-semibold tabular">{v}</div></div>
          ))}
        </section>
        {d.byMachine.length > 0 && (
          <div className="rounded-2xl bg-white p-4 ring-1 ring-gray-100">
            <h3 className="mb-2 text-sm font-semibold">Tempo médio de troca por máquina</h3>
            <ul className="space-y-1">
              {d.byMachine.map((m) => (
                <li key={m.machine} className="grid grid-cols-[6rem_1fr_auto] items-center gap-3 text-sm">
                  <span>Máq. {m.machine}</span>
                  <span className="relative h-4 rounded bg-gray-50"><span className="absolute inset-y-0 left-0 rounded" style={{ width: `${Math.min(100, (m.avgMin / Math.max(...d.byMachine.map((x) => x.avgMin))) * 100)}%`, background: m.avgMin > 150 ? '#d03b3b' : '#7c5cd6' }} /></span>
                  <span className="tabular"><b>{hm(m.avgMin)}</b> <span className="text-xs text-gray-500">· {m.n} trocas{m.late ? ` · ${m.late} > 2h30` : ''}</span></span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {d.rows.length ? <HistoryTable rows={d.rows} target={150} /> : <Empty>Nenhuma troca no período.</Empty>}
      </>)}
    </div>
  );
}

function HistoryTable({ rows, target }: { rows: SetupItem[]; target: number }) {
  return (
    <div className="overflow-x-auto rounded-2xl bg-white ring-1 ring-gray-100">
      <table className="w-full min-w-[760px] text-sm">
        <thead className="bg-gray-50 text-left text-[11px] uppercase tracking-wide text-gray-500">
          <tr><th className="px-3 py-2">Início</th><th className="px-3">Máquina</th><th className="px-3">PN</th><th className="px-3 text-right">Troca</th><th className="px-3 text-right">Aguardando</th><th className="px-3">Quem</th><th className="px-3">Observação</th></tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {rows.map((s) => (
            <tr key={s.id}>
              <td className="whitespace-nowrap px-3 py-2 tabular">{at(s.startedAt)}</td>
              <td className="px-3">{s.machine}</td>
              <td className="px-3 font-mono text-xs">{s.fromPn ? `${s.fromPn} → ` : ''}{s.pn}</td>
              <td className={cx('px-3 text-right tabular font-semibold', (s.setupMin ?? 0) > target && 'text-red-700')}>{hm(s.setupMin)}</td>
              <td className="px-3 text-right tabular">{hm(s.waitMin)}</td>
              <td className="px-3 text-xs">{s.operatorName ?? s.responsible ?? '—'}</td>
              <td className="px-3 text-xs text-gray-600">{[s.toolReason, s.toolJustification, s.stopAfter && `parou: ${s.stopAfter}`, s.source === 'controle_setup' && 'app antigo', SETUP_STATE_LABEL[s.status] !== 'Finalizado' && SETUP_STATE_LABEL[s.status]].filter(Boolean).join(' · ')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
