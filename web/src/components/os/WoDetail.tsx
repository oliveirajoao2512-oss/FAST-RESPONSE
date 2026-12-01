import { useQueryClient } from '@tanstack/react-query';
import { ArrowRightLeft, CalendarCheck, CalendarX, Check, CheckCircle2, FileDown, Lock, LogOut, Pause, Pencil, Pin, PinOff, Play, Trash2, UserPlus, Wrench, X, XCircle } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { componentTool, WO_CANCELABLE_STATUSES, WO_PRIORITIES, WO_PRIORITY_LABELS } from '@shared/maintenance';
import { errorMessage, post, withSlot } from '../../lib/api';
import { duration, fmtDateTime, fmtShort } from '../../lib/format';
import { useMe } from '../../lib/session';
import { useToast } from '../../lib/toast';
import { eventText, useWoDetail, useWoDomain, useWoOptions, type WorkOrderDetail } from '../../lib/workOrders';
import { Button, cx, ErrorBox, Field, Input, Modal, Select, Spinner, Textarea } from '../ui';
import { PhotoPicker, uploadWoFiles } from './NewWoModal';
import { WoHeadline, WoSituation, WoToolTag, WoWhere } from './parts';
import { ToolPicker } from './ToolPicker';

type Prompt = 'pausar' | 'devolver' | 'passar' | 'incluir' | 'dispositivo' | 'finalizar' | 'excluir' | 'cancelar' | null;

/** Re-renders every 30 s so the running times stay current. */
function useTick(on: boolean) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => set((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, [on]);
}

export function WoDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const me = useMe();
  const D = useWoDomain();
  const opts = useWoOptions();
  const q = useWoDetail(id);
  const o = q.data;
  useTick(!!o && o.status !== 'finalizada' && o.status !== 'recusada' && o.status !== 'cancelada');
  return (
    <Modal open wide onClose={onClose} title={o ? `${o.code} · ${o.asset_ref}${o.tool_code && o.location_type ? ` · ${o.tool_code}` : ''}` : D.d === 'ajuste' ? 'Ordem de ajuste' : 'Ordem de manutenção'}>
      {q.isLoading ? <Spinner /> : q.error ? <ErrorBox error={q.error} onRetry={() => q.refetch()} /> : o && (
        <Body o={o} meId={me.id} isAdmin={me.role === 'admin'} canWork={!!opts.data?.canWork} canLead={!!opts.data?.canLead} canAnalyze={!!opts.data?.canAnalyze} onClose={onClose}
          // one order at a time: colleagues already on another open order cannot be added, passed to or marked as helpers
          team={(opts.data?.team ?? []).map((t) => { const b = opts.data?.busy?.[t.id]; return { ...t, busyAt: b && b.id !== o.id ? b.code : undefined }; })}
          myBusy={(() => { const b = opts.data?.busy?.[me.id]; return b && b.id !== o.id ? b : undefined; })()} />
      )}
    </Modal>
  );
}

type TeamMember = { id: string; name: string; role?: string; busyAt?: string };
const teamLabel = (t: TeamMember) => `${t.name}${t.busyAt ? ` (atuando na ${t.busyAt})` : ''}`;

function Body({ o, meId, isAdmin, canWork, canLead, canAnalyze, team, myBusy, onClose }: {
  o: WorkOrderDetail; meId: string; isAdmin: boolean; canWork: boolean; canLead: boolean; canAnalyze: boolean; team: TeamMember[];
  myBusy?: { code: string; id: string; domain: string }; onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const D = useWoDomain();
  const S = D.short;
  const adj = D.d === 'ajuste';
  const [busy, setBusy] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<Prompt>(null);
  const finished = o.status === 'finalizada';
  const working = o.workers.some((w) => w.id === meId);
  const handOverToMe = o.transfer_to === meId;
  const live = !finished && o.status !== 'recusada' && o.status !== 'cancelada';
  // opened by mistake: whoever opened it (or the leadership) cancels it while nobody is working on it
  const canCancel = WO_CANCELABLE_STATUSES.includes(o.status) && (o.opened_by === meId || canLead || isAdmin);
  const inAnalysis = o.status === 'em_analise';
  const toolType = componentTool(o.component);
  const canEditTool = !!toolType && o.status !== 'recusada' && o.status !== 'cancelada' && (o.opened_by === meId || canWork);
  const others = team.filter((t) => !o.workers.some((w) => w.id === t.id));
  const canInclude = (o.status === 'em_atendimento' || o.status === 'pausada') && (working || canLead) && others.some((t) => !t.busyAt);

  const run = async (action: string, body: unknown = {}, ok?: string) => {
    setBusy(action);
    try {
      await post(`${D.api}/${o.id}/${action}`, body);
      await qc.invalidateQueries({ queryKey: ['os'] });
      if (ok) toast('ok', ok);
      return true;
    } catch (e) {
      toast('error', errorMessage(e));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const acceptLabel = handOverToMe ? `Assumir a ${S}` : o.status === 'programada' ? 'Iniciar a manutenção' : o.status === 'aberta' ? `Aceitar ${S}` : `Entrar na ${S}`;
  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <WoHeadline o={o} />
        <WoWhere o={o} />
        <div className="text-sm"><WoSituation o={o} meId={meId} /></div>
      </div>
      {toolType && (
        <div className={cx('flex flex-wrap items-center gap-3 rounded-xl border-2 px-3 py-2.5', o.tool_code ? 'border-gray-900 bg-gray-50' : 'border-dashed border-amber-400 bg-amber-50')}>
          <WoToolTag o={o} big />
          <span className="min-w-0 flex-1 text-sm text-gray-700">{o.tool_code ? o.tool_description ?? '' : `Quem abriu não sabia qual. ${canEditTool ? 'Informe aqui quando identificar.' : ''}`}</span>
          {canEditTool && <Button size="sm" onClick={() => setPrompt('dispositivo')}><Pencil size={14} />{o.tool_code ? 'Trocar' : 'Informar'}</Button>}
        </div>
      )}
      <a href={withSlot(`${D.api}/${o.id}/comprovante.pdf`)} target="_blank" rel="noreferrer" className="inline-flex">
        <Button size="sm"><FileDown size={16} />Comprovante (PDF)</Button>
      </a>

      {handOverToMe && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <ArrowRightLeft size={16} /><span className="flex-1"><b>{o.transfer_from_name}</b> quer passar esta {S} para você.</span>
          {myBusy ? <span className="w-full text-xs">Você está atuando na {myBusy.code}: finalize, devolva ou saia dela para assumir esta.</span>
            : <Button size="sm" kind="success" loading={busy === 'aceitar'} onClick={() => run('aceitar', {}, `Você assumiu a ${S}.`)}><Check size={16} />Aceitar</Button>}
          <Button size="sm" loading={busy === 'recusar'} onClick={() => run('recusar', {}, 'Passagem recusada.')}>Recusar</Button>
        </div>
      )}
      {o.transfer_from === meId && o.transfer_to && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm">
          <ArrowRightLeft size={16} /><span className="flex-1">Aguardando <b>{o.transfer_to_name}</b> aceitar a passagem. Até lá, a {S} continua com você.</span>
          <Button size="sm" loading={busy === 'recusar'} onClick={() => run('recusar', {}, 'Passagem cancelada.')}>Cancelar passagem</Button>
        </div>
      )}

      {inAnalysis && canAnalyze && <ScheduleAnalysis o={o} run={run} busy={busy} />}

      {/* main actions: large, for use on tablets and phones */}
      {live && !inAnalysis && (canWork || working) && (
        <div className="flex flex-wrap gap-2">
          {canWork && !working && !handOverToMe && myBusy && (
            <p className="flex w-full items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-900" role="status">
              <Lock size={16} className="shrink-0" />Você está atuando na <b>{myBusy.code}</b>. Uma ordem por vez: finalize, devolva ou saia dela para aceitar esta.
            </p>
          )}
          {canWork && !working && !handOverToMe && !myBusy && (
            <Button kind="primary" className="min-h-11 flex-1 sm:flex-none" loading={busy === 'aceitar'} onClick={() => run('aceitar', {}, o.status === 'aberta' ? `${S} aceita. Quem abriu já está vendo que você está atuando.` : `Você entrou na ${S}.`)}>
              <Wrench size={18} />{acceptLabel}
            </Button>
          )}
          {working && (
            <>
              <Button kind="success" className="min-h-11 flex-1 sm:flex-none" onClick={() => setPrompt('finalizar')}><CheckCircle2 size={18} />Finalizar</Button>
              {o.status === 'em_atendimento'
                ? <Button className="min-h-11" onClick={() => setPrompt('pausar')}><Pause size={18} />Pausar</Button>
                : <Button className="min-h-11" loading={busy === 'retomar'} onClick={() => run('retomar', {}, 'Atendimento retomado.')}><Play size={18} />Retomar</Button>}
              {!o.transfer_to && <Button className="min-h-11" onClick={() => setPrompt('passar')}><ArrowRightLeft size={18} />Passar</Button>}
              <Button className="min-h-11" onClick={() => setPrompt('devolver')}><LogOut size={18} />{o.workers.length > 1 ? `Sair da ${S}` : 'Devolver'}</Button>
            </>
          )}
          {canInclude && <Button className="min-h-11" onClick={() => setPrompt('incluir')}><UserPlus size={18} />Incluir {D.worker}</Button>}
          {!working && canLead && o.status === 'pausada' && <Button className="min-h-11" loading={busy === 'retomar'} onClick={() => run('retomar', {}, 'Atendimento retomado.')}><Play size={18} />Retomar</Button>}
        </div>
      )}

      {live && !inAnalysis && canLead && <QueueControls o={o} team={team} run={run} busy={busy} />}
      {canCancel && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-gray-600">
          <span>Abriu por engano?</span>
          <Button size="sm" kind="ghost" className="text-red-700" onClick={() => setPrompt('cancelar')}><XCircle size={15} />Cancelar {S}</Button>
        </div>
      )}
      {o.status === 'cancelada' && (
        <div className="rounded-lg border border-gray-300 bg-gray-50 px-3 py-2 text-sm text-gray-700" role="status">
          <b>{S} cancelada</b> por {o.cancelled_by_name} em {fmtDateTime(o.cancelled_at)}. Motivo: {o.cancel_reason}. Não conta nos indicadores.
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[1fr_16rem]">
        <div className="space-y-4">
          {(o.part_number || o.virgin_pct != null) && (
            <Section title="Dados do ajuste">
              <p className="text-sm text-gray-800">
                {o.part_number && <>Part number: <b>{o.part_number}</b></>}
                {o.part_number && o.virgin_pct != null && ' · '}
                {o.virgin_pct != null && <>Material: <b>{o.virgin_pct}%</b> virgem e <b>{o.regrind_pct}%</b> moído</>}
              </p>
            </Section>
          )}
          {o.scheduled && (
            <Section title="Manutenção programada">
              <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
                <div><dt className="text-xs text-gray-500">Data pedida</dt><dd>{fmtDateTime(o.requested_start)}</dd></div>
                <div><dt className="text-xs text-gray-500">Horas de parada</dt><dd>{o.planned_hours} h</dd></div>
                {o.analyzed_at && <div className="sm:col-span-2"><dt className="text-xs text-gray-500">Aprovação do gestor de Manutenção</dt><dd>
                  {o.status === 'recusada' ? <b className="text-red-700">Recusada</b> : <>Aprovada para <b>{fmtDateTime(o.planned_start)}</b></>}
                  {' '}por {o.analyzed_by_name} em {fmtShort(o.analyzed_at)}{o.analysis_note ? ` · ${o.analysis_note}` : ''}
                </dd></div>}
              </dl>
            </Section>
          )}
          <Section title={adj ? 'Motivo / problema da parada' : o.scheduled ? 'O que será feito' : 'Problema'}>
            <p className="whitespace-pre-wrap text-sm text-gray-800">{o.description}</p>
            <p className="mt-1 text-xs text-gray-500">{o.imported
              ? `Carregada do histórico antigo${o.legacy_number ? ` (OS nº ${o.legacy_number})` : ''}: aberta em ${new Date(o.opened_at).toLocaleDateString('pt-BR')}, sem hora registrada`
              : `Aberta por ${o.opened_by_name} em ${fmtDateTime(o.opened_at)}`}</p>
          </Section>
          {finished && (
            <Section title={adj ? 'Ação tomada' : 'Serviço realizado'}>
              <p className="whitespace-pre-wrap text-sm text-gray-800">{o.service_done}</p>
              {o.material && <p className="mt-1 text-sm text-gray-700"><span className="font-medium">{adj ? 'Observações' : 'Material'}:</span> {o.material}</p>}
              <p className="mt-1 text-xs text-gray-500">Finalizada por {o.finished_by_name} em {fmtDateTime(o.finished_at)}</p>
            </Section>
          )}
          <Photos o={o} canAdd={o.opened_by === meId || canWork} />
          <Section title="Histórico">
            <ol className="space-y-1.5 border-l-2 border-gray-200 pl-3">
              {o.events.filter((e) => e.action !== 'anexou').map((e) => (
                <li key={e.id} className="text-sm">
                  <span className="text-xs tabular text-gray-500">{fmtShort(e.created_at)}</span>{' '}
                  <span className="font-medium">{e.actor_name ?? 'Sistema'}</span> {eventText(e)}
                </li>
              ))}
            </ol>
          </Section>
        </div>
        <aside className="space-y-3">
          <Section title="Tempos (automáticos)">
            <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
              <Time label="Espera na fila" ms={inAnalysis ? null : o.times.waitMs} running={o.status === 'aberta' || o.status === 'programada'} />
              <Time label={adj ? 'Tempo de ajuste' : 'Atendimento'} ms={o.times.workMs} running={o.status === 'em_atendimento'} />
              <Time label="Pausado" ms={o.times.pausedMs} running={o.status === 'pausada'} />
              <Time label="Total" ms={inAnalysis || o.status === 'recusada' ? null : o.times.totalMs} running={live && !inAnalysis} />
            </dl>
          </Section>
          {o.hoursByWorker.length > 0 && (
            <Section title={`Horas por ${D.worker}`}>
              <ul className="space-y-1 text-sm">{o.hoursByWorker.map((w) => <li key={w.id} className="flex justify-between gap-2"><span>{w.name}</span><span className="tabular text-gray-700">{duration(w.ms)}</span></li>)}</ul>
            </Section>
          )}
          {isAdmin && <Button kind="ghost" size="sm" className="text-red-700" onClick={() => setPrompt('excluir')}><Trash2 size={14} />Excluir definitivamente</Button>}
        </aside>
      </div>

      {prompt === 'pausar' && <PauseModal onClose={() => setPrompt(null)} onConfirm={async (motivo) => (await run('pausar', { motivo }, `${S} pausada.`)) && setPrompt(null)} busy={busy === 'pausar'} />}
      {prompt === 'devolver' && (
        <ReasonModal title={o.workers.length > 1 ? `Sair da ${S}` : 'Devolver para a fila'} busy={busy === 'devolver'} onClose={() => setPrompt(null)}
          hint={o.workers.length > 1 ? `Os outros ${D.workers} continuam na ${S}.` : `A ${S} volta para a fila e outro ${D.worker} pode aceitar.`}
          onConfirm={async (motivo) => (await run('devolver', { motivo }, o.workers.length > 1 ? `Você saiu da ${S}.` : `${S} devolvida para a fila.`)) && setPrompt(null)} />
      )}
      {prompt === 'cancelar' && <ReasonModal title={`Cancelar a ${S}`} busy={busy === 'cancelar'} onClose={() => setPrompt(null)}
        confirmLabel={`Cancelar a ${S}`} closeLabel="Voltar" placeholder="Ex.: abri na máquina errada, era a 17B"
        hint={`Use quando a ${S} foi aberta por engano (máquina errada, em duplicidade, problema já resolvido). Ela sai da fila, fica em Finalizadas como cancelada e não conta nos indicadores. Para um serviço feito, use Finalizar.`}
        onConfirm={async (motivo) => (await run('cancelar', { motivo }, `${S} cancelada. Quem tinha sido avisado já sabe.`)) && setPrompt(null)} />}
      {prompt === 'passar' && <PassModal team={team.filter((t) => !o.workers.some((w) => w.id === t.id))} busy={busy === 'passar'} onClose={() => setPrompt(null)}
        onConfirm={async (userId) => (await run('passar', { userId }, `Pedido enviado. A ${S} muda de mãos quando o colega aceitar.`)) && setPrompt(null)} />}
      {prompt === 'incluir' && <IncludeModal o={o} team={others} busy={busy === 'incluir'} onClose={() => setPrompt(null)}
        onConfirm={async (userId, desdeInicio) => (await run('incluir', { userId, desdeInicio }, `${team.find((t) => t.id === userId)?.name ?? 'Colega'} incluído na ${S}. As horas já estão contando.`)) && setPrompt(null)} />}
      {prompt === 'dispositivo' && toolType && <ToolModal o={o} type={toolType} busy={busy === 'dispositivo'} onClose={() => setPrompt(null)}
        onConfirm={async (toolCode) => (await run('dispositivo', { toolCode }, toolCode ? `${toolType === 'dispositivo' ? 'Dispositivo' : 'Trim die'} ${toolCode} registrado.` : 'Registrado como não informado.')) && setPrompt(null)} />}
      {prompt === 'finalizar' && <FinishModal o={o} team={others} onClose={() => setPrompt(null)} onDone={() => { setPrompt(null); }} />}
      {prompt === 'excluir' && <PurgeModal o={o} onClose={() => setPrompt(null)} onDone={onClose} />}
    </div>
  );
}

/** Gestor of Manutenção: approve the planned maintenance (the date can be changed) or refuse it with a reason. */
function ScheduleAnalysis({ o, run, busy }: { o: WorkOrderDetail; run: (a: string, b?: unknown, ok?: string) => Promise<boolean>; busy: string | null }) {
  const local = (x: string | null) => {
    if (!x) return '';
    const d = new Date(x);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  };
  const [when, setWhen] = useState(local(o.requested_start));
  const [hours, setHours] = useState(String(o.planned_hours ?? ''));
  const [obs, setObs] = useState('');
  const [refusing, setRefusing] = useState(false);
  const [motivo, setMotivo] = useState('');
  const h = Number(hours.replace(',', '.'));
  return (
    <div className="space-y-3 rounded-xl border border-violet-300 bg-violet-50 p-3">
      <p className="text-sm font-semibold text-violet-900">Aprovação da manutenção programada</p>
      {!refusing ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Data e hora aprovadas"><Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} /></Field>
            <Field label="Horas de parada"><Input type="number" inputMode="decimal" min={0.5} step={0.5} value={hours} onChange={(e) => setHours(e.target.value)} /></Field>
          </div>
          <Field label="Observação (opcional)"><Input value={obs} onChange={(e) => setObs(e.target.value)} maxLength={500} placeholder="Ex.: antecipar a produção do PN 10001060542" /></Field>
          <div className="flex flex-wrap gap-2">
            <Button kind="success" className="min-h-11" disabled={!when || !(h > 0)} loading={busy === 'analisar'}
              onClick={() => run('analisar', { decisao: 'aprovar', plannedStart: new Date(when).toISOString(), plannedHours: h, obs: obs.trim() || null }, 'Manutenção programada aprovada. A manutenção já foi avisada.')}>
              <CalendarCheck size={18} />Aprovar{when !== local(o.requested_start) ? ' com a nova data' : ''}
            </Button>
            <Button className="min-h-11" onClick={() => setRefusing(true)}><CalendarX size={18} />Recusar</Button>
          </div>
        </>
      ) : (
        <>
          <Field label="Motivo da recusa" required><Textarea rows={2} value={motivo} onChange={(e) => setMotivo(e.target.value)} maxLength={500} /></Field>
          <div className="flex flex-wrap gap-2">
            <Button kind="danger" className="min-h-11" disabled={!motivo.trim()} loading={busy === 'analisar'}
              onClick={() => run('analisar', { decisao: 'recusar', motivo: motivo.trim() }, 'Manutenção programada recusada. Quem pediu foi avisado.')}>Recusar</Button>
            <Button className="min-h-11" onClick={() => setRefusing(false)}>Voltar</Button>
          </div>
        </>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section><h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-gray-500">{title}</h3>{children}</section>;
}

function Time({ label, ms, running }: { label: string; ms: number | null; running: boolean }) {
  return (
    <div>
      <dt className="text-xs text-gray-500">{label}</dt>
      <dd className={cx('font-semibold tabular', running ? 'text-blue-700' : 'text-gray-900')}>{ms == null ? '—' : duration(ms)}{running && ms != null && <span className="ml-1 text-xs font-normal">correndo</span>}</dd>
    </div>
  );
}

function QueueControls({ o, team, run, busy }: { o: WorkOrderDetail; team: { id: string; name: string }[]; run: (a: string, b?: unknown, ok?: string) => Promise<boolean>; busy: string | null }) {
  return (
    <div className="flex flex-wrap items-end gap-3 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2">
      <span className="w-full text-xs font-semibold uppercase tracking-wide text-gray-500">Gestão da fila</span>
      <label className="text-xs text-gray-600">Prioridade
        <Select value={o.priority} disabled={busy === 'prioridade'} onChange={(e) => run('prioridade', { priority: e.target.value }, 'Prioridade alterada.')} className="mt-0.5 w-36">
          {WO_PRIORITIES.map((p) => <option key={p} value={p}>{WO_PRIORITY_LABELS[p]}</option>)}
        </Select>
      </label>
      {o.status === 'aberta' && (
        <label className="text-xs text-gray-600">Indicar para
          <Select value={o.suggested_to ?? ''} disabled={busy === 'indicar'} onChange={(e) => run('indicar', { userId: e.target.value || null }, e.target.value ? 'Aviso enviado.' : 'Indicação removida.')} className="mt-0.5 w-48">
            <option value="">Ninguém</option>
            {team.map((t: TeamMember) => <option key={t.id} value={t.id} disabled={!!t.busyAt}>{teamLabel(t)}</option>)}
          </Select>
        </label>
      )}
      <Button size="sm" loading={busy === 'prioridade'} onClick={() => run('prioridade', { pinned: !o.pinned }, o.pinned ? 'Saiu do topo da fila.' : 'Fixada no topo da fila.')}>
        {o.pinned ? <><PinOff size={14} />Tirar do topo</> : <><Pin size={14} />Fixar no topo</>}
      </Button>
    </div>
  );
}

function Photos({ o, canAdd }: { o: WorkOrderDetail; canAdd: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const D = useWoDomain();
  const [busy, setBusy] = useState(false);
  if (!o.attachments.length && !canAdd) return null;
  const add = async (files: File[]) => {
    setBusy(true);
    try {
      await uploadWoFiles(D.api, o.id, files, o.status === 'aberta' ? 'abertura' : 'servico');
      await qc.invalidateQueries({ queryKey: ['os'] });
    } catch (e) {
      toast('error', errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Fotos">
      <div className="flex flex-wrap gap-2">
        {o.attachments.map((f) => (
          <a key={f.id} href={withSlot(`${D.api}/files/${f.id}`)} target="_blank" rel="noreferrer" className="block h-20 w-20 overflow-hidden rounded-lg border border-gray-200 bg-gray-50" title={`${f.purpose === 'servico' ? 'Serviço' : 'Abertura'} · ${f.filename}`}>
            {f.mime.startsWith('image/') ? <img src={withSlot(`${D.api}/files/${f.id}`)} alt={f.filename} className="h-full w-full object-cover" loading="lazy" /> : <span className="flex h-full items-center justify-center p-1 text-center text-xs text-gray-500">{f.filename}</span>}
          </a>
        ))}
        {canAdd && (
          <label className={cx('flex h-20 w-20 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed border-gray-300 text-xs text-gray-500 hover:border-brand-400', busy && 'opacity-50')}>
            {busy ? 'Enviando…' : '+ Foto'}
            <input type="file" accept="image/*,video/*" multiple className="sr-only" disabled={busy} onChange={(e) => { add(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
          </label>
        )}
      </div>
    </Section>
  );
}

function PauseModal({ onClose, onConfirm, busy }: { onClose: () => void; onConfirm: (m: string) => void; busy: boolean }) {
  const D = useWoDomain();
  const [reason, setReason] = useState<string>(D.pauseReasons[0]);
  const [other, setOther] = useState('');
  const text = reason === 'Outro' ? other.trim() : reason;
  return (
    <Modal open onClose={onClose} title={`Pausar ${D.short}`} footer={<><Button onClick={onClose}>Cancelar</Button><Button kind="primary" loading={busy} disabled={!text} onClick={() => onConfirm(text)}><Pause size={16} />Pausar</Button></>}>
      <div className="space-y-2" role="radiogroup" aria-label="Motivo da pausa">
        {D.pauseReasons.map((r) => (
          <label key={r} className={cx('flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2.5 text-sm', reason === r ? 'border-brand-500 bg-brand-50' : 'border-gray-200')}>
            <input type="radio" name="pause" checked={reason === r} onChange={() => setReason(r)} className="accent-brand-600" />{r}
          </label>
        ))}
        {reason === 'Outro' && <Input value={other} onChange={(e) => setOther(e.target.value)} placeholder="Qual o motivo?" maxLength={300} aria-label="Outro motivo" />}
        <p className="text-xs text-gray-500">O tempo pausado é contado à parte e não entra no tempo de atendimento.</p>
      </div>
    </Modal>
  );
}

function ReasonModal({ title, hint, busy, onClose, onConfirm, confirmLabel = 'Confirmar', closeLabel = 'Cancelar', placeholder = 'Ex.: precisa de eletricista' }: {
  title: string; hint: string; busy: boolean; onClose: () => void; onConfirm: (m: string) => void; confirmLabel?: string; closeLabel?: string; placeholder?: string;
}) {
  const [text, setText] = useState('');
  return (
    <Modal open onClose={onClose} title={title} footer={<><Button onClick={onClose}>{closeLabel}</Button><Button kind="primary" loading={busy} disabled={!text.trim()} onClick={() => onConfirm(text.trim())}>{confirmLabel}</Button></>}>
      <Field label="Motivo" required hint={hint}><Textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} maxLength={300} placeholder={placeholder} /></Field>
    </Modal>
  );
}

function PassModal({ team, busy, onClose, onConfirm }: { team: TeamMember[]; busy: boolean; onClose: () => void; onConfirm: (id: string) => void }) {
  const { short: S } = useWoDomain();
  const [to, setTo] = useState('');
  return (
    <Modal open onClose={onClose} title={`Passar a ${S}`} footer={<><Button onClick={onClose}>Cancelar</Button><Button kind="primary" loading={busy} disabled={!to} onClick={() => onConfirm(to)}><ArrowRightLeft size={16} />Enviar pedido</Button></>}>
      <Field label="Para quem?" required hint={`A ${S} só muda de mãos quando o colega aceitar. Até lá, continua com você.`}>
        <Select value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">Selecione…</option>
          {team.map((t: TeamMember) => <option key={t.id} value={t.id} disabled={!!t.busyAt}>{teamLabel(t)}</option>)}
        </Select>
      </Field>
    </Modal>
  );
}

/** Someone else is doing the job too: they join the order and their hours count. */
function IncludeModal({ o, team, busy, onClose, onConfirm }: { o: WorkOrderDetail; team: TeamMember[]; busy: boolean; onClose: () => void; onConfirm: (id: string, desdeInicio: boolean) => void }) {
  const D = useWoDomain();
  const [who, setWho] = useState('');
  const [fromStart, setFromStart] = useState(false);
  return (
    <Modal open onClose={onClose} title={`Incluir ${D.worker} na ${D.short}`}
      footer={<><Button onClick={onClose}>Cancelar</Button><Button kind="primary" loading={busy} disabled={!who} onClick={() => onConfirm(who, fromStart)}><UserPlus size={16} />Incluir</Button></>}>
      <div className="space-y-3">
        <Field label="Quem está trabalhando junto?" required hint={`A pessoa entra na ${D.short} na hora, sem precisar aceitar, e é avisada.`}>
          <Select value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="">Selecione…</option>
            {team.map((t: TeamMember) => <option key={t.id} value={t.id} disabled={!!t.busyAt}>{teamLabel(t)}</option>)}
          </Select>
        </Field>
        {o.first_accepted_at && (
          <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-gray-200 px-3 py-2.5 text-sm">
            <input type="checkbox" checked={fromStart} onChange={(e) => setFromStart(e.target.checked)} className="mt-0.5 accent-brand-600" />
            <span>Está junto desde o início do atendimento ({fmtShort(o.first_accepted_at)})<span className="block text-xs text-gray-500">Sem marcar, as horas contam a partir de agora.</span></span>
          </label>
        )}
      </div>
    </Modal>
  );
}

/** Informs or corrects the device / trim die of the order. */
function ToolModal({ o, type, busy, onClose, onConfirm }: { o: WorkOrderDetail; type: 'dispositivo' | 'trim_die'; busy: boolean; onClose: () => void; onConfirm: (code: string | null) => void }) {
  const [code, setCode] = useState<string | null | undefined>(undefined);
  const name = type === 'dispositivo' ? 'dispositivo' : 'trim die';
  return (
    <Modal open onClose={onClose} title={`${o.tool_code ? 'Trocar' : 'Informar'} o ${name} · ${o.code}`}
      footer={<><Button onClick={onClose}>Cancelar</Button><Button kind="primary" loading={busy} disabled={code === undefined || code === o.tool_code} onClick={() => onConfirm(code ?? null)}><Check size={16} />Salvar</Button></>}>
      <div className="space-y-2">
        {o.tool_code && <p className="text-sm text-gray-600">Hoje: <b className="font-mono">{o.tool_code}</b>{o.tool_description ? ` · ${o.tool_description}` : ''}</p>}
        <ToolPicker type={type} asset={o.location_type ? o.asset_ref : ''} pn={o.part_number ?? ''} value={code} onChange={setCode} />
        <p className="text-xs text-gray-500">A troca fica registrada no histórico da {o.domain === 'ajuste' ? 'OA' : 'OS'}.</p>
      </div>
    </Modal>
  );
}

function FinishModal({ o, team, onClose, onDone }: { o: WorkOrderDetail; team: TeamMember[]; onClose: () => void; onDone: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const D = useWoDomain();
  const adj = D.d === 'ajuste';
  const [servico, setServico] = useState('');
  const [material, setMaterial] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [helpers, setHelpers] = useState<string[]>([]);
  const [askHelpers, setAskHelpers] = useState(false);
  // the opener may have answered "machine stopped" wrong: whoever did the job confirms it (João, 01/12/2026)
  const asksStop = o.location_type === 'maquina' && !o.scheduled;
  const [stopped, setStopped] = useState(o.machine_stopped);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      if (files.length) await uploadWoFiles(D.api, o.id, files, 'servico');
      await post(`${D.api}/${o.id}/finalizar`, { servico: servico.trim(), material: material.trim() || null, ajudantes: helpers, ...(asksStop ? { maquinaParada: stopped } : {}) });
      await qc.invalidateQueries({ queryKey: ['os'] });
      toast('ok', `${o.code} finalizada. Quem abriu foi avisado.`);
      onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={`Finalizar ${o.code}`}
      footer={<><Button onClick={onClose}>Cancelar</Button><Button kind="success" loading={busy} disabled={!servico.trim()} onClick={confirm}><CheckCircle2 size={16} />Finalizar</Button></>}>
      <div className="space-y-3">
        <Field label={adj ? 'Ação tomada' : 'O que foi feito?'} required><Textarea value={servico} onChange={(e) => setServico(e.target.value)} rows={3} maxLength={2000} placeholder={adj ? 'Ex.: ajustado tempo de sopro e peso conferido' : 'Ex.: troca do retentor do cilindro e teste de vazamento'} /></Field>
        <Field label={adj ? 'Observações' : 'Material utilizado'}><Input value={material} onChange={(e) => setMaterial(e.target.value)} maxLength={500} placeholder="Opcional" /></Field>
        <PhotoPicker files={files} onChange={setFiles} label="Foto do serviço (opcional)" />
        {asksStop && (
          <div className="rounded-lg border border-gray-200 px-3 py-2.5">
            <span className="block text-sm font-medium text-gray-700">A máquina {o.asset_ref} ficou parada durante o {adj ? 'ajuste' : 'serviço'}?</span>
            <div className="mt-1.5 flex gap-2" role="radiogroup" aria-label="A máquina ficou parada">
              <Button size="sm" kind={stopped ? 'primary' : 'secondary'} onClick={() => setStopped(true)}>Sim, parada</Button>
              <Button size="sm" kind={!stopped ? 'primary' : 'secondary'} onClick={() => setStopped(false)}>Não, rodando</Button>
            </div>
            <p className="mt-1 text-xs text-gray-500">{stopped !== o.machine_stopped ? `Na abertura foi marcado "${o.machine_stopped ? 'parada' : 'rodando'}": a correção fica no histórico e vale para o apontamento da produção.` : 'Vem do que foi marcado na abertura; corrija se estiver errado.'}</p>
          </div>
        )}
        {team.length > 0 && (
          <div className="rounded-lg border border-gray-200 px-3 py-2.5">
            <span className="block text-sm font-medium text-gray-700">{o.workers.length > 1 ? `Feita por ${o.workers.map((w) => w.name.split(' ')[0]).join(', ')}. ` : ''}Mais alguém fez este serviço junto?</span>
            <div className="mt-1.5 flex gap-2" role="radiogroup" aria-label="Mais alguém fez junto">
              <Button size="sm" kind={!askHelpers ? 'primary' : 'secondary'} onClick={() => { setAskHelpers(false); setHelpers([]); }}>Não</Button>
              <Button size="sm" kind={askHelpers ? 'primary' : 'secondary'} onClick={() => setAskHelpers(true)}><UserPlus size={14} />Sim, incluir</Button>
            </div>
            {askHelpers && (
              <div className="mt-2 grid gap-1 sm:grid-cols-2">
                {team.map((t) => (
                  <label key={t.id} className={cx('flex items-center gap-2 rounded-md border px-2.5 py-2 text-sm', t.busyAt ? 'cursor-not-allowed border-gray-100 text-gray-400' : 'cursor-pointer', helpers.includes(t.id) ? 'border-brand-500 bg-brand-50' : 'border-gray-200')}>
                    <input type="checkbox" className="accent-brand-600" disabled={!!t.busyAt} checked={helpers.includes(t.id)} onChange={(e) => setHelpers(e.target.checked ? [...helpers, t.id] : helpers.filter((x) => x !== t.id))} />{teamLabel(t)}
                  </label>
                ))}
                <p className="text-xs text-gray-500 sm:col-span-2">Quem você marcar ganha as horas desde o início deste atendimento e aparece no comprovante.</p>
              </div>
            )}
          </div>
        )}
        {error != null && <ErrorBox error={error} />}
      </div>
    </Modal>
  );
}

function PurgeModal({ o, onClose, onDone }: { o: WorkOrderDetail; onClose: () => void; onDone: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { api, short: S } = useWoDomain();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      await post(`${api}/${o.id}/purge`, { confirm: text });
      await qc.invalidateQueries({ queryKey: ['os'] });
      toast('ok', `${o.code} excluída sem rastro.`);
      onDone();
    } catch (e) {
      toast('error', errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title="Excluir definitivamente"
      footer={<><Button onClick={onClose}><X size={16} />Cancelar</Button><Button kind="danger" loading={busy} disabled={text.trim().toUpperCase() !== o.code} onClick={go}><Trash2 size={16} />Excluir</Button></>}>
      <p className="mb-3 text-sm text-gray-700">Use só para {S} de teste. A {S}, as fotos, o histórico e as notificações são apagados e não podem ser recuperados.</p>
      <Field label={`Digite ${o.code} para confirmar`}><Input value={text} onChange={(e) => setText(e.target.value)} /></Field>
    </Modal>
  );
}
