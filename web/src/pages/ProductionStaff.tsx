import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Clock, Users } from 'lucide-react';
import { DateTime } from 'luxon';
import { useState } from 'react';
import { errorMessage, get, post, qs } from '../lib/api';
import { tz } from '../lib/format';
import { useToast } from '../lib/toast';
import { Button, Card, cx, Empty, ErrorBox, Input, Spinner } from '../components/ui';

/**
 * Mão de obra e entrega do dia (João, 02/12/2026): the leader tells how many operators the shift has; the PCP sees which
 * machines are covered in its priority order, and for each PN of the day the programado × feito with the forecast to
 * close at the current rhythm, to decide when to stop a PN and move the people.
 */

export interface StaffShift {
  index: number; name: string; from: string; to: string;
  needed: number; headcount: number | null; missing: number | null; spare: number | null;
  reported: { by: string; at: string } | null;
  machines: { machine: string; operators: number; seq: number | null; critical: boolean; covered: boolean }[];
}
export interface Delivery {
  pn: string; machines: string[]; critical: boolean; seq: number | null; planned: number; produced: number; remaining: number;
  pct: number; perHour: number | null; forecastAt: string | null; planEnd: string; status: 'fechou' | 'nao_fechou' | 'sem_ritmo' | 'no_prazo' | 'atrasado';
}
export interface Staff {
  date: string; currentShift: number | null;
  plan: { date: string; sameDay: boolean; hasMod: boolean } | null;
  shifts: StaffShift[]; delivery: Delivery[];
}

const nf = (n: number) => Math.floor(n + 1e-9).toLocaleString('pt-BR');
const hm = (iso: string) => DateTime.fromISO(iso, { zone: tz() }).toFormat('HH:mm');

export function useStaff(date?: string, enabled = true) {
  return useQuery<Staff>({ queryKey: ['producao', 'mao-de-obra', date ?? 'agora'], queryFn: () => get(`/api/producao/mao-de-obra${qs({ date })}`), refetchInterval: 300_000, enabled });
}

/** one number per shift: how many operators the leader has */
export function HeadcountBar({ staff, shift }: { staff: Staff; shift: number }) {
  const s = staff.shifts[shift - 1];
  const qc = useQueryClient();
  const toast = useToast();
  const [val, setVal] = useState('');
  const [busy, setBusy] = useState(false);
  if (!s || !staff.plan?.hasMod || s.needed <= 0) return null;
  const save = async () => {
    setBusy(true);
    try {
      await post('/api/producao/mao-de-obra', { date: staff.date, shift, operators: Number(val) });
      setVal('');
      await qc.invalidateQueries({ queryKey: ['producao', 'mao-de-obra'] });
      toast('ok', 'Operadores do turno informados');
    } catch (e) { toast('error', errorMessage(e)); } finally { setBusy(false); }
  };
  const uncovered = s.machines.filter((m) => !m.covered);
  return (
    <div className={cx('rounded-xl border px-4 py-2.5 text-sm', s.missing ? 'border-red-300 bg-red-50' : s.headcount != null ? 'border-emerald-200 bg-emerald-50' : 'border-gray-200 bg-white')}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="flex items-center gap-1.5 font-semibold text-gray-900"><Users className="h-4 w-4" />Operadores no {s.name}</span>
        <span>plano pede <b className="tabular">{nf(s.needed)}</b></span>
        {s.headcount != null && <span>tem <b className="tabular">{s.headcount}</b>{s.missing ? <b className="ml-1 text-red-700">· faltam {nf(s.missing)}</b> : s.spare ? <span className="ml-1 text-emerald-700">· sobram {nf(s.spare)}</span> : null}</span>}
        <div className="ml-auto flex items-center gap-2">
          <div className="w-20"><Input type="number" inputMode="numeric" min={0} value={val} placeholder={s.headcount != null ? String(s.headcount) : 'quantos?'} aria-label="Operadores no turno" onChange={(e) => setVal(e.target.value)} /></div>
          <Button size="sm" kind="primary" disabled={val === '' || Number(val) < 0} loading={busy} onClick={save}>{s.headcount != null ? 'Corrigir' : 'Informar'}</Button>
        </div>
      </div>
      {uncovered.length > 0 && (
        <p className="mt-1.5 text-red-800">Pela prioridade do PCP ficam sem operador: <b>{uncovered.map((m) => m.machine).join(', ')}</b></p>
      )}
    </div>
  );
}

const STATUS = {
  fechou: { label: 'Fechou', cls: 'bg-emerald-600 text-white' },
  no_prazo: { label: 'Fecha no prazo', cls: 'bg-emerald-100 text-emerald-800' },
  atrasado: { label: 'Não fecha no ritmo atual', cls: 'bg-red-600 text-white' },
  sem_ritmo: { label: 'Sem ritmo ainda', cls: 'bg-gray-200 text-gray-700' },
  nao_fechou: { label: 'Não fechou', cls: 'bg-red-100 text-red-800' },
} as const;

/** the PCP's view: operators per shift and the day's delivery per PN */
export function StaffDeliveryCard({ date }: { date?: string }) {
  const q = useStaff(date);
  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;
  const d = q.data!;
  const dd = DateTime.fromISO(d.date).toFormat('dd/MM');
  return (
    <Card title={`Mão de obra e entrega do dia ${dd}`}>
      {!d.plan ? <Empty>Sem planejamento do PCP para {dd}.</Empty> : (
        <div className="space-y-4 text-sm">
          {!d.plan.sameDay && <p className="text-amber-700">O planejamento de {dd} ainda não foi importado: usando o de {DateTime.fromISO(d.plan.date).toFormat('dd/MM')}.</p>}
          {d.plan.hasMod ? (
            <div className="grid gap-2 sm:grid-cols-3">
              {d.shifts.filter((s) => s.needed > 0).map((s) => {
                const out = s.machines.filter((m) => !m.covered);
                return (
                  <div key={s.index} className={cx('rounded-lg border p-3', s.missing ? 'border-red-300 bg-red-50' : 'border-gray-200', d.currentShift === s.index && 'ring-2 ring-brand-300')}>
                    <div className="flex items-center justify-between font-semibold text-gray-900"><span>{s.name}</span>{d.currentShift === s.index && <span className="text-xs text-brand-700">agora</span>}</div>
                    <div className="mt-1">Plano pede <b className="tabular">{nf(s.needed)}</b> · {s.headcount == null ? <span className="text-gray-500">líder ainda não informou</span> : <>tem <b className="tabular">{s.headcount}</b></>}</div>
                    {s.missing ? <div className="font-semibold text-red-700">Faltam {nf(s.missing)} operadores</div> : s.spare ? <div className="text-emerald-700">Sobram {nf(s.spare)} operadores</div> : null}
                    {out.length > 0 && <div className="mt-1 text-red-800">Sem operador pela prioridade: <b>{out.map((m) => m.machine).join(', ')}</b></div>}
                    {s.reported && <div className="mt-1 text-xs text-gray-500">informado por {s.reported.by} às {hm(s.reported.at)}</div>}
                  </div>
                );
              })}
            </div>
          ) : <p className="text-gray-500">A planilha deste dia não tem as colunas MOD T1/T2/T3: sem a mão de obra pedida por máquina.</p>}
          {d.delivery.length === 0 ? <Empty>O planejamento não tem quantidades (QTDE T1/T2/T3).</Empty> : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-left">
                <thead className="text-xs uppercase text-gray-500">
                  <tr><th className="py-1.5 pr-2">PN</th><th className="pr-2">Máquina</th><th className="pr-2 text-right">Programado</th><th className="pr-2 text-right">Feito</th><th className="pr-2 text-right">Falta</th><th className="pr-2 text-right">Ritmo</th><th className="pr-2">Previsão</th><th>Situação</th></tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {d.delivery.map((x) => (
                    <tr key={x.pn} className={cx(x.status === 'fechou' && 'bg-emerald-50/60')}>
                      <td className="py-1.5 pr-2">
                        <div className="flex items-center gap-1.5">
                          {x.critical && <span className="rounded bg-red-600 px-1.5 text-[10px] font-bold text-white">CRÍTICO</span>}
                          {x.seq != null && <span className={cx('rounded px-1 text-[10px] font-bold', x.seq <= 10 ? 'bg-red-100 text-red-800' : 'bg-gray-100 text-gray-700')}>#{x.seq}</span>}
                          <span className="font-medium text-gray-900">{x.pn}</span>
                        </div>
                        <div className="mt-1 h-1.5 w-full max-w-[10rem] overflow-hidden rounded-full bg-gray-100"><div className={cx('h-full', x.pct >= 1 ? 'bg-emerald-500' : 'bg-brand-600')} style={{ width: `${Math.min(100, x.pct * 100)}%` }} /></div>
                      </td>
                      <td className="pr-2">{x.machines.join(', ')}</td>
                      <td className="tabular pr-2 text-right">{nf(x.planned)}</td>
                      <td className="tabular pr-2 text-right font-semibold">{nf(x.produced)}</td>
                      <td className="tabular pr-2 text-right">{x.remaining > 0 ? nf(x.remaining) : '—'}</td>
                      <td className="tabular pr-2 text-right">{x.perHour != null ? `${nf(Math.floor(x.perHour + 1e-9))} pç/h` : '—'}</td>
                      <td className="pr-2 whitespace-nowrap">{x.forecastAt ? <span className="flex items-center gap-1"><Clock className="h-3.5 w-3.5" />{DateTime.fromISO(x.forecastAt, { zone: tz() }).toFormat('dd/MM HH:mm')}</span> : '—'}<div className="text-xs text-gray-500">plano até {DateTime.fromISO(x.planEnd, { zone: tz() }).toFormat('dd/MM HH:mm')}</div></td>
                      <td><span className={cx('inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold', STATUS[x.status].cls)}>
                        {x.status === 'fechou' ? <CheckCircle2 className="h-3.5 w-3.5" /> : x.status === 'atrasado' ? <AlertTriangle className="h-3.5 w-3.5" /> : null}{STATUS[x.status].label}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-2 text-xs text-gray-500">Ritmo = peças apontadas nas últimas 2 horas. Quando um PN crítico ou da prioridade #1 a #10 fecha a quantidade do dia, o PCP recebe aviso para decidir se para e passa a mão de obra para a próxima prioridade.</p>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
