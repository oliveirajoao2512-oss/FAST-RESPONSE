import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileUp, KeyRound, Pencil, Plus, Save, Smartphone, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { pnKey } from '@shared/partNumbers';
import { shiftRanges, shiftSchedule, WEEKDAY_NAMES, type Shift } from '@shared/shifts';
import { toolMatches } from '@shared/tools';
import { EMAIL_NOTIFICATION_OPTIONS } from '@shared/config';
import { oeeGroupOf } from '@shared/oeeGroups';
import { ASSET_TYPE_LABELS, ASSET_TYPES, PRIORITIES, PRIORITY_LABELS, ORDER_ONLY_ROLES, ROLE_LABELS, ROLES } from '@shared/constants';
import { FormError } from '../components/actions';
import { Button, Card, cx, Empty, ErrorBox, Field, Input, Modal, Select, Spinner, Textarea } from '../components/ui';
import { errorMessage, get, post, put, qs } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { useMeta } from '../lib/meta';
import { can, useMe } from '../lib/session';
import { useToast } from '../lib/toast';
import { useWoOptions } from '../lib/workOrders';

// ---------------------------------------------------------------- users

export function UsersPage() {
  const meta = useMeta();
  const q = useQuery({ queryKey: ['admin-users'], queryFn: () => get('/api/admin/users') });
  const [edit, setEdit] = useState<any>(null);
  const [reset, setReset] = useState<any>(null);
  const [filter, setFilter] = useState('');
  const [noPhone, setNoPhone] = useState(false);
  const active = (q.data ?? []).filter((u: any) => u.active);
  const withPhone = active.filter((u: any) => u.push_devices > 0).length;
  const list = (q.data ?? []).filter((u: any) => (!filter || `${u.name} ${u.email ?? ''} ${u.registration ?? ''} ${u.area_name ?? ''}`.toLowerCase().includes(filter.toLowerCase()))
    && (!noPhone || (u.active && !u.push_devices)));
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">Usuários</h1>
        <div className="flex gap-2">
          <Input placeholder="Filtrar…" value={filter} onChange={(e) => setFilter(e.target.value)} className="w-48" />
          <Button kind="primary" onClick={() => setEdit({})}><Plus size={16} />Novo usuário</Button>
        </div>
      </div>
      <p className="text-sm text-gray-500">Usuários não são excluídos: desative para bloquear o acesso e manter o histórico.</p>
      {q.data && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-orange-200 bg-orange-50 px-4 py-3 text-sm">
          <Smartphone size={18} className="text-orange-600" />
          <span><b>{withPhone}</b> de <b>{active.length}</b> usuários ativos recebem os avisos no celular. Quem não ativou só vê os avisos dentro do app.</span>
          <label className="ml-auto flex items-center gap-2"><input type="checkbox" checked={noPhone} onChange={(e) => setNoPhone(e.target.checked)} />Mostrar só quem não ativou</label>
        </div>
      )}
      {q.isLoading ? <Spinner /> : q.error ? <ErrorBox error={q.error} /> : (
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-left text-xs uppercase text-gray-500"><tr><th className="px-3 py-2">Nome</th><th>E-mail / matrícula</th><th>Perfil</th><th>Área</th><th>Situação</th><th>Avisos no celular</th><th>Último acesso</th><th /></tr></thead>
            <tbody className="divide-y">
              {list.map((u: any) => (
                <tr key={u.id} className={cx(!u.active && 'text-gray-400')}>
                  <td className="px-3 py-2 font-medium">{u.name}</td>
                  <td>{u.email ?? <span className="text-gray-500">Sem e-mail</span>}{u.registration && <div className="text-xs text-gray-500">Mat. {u.registration}</div>}</td>
                  <td>{ROLE_LABELS[u.role as keyof typeof ROLE_LABELS]}</td>
                  <td>{u.area_name ?? '—'}</td>
                  <td>{!u.active ? 'Inativo' : u.locked ? <span className="text-red-700">Bloqueado (tentativas)</span> : u.must_change_password ? 'Senha provisória' : 'Ativo'}</td>
                  <td className="text-xs">
                    {u.push_devices > 0
                      ? <span className="inline-flex items-center gap-1 text-emerald-700" title={u.push_last_ok ? `Último aviso entregue: ${fmtDateTime(u.push_last_ok)}` : 'Ainda sem aviso entregue'}><Smartphone size={13} />Ativo{u.push_devices > 1 ? ` (${u.push_devices} aparelhos)` : ''}</span>
                      : <span className="text-gray-400">Não ativou</span>}
                  </td>
                  <td className="text-xs">{fmtDateTime(u.last_login_at)}</td>
                  <td className="whitespace-nowrap px-2 text-right">
                    <Button size="sm" kind="ghost" onClick={() => setEdit(u)} aria-label="Editar"><Pencil size={14} /></Button>
                    <Button size="sm" kind="ghost" onClick={() => setReset(u)} aria-label="Redefinir senha"><KeyRound size={14} /></Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {edit && <UserModal user={edit} areas={meta?.areas ?? []} onClose={() => setEdit(null)} />}
      {reset && <ResetModal user={reset} onClose={() => setReset(null)} />}
    </div>
  );
}

function UserModal({ user, areas, onClose }: { user: any; areas: any[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const isNew = !user.id;
  const [f, setF] = useState({
    name: user.name ?? '', email: user.email ?? '', registration: user.registration ?? '', role: user.role ?? 'colaborador',
    areaId: user.area_id ? String(user.area_id) : '', active: user.active ?? true, password: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<any>(null);
  const set = (k: string, v: unknown) => setF((s) => ({ ...s, [k]: v }));
  const submit = async () => {
    setBusy(true);
    setError(null);
    const body: any = { name: f.name, email: f.email.trim() || null, registration: f.registration || null, role: f.role, areaId: f.areaId ? Number(f.areaId) : null, active: f.active };
    try {
      if (isNew) await post('/api/admin/users', { ...body, password: f.password });
      else await put(`/api/admin/users/${user.id}`, body);
      toast('ok', isNew ? 'Usuário criado' : 'Usuário atualizado');
      qc.invalidateQueries();
      onClose();
    } catch (e) {
      setError({ msg: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={isNew ? 'Novo usuário' : `Editar ${user.name}`} footer={<><Button onClick={onClose}>Cancelar</Button><Button kind="primary" loading={busy} onClick={submit}>Salvar</Button></>}>
      <FormError error={error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Nome completo" required className="sm:col-span-2"><Input value={f.name} onChange={(e) => set('name', e.target.value)} /></Field>
        <Field label="E-mail" hint="Opcional. Quem não tem e-mail entra pela matrícula e recebe os avisos só no sistema."><Input type="email" value={f.email} onChange={(e) => set('email', e.target.value)} /></Field>
        <Field label="Matrícula" required={!f.email.trim()} hint="Usada no login. Obrigatória quando não há e-mail."><Input value={f.registration} onChange={(e) => set('registration', e.target.value)} /></Field>
        <Field label="Perfil" required hint={f.role === 'manutentor' ? 'Entra só nas Ordens de Manutenção, sem acesso ao resto do sistema.' : f.role === 'tecnico_processo' ? 'Entra só nas Ordens de Ajuste, sem acesso ao resto do sistema.' : f.role === 'setupista' ? 'Entra só no Setup e pode abrir OS e OA, sem acesso ao resto do sistema.' : f.role === 'plant_manager' ? 'Permissões de gestor na planta inteira, dashboards dos dois módulos e o Painel da planta.' : undefined}>
          <Select value={f.role} onChange={(e) => set('role', e.target.value)}>{ROLES.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}</Select>
        </Field>
        <Field label="Área" required={['lider', 'colaborador'].includes(f.role)}>
          <Select value={f.areaId} onChange={(e) => set('areaId', e.target.value)}><option value="">—</option>{areas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</Select>
        </Field>
        {isNew && <Field label="Senha provisória" required hint="Qualquer senha, sem exigência. O usuário cria a senha pessoal no primeiro acesso." className="sm:col-span-2"><Input value={f.password} onChange={(e) => set('password', e.target.value)} autoComplete="new-password" /></Field>}
        <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" className="h-4 w-4 accent-brand-600" checked={f.active} onChange={(e) => set('active', e.target.checked)} />Ativo</label>
      </div>
      <RoleHelp />
    </Modal>
  );
}

function RoleHelp() {
  return (
    <details className="mt-4 text-xs text-gray-600">
      <summary className="cursor-pointer font-medium">O que cada perfil pode fazer</summary>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li><strong>Colaborador</strong>: abre pendências, assume pendências sem responsável, executa e conclui as suas, gerencia etapas das suas, solicita alteração de prazo, valida pendências que abriu, comenta e anexa.</li>
        <li><strong>Líder de área</strong>: tudo do colaborador + atribui, transfere, cancela, altera e aprova prazos, valida e reabre pendências da sua área; conduz a reunião; vê relatórios.</li>
        <li><strong>Gestor</strong>: as ações do líder em todas as áreas + auditoria, cadastros e fechamento do ranking.</li>
        <li><strong>Administrador</strong>: tudo + usuários e configurações do sistema.</li>
        <li>Ninguém apaga pendências ou altera o histórico de auditoria.</li>
      </ul>
    </details>
  );
}

function ResetModal({ user, onClose }: { user: any; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [pw, setPw] = useState('');
  const [error, setError] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal open onClose={onClose} title={`Redefinir senha — ${user.name}`} footer={<><Button onClick={onClose}>Cancelar</Button><Button kind="primary" loading={busy} onClick={async () => {
      setBusy(true);
      try {
        await post(`/api/admin/users/${user.id}/reset-password`, { password: pw });
        toast('ok', 'Senha redefinida; o usuário deverá trocá-la no próximo acesso');
        qc.invalidateQueries({ queryKey: ['admin-users'] });
        onClose();
      } catch (e) { setError({ msg: errorMessage(e) }); } finally { setBusy(false); }
    }}>Redefinir</Button></>}>
      <FormError error={error} />
      <Field label="Nova senha provisória" hint="Qualquer senha, sem exigência. O usuário cria a senha pessoal no próximo acesso; as sessões ativas são encerradas."><Input value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" /></Field>
    </Modal>
  );
}

// ---------------------------------------------------------------- settings

export function SettingsPage() {
  const me = useMe();
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['settings'], queryFn: () => get('/api/admin/settings') });
  const [cfg, setCfg] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<any>(null);
  useEffect(() => { if (q.data) setCfg(structuredClone(q.data.config)); }, [q.data]);
  if (q.isLoading || !cfg) return q.error ? <ErrorBox error={q.error} /> : <Spinner />;
  const editable = can.manageSettings(me);
  const set = (path: string, value: unknown) => setCfg((c: any) => {
    const next = structuredClone(c);
    const keys = path.split('.');
    let o = next;
    for (const k of keys.slice(0, -1)) o = o[k];
    o[keys.at(-1)!] = value;
    return next;
  });
  const n = (path: string, label: string, hint?: string, step = 1) => {
    const v = path.split('.').reduce((o: any, k) => o[k], cfg);
    return <Field label={label} hint={hint}><Input type="number" step={step} value={v} disabled={!editable} onChange={(e) => set(path, Number(e.target.value))} /></Field>;
  };
  const b = (path: string, label: string) => {
    const v = path.split('.').reduce((o: any, k) => o[k], cfg);
    return <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4 accent-brand-600" disabled={!editable} checked={v} onChange={(e) => set(path, e.target.checked)} />{label}</label>;
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await put('/api/admin/settings', { config: cfg });
      toast('ok', 'Configurações salvas');
      qc.invalidateQueries();
    } catch (e) { setError({ msg: errorMessage(e) }); } finally { setBusy(false); }
  };
  return (
    <div className="max-w-4xl space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">Configurações</h1>
        {editable && <Button kind="primary" loading={busy} onClick={save}><Save size={16} />Salvar</Button>}
      </div>
      {!editable && <p className="text-sm text-gray-500">Somente leitura: apenas administradores alteram configurações.</p>}
      <FormError error={error} />
      <Section title="Prazos">
        <Field label="Fuso horário da fábrica" hint="Ex.: America/Sao_Paulo"><Input value={cfg.timezone} disabled={!editable} onChange={(e) => set('timezone', e.target.value)} /></Field>
        {n('deadline.days', 'Prazo padrão (dias após a abertura)', 'D+1 = vence no dia seguinte')}
        <Field label="Horário de vencimento"><Input type="time" value={cfg.deadline.time} disabled={!editable} onChange={(e) => set('deadline.time', e.target.value)} /></Field>
        {n('deadline.criticalSafetyHours', 'Prazo de segurança crítica (horas)')}
        {n('deadline.dueSoonHours', 'Aviso de prazo próximo (horas antes)')}
        <div className="space-y-2">{b('deadline.skipWeekends', 'Contar apenas dias úteis (pula sábado, domingo e feriados)')}</div>
        <Field label="Feriados (AAAA-MM-DD, um por linha)" className="sm:col-span-2">
          <Textarea value={cfg.deadline.holidays.join('\n')} disabled={!editable} onChange={(e) => set('deadline.holidays', e.target.value.split(/\s+/).filter(Boolean))} />
        </Field>
      </Section>
      <Section title="Turnos">
        <p className="text-sm text-gray-600 sm:col-span-2">Cada ordem de manutenção e de ajuste conta no turno em que foi aberta. Informe quando cada turno começa (ele vai até o início do próximo), os dias em que trabalha e, se for o caso, o horário diferente de sábado. O que acontecer quando nenhum turno está trabalhando conta como "Fora do turno". Esse calendário também é o tempo planejado dos indicadores.</p>
        <div className="space-y-3 sm:col-span-2">
          {cfg.shifts.map((s: Shift, i: number) => {
            const upd = (patch: Partial<Shift>) => set('shifts', cfg.shifts.map((x: Shift, j: number) => (j === i ? { ...x, ...patch } : x)));
            const days = s.days ?? [1, 2, 3, 4, 5, 6, 7];
            return (
              <div key={i} className="space-y-2 rounded-lg border border-gray-200 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="w-44"><Input value={s.name} disabled={!editable} aria-label="Nome do turno" onChange={(e) => upd({ name: e.target.value })} /></div>
                  <span className="text-sm text-gray-600">começa às</span>
                  <div className="w-36"><Input type="time" value={s.start} disabled={!editable} aria-label="Início do turno" onChange={(e) => upd({ start: e.target.value })} /></div>
                  {editable && cfg.shifts.length > 1 && <Button kind="ghost" size="sm" aria-label="Remover turno" onClick={() => set('shifts', cfg.shifts.filter((_: any, j: number) => j !== i))}><Trash2 size={15} /></Button>}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-gray-700">
                  <span className="text-gray-600">Dias:</span>
                  {WEEKDAY_NAMES.map((w, k) => (
                    <label key={w} className="inline-flex items-center gap-1">
                      <input type="checkbox" disabled={!editable} checked={days.includes(k + 1)}
                        onChange={(e) => upd({ days: e.target.checked ? [...days, k + 1].sort() : days.filter((d) => d !== k + 1), ...(k === 5 && e.target.checked ? { saturday: null } : {}) })} />
                      {w.slice(0, 3)}
                    </label>
                  ))}
                </div>
                {!days.includes(6) && (
                  <div className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
                    <label className="inline-flex items-center gap-1.5">
                      <input type="checkbox" disabled={!editable} checked={!!s.saturday} onChange={(e) => upd({ saturday: e.target.checked ? { start: s.start, end: s.start } : null })} />
                      Trabalha no sábado com outro horário
                    </label>
                    {s.saturday && (<>
                      <span>das</span><div className="w-32"><Input type="time" value={s.saturday.start} disabled={!editable} aria-label="Início no sábado" onChange={(e) => upd({ saturday: { ...s.saturday!, start: e.target.value } })} /></div>
                      <span>às</span><div className="w-32"><Input type="time" value={s.saturday.end} disabled={!editable} aria-label="Fim no sábado" onChange={(e) => upd({ saturday: { ...s.saturday!, end: e.target.value } })} /></div>
                    </>)}
                  </div>
                )}
              </div>
            );
          })}
          {editable && cfg.shifts.length < 6 && <Button size="sm" onClick={() => set('shifts', [...cfg.shifts, { name: `${cfg.shifts.length + 1}º turno`, start: '00:00', days: [1, 2, 3, 4, 5] }])}><Plus size={15} />Adicionar turno</Button>}
          <p className="text-xs text-gray-500">{shiftRanges(cfg.shifts.filter((s: Shift) => /^\d{2}:\d{2}$/.test(s.start))).map((s) => `${s.name}: ${shiftSchedule(s)}`).join(' · ')}</p>
        </div>
      </Section>
      <Section title="PCP e Setup">
        <p className="text-sm text-gray-600 sm:col-span-2">Enquanto não estiver liberado, só o administrador usa o Planejamento diário e o Setup (o perfil Setup usa o quadro de Setup sempre).</p>
        <div className="sm:col-span-2">{b('pcp.setupDashboard', 'Liberar o Desempenho de setup (Indicadores) para Processos e Plant Manager')}</div>
        <div className="sm:col-span-2">{b('pcp.released', 'Liberar: Plant Manager e gestor de Produção programam; líderes de Produção também fazem setup')}</div>
        <div className="sm:col-span-2"><PcpPeople value={cfg.pcp.users ?? []} disabled={!editable} onChange={(v) => set('pcp.users', v)} /></div>
        <div className="sm:col-span-2"><PcpPeople value={cfg.pcp.launchers ?? []} disabled={!editable} onChange={(v) => set('pcp.launchers', v)}
          title="Pessoas que também lançam produção" text="Usam o Lançar produção como os líderes de Produção (e veem Planejamento, Conferência e OEE)." /></div>
        <div className="sm:col-span-2"><PcpPeople value={cfg.pcp.indicators ?? []} disabled={!editable} onChange={(v) => set('pcp.indicators', v)}
          title="Pessoas que veem os indicadores" text="Veem em Indicadores os painéis de manutenção (OS), ajustes (OA) e produção, só para consulta." /></div>
      </Section>
      <Section title="Produção: OEE Máquina × OEE Montagem">
        <div className="sm:col-span-2"><OeeMachinesPicker value={cfg.production?.oeeMachines ?? []} disabled={!editable} onChange={(v) => set('production.oeeMachines', v)} /></div>
      </Section>
      <Section title="Fichas técnicas de processo">
        <p className="text-sm text-gray-600 sm:col-span-2">Enquanto não estiver liberado, só o administrador (e as pessoas avisadas) usam as Fichas técnicas.</p>
        <div className="sm:col-span-2">{b('fichas.released', 'Liberar: técnicos de processo, área de Processos e Plant Manager preenchem as fichas')}</div>
        <div className="sm:col-span-2"><PcpPeople value={cfg.fichas.notify ?? []} disabled={!editable} onChange={(v) => set('fichas.notify', v)}
          title="Pessoas avisadas a cada ficha salva" text="Recebem o aviso com o Excel no modelo para subir no SGI e marcam a revisão como enviada. Sem ninguém aqui, o aviso vai para os administradores." /></div>
      </Section>
      <Section title="Fluxo e encerramento">
        <div className="space-y-2 sm:col-span-2">
          {b('workflow.requireValidation', 'Exigir validação da solução (quem abriu ou líder da área)')}
          {b('workflow.allowSelfValidation', 'Permitir que quem concluiu valide a própria solução')}
        </div>
        <Field label="Evidência obrigatória para prioridades">
          <div className="flex flex-wrap gap-3">{PRIORITIES.map((p) => (
            <label key={p} className="flex items-center gap-1 text-sm"><input type="checkbox" className="accent-brand-600" disabled={!editable} checked={cfg.workflow.evidenceRequiredForPriorities.includes(p)}
              onChange={(e) => set('workflow.evidenceRequiredForPriorities', e.target.checked ? [...cfg.workflow.evidenceRequiredForPriorities, p] : cfg.workflow.evidenceRequiredForPriorities.filter((x: string) => x !== p))} />{PRIORITY_LABELS[p]}</label>
          ))}</div>
        </Field>
        <Field label="Alteração de prazo precisa de aprovação para">
          <div className="flex flex-wrap gap-3">{ROLES.filter((r) => r !== 'admin' && !ORDER_ONLY_ROLES.includes(r)).map((r) => (
            <label key={r} className="flex items-center gap-1 text-sm"><input type="checkbox" className="accent-brand-600" disabled={!editable} checked={cfg.workflow.deadlineChangeRequiresApprovalFor.includes(r)}
              onChange={(e) => set('workflow.deadlineChangeRequiresApprovalFor', e.target.checked ? [...cfg.workflow.deadlineChangeRequiresApprovalFor, r] : cfg.workflow.deadlineChangeRequiresApprovalFor.filter((x: string) => x !== r))} />{ROLE_LABELS[r]}</label>
          ))}</div>
        </Field>
        {n('complexity.moderateMinSteps', 'Etapas obrigatórias para "moderada"')}
        {n('complexity.complexMinSteps', 'Etapas obrigatórias para "complexa"')}
        {n('recurrence.windowDays', 'Janela de reincidência (dias)', 'Mesmo ativo + mesma categoria concluída dentro da janela')}
      </Section>
      <Section title="Avisos das ordens de manutenção e de ajuste">
        <p className="text-sm text-gray-600 sm:col-span-2">Enquanto ninguém aceita a ordem, o sistema cobra sozinho: primeiro a equipe e os líderes da Manutenção (OS) ou de Processos (OA) de novo, depois os gestores da área e o Plant Manager. Os avisos chegam no sininho e no celular de quem ativou os avisos. Use 0 para desligar uma etapa.</p>
        <div className="sm:col-span-2">{b('orders.notifyTeamOnEveryOpen', 'Avisar a equipe de toda ordem nova (máquina parada sempre avisa)')}</div>
        {n('orders.stoppedRemindMinutes', 'Máquina parada: cobrar a equipe e os líderes após (minutos)')}
        {n('orders.stoppedManagerMinutes', 'Máquina parada: avisar gestores e Plant Manager após (minutos)')}
        {n('orders.runningRemindMinutes', 'Máquina rodando: cobrar a equipe e os líderes após (minutos)')}
        {n('orders.runningManagerMinutes', 'Máquina rodando: avisar gestores e Plant Manager após (minutos)')}
        <div className="sm:col-span-2">
          <StoppedLadderEditor ladder={cfg.orders.stoppedLadder} editable={editable} onChange={(v) => set('orders.stoppedLadder', v)} />
        </div>
      </Section>
      <Section title="Escalonamento e alertas">
        <div className="space-y-2 sm:col-span-2">
          {b('escalation.notifyLeadersOnOverdue', 'Avisar líderes da área quando uma pendência atrasar')}
          {b('escalation.notifyManagersOnCriticalSafety', 'Avisar gestores imediatamente em segurança crítica')}
        </div>
        {n('escalation.managerAfterOverdueHours', 'Escalonar para gestores após (horas de atraso)')}
        <div className="text-sm text-gray-600 sm:col-span-2">Anexos armazenados em: <span className="font-medium text-gray-800">{q.data.storage}</span></div>
      </Section>
      <Section title="Avisos por e-mail">
        <div className="text-sm text-gray-600 sm:col-span-2">
          {q.data.emailEnabled
            ? <span className="font-medium text-emerald-700">E-mail ligado ({q.data.emailProvider === 'brevo' ? 'Brevo' : 'SMTP'}): os avisos marcados abaixo também vão para o e-mail cadastrado de cada pessoa.</span>
            : <span className="font-medium text-amber-700">E-mail ainda não ligado no servidor: os avisos ficam só no sistema e no celular. Para ligar, coloque BREVO_API_KEY e EMAIL_FROM no Render.</span>}
          <span className="mt-1 block text-xs text-gray-500">Só recebe quem tem e-mail no cadastro (Administração → Usuários).</span>
        </div>
        <div className="space-y-2 sm:col-span-2">
          {EMAIL_NOTIFICATION_OPTIONS.map((o) => (
            <label key={o.type} className="flex items-center gap-2 text-sm">
              <input type="checkbox" className="h-4 w-4 accent-brand-600" disabled={!editable} checked={cfg.email.types.includes(o.type)}
                onChange={(e) => set('email.types', e.target.checked ? [...cfg.email.types, o.type] : cfg.email.types.filter((x: string) => x !== o.type))} />{o.label}
            </label>
          ))}
        </div>
        {editable && <div className="sm:col-span-2"><EmailTestButton disabled={!q.data.emailEnabled} /></div>}
      </Section>
      <Section title="Pontuação do ranking">
        {n('scoring.base.simples', 'Pontos base — simples')}
        {n('scoring.base.moderada', 'Pontos base — moderada')}
        {n('scoring.base.complexa', 'Pontos base — complexa')}
        {n('scoring.onTimeBonusPct', 'Bônus no prazo (%)')}
        {n('scoring.latePenaltyPct', 'Penalidade por atraso (%)')}
        {n('scoring.reopenPenalty', 'Penalidade por reabertura (pontos)')}
        {n('scoring.recurrencePenalty', 'Penalidade por reincidência (pontos)')}
        {n('scoring.stepPoints', 'Pontos por etapa em pendência de outro')}
        {n('scoring.quickSelfCloseMinutes', 'Encerramento prematuro (minutos)')}
        {n('scoring.maxSimplePerMonth', 'Máximo de simples pontuadas por mês')}
        {n('scoring.minIssuesForChampion', 'Mínimo de validadas para campeão')}
      </Section>
    </div>
  );
}

type LadderLevel = { minutes: number; userIds: string[] };

/** Escada de máquina parada: levels by time since the opening; each level adds people to the ones before. */
function StoppedLadderEditor({ ladder, editable, onChange }: { ladder: LadderLevel[]; editable: boolean; onChange: (v: LadderLevel[]) => void }) {
  const users = useQuery({ queryKey: ['admin-users'], queryFn: () => get<any[]>('/api/admin/users'), enabled: editable });
  const [pick, setPick] = useState<Record<number, string>>({});
  const byId = new Map((users.data ?? []).map((u) => [u.id, u]));
  const active = (users.data ?? []).filter((u) => u.active);
  const update = (i: number, l: LadderLevel) => onChange(ladder.map((x, j) => (j === i ? l : x)));
  const addLevel = () => onChange([...ladder, { minutes: (ladder.at(-1)?.minutes ?? 15) + 30, userIds: [] }]);
  return (
    <div className="space-y-3 rounded-lg border border-red-200 bg-red-50/40 p-3">
      <div>
        <div className="text-sm font-semibold text-gray-800">Escada de máquina parada</div>
        <p className="text-xs text-gray-600">Máquina parada com OS ou OA ainda não finalizada (aceita ou não): ao passar cada tempo desde a abertura, avisa as pessoas do nível e também as dos níveis anteriores. Vai pelo sininho, celular e e-mail (se ligado). Ordens abertas há mais de 24 h não entram.</p>
      </div>
      {ladder.length === 0 && <p className="text-sm text-gray-500">Desligada: nenhum nível.</p>}
      {ladder.map((l, i) => {
        const before = new Set(ladder.slice(0, i).flatMap((x) => x.userIds));
        const options = active.filter((u) => !l.userIds.includes(u.id) && !before.has(u.id));
        return (
          <div key={i} className="rounded-md border border-gray-200 bg-white p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">Nível {i + 1}: parada há</span>
              <div className="w-24"><Input type="number" min={1} value={l.minutes} disabled={!editable} aria-label={`Minutos do nível ${i + 1}`}
                onChange={(e) => update(i, { ...l, minutes: Number(e.target.value) })} /></div>
              <span className="text-sm text-gray-600">min ({waitLabel(l.minutes)})</span>
              {editable && <Button size="sm" kind="ghost" className="ml-auto" onClick={() => onChange(ladder.filter((_, j) => j !== i))}><Trash2 size={14} />Tirar nível</Button>}
            </div>
            {i > 0 && before.size > 0 && <p className="mt-1 text-xs text-gray-500">Também avisa de novo: {[...before].map((id) => byId.get(id)?.name ?? 'pessoa removida').join(', ')}</p>}
            <div className="mt-2 flex flex-wrap gap-2">
              {l.userIds.map((id) => {
                const u = byId.get(id);
                return (
                  <span key={id} className={cx('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs', u && u.active ? 'bg-gray-100 text-gray-800' : 'bg-amber-100 text-amber-800')}>
                    {u?.name ?? 'Pessoa não encontrada'}{u && !u.email && <span className="text-amber-700" title="Sem e-mail no cadastro: recebe só no sistema e no celular">· sem e-mail</span>}{u && !u.active && ' · inativo'}
                    {editable && <button type="button" className="ml-1 text-gray-500 hover:text-red-600" aria-label={`Tirar ${u?.name ?? 'pessoa'}`} onClick={() => update(i, { ...l, userIds: l.userIds.filter((x) => x !== id) })}>×</button>}
                  </span>
                );
              })}
              {l.userIds.length === 0 && <span className="text-xs text-amber-700">Nenhuma pessoa neste nível.</span>}
            </div>
            {editable && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <div className="w-full max-w-xs"><Select value={pick[i] ?? ''} aria-label={`Pessoa para o nível ${i + 1}`} onChange={(e) => setPick({ ...pick, [i]: e.target.value })}>
                  <option value="">Escolha uma pessoa…</option>
                  {options.map((u) => <option key={u.id} value={u.id}>{u.name} · {ROLE_LABELS[u.role as keyof typeof ROLE_LABELS] ?? u.role}</option>)}
                </Select></div>
                <Button size="sm" disabled={!pick[i]} onClick={() => { update(i, { ...l, userIds: [...l.userIds, pick[i]] }); setPick({ ...pick, [i]: '' }); }}><Plus size={14} />Incluir</Button>
              </div>
            )}
          </div>
        );
      })}
      {editable && ladder.length < 6 && <Button size="sm" onClick={addLevel}><Plus size={14} />Adicionar nível</Button>}
      {editable && <p className="text-xs text-gray-500">Depois de mexer, clique em Salvar no topo da página.</p>}
    </div>
  );
}

function waitLabel(m: number) {
  if (!Number.isFinite(m) || m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}

function EmailTestButton({ disabled }: { disabled: boolean }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <Button size="sm" disabled={disabled} loading={busy} onClick={async () => {
      setBusy(true);
      try { const r = await post<{ sentTo: string }>('/api/admin/email-teste', {}); toast('ok', `E-mail de teste enviado para ${r.sentTo}`); }
      catch (e) { toast('error', errorMessage(e)); } finally { setBusy(false); }
    }}>Enviar e-mail de teste para mim</Button>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <Card title={title}><div className="grid gap-3 sm:grid-cols-2">{children}</div></Card>;
}

// ---------------------------------------------------------------- catalogs

export function CatalogsPage() {
  const meta = useMeta();
  const qc = useQueryClient();
  const toast = useToast();
  const assets = useQuery({ queryKey: ['assets-all'], queryFn: () => get('/api/assets?all=true') });
  const [cat, setCat] = useState<any>(null);
  const [asset, setAsset] = useState<any>(null);
  const [templates, setTemplates] = useState<string>('');
  useEffect(() => {
    if (meta) setTemplates(meta.stepTemplates.map((t) => `# ${t.name}\n${t.steps.join('\n')}`).join('\n\n'));
  }, [meta]);
  const saveTemplates = async () => {
    const parsed = templates.split(/\n(?=# )/).map((block) => {
      const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
      return { name: lines[0]?.replace(/^#\s*/, '') ?? '', steps: lines.slice(1) };
    }).filter((t) => t.name && t.steps.length);
    try {
      await put('/api/admin/step-templates', { templates: parsed });
      toast('ok', 'Modelos de etapas salvos');
      qc.invalidateQueries({ queryKey: ['meta'] });
    } catch (e) { toast('error', errorMessage(e)); }
  };
  return (
    <div className="space-y-5">
      <h1 className="text-2xl font-bold">Cadastros</h1>
      <Card title="Categorias de problema" actions={<Button size="sm" onClick={() => setCat({})}><Plus size={14} />Categoria</Button>}>
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase text-gray-500"><tr><th className="py-1">Nome</th><th>Área</th><th>Segurança</th><th>Exige evidência</th><th>Ativa</th><th /></tr></thead>
          <tbody className="divide-y">{meta?.categories.map((c) => (
            <tr key={c.id} className={cx(!c.active && 'text-gray-400')}><td className="py-1.5">{c.name}</td><td>{meta.areas.find((a) => a.id === c.area_id)?.name ?? 'Todas'}</td>
              <td>{c.is_safety ? 'Sim' : '—'}</td><td>{c.requires_evidence ? 'Sim' : '—'}</td><td>{c.active ? 'Sim' : 'Não'}</td>
              <td className="text-right"><Button size="sm" kind="ghost" onClick={() => setCat(c)}><Pencil size={14} /></Button></td></tr>
          ))}</tbody>
        </table>
      </Card>
      <Card title="Máquinas, equipamentos e moldes" actions={<Button size="sm" onClick={() => setAsset({})}><Plus size={14} />Cadastrar</Button>}>
        <p className="mb-2 text-xs text-gray-500">Usado como sugestão no cadastro de pendências e para detectar reincidências. Referências digitadas livremente também são aceitas.</p>
        {assets.data?.length === 0 ? <Empty>Nenhum item cadastrado.</Empty> : (
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase text-gray-500"><tr><th className="py-1">Tipo</th><th>Código</th><th>Descrição</th><th>Área</th><th /></tr></thead>
            <tbody className="divide-y">{assets.data?.map((a: any) => (
              <tr key={a.id} className={cx(!a.active && 'text-gray-400')}><td className="py-1.5">{ASSET_TYPE_LABELS[a.type as keyof typeof ASSET_TYPE_LABELS]}</td><td className="font-mono">{a.code}</td><td>{a.description}</td><td>{a.area_name ?? '—'}</td>
                <td className="text-right"><Button size="sm" kind="ghost" onClick={() => setAsset(a)}><Pencil size={14} /></Button></td></tr>
            ))}</tbody>
          </table>
        )}
      </Card>
      <PartNumbersCard />
      <ToolsCard />
      <Card title="Modelos de etapas" actions={<Button size="sm" kind="primary" onClick={saveTemplates}><Save size={14} />Salvar modelos</Button>}>
        <p className="mb-2 text-xs text-gray-500">Uma linha "# Nome do modelo" seguida de uma etapa por linha.</p>
        <Textarea rows={14} className="font-mono text-xs" value={templates} onChange={(e) => setTemplates(e.target.value)} />
      </Card>
      {cat && <CatalogModal title="Categoria" initial={cat} onClose={() => setCat(null)}
        fields={(f, set) => <>
          <Field label="Nome" required><Input value={f.name ?? ''} onChange={(e) => set('name', e.target.value)} /></Field>
          <Field label="Área"><Select value={f.area_id ?? ''} onChange={(e) => set('area_id', e.target.value ? Number(e.target.value) : null)}><option value="">Todas</option>{meta?.areas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</Select></Field>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={Boolean(f.is_safety)} onChange={(e) => set('is_safety', e.target.checked)} />Relacionada à segurança (crítica = tratamento imediato)</label>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={Boolean(f.requires_evidence)} onChange={(e) => set('requires_evidence', e.target.checked)} />Exige evidência para concluir</label>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.active ?? true} onChange={(e) => set('active', e.target.checked)} />Ativa</label>
        </>}
        save={(f) => {
          const body = { name: f.name, areaId: f.area_id ?? null, isSafety: Boolean(f.is_safety), requiresEvidence: Boolean(f.requires_evidence), active: f.active ?? true };
          return f.id ? put(`/api/admin/categories/${f.id}`, body) : post('/api/admin/categories', body);
        }} />}
      {asset && <CatalogModal title="Máquina / equipamento / molde" initial={asset} onClose={() => setAsset(null)}
        fields={(f, set) => <>
          <Field label="Tipo" required><Select value={f.type ?? 'maquina'} onChange={(e) => set('type', e.target.value)}>{ASSET_TYPES.map((t) => <option key={t} value={t}>{ASSET_TYPE_LABELS[t]}</option>)}</Select></Field>
          <Field label="Código" required><Input value={f.code ?? ''} onChange={(e) => set('code', e.target.value)} /></Field>
          <Field label="Descrição"><Input value={f.description ?? ''} onChange={(e) => set('description', e.target.value)} /></Field>
          <Field label="Área"><Select value={f.area_id ?? ''} onChange={(e) => set('area_id', e.target.value ? Number(e.target.value) : null)}><option value="">—</option>{meta?.areas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</Select></Field>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.active ?? true} onChange={(e) => set('active', e.target.checked)} />Ativo</label>
        </>}
        save={(f) => {
          const body = { type: f.type ?? 'maquina', code: f.code, description: f.description || null, areaId: f.area_id ?? null, active: f.active ?? true };
          return f.id ? put(`/api/admin/assets/${f.id}`, body) : post('/api/admin/assets', body);
        }} />}
    </div>
  );
}

function CatalogModal({ title, initial, fields, save, onClose }: { title: string; initial: any; fields: (f: any, set: (k: string, v: unknown) => void) => ReactNode; save: (f: any) => Promise<unknown>; onClose: () => void }) {
  const [f, setF] = useState<any>(initial);
  const [error, setError] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();
  const set = (k: string, v: unknown) => setF((s: any) => ({ ...s, [k]: v }));
  return (
    <Modal open onClose={onClose} title={title} footer={<><Button onClick={onClose}>Cancelar</Button><Button kind="primary" loading={busy} onClick={async () => {
      setBusy(true);
      try { await save(f); qc.invalidateQueries(); onClose(); } catch (e) { setError({ msg: errorMessage(e) }); } finally { setBusy(false); }
    }}>Salvar</Button></>}>
      <FormError error={error} />
      <div className="space-y-3">{fields(f, set)}</div>
    </Modal>
  );
}

function PartNumbersCard() {
  const list = useQuery<any[]>({ queryKey: ['admin-part-numbers'], queryFn: () => get('/api/admin/part-numbers') });
  const [search, setSearch] = useState('');
  const [edit, setEdit] = useState<any>(null);
  const [importing, setImporting] = useState(false);
  const all = list.data ?? [];
  const shown = useMemo(() => {
    const k = pnKey(search);
    const words = search.trim().toLowerCase();
    const hits = !words ? all : all.filter((p) => (k && pnKey(p.code).includes(k)) || [p.description, p.customer, p.machine].some((v) => v?.toLowerCase().includes(words)));
    return hits;
  }, [all, search]);
  const LIMIT = 60;
  return (
    <Card title="Part numbers" actions={<div className="flex gap-2">
      <Button size="sm" onClick={() => setImporting(true)}><FileUp size={14} />Importar planilha</Button>
      <Button size="sm" onClick={() => setEdit({})}><Plus size={14} />Cadastrar</Button></div>}>
      <p className="mb-2 text-xs text-gray-500">
        Base usada para reconhecer o PN enquanto ele é digitado na abertura de OS e OA. Com a base cadastrada, só PNs desta lista são aceitos.
        Importar a planilha de cadastro do PCP adiciona os PNs novos e completa os dados que faltam, sem apagar nada.
      </p>
      {list.isLoading ? <Spinner /> : list.error ? <ErrorBox error={list.error} /> : all.length === 0 ? <Empty>Nenhum part number cadastrado. Enquanto a base estiver vazia, o PN é digitado livremente.</Empty> : <>
        <div className="mb-2 flex flex-wrap items-center gap-3">
          <Input className="max-w-xs" placeholder="Buscar código, descrição ou cliente" value={search} onChange={(e) => setSearch(e.target.value)} />
          <span className="text-xs text-gray-500">{shown.length === all.length ? `${all.length} cadastrados` : `${shown.length} de ${all.length}`}</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase text-gray-500"><tr><th className="py-1">Código</th><th>Descrição</th><th>Cliente</th><th>Máquina padrão</th><th className="text-right">Ordens</th><th /></tr></thead>
            <tbody className="divide-y">{shown.slice(0, LIMIT).map((p) => (
              <tr key={p.id} className={cx(!p.active && 'text-gray-400')}><td className="py-1.5 font-mono">{p.code}</td><td>{p.description ?? '—'}</td><td>{p.customer ?? '—'}</td><td>{p.machine ?? '—'}</td>
                <td className="text-right tabular-nums">{p.orders || '—'}</td>
                <td className="text-right"><Button size="sm" kind="ghost" aria-label={`Editar ${p.code}`} onClick={() => setEdit(p)}><Pencil size={14} /></Button></td></tr>
            ))}</tbody>
          </table>
        </div>
        {shown.length > LIMIT && <p className="mt-2 text-xs text-gray-500">Mostrando {LIMIT} de {shown.length}. Use a busca para encontrar os outros.</p>}
      </>}
      {edit && <CatalogModal title="Part number" initial={edit} onClose={() => setEdit(null)}
        fields={(f, set) => <>
          <Field label="Código" required><Input className="font-mono" value={f.code ?? ''} onChange={(e) => set('code', e.target.value)} /></Field>
          <Field label="Descrição"><Input value={f.description ?? ''} onChange={(e) => set('description', e.target.value)} /></Field>
          <Field label="Cliente"><Input value={f.customer ?? ''} onChange={(e) => set('customer', e.target.value)} /></Field>
          <Field label="Máquina padrão"><Input value={f.machine ?? ''} onChange={(e) => set('machine', e.target.value)} /></Field>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.active ?? true} onChange={(e) => set('active', e.target.checked)} />Ativo (inativos não aparecem na abertura das ordens)</label>
        </>}
        save={(f) => {
          const body = { code: f.code ?? '', description: f.description || null, customer: f.customer || null, machine: f.machine || null, active: f.active ?? true };
          return f.id ? put(`/api/admin/part-numbers/${f.id}`, body) : post('/api/admin/part-numbers', body);
        }} />}
      {importing && <PnImportModal onClose={() => setImporting(false)} />}
    </Card>
  );
}

const TOOL_TYPE_LABEL: Record<string, string> = { dispositivo: 'Dispositivo', trim_die: 'Trim die' };
const splitList = (s: string) => s.split(/[\n,;/]+/).map((x) => x.trim()).filter(Boolean);

/** Devices (D) and trim dies (T): what the OS opening suggests after the machine is chosen. */
function ToolsCard() {
  const list = useQuery<any[]>({ queryKey: ['admin-tools'], queryFn: () => get('/api/admin/tools') });
  const machines = useWoOptions('manutencao').data?.places?.maquina ?? [];
  const [search, setSearch] = useState('');
  const [type, setType] = useState('');
  const [edit, setEdit] = useState<any>(null);
  const [importing, setImporting] = useState(false);
  const all = list.data ?? [];
  const shown = useMemo(() => all.filter((t) => (!type || t.type === type) && toolMatches(t, search)), [all, search, type]);
  const noPn = all.filter((t) => t.active && !t.part_numbers.length && !t.machines.length).length;
  const LIMIT = 60;
  return (
    <Card title="Dispositivos e trim dies" actions={<div className="flex gap-2">
      <Button size="sm" onClick={() => setImporting(true)}><FileUp size={14} />Importar planilha</Button>
      <Button size="sm" onClick={() => setEdit({ active: true, part_numbers: [], machines: [] })}><Plus size={14} />Cadastrar</Button></div>}>
      <p className="mb-2 text-xs text-gray-500">
        Na abertura de uma OS de dispositivo ou trim die, o sistema puxa o código (D405, T129) pela máquina e pelo part number que estava rodando.
        A ligação vem dos part numbers de cada dispositivo (planilha "Controle de Moldes e Dispositivos") e das máquinas marcadas aqui.
        Quando o manutentor informa o código numa OS, a máquina passa a sugerir esse dispositivo também.
      </p>
      {list.isLoading ? <Spinner /> : list.error ? <ErrorBox error={list.error} /> : all.length === 0 ? <Empty>Nenhum dispositivo cadastrado. Importe a planilha de controle de moldes e dispositivos.</Empty> : <>
        <div className="mb-2 flex flex-wrap items-center gap-3">
          <Input className="max-w-xs" placeholder="Buscar D/T, produto, molde ou PN" value={search} onChange={(e) => setSearch(e.target.value)} />
          <Select className="w-40" value={type} onChange={(e) => setType(e.target.value)} aria-label="Tipo"><option value="">Todos</option><option value="dispositivo">Dispositivos</option><option value="trim_die">Trim dies</option></Select>
          <span className="text-xs text-gray-500">{shown.length === all.length ? `${all.length} cadastrados` : `${shown.length} de ${all.length}`}{noPn ? ` · ${noPn} sem PN nem máquina (não aparecem como sugestão)` : ''}</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs uppercase text-gray-500"><tr><th className="py-1">Código</th><th>Produto</th><th>Molde</th><th className="text-right">PNs</th><th>Máquinas</th><th className="text-right">OS</th><th /></tr></thead>
            <tbody className="divide-y">{shown.slice(0, LIMIT).map((t) => (
              <tr key={t.code} className={cx(!t.active && 'text-gray-400')}>
                <td className="py-1.5 font-mono font-semibold">{t.code}</td>
                <td className="max-w-72 truncate" title={t.description ?? ''}>{t.description ?? '—'}</td>
                <td className="max-w-32 truncate text-xs" title={t.molds ?? ''}>{t.molds ?? '—'}</td>
                <td className="text-right tabular-nums" title={t.part_numbers.join(', ')}>{t.part_numbers.length || '—'}</td>
                <td className="text-xs">{t.machines.join(', ') || '—'}</td>
                <td className="text-right tabular-nums">{t.orders || '—'}</td>
                <td className="text-right"><Button size="sm" kind="ghost" aria-label={`Editar ${t.code}`} onClick={() => setEdit({ ...t, _original: t.code })}><Pencil size={14} /></Button></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        {shown.length > LIMIT && <p className="mt-2 text-xs text-gray-500">Mostrando {LIMIT} de {shown.length}. Use a busca para encontrar os outros.</p>}
      </>}
      {edit && <CatalogModal title={edit._original ? `${TOOL_TYPE_LABEL[edit.type]} ${edit._original}` : 'Dispositivo ou trim die'} initial={{ ...edit, pnText: (edit.part_numbers ?? []).join('\n') }} onClose={() => setEdit(null)}
        fields={(f, set) => <>
          <Field label="Código" required hint="D seguido do número para dispositivo (D405); T para trim die (T129).">
            <Input className="font-mono uppercase" value={f.code ?? ''} onChange={(e) => set('code', e.target.value)} placeholder="D405" />
          </Field>
          <Field label="Produto / descrição"><Input value={f.description ?? ''} onChange={(e) => set('description', e.target.value)} /></Field>
          <Field label="Molde(s)"><Input value={f.molds ?? ''} onChange={(e) => set('molds', e.target.value)} placeholder="M425" /></Field>
          <Field label="Part numbers que usam" hint="Um por linha. É por eles que a OS encontra o dispositivo."><Textarea rows={4} className="font-mono text-xs" value={f.pnText} onChange={(e) => set('pnText', e.target.value)} /></Field>
          <div>
            <span className="mb-1 block text-sm font-medium text-gray-700">Máquinas onde roda <span className="font-normal text-gray-500">(opcional)</span></span>
            <div className="grid max-h-40 grid-cols-4 gap-1 overflow-y-auto rounded-lg border border-gray-200 p-1.5 sm:grid-cols-6">
              {machines.map((m) => {
                const on = (f.machines ?? []).includes(m.code);
                return <label key={m.code} className={cx('flex cursor-pointer items-center gap-1 rounded border px-1.5 py-1 text-xs', on ? 'border-brand-500 bg-brand-50' : 'border-gray-200')}>
                  <input type="checkbox" className="accent-brand-600" checked={on} onChange={(e) => set('machines', e.target.checked ? [...(f.machines ?? []), m.code] : (f.machines ?? []).filter((x: string) => x !== m.code))} />{m.code}</label>;
              })}
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.active ?? true} onChange={(e) => set('active', e.target.checked)} />Ativo (inativos não aparecem na abertura das OS)</label>
        </>}
        save={(f) => {
          const body = { code: f.code ?? '', description: f.description || null, molds: f.molds || null, partNumbers: splitList(f.pnText ?? ''), machines: f.machines ?? [], active: f.active ?? true };
          return f._original ? put(`/api/admin/tools/${f._original}`, body) : post('/api/admin/tools', body);
        }} />}
      {importing && <ToolImportModal onClose={() => setImporting(false)} />}
    </Card>
  );
}

function ToolImportModal({ onClose }: { onClose: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<any>(null);
  const [error, setError] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const send = async (commit: boolean) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    setBusy(true); setError(null);
    try {
      const r = await post(`/api/admin/tools/import?commit=${commit ? 1 : 0}`, fd);
      if (!commit) { setPreview(r); return; }
      toast('ok', `${r.total} dispositivos e trim dies importados (${r.novos} novos)`);
      qc.invalidateQueries();
      onClose();
    } catch (e) { setError({ msg: errorMessage(e) }); setPreview(null); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} title="Importar dispositivos e trim dies" footer={<><Button onClick={onClose}>Cancelar</Button>
      {preview ? <Button kind="primary" loading={busy} onClick={() => send(true)}>Importar {preview.total}</Button>
        : <Button kind="primary" loading={busy} disabled={!file} onClick={() => send(false)}>Conferir planilha</Button>}</>}>
      <FormError error={error} />
      <div className="space-y-3 text-sm">
        <p className="text-gray-600">Envie a planilha "Controle de Moldes e Dispositivos" (.xlsx). São lidas as abas com uma coluna de part number ("Código produto" ou "Part number") e uma de "Dispositivo" ou "Trim die". Os PNs da planilha são somados aos já cadastrados; nada é apagado.</p>
        <input type="file" accept=".xlsx,.xlsm" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null); }} />
        {preview && (
          <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
            <p><b>{preview.dispositivos}</b> dispositivos e <b>{preview.trimDies}</b> trim dies ({preview.vinculos} ligações com part numbers): <b>{preview.novos}</b> novos e {preview.existentes} já cadastrados.</p>
            <p className="mt-1 text-xs text-gray-500">Abas lidas: {preview.abas.join(', ')}</p>
            {preview.exemplos.length > 0 && <ul className="mt-2 space-y-0.5 text-xs">{preview.exemplos.map((t: any) => (
              <li key={t.code}><span className="font-mono font-semibold">{t.code}</span>{t.description ? ` · ${t.description}` : ''}{` · ${t.part_numbers} PN`}</li>))}</ul>}
          </div>
        )}
      </div>
    </Modal>
  );
}

function PnImportModal({ onClose }: { onClose: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<any>(null);
  const [error, setError] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  const send = async (commit: boolean) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    setBusy(true); setError(null);
    try {
      const r = await post(`/api/admin/part-numbers/import?commit=${commit ? 1 : 0}`, fd);
      if (!commit) { setPreview(r); return; }
      toast('ok', `${r.total} part numbers importados (${r.novos} novos)`);
      qc.invalidateQueries();
      onClose();
    } catch (e) { setError({ msg: errorMessage(e) }); setPreview(null); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} title="Importar part numbers" footer={<><Button onClick={onClose}>Cancelar</Button>
      {preview ? <Button kind="primary" loading={busy} onClick={() => send(true)}>Importar {preview.total}</Button>
        : <Button kind="primary" loading={busy} disabled={!file} onClick={() => send(false)}>Conferir planilha</Button>}</>}>
      <FormError error={error} />
      <div className="space-y-3 text-sm">
        <p className="text-gray-600">Envie a planilha de cadastro do PCP (.xlsx ou .xlsm). São lidas as abas com uma coluna "PART NUMBER" ou "PN", e também descrição, cliente e máquina padrão quando existirem.</p>
        <input type="file" accept=".xlsx,.xlsm" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null); }} />
        {preview && (
          <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
            <p><b>{preview.total}</b> part numbers encontrados: <b>{preview.novos}</b> novos e {preview.existentes} já cadastrados (só completam o que falta).</p>
            <p className="mt-1 text-xs text-gray-500">Abas lidas: {preview.abas.join(', ')}</p>
            {preview.exemplos.length > 0 && <ul className="mt-2 space-y-0.5 text-xs">{preview.exemplos.map((p: any) => (
              <li key={p.code}><span className="font-mono">{p.code}</span>{p.description ? ` · ${p.description}` : ''}</li>))}</ul>}
          </div>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- audit

export function AuditPage() {
  const meta = useMeta();
  const [f, setF] = useState({ action: '', actorId: '', issue: '', from: '', to: '' });
  const [page, setPage] = useState(0);
  const q = useQuery({ queryKey: ['audit', f, page], queryFn: () => get(`/api/admin/audit${qs({ ...f, limit: 100, offset: page * 100 })}`) });
  const set = (k: string, v: string) => { setPage(0); setF((s) => ({ ...s, [k]: v })); };
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Auditoria</h1>
      <p className="text-sm text-gray-500">Registro permanente e imutável das operações. Nenhum perfil pode alterar ou apagar estes eventos.</p>
      <div className="grid gap-2 rounded-xl border border-gray-200 bg-white p-3 sm:grid-cols-5">
        <Select value={f.action} onChange={(e) => set('action', e.target.value)} aria-label="Tipo">
          <option value="">Todas as operações</option>
          <option value="issue.">Pendências</option><option value="step.">Etapas</option><option value="deadline.">Prazos</option>
          <option value="impediment.">Impedimentos</option><option value="auth.">Login/acesso</option><option value="user.">Usuários</option>
          <option value="settings.">Configurações</option><option value="meeting.">Reuniões</option><option value="report.">Exportações</option><option value="ranking.">Ranking</option>
        </Select>
        <Select value={f.actorId} onChange={(e) => set('actorId', e.target.value)} aria-label="Usuário"><option value="">Todos os usuários</option>{meta?.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</Select>
        <Input placeholder="Código da pendência" value={f.issue} onChange={(e) => set('issue', e.target.value)} />
        <Input type="date" value={f.from} onChange={(e) => set('from', e.target.value)} aria-label="De" />
        <Input type="date" value={f.to} onChange={(e) => set('to', e.target.value)} aria-label="Até" />
      </div>
      {q.isLoading ? <Spinner /> : q.error ? <ErrorBox error={q.error} /> : (
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-left text-xs uppercase text-gray-500"><tr><th className="px-3 py-2">Data/hora</th><th>Usuário</th><th>Operação</th><th>Pendência</th><th>Detalhes</th><th>IP</th></tr></thead>
            <tbody className="divide-y">{q.data.map((e: any) => (
              <tr key={e.id} className="align-top"><td className="whitespace-nowrap px-3 py-1.5 text-xs">{fmtDateTime(e.at)}</td><td>{e.actor_name ?? 'Sistema'}</td><td className="font-mono text-xs">{e.action}</td>
                <td className="font-mono text-xs">{e.issue_code ?? '—'}</td><td className="max-w-md break-words font-mono text-xs text-gray-600">{JSON.stringify(e.data)}</td><td className="text-xs text-gray-500">{e.ip ?? ''}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <div className="flex gap-2">
        <Button disabled={page === 0} onClick={() => setPage((p) => p - 1)}>Anterior</Button>
        <Button disabled={(q.data?.length ?? 0) < 100} onClick={() => setPage((p) => p + 1)}>Próxima</Button>
      </div>
    </div>
  );
}

/** PCP e Setup → people released one by one (João, 04/12/2026: the Logística leader) */
function PcpPeople({ value, disabled, onChange, title = 'Pessoas liberadas uma a uma', text = 'Usam o Planejamento diário e a Carga máquina como o PCP, veem a aba Produção (planejamento, conferência e OEE, sem lançar) e a Produção em Indicadores.' }: { value: string[]; disabled: boolean; onChange: (v: string[]) => void; title?: string; text?: string }) {
  const users = useQuery<any[]>({ queryKey: ['admin-users'], queryFn: () => get('/api/admin/users') });
  const [pick, setPick] = useState('');
  const all = (users.data ?? []).filter((u) => u.active && u.role !== 'admin');
  const byId = new Map((users.data ?? []).map((u) => [u.id, u]));
  return (
    <div className="space-y-2 rounded-lg border border-gray-200 p-3">
      <p className="text-sm font-medium text-gray-800">{title}</p>
      <p className="text-xs text-gray-500">{text}</p>
      <div className="flex flex-wrap gap-2">
        {value.length === 0 && <span className="text-sm text-gray-400">Ninguém liberado.</span>}
        {value.map((id) => (
          <span key={id} className="inline-flex items-center gap-1 rounded-full bg-brand-50 px-3 py-1 text-sm text-brand-800">
            {byId.get(id)?.name ?? 'Usuário'}{byId.get(id)?.area_name ? <span className="text-xs text-brand-600">· {byId.get(id).area_name}</span> : null}
            {!disabled && <button type="button" className="ml-1 text-brand-600 hover:text-red-600" aria-label={`Tirar ${byId.get(id)?.name ?? ''}`} onClick={() => onChange(value.filter((x) => x !== id))}><Trash2 size={13} /></button>}
          </span>
        ))}
      </div>
      {!disabled && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-[16rem] flex-1"><Select value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Pessoa para liberar">
            <option value="">Escolha uma pessoa…</option>
            {all.filter((u) => !value.includes(u.id)).map((u) => <option key={u.id} value={u.id}>{u.name}{u.area_name ? ` · ${u.area_name}` : ''}</option>)}
          </Select></div>
          <Button size="sm" disabled={!pick} onClick={() => { onChange([...value, pick]); setPick(''); }}><Plus size={15} />Liberar</Button>
        </div>
      )}
    </div>
  );
}

/**
 * Which registered machines make the "OEE Máquina" (João, 10/12/2026); every other machine or montagem is "OEE Montagem".
 * A number in the list (17) also covers its heads (17A, 17B).
 */
function OeeMachinesPicker({ value, disabled, onChange }: { value: string[]; disabled: boolean; onChange: (v: string[]) => void }) {
  const assets = useQuery<any[]>({ queryKey: ['assets-all'], queryFn: () => get('/api/assets?all=1') });
  const units = (assets.data ?? []).filter((a) => a.active && (a.type === 'maquina' || a.type === 'montagem'));
  const k = (x: string) => x.trim().toUpperCase().replace(/\s+/g, '');
  const toggle = (code: string, on: boolean) => {
    if (on) return onChange([...value, code]);
    const head = /^(\d+)([AB])$/.exec(k(code));
    // unchecking 17A when the list says "17": keep the other head
    const next = value.filter((x) => k(x) !== k(code) && !(head && k(x) === head[1]));
    if (head && value.some((x) => k(x) === head[1])) next.push(`${head[1]}${head[2] === 'A' ? 'B' : 'A'}`);
    onChange(next);
  };
  const box = (code: string) => {
    const on = oeeGroupOf(code, value) === 'maquina';
    return (
      <label key={code} className={cx('inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm ring-1', on ? 'bg-brand-50 text-brand-800 ring-brand-200' : 'bg-white text-gray-600 ring-gray-200')}>
        <input type="checkbox" className="accent-brand-600" disabled={disabled} checked={on} onChange={(e) => toggle(code, e.target.checked)} />{code}
      </label>
    );
  };
  return (
    <div className="space-y-2 rounded-lg border border-gray-200 p-3">
      <p className="text-sm font-medium text-gray-800">Máquinas que entram no OEE Máquina</p>
      <p className="text-xs text-gray-500">Marcadas = OEE Máquina. Todo o resto (montagens, robôs, retrabalho…) vai para o OEE Montagem. O OEE da Produção mostra os dois separados.</p>
      {assets.isLoading ? <Spinner /> : (
        <>
          <div className="text-xs font-medium text-gray-500">Máquinas cadastradas</div>
          <div className="flex flex-wrap gap-2">{units.filter((a) => a.type === 'maquina').map((a) => box(a.code))}</div>
          <div className="text-xs font-medium text-gray-500">Montagens cadastradas</div>
          <div className="flex flex-wrap gap-2">{units.filter((a) => a.type === 'montagem').map((a) => box(a.code))}</div>
        </>
      )}
    </div>
  );
}
