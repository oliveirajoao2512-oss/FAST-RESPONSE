import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, AlertTriangle, CheckCircle2, ChevronLeft, ClipboardCheck, Database, Download, FileSpreadsheet, History, ImagePlus, LineChart, Minus, Pencil, Plus, Save, Settings2, Trash2, Upload, X } from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useSearchParams } from 'react-router-dom';
import { chartLines, computeFormulas, cqiItems, cqiOut, CQI_REASON_LABEL, diffValues, headerFields, limitsOf, pnNamePairs, showValue, typedValue, withFichaDefaults,
  type CqiKind, type CqiReading, type CqiReason, type FichaField, type FichaLayout, type FichaValues } from '@shared/fichas';
import { Button, cx, Empty, ErrorBox, Field, Input, Modal, Segmented, Select, Spinner, Textarea } from '../components/ui';
import { api, errorMessage, get, post, put, qs } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { shrinkImage } from '../lib/shrinkImage';
import { useMe } from '../lib/session';
import { useToast } from '../lib/toast';

/**
 * Ficha Técnica de Processo (João, 09/12/2026): the technician picks the machine, fills the ficha on a screen that mirrors
 * the company model, and saves; the system keeps each revision and makes the Excel in the model for the SGI.
 */

interface ModelRow { id: number; name: string; machines: string[]; active: boolean; version_id: number; version: number; overrides_rev: number }
interface FichaRow {
  id: number; model_id: number; model_name: string; machine: string; part_number: string; part_name: string | null; customer: string | null; revision: number;
  updated_at: string; updated_by_name: string | null; out_of_range: number | null; sgi_at: string | null; last_description: string | null;
}
interface ListData { fichas: FichaRow[]; models: ModelRow[]; canEdit: boolean; canSgi: boolean; canManage: boolean }
interface LayoutData { versionId: number; version: number; overridesRev: number; layout: FichaLayout; parts: { pn: string | null; name: string | null } }
interface Revision {
  id: number; revision: number; model_version_id: number; description: string; out_of_range: number; created_at: string; created_by_name: string;
  sgi_at: string | null; sgi_by_name: string | null; has_picture: boolean;
  changes: { ref: string; label: string; before: string; after: string; outOfPrevious?: boolean }[];
}
interface FichaData { ficha: FichaRow; revisions: Revision[]; values: FichaValues; modelVersionId: number; overridesRev: number }
interface TodayRow {
  machine: string; pn: string; now: boolean; sources: string[]; fichaMachine: string;
  ficha: { id: number; partNumber: string; partName: string | null; customer: string | null; revision: number } | null;
  cqi: { last: { at: string; by: string; kind: string } | null; due: CqiReason | null; dueAt: string | null };
}
interface TodayData { date: string; shift: { index: number; name: string } | null; plan: { date: string } | null; rows: TodayRow[] }
interface CqiRow {
  id: number; revision: number; machine: string; part_number: string; shift_date: string; shift: number | null; kind: CqiKind; reason: CqiReason;
  plant_temp: number | null; readings: CqiReading[]; out_of_range: number; note: string | null; created_at: string; created_by_name: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function FichasPage() {
  const [params, setParams] = useSearchParams();
  const list = useQuery<ListData>({ queryKey: ['fichas'], queryFn: () => get('/api/fichas') });
  const id = params.get('id');
  const nova = params.get('nova');
  const tab = params.get('aba') === 'banco' ? 'banco' : 'hoje';
  if (list.error) return <ErrorBox error={list.error} onRetry={() => list.refetch()} />;
  if (!list.data) return <Spinner />;
  if (id || nova !== null) {
    return <Editor key={`${id}:${nova}`} list={list.data} fichaId={id ? Number(id) : null} machine={nova ?? ''}
      plantMachine={params.get('maq')} newPn={params.get('pn')} startCqi={(params.get('cqi') as CqiReason | null) ?? null} startTab={params.get('ver') === 'cqi' ? 'cqi' : 'ficha'}
      onClose={() => setParams(tab === 'banco' ? { aba: 'banco' } : {})} onOpen={(fid) => setParams({ id: String(fid) })} />;
  }
  return <FichaHome data={list.data} tab={tab} setTab={(t) => setParams(t === 'banco' ? { aba: 'banco' } : {})}
    onOpen={(fid, extra) => setParams({ id: String(fid), ...(tab === 'banco' ? { aba: 'banco' } : {}), ...extra })}
    onNew={(m, pn) => setParams({ nova: m, ...(pn ? { pn } : {}) })} />;
}

// ------------------------------------------------------------------ home: today's machines (processista) and the Banco de fichas

function FichaHome({ data, tab, setTab, onOpen, onNew }: {
  data: ListData; tab: 'hoje' | 'banco'; setTab: (t: 'hoje' | 'banco') => void;
  onOpen: (id: number, extra?: Record<string, string>) => void; onNew: (machine: string, pn?: string) => void;
}) {
  const [newOpen, setNewOpen] = useState(false);
  const [models, setModels] = useState(false);
  const machines = useMemo(() => [...new Set(data.models.filter((m) => m.active).flatMap((m) => m.machines))].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true })), [data.models]);
  const pending = data.fichas.filter((f) => !f.sgi_at).length;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="flex items-center gap-2 text-2xl font-bold"><FileSpreadsheet className="text-brand-600" />Fichas técnicas de processo</h1>
          <p className="text-sm text-gray-600">{tab === 'hoje'
            ? 'As fichas dos PNs que estão rodando hoje. Abra a ficha para preencher o CQI ou atualizar os parâmetros.'
            : 'Todas as fichas, por cliente, PN e máquina. Ao abrir, a ficha mostra também os CQIs preenchidos.'}</p>
        </div>
        {data.canManage && <Button onClick={() => setModels(true)}><Settings2 size={16} />Modelos</Button>}
        {data.canEdit && <Button kind="primary" onClick={() => setNewOpen(true)}><Plus size={16} />Nova ficha</Button>}
      </div>
      <Segmented value={tab} onChange={setTab} options={[
        { value: 'hoje', label: <><Activity size={15} />Em máquina hoje</> },
        { value: 'banco', label: <><Database size={15} />Banco de fichas</> },
      ]} />
      {data.canSgi && pending > 0 && tab === 'banco' && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <AlertTriangle size={16} />{pending} ficha{pending === 1 ? '' : 's'} com revisão ainda não marcada como enviada ao SGI.
        </div>
      )}
      {tab === 'hoje' ? <TodayList canEdit={data.canEdit} onOpen={onOpen} onNew={onNew} /> : <Banco data={data} machines={machines} onOpen={onOpen} />}
      <Modal open={newOpen} onClose={() => setNewOpen(false)} title="Nova ficha técnica">
        <p className="mb-3 text-sm text-gray-600">Escolha a máquina; a ficha abre no modelo dela.</p>
        <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
          {machines.map((m) => <Button key={m} onClick={() => onNew(m)}>{m}</Button>)}
        </div>
      </Modal>
      {models && <ModelsModal models={data.models} onClose={() => setModels(false)} />}
    </div>
  );
}

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const SOURCE_LABEL: Record<string, string> = { plano: 'plano do PCP', apontamento: 'produção lançada', setup: 'setup' };

function TodayList({ canEdit, onOpen, onNew }: { canEdit: boolean; onOpen: (id: number, extra?: Record<string, string>) => void; onNew: (machine: string, pn?: string) => void }) {
  const r = useQuery<TodayData>({ queryKey: ['fichas', 'hoje'], queryFn: () => get('/api/fichas/hoje') });
  if (r.error) return <ErrorBox error={r.error} onRetry={() => r.refetch()} />;
  if (!r.data) return <Spinner />;
  const d = r.data;
  const due = d.rows.filter((x) => x.cqi.due).length;
  return (
    <div className="space-y-3">
      <p className="text-sm text-gray-600">
        {new Date(`${d.date}T12:00:00`).toLocaleDateString('pt-BR')}{d.shift ? ` · ${d.shift.name}` : ' · fora do turno'}
        {d.plan ? ` · plano do PCP de ${new Date(`${d.plan.date}T12:00:00`).toLocaleDateString('pt-BR')}` : ' · sem plano do PCP'}
        {due > 0 && <span className="ml-2 inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 font-medium text-amber-900"><ClipboardCheck size={13} />{due} CQI pendente{due === 1 ? '' : 's'}</span>}
      </p>
      {d.rows.length === 0 ? <Empty>Nenhuma máquina com ficha rodando hoje (pelo plano do PCP, setups e produção lançada).</Empty> : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {d.rows.map((x) => (
            <div key={`${x.machine}|${x.pn}`} className={cx('flex flex-col gap-2 rounded-xl border bg-white p-3', x.cqi.due ? 'border-amber-300' : 'border-gray-200')}>
              <div className="flex items-start gap-2">
                <div className="grid h-12 min-w-12 place-items-center rounded-lg bg-brand-50 px-2 text-lg font-bold text-brand-800">{x.machine}</div>
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-sm font-semibold">{x.ficha?.partNumber ?? x.pn}</div>
                  <div className="truncate text-sm text-gray-700">{x.ficha?.partName ?? '—'}{x.ficha?.customer ? ` · ${x.ficha.customer}` : ''}</div>
                  <div className="text-xs text-gray-500">{x.now ? <b className="text-emerald-700">Rodando agora</b> : 'Hoje'} · {x.sources.map((s) => SOURCE_LABEL[s] ?? s).join(', ')}</div>
                </div>
              </div>
              {!x.ficha ? (
                <div className="flex items-center gap-2 text-sm">
                  <span className="flex-1 text-gray-600">Sem ficha técnica cadastrada.</span>
                  {canEdit && <Button size="sm" onClick={() => onNew(x.fichaMachine, x.pn)}><Plus size={14} />Criar ficha</Button>}
                </div>
              ) : (
                <>
                  <div className="text-sm">
                    {x.cqi.due
                      ? <span className="inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-900"><ClipboardCheck size={14} />CQI pendente: {CQI_REASON_LABEL[x.cqi.due].toLowerCase()}{x.cqi.dueAt ? ` (${hhmm(x.cqi.dueAt)})` : ''}</span>
                      : x.cqi.last ? <span className="inline-flex items-center gap-1 text-emerald-700"><CheckCircle2 size={14} />CQI feito às {hhmm(x.cqi.last.at)} · {x.cqi.last.by}</span>
                        : <span className="text-gray-500">Fora do turno: sem CQI pendente.</span>}
                  </div>
                  <div className="flex gap-2">
                    <Button size="sm" className="flex-1" onClick={() => onOpen(x.ficha!.id, { maq: x.machine })}><FileSpreadsheet size={14} />Abrir ficha</Button>
                    {canEdit && <Button size="sm" kind={x.cqi.due ? 'primary' : 'secondary'} className="flex-1" onClick={() => onOpen(x.ficha!.id, { maq: x.machine, cqi: x.cqi.due ?? 'outro' })}><ClipboardCheck size={14} />Preencher CQI</Button>}
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Banco({ data, machines, onOpen }: { data: ListData; machines: string[]; onOpen: (id: number, extra?: Record<string, string>) => void }) {
  const [machine, setMachine] = useState('');
  const [text, setText] = useState('');
  const t = text.trim().toLowerCase();
  const rows = data.fichas.filter((f) => (!machine || f.machine === machine) && (!t || `${f.part_number} ${f.part_name ?? ''} ${f.customer ?? ''}`.toLowerCase().includes(t)));
  // cliente → PN → máquinas
  const groups = useMemo(() => {
    const byCustomer = new Map<string, Map<string, FichaRow[]>>();
    for (const f of rows) {
      const c = f.customer?.trim() || 'Sem cliente informado';
      const pns = byCustomer.get(c) ?? new Map<string, FichaRow[]>();
      pns.set(f.part_number, [...(pns.get(f.part_number) ?? []), f].sort((a, b) => a.machine.localeCompare(b.machine, 'pt-BR', { numeric: true })));
      byCustomer.set(c, pns);
    }
    return [...byCustomer.entries()].sort(([a], [b]) => (a.startsWith('Sem cliente') ? 1 : b.startsWith('Sem cliente') ? -1 : a.localeCompare(b, 'pt-BR')))
      .map(([c, pns]) => ({ customer: c, pns: [...pns.entries()].sort(([a], [b]) => a.localeCompare(b, 'pt-BR', { numeric: true })) }));
  }, [rows]);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <div className="w-48"><Select value={machine} onChange={(e) => setMachine(e.target.value)} aria-label="Máquina">
          <option value="">Todas as máquinas</option>
          {machines.map((m) => <option key={m} value={m}>Máquina {m}</option>)}
        </Select></div>
        <div className="w-full sm:w-72"><Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Buscar cliente, PN ou peça" /></div>
      </div>
      {groups.length === 0 ? <Empty>{data.fichas.length ? 'Nenhuma ficha com esse filtro.' : 'Nenhuma ficha cadastrada ainda.'}</Empty> : groups.map((g) => (
        <details key={g.customer} open className="rounded-xl border border-gray-200 bg-white">
          <summary className="cursor-pointer select-none px-3 py-2 font-semibold">{g.customer} <span className="font-normal text-gray-500">· {g.pns.length} PN{g.pns.length === 1 ? '' : 's'}</span></summary>
          <div className="divide-y divide-gray-100 border-t border-gray-100">
            {g.pns.map(([pn, fs]) => (
              <div key={pn} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <div className="min-w-[12rem] flex-1">
                  <div className="font-mono text-sm font-semibold">{pn}</div>
                  <div className="text-sm text-gray-600">{fs[0].part_name ?? '—'}</div>
                </div>
                {fs.map((f) => (
                  <button key={f.id} type="button" onClick={() => onOpen(f.id)} title={`Última alteração ${fmtDateTime(f.updated_at)} · ${f.updated_by_name ?? '—'}`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 px-2.5 py-1.5 text-sm hover:bg-brand-50">
                    <b>Máq. {f.machine}</b><span className="text-gray-500">Rev. {pad(f.revision)}</span>
                    {f.sgi_at ? <CheckCircle2 size={14} className="text-green-700" aria-label="No SGI" /> : <span className="rounded bg-amber-100 px-1 text-xs text-amber-900">SGI</span>}
                    {!!f.out_of_range && <AlertTriangle size={13} className="text-red-700" aria-label="Fora da faixa anterior" />}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </details>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ editor

function useLayout(versionId: number | undefined, rev: number | undefined) {
  return useQuery<LayoutData>({
    queryKey: ['ficha-layout', versionId, rev],
    queryFn: () => get(`/api/fichas/models/versions/${versionId}/layout?r=${rev}`),
    enabled: !!versionId,
    staleTime: Infinity,
  });
}

function Editor({ list, fichaId, machine: initialMachine, plantMachine, newPn, startCqi, startTab, onClose, onOpen }: {
  list: ListData; fichaId: number | null; machine: string; plantMachine: string | null; newPn: string | null; startCqi: CqiReason | null; startTab: 'ficha' | 'cqi';
  onClose: () => void; onOpen: (id: number) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const ficha = useQuery<FichaData>({ queryKey: ['fichas', fichaId], queryFn: () => get(`/api/fichas/${fichaId}`), enabled: !!fichaId });
  const [machine, setMachine] = useState(initialMachine);
  useEffect(() => { if (ficha.data) setMachine(ficha.data.ficha.machine); }, [ficha.data?.ficha.machine]);
  const model = list.models.find((m) => m.machines.includes(machine) && m.active) ?? (ficha.data ? list.models.find((m) => m.id === ficha.data!.ficha.model_id) : undefined);
  const layout = useLayout(model?.version_id, model?.overrides_rev);
  const [values, setValues] = useState<FichaValues>({});
  const [base, setBase] = useState<FichaValues>({});
  const [loadedRev, setLoadedRev] = useState<number | null>(null);
  const [picture, setPicture] = useState<'keep' | null | { dataUrl: string }>('keep');
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [description, setDescription] = useState('');
  const [history, setHistory] = useState(false);
  const [adjust, setAdjust] = useState(false);
  const [zoom, setZoom] = useState(0.8);
  // an existing ficha opens for reading: "Atualizar ficha" turns on the fields (the save asks what changed and why)
  const [editing, setEditing] = useState(!fichaId);
  const [view, setView] = useState<'ficha' | 'cqi'>(startTab);
  const [chart, setChart] = useState(false);
  const [cqi, setCqi] = useState<CqiReason | null>(startCqi);
  const autoFilled = useRef<Record<string, string>>({});
  const pnTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const fitWidth = layout.data?.layout.width;
  // the whole width of the ficha fits on the screen at first; + and − zoom in to type
  useEffect(() => { if (fitWidth) setZoom(Math.max(0.4, Math.min(1, +((window.innerWidth - (window.innerWidth >= 1024 ? 300 : 50)) / fitWidth).toFixed(2)))); }, [fitWidth]);
  const fileRef = useRef<HTMLInputElement>(null);
  const picRef = useRef<HTMLInputElement>(null);

  // values of the current revision
  useEffect(() => {
    if (!ficha.data || loadedRev === ficha.data.ficha.revision) return;
    setValues(ficha.data.values);
    setBase(ficha.data.values);
    setLoadedRev(ficha.data.ficha.revision);
    setPicture('keep');
  }, [ficha.data]);
  // a new ficha starts with the standard cycle and weight texts (and the PN it was created for)
  const layoutL = layout.data?.layout;
  useEffect(() => {
    if (!layoutL || fichaId) return;
    setValues((v) => {
      const out = withFichaDefaults(layoutL, v);
      const pnRef = headerFields(layoutL).pn?.ref;
      if (newPn && pnRef && !(out[pnRef] ?? '').trim()) { out[pnRef] = newPn; lookupPn(pnRef, newPn, out, true); }
      return out;
    });
  }, [layoutL]);

  /** after the PN is typed, the name of the part and the customer come from an earlier ficha of the PN or the PN register */
  function lookupPn(pnRef: string, pn: string, current: FichaValues, now = false) {
    if (!layoutL) return;
    clearTimeout(pnTimer.current);
    if (pn.replace(/[^0-9A-Za-z]/g, '').length < 6) return;
    const pair = pnNamePairs(layoutL).find((x) => x.pn.ref === pnRef);
    const customerRef = headerFields(layoutL).pn?.ref === pnRef ? headerFields(layoutL).customer?.ref : undefined;
    const targets = [pair?.name?.ref, customerRef].filter((r): r is string => !!r);
    // only empty fields, or fields this lookup filled before, are filled
    const free = (ref: string, v: FichaValues) => !(v[ref] ?? '').trim() || autoFilled.current[ref] === v[ref];
    if (!targets.some((r) => free(r, current))) return;
    pnTimer.current = setTimeout(async () => {
      try {
        const r = await get<{ name: string | null; customer: string | null; source: string | null }>(`/api/fichas/pn-info?pn=${encodeURIComponent(pn)}`);
        if (!r.name && !r.customer) return;
        setValues((v) => {
          const out = { ...v };
          const nameRef = pair?.name?.ref;
          if (nameRef && r.name && free(nameRef, v)) { out[nameRef] = r.name; autoFilled.current[nameRef] = r.name; }
          if (customerRef && r.customer && free(customerRef, v)) { out[customerRef] = r.customer; autoFilled.current[customerRef] = r.customer; }
          return out;
        });
      } catch { /* the technician types them */ }
    }, now ? 0 : 600);
  }
  const change = (ref: string, v: string) => {
    setValues((s) => {
      const next = { ...s, [ref]: v };
      if (layoutL && pnNamePairs(layoutL).some((x) => x.pn.ref === ref)) lookupPn(ref, v, next);
      return next;
    });
  };

  if (ficha.error) return <ErrorBox error={ficha.error} onRetry={() => ficha.refetch()} />;
  if (fichaId && !ficha.data) return <Spinner />;
  if (!model) return <div className="space-y-3"><Button onClick={onClose}><ChevronLeft size={16} />Fichas</Button><Empty>A máquina {machine || '—'} não tem modelo de ficha. O administrador associa as máquinas aos modelos em "Modelos".</Empty></div>;
  if (layout.error) return <ErrorBox error={layout.error} onRetry={() => layout.refetch()} />;
  if (!layout.data) return <Spinner label="Abrindo o modelo da ficha…" />;
  const L = layout.data.layout;
  const cur = ficha.data?.revisions[0];
  const isNew = !fichaId;
  const changes = isNew ? [] : diffValues(L, base, values);
  const dirty = isNew ? Object.values(values).some((v) => v.trim()) : changes.length > 0 || picture !== 'keep';
  const outOfRange = changes.filter((c) => c.outOfPrevious);
  const pictureUrl = picture === 'keep'
    ? (cur?.has_picture ? `/api/fichas/${fichaId}/revisions/${cur.revision}/picture` : null)
    : picture === null ? null : picture.dataUrl;

  const importFile = async (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    try {
      const r = await api<{ values: FichaValues; machine: string | null; similarity: number | null }>('POST', `/api/fichas/importar?modelId=${model.id}`, fd);
      setValues(r.values);
      toast('ok', `Planilha lida: ${Object.keys(r.values).length} campos preenchidos. Confira e salve.`);
    } catch (e) {
      toast('error', errorMessage(e));
    }
  };
  const pickPicture = async (file: File) => {
    if (!/^image\/(png|jpeg|webp|heic|heif)$/i.test(file.type)) { toast('error', 'Escolha uma foto (JPG ou PNG).'); return; }
    const small = await shrinkImage(file);
    const dataUrl = await new Promise<string>((ok, err) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = err; r.readAsDataURL(small); });
    if (!/^data:image\/(png|jpeg);/.test(dataUrl)) { toast('error', 'Use uma foto JPG ou PNG.'); return; }
    setPicture({ dataUrl });
  };
  const save = async () => {
    setSaving(true);
    try {
      const r = await post<{ id: number; revision: number }>('/api/fichas', {
        modelId: model.id, machine, values, description, picture,
        baseRevision: isNew ? null : ficha.data!.ficha.revision, fichaId,
      });
      toast('ok', `Ficha salva: revisão ${pad(r.revision)}. Quem sobe as fichas para o SGI foi avisado.`);
      setConfirm(false);
      setDescription('');
      await qc.invalidateQueries({ queryKey: ['fichas'] });
      setLoadedRev(null);
      setEditing(false);
      if (isNew) onOpen(r.id);
    } catch (e) {
      toast('error', errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const canChange = list.canEdit && editing && !adjust;
  const lines = chartLines(L);
  const remove = async () => {
    if (!window.confirm(`Excluir a ficha ${ficha.data!.ficha.part_number} da máquina ${machine}? Ela sai das listas (o histórico fica guardado).`)) return;
    try {
      await api('DELETE', `/api/fichas/${fichaId}`);
      toast('ok', 'Ficha excluída.');
      await qc.invalidateQueries({ queryKey: ['fichas'] });
      onClose();
    } catch (e) {
      toast('error', errorMessage(e));
    }
  };
  const cancelEdit = () => { setValues(base); setPicture('keep'); setEditing(false); };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={onClose}><ChevronLeft size={16} />Fichas</Button>
        <div className="min-w-[12rem] flex-1">
          <h1 className="truncate text-lg font-bold">
            {isNew ? 'Nova ficha' : `${ficha.data!.ficha.part_number}`} · Máquina {machine}
            {!isNew && <span className="ml-2 text-sm font-normal text-gray-500">Rev. {pad(ficha.data!.ficha.revision)}{ficha.data!.ficha.customer ? ` · ${ficha.data!.ficha.customer}` : ''}</span>}
          </h1>
          <p className="hidden text-xs text-gray-500 md:block">{editing
            ? `Modelo: ${model.name} (versão ${model.version}). Preencha os campos amarelos; as tolerâncias calculam sozinhas.`
            : `${ficha.data?.ficha.part_name ?? ''} · Modelo: ${model.name}. Para mudar parâmetros, clique em "Atualizar ficha".`}</p>
        </div>
        {isNew && (
          <div className="w-40"><Select value={machine} onChange={(e) => setMachine(e.target.value)} aria-label="Máquina">
            {[...new Set(list.models.filter((m) => m.active).flatMap((m) => m.machines))].map((m) => <option key={m} value={m}>Máquina {m}</option>)}
          </Select></div>
        )}
        {canChange && <Button onClick={() => fileRef.current?.click()} title="Trazer os valores de uma ficha já preenchida (.xlsx deste modelo)"><Upload size={16} /><span className="hidden sm:inline">Importar planilha</span></Button>}
        {canChange && L.picture && <Button onClick={() => picRef.current?.click()}><ImagePlus size={16} /><span className="hidden sm:inline">Foto do produto</span></Button>}
        {lines.length > 0 && <Button kind={chart ? 'primary' : 'secondary'} onClick={() => { setChart((c) => !c); setView('ficha'); }} title="Gráfico dos pontos (só no sistema, não vai para o Excel)"><LineChart size={16} /><span className="hidden sm:inline">Gráfico</span></Button>}
        {!isNew && !editing && <Button onClick={() => setHistory(true)}><History size={16} /><span className="hidden sm:inline">Revisões</span></Button>}
        {!isNew && !editing && <a href={`/api/fichas/${fichaId}/revisions/${ficha.data!.ficha.revision}/xlsx`} className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-800 hover:bg-gray-50"><Download size={16} /><span className="hidden sm:inline">Excel</span></a>}
        {list.canManage && editing && <Button onClick={() => setAdjust((a) => !a)} kind={adjust ? 'primary' : 'secondary'} title="Escolher quais células do modelo são campos"><Settings2 size={16} /><span className="hidden sm:inline">{adjust ? 'Terminar ajuste' : 'Ajustar campos'}</span></Button>}
        {list.canManage && !isNew && !editing && <Button kind="danger" onClick={remove} title="Excluir esta ficha (testes, duplicadas)"><Trash2 size={16} /><span className="hidden sm:inline">Excluir</span></Button>}
        {list.canEdit && !isNew && !editing && <Button onClick={() => setCqi(startCqi ?? 'outro')}><ClipboardCheck size={16} />Preencher CQI</Button>}
        {list.canEdit && !isNew && !editing && <Button kind="primary" onClick={() => { setEditing(true); setView('ficha'); setValues((v) => withFichaDefaults(L, v)); }}><Pencil size={16} />Atualizar ficha</Button>}
        {list.canEdit && editing && !isNew && !adjust && <Button onClick={cancelEdit}>Cancelar</Button>}
        {canChange && <Button kind="primary" disabled={!dirty} onClick={() => { setDescription(isNew ? 'Elaboração da ficha' : ''); setConfirm(true); }}><Save size={16} />Salvar</Button>}
        <input ref={fileRef} type="file" accept=".xlsx" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) importFile(f); }} />
        <input ref={picRef} type="file" accept="image/*" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) pickPicture(f); }} />
      </div>
      {!isNew && !editing && (
        <Segmented value={view} onChange={setView} options={[{ value: 'ficha', label: <><FileSpreadsheet size={15} />Ficha</> }, { value: 'cqi', label: <><ClipboardCheck size={15} />CQI preenchidos</> }]} />
      )}
      {outOfRange.length > 0 && (
        <div className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900">
          <b className="inline-flex items-center gap-1"><AlertTriangle size={15} />Fora da faixa da revisão anterior:</b> {outOfRange.map((c) => `${c.label} (${c.before} → ${c.after})`).join('; ')}. Confirme se a mudança foi validada antes de salvar.
        </div>
      )}
      {adjust && <AdjustBar layout={layout.data} />}
      {view === 'cqi' && !isNew ? <CqiHistory fichaId={fichaId!} /> : (
        <>
          {chart && <FichaChart layout={L} values={values} />}
          <div className="flex items-center gap-1 text-sm text-gray-600">
            <Button size="sm" onClick={() => setZoom((z) => Math.max(0.4, +(z - 0.1).toFixed(2)))} aria-label="Diminuir"><Minus size={14} /></Button>
            <span className="w-12 text-center">{Math.round(zoom * 100)}%</span>
            <Button size="sm" onClick={() => setZoom((z) => Math.min(2, +(z + 0.1).toFixed(2)))} aria-label="Aumentar"><Plus size={14} /></Button>
            {picture !== 'keep' && picture !== null && <span className="ml-3 text-brand-700">Foto nova do produto (vai na próxima revisão)</span>}
            {pictureUrl && canChange && <button className="ml-3 inline-flex items-center gap-1 text-red-700 hover:underline" onClick={() => setPicture(null)}><Trash2 size={13} />Tirar a foto</button>}
          </div>
          <Sheet layout={L} values={values} base={isNew ? null : base} onChange={change}
            readOnly={!canChange} zoom={zoom} versionId={layout.data.versionId} machine={machine} pictureUrl={pictureUrl}
            date={!isNew && !dirty && cur ? new Date(cur.created_at).toLocaleDateString('pt-BR') : new Date().toLocaleDateString('pt-BR')}
            revision={isNew ? 0 : ficha.data!.ficha.revision + (dirty ? 1 : 0)} adjust={adjust ? { versionId: layout.data.versionId } : undefined} />
        </>
      )}
      {cqi && ficha.data && (
        <CqiModal ficha={ficha.data} layout={L} plantMachine={plantMachine ?? ficha.data.ficha.machine} reason={cqi}
          onClose={() => setCqi(null)} onSaved={() => { setCqi(null); setView('cqi'); }} />
      )}
      <Modal open={confirm} onClose={() => setConfirm(false)} title={isNew ? 'Salvar a ficha' : `Salvar a revisão ${pad(ficha.data!.ficha.revision + 1)}`}
        footer={<><Button onClick={() => setConfirm(false)}>Voltar</Button><Button kind="primary" loading={saving} disabled={description.trim().length < 3} onClick={save}><Save size={16} />Salvar e avisar</Button></>}>
        <div className="space-y-3">
          {!isNew && (
            <div className="max-h-56 overflow-y-auto rounded-lg border border-gray-200 text-sm">
              {changes.length === 0 ? <p className="p-2 text-gray-600">Só a foto do produto mudou.</p> : changes.map((c) => (
                <div key={c.ref} className={cx('flex gap-2 border-b border-gray-100 px-2 py-1 last:border-0', c.outOfPrevious && 'bg-red-50')}>
                  <span className="flex-1">{c.label || c.ref}</span>
                  <span className="text-gray-500 line-through">{c.before || 'vazio'}</span>
                  <span className={cx('font-semibold', c.outOfPrevious && 'text-red-700')}>{c.after || 'vazio'}</span>
                </div>
              ))}
            </div>
          )}
          <Field label="O que mudou e por quê" required hint="Vai para a aba Revisão da ficha (descrição da revisão).">
            <Textarea value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} autoFocus />
          </Field>
          <p className="text-xs text-gray-500">A revisão fica registrada com seu nome e não pode ser alterada depois. Quem sobe as fichas para o SGI recebe o aviso com o Excel.</p>
        </div>
      </Modal>
      {history && ficha.data && <HistoryModal data={ficha.data} canSgi={list.canSgi} onClose={() => setHistory(false)} />}
    </div>
  );
}

// ------------------------------------------------------------------ the mirrored sheet

const H_ALIGN = { left: 'flex-start', center: 'center', right: 'flex-end', justify: 'flex-start' } as const;
const V_ALIGN = { top: 'flex-start', center: 'center', bottom: 'flex-end' } as const;

function Sheet({ layout: L, values, base, onChange, readOnly, zoom, versionId, machine, pictureUrl, revision, adjust, date }: {
  layout: FichaLayout; date: string; values: FichaValues; base: FichaValues | null; onChange: (ref: string, v: string) => void; readOnly: boolean; zoom: number;
  versionId: number; machine: string; pictureUrl: string | null; revision: number; adjust?: { versionId: number };
}) {
  const computed = useMemo(() => computeFormulas(L, values), [L, values]);
  const fields = useMemo(() => new Map(L.fields.map((f) => [f.ref, f])), [L]);
  const prevComputed = useMemo(() => (base ? computeFormulas(L, base) : null), [L, base]);
  const adj = useAdjust(adjust?.versionId);
  return (
    <div className="overflow-auto rounded-lg border border-gray-300 bg-gray-100 p-2" style={{ maxHeight: 'calc(100vh - 220px)' }}>
      <div style={{ width: L.width * zoom, height: L.height * zoom }}>
        <div className="relative bg-white" style={{ width: L.width, height: L.height, transform: `scale(${zoom})`, transformOrigin: '0 0', fontFamily: 'Arial, Helvetica, sans-serif' }}>
          {L.images.filter((i) => !i.product).map((i) => (
            <img key={i.key} src={`/api/fichas/models/versions/${versionId}/media/${i.key}`} alt="" className="pointer-events-none absolute" style={{ left: i.x, top: i.y, width: i.w, height: i.h }} />
          ))}
          {L.picture && pictureUrl && (
            <img src={pictureUrl} alt="Foto do produto" className="pointer-events-none absolute object-contain p-1" style={{ left: L.picture.x, top: L.picture.y, width: L.picture.w, height: L.picture.h }} />
          )}
          {L.cells.map((c) => {
            const st = L.styles[c.s];
            const f = fields.get(c.ref);
            const isAdjField = adjust ? adj.isField(c.ref, !!f) : false;
            const box: CSSProperties = {
              left: c.x, top: c.y, width: c.w, height: c.h,
              fontSize: (st.size ?? 10) * 1.333, fontWeight: st.b ? 700 : 400, fontStyle: st.i ? 'italic' : undefined, textDecoration: st.u ? 'underline' : undefined,
              color: st.color, background: st.bg,
            };
            if (adjust) {
              return (
                <button key={c.ref} type="button" title={c.ref} onClick={() => adj.toggle(c.ref, !!f)} className={cx('absolute flex items-center justify-center overflow-hidden', isAdjField ? 'bg-yellow-200/80 ring-1 ring-inset ring-yellow-500' : 'hover:bg-brand-100/60')}
                  style={{ ...box, background: isAdjField ? undefined : st.bg }}>
                  <span className="leading-none">{c.text}</span>
                </button>
              );
            }
            if (f) return <FieldCell key={c.ref} f={f} st={st} box={box} value={values[c.ref] ?? ''} base={base} onChange={onChange} readOnly={readOnly} prevComputed={prevComputed} />;
            let text = c.text;
            if (c.formula) text = showValue(computed.get(c.ref));
            if (c.ref === L.auto.machine) text = `${L.auto.machinePrefix ?? 'Máquina - '}${machine}`;
            if (c.ref === L.auto.date) text = date;
            if (c.ref === L.auto.revision) text = String(revision);
            return <TextCell key={c.ref} st={st} box={box} text={text} />;
          })}
          <svg className="pointer-events-none absolute left-0 top-0" width={L.width} height={L.height}>
            {L.borders.map((b, i) => (
              <line key={i} x1={b.x1} y1={b.y1} x2={b.x2} y2={b.y2} stroke={b.color} strokeWidth={b.w} strokeDasharray={b.dash === 1 ? '1 2' : b.dash === 2 ? '4 2' : undefined} />
            ))}
          </svg>
        </div>
      </div>
    </div>
  );
}

function TextCell({ st, box, text }: { st: FichaLayout['styles'][number]; box: CSSProperties; text?: string }) {
  const rot = st.rot;
  return (
    <div className="pointer-events-none absolute flex" style={{ ...box, alignItems: V_ALIGN[st.v ?? 'bottom'], justifyContent: H_ALIGN[st.h ?? 'left'], overflow: st.wrap || st.bg || rot ? 'hidden' : 'visible', padding: '0 2px' }}>
      {text && (
        <span style={{
          whiteSpace: st.wrap ? 'normal' : 'nowrap', textAlign: st.h ?? 'left', lineHeight: 1.05,
          ...(rot === 255 ? { writingMode: 'vertical-rl', textOrientation: 'upright' } : rot ? { transform: `rotate(${-rot}deg)`, whiteSpace: 'nowrap' } : {}),
        }}>{text}</span>
      )}
    </div>
  );
}

function FieldCell({ f, st, box, value, base, onChange, readOnly, prevComputed }: {
  f: FichaField; st: FichaLayout['styles'][number]; box: CSSProperties; value: string; base: FichaValues | null;
  onChange: (ref: string, v: string) => void; readOnly: boolean; prevComputed: Map<string, unknown> | null;
}) {
  const changed = base !== null && (base[f.ref] ?? '').trim() !== value.trim();
  let out = false;
  if (changed && f.kind === 'number' && prevComputed) {
    const n = Number(value.replace(',', '.'));
    const min = prevComputed.get(f.min ?? '') as number | undefined; const max = prevComputed.get(f.max ?? '') as number | undefined;
    if (value.trim() && Number.isFinite(n) && ((typeof min === 'number' && n < min) || (typeof max === 'number' && n > max))) out = true;
  }
  const ring = out ? 'ring-2 ring-inset ring-red-600' : changed ? 'ring-2 ring-inset ring-blue-600' : '';
  const title = `${f.label || f.ref}${changed ? ` · antes: ${base?.[f.ref] || 'vazio'}` : ''}${out ? ' · fora da faixa da revisão anterior' : ''}`;
  const bg = readOnly ? st.bg : '#FEF9C3';
  if (f.kind === 'mark') {
    return (
      <button type="button" disabled={readOnly} title={title} onClick={() => onChange(f.ref, value.trim() ? '' : 'X')}
        className={cx('absolute flex items-center justify-center font-bold', ring, !readOnly && 'hover:bg-yellow-200')} style={{ ...box, background: bg }}>
        {value}
      </button>
    );
  }
  return (
    <input value={value} readOnly={readOnly} title={title} aria-label={f.label || f.ref} inputMode={f.kind === 'number' ? 'decimal' : 'text'}
      onChange={(e) => onChange(f.ref, e.target.value)}
      onKeyDown={(e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const all = [...document.querySelectorAll<HTMLInputElement>('input[data-ficha]')];
        const i = all.indexOf(e.currentTarget);
        all[(i + (e.shiftKey ? -1 : 1) + all.length) % all.length]?.focus();
      }}
      data-ficha=""
      className={cx('absolute min-w-0 border-0 px-0.5 outline-none focus:bg-white focus:ring-2 focus:ring-brand-500', ring)}
      style={{ ...box, background: bg, textAlign: (st.h === 'justify' ? 'left' : st.h) ?? (f.kind === 'number' ? 'center' : 'left') }} />
  );
}

// ------------------------------------------------------------------ revisions

function HistoryModal({ data, canSgi, onClose }: { data: FichaData; canSgi: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const mark = async (rev: number, done: boolean) => {
    try {
      await post(`/api/fichas/${data.ficha.id}/revisions/${rev}/sgi`, { done });
      await qc.invalidateQueries({ queryKey: ['fichas'] });
    } catch (e) {
      toast('error', errorMessage(e));
    }
  };
  return (
    <Modal open onClose={onClose} wide title={`Revisões · Máquina ${data.ficha.machine} · ${data.ficha.part_number}`}>
      <div className="space-y-3">
        {data.revisions.map((r) => (
          <div key={r.id} className="rounded-lg border border-gray-200 p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <b>Rev. {pad(r.revision)}</b>
              <span className="text-gray-600">{fmtDateTime(r.created_at)} · {r.created_by_name}</span>
              <span className="flex-1" />
              {r.sgi_at
                ? <span className="inline-flex items-center gap-1 text-green-700"><CheckCircle2 size={14} />No SGI ({r.sgi_by_name}, {fmtDateTime(r.sgi_at)}){canSgi && <button className="ml-1 text-gray-400 hover:text-red-600" title="Desfazer" onClick={() => mark(r.revision, false)}><X size={14} /></button>}</span>
                : canSgi ? <Button size="sm" onClick={() => mark(r.revision, true)}><CheckCircle2 size={14} />Marcar enviada ao SGI</Button> : <span className="rounded bg-amber-100 px-1.5 text-xs font-medium text-amber-900">Aguardando SGI</span>}
              <a href={`/api/fichas/${data.ficha.id}/revisions/${r.revision}/xlsx`} className="inline-flex items-center gap-1 rounded border border-gray-300 px-2 py-1 text-xs hover:bg-gray-50"><Download size={13} />Excel</a>
            </div>
            <p className="mt-1">{r.description}</p>
            {r.changes.length > 0 && (
              <ul className="mt-1 space-y-0.5 text-xs text-gray-700">
                {r.changes.map((c) => (
                  <li key={c.ref} className={cx(c.outOfPrevious && 'font-medium text-red-700')}>
                    {c.outOfPrevious && <AlertTriangle size={11} className="mr-1 inline" />}{c.label || c.ref}: {c.before || 'vazio'} → {c.after || 'vazio'}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ administrator: which cells are fields

function useAdjust(versionId: number | undefined) {
  const qc = useQueryClient();
  const toast = useToast();
  const ov = useQuery<{ add: Record<string, 'number' | 'text' | 'mark'>; remove: string[] }>({
    queryKey: ['ficha-layout', 'overrides', versionId], queryFn: () => get(`/api/fichas/models/versions/${versionId}/overrides`), enabled: !!versionId,
  });
  const isField = (ref: string, detected: boolean) => {
    if (!ov.data) return detected;
    if (ov.data.add[ref]) return true;
    if (ov.data.remove.includes(ref)) return false;
    return detected;
  };
  const toggle = async (ref: string, detected: boolean) => {
    if (!ov.data || !versionId) return;
    const add = { ...ov.data.add };
    let remove = ov.data.remove.filter((r) => r !== ref);
    const now = isField(ref, detected);
    // fields the model detected but the override had removed come back on removing the override
    if (now) { delete add[ref]; if (detected) remove = [...remove, ref]; }
    else if (!detected) add[ref] = 'text';
    try {
      await put(`/api/fichas/models/versions/${versionId}/overrides`, { add, remove });
      await qc.invalidateQueries({ queryKey: ['ficha-layout'] });
      await qc.invalidateQueries({ queryKey: ['fichas'] });
    } catch (e) {
      toast('error', errorMessage(e));
    }
  };
  return { isField, toggle };
}

function AdjustBar({ layout }: { layout: LayoutData }) {
  return (
    <div className="rounded-lg border border-brand-300 bg-brand-50 px-3 py-2 text-sm text-brand-900">
      Ajuste dos campos do modelo: clique numa célula para torná-la campo (amarelo) ou deixá-la fixa como no modelo. Vale para todas as fichas deste modelo. {layout.layout.fields.length} campos hoje.
    </div>
  );
}

function ModelsModal({ models, onClose }: { models: ModelRow[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [edit, setEdit] = useState<Record<number, { name: string; machines: string; active: boolean }>>(() =>
    Object.fromEntries(models.map((m) => [m.id, { name: m.name, machines: m.machines.join(', '), active: m.active }])));
  const [busy, setBusy] = useState<number | 'new' | null>(null);
  const newFile = useRef<HTMLInputElement>(null);
  const upFile = useRef<HTMLInputElement>(null);
  const [target, setTarget] = useState<number | null>(null);
  const saveModel = async (id: number) => {
    const e = edit[id];
    setBusy(id);
    try {
      await put(`/api/fichas/models/${id}`, { name: e.name, machines: e.machines.split(/[,;]/).map((s) => s.trim()).filter(Boolean), active: e.active });
      await qc.invalidateQueries({ queryKey: ['fichas'] });
      toast('ok', 'Modelo salvo.');
    } catch (err) { toast('error', errorMessage(err)); } finally { setBusy(null); }
  };
  const upload = async (file: File, modelId: number | null) => {
    const name = modelId ? '' : (window.prompt('Nome do novo modelo (ex.: Sopradora 25)') ?? '').trim();
    if (!modelId && !name) return;
    const fd = new FormData();
    fd.append('file', file);
    setBusy(modelId ?? 'new');
    try {
      await api('POST', `/api/fichas/models?${modelId ? `modelId=${modelId}` : `name=${encodeURIComponent(name)}`}`, fd);
      await qc.invalidateQueries({ queryKey: ['fichas'] });
      toast('ok', modelId ? 'Nova versão do modelo enviada. As fichas novas e as próximas revisões usam esta versão.' : 'Modelo criado. Associe as máquinas a ele.');
    } catch (err) { toast('error', errorMessage(err)); } finally { setBusy(null); }
  };
  return (
    <Modal open onClose={onClose} wide title="Modelos de ficha técnica">
      <p className="mb-3 text-sm text-gray-600">Cada modelo é o Excel padrão da empresa para um grupo de máquinas. Para mudar o layout, envie a nova versão do arquivo: as revisões antigas continuam no modelo em que foram feitas.</p>
      <div className="space-y-3">
        {models.map((m) => (
          <div key={m.id} className="grid gap-2 rounded-lg border border-gray-200 p-3 sm:grid-cols-[1fr_1fr_auto]">
            <Field label={`Nome (versão ${m.version})`}><Input value={edit[m.id].name} onChange={(e) => setEdit((s) => ({ ...s, [m.id]: { ...s[m.id], name: e.target.value } }))} /></Field>
            <Field label="Máquinas (separadas por vírgula)"><Input value={edit[m.id].machines} onChange={(e) => setEdit((s) => ({ ...s, [m.id]: { ...s[m.id], machines: e.target.value } }))} /></Field>
            <div className="flex flex-wrap items-end gap-1">
              <label className="mb-2 flex items-center gap-1 text-sm"><input type="checkbox" checked={edit[m.id].active} onChange={(e) => setEdit((s) => ({ ...s, [m.id]: { ...s[m.id], active: e.target.checked } }))} />Ativo</label>
              <Button size="sm" kind="primary" loading={busy === m.id} onClick={() => saveModel(m.id)}>Salvar</Button>
              <Button size="sm" onClick={() => { setTarget(m.id); upFile.current?.click(); }} title="Enviar nova versão do arquivo"><Upload size={14} /></Button>
              <a className="inline-flex items-center rounded-lg border border-gray-300 px-2 py-1.5 text-sm hover:bg-gray-50" href={`/api/fichas/models/${m.id}/file`} title="Baixar o modelo"><Download size={14} /></a>
            </div>
          </div>
        ))}
      </div>
      <div className="mt-3"><Button loading={busy === 'new'} onClick={() => newFile.current?.click()}><Plus size={16} />Novo modelo (.xlsx)</Button></div>
      <input ref={newFile} type="file" accept=".xlsx" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) upload(f, null); }} />
      <input ref={upFile} type="file" accept=".xlsx" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f && target) upload(f, target); }} />
    </Modal>
  );
}

// ------------------------------------------------------------------ chart of the GRÁFICO tables (only in the app, never in the Excel)

function FichaChart({ layout: L, values }: { layout: FichaLayout; values: FichaValues }) {
  const computed = useMemo(() => computeFormulas(L, values), [L, values]);
  const groups = useMemo(() => chartLines(L), [L]);
  const fields = useMemo(() => new Map(L.fields.map((f) => [f.ref, f])), [L]);
  const titles = groups.map((g) => g.title);
  return (
    <div className="space-y-2 rounded-lg border border-gray-200 bg-white p-3">
      <p className="text-xs text-gray-500">Gráfico dos pontos da ficha (posição × valor nominal, com a faixa de tolerância). Fica só no sistema: o Excel do SGI continua igual ao modelo.</p>
      <div className="grid gap-4 lg:grid-cols-2">
        {groups.map((g, gi) => {
          const pts = g.lines.map((l) => {
            const pos = l.pos ? typedValue('number', values[l.pos]) : null;
            const val = typedValue('number', values[l.value]);
            const f = fields.get(l.value);
            const lim = f ? limitsOf(f, computed) : { min: null, max: null };
            return { item: l.item, pos: typeof pos === 'number' ? pos : null, val: typeof val === 'number' ? val : null, ...lim };
          }).filter((p): p is typeof p & { pos: number; val: number } => p.pos !== null && p.val !== null).sort((a, b) => a.pos - b.pos);
          const many = titles.filter((t) => t === g.title).length > 1;
          const title = `${g.title}${many ? ` · tabela ${titles.slice(0, gi + 1).filter((t) => t === g.title).length}` : ''} · itens ${g.lines[0].item}–${g.lines[g.lines.length - 1].item}`;
          return <ChartBox key={gi} title={title} pts={pts} />;
        })}
      </div>
    </div>
  );
}

function ChartBox({ title, pts }: { title: string; pts: { item: string; pos: number; val: number; min: number | null; max: number | null }[] }) {
  const W = 560, H = 250, ml = 40, mr = 14, mt = 16, mb = 34;
  if (pts.length < 2) {
    return <div className="rounded-lg bg-gray-50 p-3 text-sm text-gray-600"><b className="block text-gray-800">{title}</b>Preencha a posição (PONTO) e o valor de pelo menos dois pontos para ver o gráfico.</div>;
  }
  const xMax = Math.max(...pts.map((p) => p.pos));
  const xMin = Math.min(0, ...pts.map((p) => p.pos));
  const yTop = Math.max(10, ...pts.map((p) => Math.max(p.val, p.max ?? 0)));
  const yMax = Math.ceil(yTop / 10) * 10;
  const x = (v: number) => ml + ((v - xMin) / (xMax - xMin || 1)) * (W - ml - mr);
  const y = (v: number) => mt + (1 - v / yMax) * (H - mt - mb);
  const path = (k: 'val' | 'min' | 'max') => pts.filter((p) => p[k] !== null).map((p, i) => `${i ? 'L' : 'M'}${x(p.pos).toFixed(1)},${y(p[k] as number).toFixed(1)}`).join(' ');
  const band = pts.every((p) => p.min !== null && p.max !== null)
    ? `M${pts.map((p) => `${x(p.pos).toFixed(1)},${y(p.max!).toFixed(1)}`).join(' L')} L${[...pts].reverse().map((p) => `${x(p.pos).toFixed(1)},${y(p.min!).toFixed(1)}`).join(' L')} Z`
    : null;
  const ticks = Array.from({ length: 6 }, (_, i) => (yMax / 5) * i);
  return (
    <figure className="min-w-0">
      <figcaption className="mb-1 text-sm font-semibold">{title}</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={`Gráfico ${title}`}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={ml} x2={W - mr} y1={y(t)} y2={y(t)} stroke="#e5e7eb" />
            <text x={ml - 6} y={y(t) + 4} textAnchor="end" fontSize="11" fill="#6b7280">{Math.round(t)}</text>
          </g>
        ))}
        {band && <path d={band} fill="#fde68a" fillOpacity={0.35} />}
        {pts.some((p) => p.min !== null) && <path d={path('min')} fill="none" stroke="#d97706" strokeDasharray="4 3" strokeWidth={1.2} />}
        {pts.some((p) => p.max !== null) && <path d={path('max')} fill="none" stroke="#d97706" strokeDasharray="4 3" strokeWidth={1.2} />}
        <path d={path('val')} fill="none" stroke="#c2410c" strokeWidth={2.2} />
        {pts.map((p, i) => (
          <g key={p.item}>
            <circle cx={x(p.pos)} cy={y(p.val)} r={3.5} fill="#c2410c" />
            <text x={x(p.pos)} y={y(p.val) - 7} textAnchor="middle" fontSize="11" fontWeight={600} fill="#7c2d12">{num(p.val)}</text>
            {/* close positions (1, 5, 7…) would overlap: the axis shows the ones with room */}
            {(i === 0 || x(p.pos) - x(pts[i - 1].pos) >= 18) && <text x={x(p.pos)} y={H - mb + 15} textAnchor="middle" fontSize="11" fill="#374151">{num(p.pos)}</text>}
          </g>
        ))}
        <line x1={ml} x2={W - mr} y1={H - mb} y2={H - mb} stroke="#9ca3af" />
        <text x={(ml + W - mr) / 2} y={H - 4} textAnchor="middle" fontSize="11" fill="#6b7280">Ponto (posição)</text>
      </svg>
      <div className="flex gap-3 text-xs text-gray-600">
        <span className="inline-flex items-center gap-1"><span className="inline-block h-0.5 w-4 bg-orange-700" />Nominal (%)</span>
        <span className="inline-flex items-center gap-1"><span className="inline-block h-0.5 w-4 border-t border-dashed border-amber-600" />Tolerância (−/+)</span>
      </div>
    </figure>
  );
}

// ------------------------------------------------------------------ CQI-23 check list

function CqiModal({ ficha, layout, plantMachine, reason, onClose, onSaved }: {
  ficha: FichaData; layout: FichaLayout; plantMachine: string; reason: CqiReason; onClose: () => void; onSaved: () => void;
}) {
  const me = useMe();
  const qc = useQueryClient();
  const toast = useToast();
  const items = useMemo(() => cqiItems(layout, ficha.values).filter((i) => i.nom !== ''), [layout, ficha.values]);
  const [why, setWhy] = useState<CqiReason>(reason);
  const [kind, setKind] = useState<CqiKind>(reason === 'setup' || reason === 'parada' ? 'L' : 'P');
  const [machine, setMachine] = useState(plantMachine);
  const [temp, setTemp] = useState('');
  const [read, setRead] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const outs = items.filter((it) => cqiOut(read[it.ref] ?? '', it.min, it.max));
  const missing = items.filter((it) => !(read[it.ref] ?? '').trim()).length;
  const save = async () => {
    setBusy(true);
    try {
      const t = typedValue('number', temp);
      const r = await post<{ outOfRange: number }>(`/api/fichas/${ficha.ficha.id}/cqi`, {
        machine, kind, reason: why, plantTemp: typeof t === 'number' ? t : null, readings: read, note: note.trim() || null,
      });
      toast('ok', r.outOfRange ? `CQI salvo com ${r.outOfRange} parâmetro(s) fora da tolerância. Quem acompanha as fichas foi avisado.` : 'CQI salvo.');
      await qc.invalidateQueries({ queryKey: ['fichas'] });
      onSaved();
    } catch (e) {
      toast('error', errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open wide onClose={onClose} title={`CQI-23 · Máquina ${machine} · ${ficha.ficha.part_number}`}
      footer={<><Button onClick={onClose}>Voltar</Button><Button kind="primary" loading={busy} disabled={missing > 0 || !items.length} onClick={save}><Save size={16} />Salvar CQI</Button></>}>
      <div className="space-y-3 text-sm">
        <div className="grid gap-2 sm:grid-cols-4">
          <Field label="Motivo"><Select value={why} onChange={(e) => { const v = e.target.value as CqiReason; setWhy(v); setKind(v === 'setup' || v === 'parada' ? 'L' : 'P'); }}>
            {(Object.keys(CQI_REASON_LABEL) as CqiReason[]).map((k) => <option key={k} value={k}>{CQI_REASON_LABEL[k]}</option>)}
          </Select></Field>
          <Field label="Produção (P) ou Liberação (L)"><Segmented value={kind} onChange={setKind} options={[{ value: 'P', label: 'P' }, { value: 'L', label: 'L' }]} /></Field>
          <Field label="Máquina"><Input value={machine} onChange={(e) => setMachine(e.target.value)} /></Field>
          <Field label="Temperatura da fábrica (°C)"><Input value={temp} onChange={(e) => setTemp(e.target.value)} inputMode="decimal" /></Field>
        </div>
        <p className="text-xs text-gray-500">Técnico: {me.name}. Data e turno são registrados sozinhos. Ficha revisão {pad(ficha.ficha.revision)}: nominal e tolerância vêm da ficha.</p>
        {!items.length ? <Empty>Esta ficha não tem os nominais dos parâmetros do CQI preenchidos. Atualize a ficha primeiro.</Empty> : (
          <div className="max-h-[55vh] overflow-y-auto rounded-lg border border-gray-200">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-gray-50 text-left text-xs uppercase text-gray-500">
                <tr><th className="px-2 py-1.5">Parâmetro</th><th className="px-2 py-1.5 text-center">Nom.</th><th className="px-2 py-1.5 text-center">Mín.</th><th className="px-2 py-1.5 text-center">Máx.</th><th className="w-28 px-2 py-1.5">Lido na máquina</th></tr>
              </thead>
              <tbody>
                {items.map((it) => {
                  const out = cqiOut(read[it.ref] ?? '', it.min, it.max);
                  return (
                    <tr key={it.ref} className={cx('border-t border-gray-100', out && 'bg-red-50')}>
                      <td className="px-2 py-1">{it.label}{it.unit ? <span className="text-gray-500"> ({it.unit})</span> : ''}</td>
                      <td className="px-2 py-1 text-center font-semibold">{it.nom}</td>
                      <td className="px-2 py-1 text-center text-gray-600">{num(it.min)}</td>
                      <td className="px-2 py-1 text-center text-gray-600">{num(it.max)}</td>
                      <td className="px-2 py-1">
                        <input data-cqi="" inputMode="decimal" value={read[it.ref] ?? ''} aria-label={`Valor lido: ${it.label}`}
                          onChange={(e) => setRead((r) => ({ ...r, [it.ref]: e.target.value }))}
                          onKeyDown={(e) => {
                            if (e.key !== 'Enter') return;
                            e.preventDefault();
                            const all = [...document.querySelectorAll<HTMLInputElement>('input[data-cqi]')];
                            all[all.indexOf(e.currentTarget) + 1]?.focus();
                          }}
                          className={cx('w-full rounded border px-2 py-1 text-center', out ? 'border-red-500 font-semibold text-red-700' : 'border-gray-300')} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {outs.length > 0 && (
          <div className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-red-900">
            <b className="inline-flex items-center gap-1"><AlertTriangle size={15} />{outs.length} fora da tolerância.</b> Corrija na máquina ou registre o que foi feito; quem acompanha as fichas recebe o aviso.
          </div>
        )}
        <Field label="Observação / ação tomada"><Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={2} /></Field>
        {missing > 0 && items.length > 0 && <p className="text-xs text-gray-500">Faltam {missing} valor{missing === 1 ? '' : 'es'} (use "-" quando o parâmetro não se aplica).</p>}
      </div>
    </Modal>
  );
}

/** numbers the Brazilian way (24,5) */
const num = (v: number | null | undefined) => (v == null ? '—' : String(v).replace('.', ','));
const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function CqiHistory({ fichaId }: { fichaId: number }) {
  const [from, setFrom] = useState(() => isoDay(new Date(Date.now() - 30 * 86400000)));
  const [to, setTo] = useState(() => isoDay(new Date()));
  const [open, setOpen] = useState<number | null>(null);
  const r = useQuery<{ rows: CqiRow[] }>({ queryKey: ['fichas', fichaId, 'cqi', from, to], queryFn: () => get(`/api/fichas/${fichaId}/cqi${qs({ from, to })}`) });
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="De"><Input type="date" value={from} max={to} onChange={(e) => e.target.value && setFrom(e.target.value)} /></Field>
        <Field label="Até"><Input type="date" value={to} min={from} onChange={(e) => e.target.value && setTo(e.target.value)} /></Field>
      </div>
      {r.error ? <ErrorBox error={r.error} onRetry={() => r.refetch()} /> : !r.data ? <Spinner /> : !r.data.rows.length ? <Empty>Nenhum CQI preenchido nesse período.</Empty> : (
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-left text-xs uppercase text-gray-500">
              <tr><th className="px-3 py-2">Data</th><th className="px-3 py-2">Turno</th><th className="px-3 py-2">Máq.</th><th className="px-3 py-2">P/L</th><th className="px-3 py-2">Motivo</th><th className="px-3 py-2">Técnico</th><th className="px-3 py-2">Temp. fábrica</th><th className="px-3 py-2">Resultado</th></tr>
            </thead>
            <tbody>
              {r.data.rows.map((c) => (
                <Fragment key={c.id}>
                  <tr className="cursor-pointer border-t border-gray-100 hover:bg-brand-50" onClick={() => setOpen(open === c.id ? null : c.id)}>
                    <td className="px-3 py-2">{fmtDateTime(c.created_at)}</td>
                    <td className="px-3 py-2">{c.shift ? `${c.shift}º` : '—'}</td>
                    <td className="px-3 py-2">{c.machine}</td>
                    <td className="px-3 py-2 font-semibold">{c.kind}</td>
                    <td className="px-3 py-2">{CQI_REASON_LABEL[c.reason]}</td>
                    <td className="px-3 py-2">{c.created_by_name}</td>
                    <td className="px-3 py-2">{c.plant_temp == null ? '—' : `${String(c.plant_temp).replace('.', ',')} °C`}</td>
                    <td className="px-3 py-2">{c.out_of_range ? <span className="inline-flex items-center gap-1 font-medium text-red-700"><AlertTriangle size={13} />{c.out_of_range} fora</span> : <span className="inline-flex items-center gap-1 text-green-700"><CheckCircle2 size={13} />Dentro</span>}</td>
                  </tr>
                  {open === c.id && (
                    <tr className="bg-gray-50"><td colSpan={8} className="px-3 py-2">
                      <div className="grid gap-x-6 gap-y-0.5 text-xs sm:grid-cols-2 lg:grid-cols-3">
                        {c.readings.map((x) => (
                          <div key={x.ref} className={cx('flex gap-2', x.out && 'font-semibold text-red-700')}>
                            <span className="flex-1 truncate">{x.label}</span><span>{x.value}{x.unit && /\d/.test(x.value) ? ` ${x.unit}` : ''}</span><span className="text-gray-500">({num(x.min)} a {num(x.max)})</span>
                          </div>
                        ))}
                      </div>
                      {c.note && <p className="mt-1 text-xs"><b>Observação:</b> {c.note}</p>}
                      <p className="mt-1 text-xs text-gray-500">Ficha revisão {pad(c.revision)}</p>
                    </td></tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ the setup team: the ficha of the change just done

export function SetupFicha({ machine, pn, onClose }: { machine: string; pn: string; onClose: () => void }) {
  const r = useQuery<{ id: number | null }>({ queryKey: ['fichas', 'para-setup', machine, pn], queryFn: () => get(`/api/fichas/para-setup${qs({ machine, pn })}`), retry: false });
  if (r.error || !r.data) return null;
  return (
    <Modal open wide onClose={onClose} title={`Ficha técnica · Máquina ${machine} · ${pn}`} footer={<Button kind="primary" onClick={onClose}>Fechar</Button>}>
      {r.data.id === null
        ? <p className="text-sm text-gray-700">Ainda não há ficha técnica cadastrada para a máquina {machine} com o PN {pn}. Avise o processista.</p>
        : <FichaReadOnly id={r.data.id} />}
    </Modal>
  );
}

function FichaReadOnly({ id }: { id: number }) {
  const f = useQuery<FichaData>({ queryKey: ['fichas', id], queryFn: () => get(`/api/fichas/${id}`) });
  const layout = useLayout(f.data?.modelVersionId, f.data?.overridesRev);
  const [zoom, setZoom] = useState(0.6);
  const w = layout.data?.layout.width;
  useEffect(() => { if (w) setZoom(Math.max(0.35, Math.min(1, +((Math.min(window.innerWidth, 900) - 90) / w).toFixed(2)))); }, [w]);
  if (f.error) return <ErrorBox error={f.error} onRetry={() => f.refetch()} />;
  if (layout.error) return <ErrorBox error={layout.error} onRetry={() => layout.refetch()} />;
  if (!f.data || !layout.data) return <Spinner label="Abrindo a ficha…" />;
  const cur = f.data.revisions[0];
  return (
    <div className="space-y-2">
      <p className="text-sm text-gray-600">Revisão {pad(f.data.ficha.revision)} · {f.data.ficha.part_name ?? ''}. Passe estes parâmetros para a máquina.</p>
      <div className="flex items-center gap-1 text-sm text-gray-600">
        <Button size="sm" onClick={() => setZoom((z) => Math.max(0.3, +(z - 0.1).toFixed(2)))} aria-label="Diminuir"><Minus size={14} /></Button>
        <span className="w-12 text-center">{Math.round(zoom * 100)}%</span>
        <Button size="sm" onClick={() => setZoom((z) => Math.min(2, +(z + 0.1).toFixed(2)))} aria-label="Aumentar"><Plus size={14} /></Button>
      </div>
      <Sheet layout={layout.data.layout} values={f.data.values} base={null} onChange={() => {}} readOnly zoom={zoom} versionId={layout.data.versionId}
        machine={f.data.ficha.machine} pictureUrl={cur?.has_picture ? `/api/fichas/${id}/revisions/${cur.revision}/picture` : null}
        date={cur ? new Date(cur.created_at).toLocaleDateString('pt-BR') : ''} revision={f.data.ficha.revision} />
    </div>
  );
}
