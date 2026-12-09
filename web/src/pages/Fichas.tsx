import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, ChevronLeft, Download, FileSpreadsheet, History, ImagePlus, Minus, Plus, Save, Settings2, Trash2, Upload, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useSearchParams } from 'react-router-dom';
import { computeFormulas, diffValues, showValue, type FichaField, type FichaLayout, type FichaValues } from '@shared/fichas';
import { Button, cx, Empty, ErrorBox, Field, Input, Modal, Select, Spinner, Textarea } from '../components/ui';
import { api, errorMessage, get, post, put } from '../lib/api';
import { fmtDateTime } from '../lib/format';
import { shrinkImage } from '../lib/shrinkImage';
import { useToast } from '../lib/toast';

/**
 * Ficha Técnica de Processo (João, 09/12/2026): the technician picks the machine, fills the ficha on a screen that mirrors
 * the company model, and saves; the system keeps each revision and makes the Excel in the model for the SGI.
 */

interface ModelRow { id: number; name: string; machines: string[]; active: boolean; version_id: number; version: number; overrides_rev: number }
interface FichaRow {
  id: number; model_id: number; model_name: string; machine: string; part_number: string; part_name: string | null; revision: number;
  updated_at: string; updated_by_name: string | null; out_of_range: number | null; sgi_at: string | null; last_description: string | null;
}
interface ListData { fichas: FichaRow[]; models: ModelRow[]; canEdit: boolean; canSgi: boolean; canManage: boolean }
interface LayoutData { versionId: number; version: number; overridesRev: number; layout: FichaLayout; parts: { pn: string | null; name: string | null } }
interface Revision {
  id: number; revision: number; model_version_id: number; description: string; out_of_range: number; created_at: string; created_by_name: string;
  sgi_at: string | null; sgi_by_name: string | null; has_picture: boolean;
  changes: { ref: string; label: string; before: string; after: string; outOfPrevious?: boolean }[];
}
interface FichaData { ficha: FichaRow; revisions: Revision[]; values: FichaValues; modelVersionId: number }

const pad = (n: number) => String(n).padStart(2, '0');

export function FichasPage() {
  const [params, setParams] = useSearchParams();
  const list = useQuery<ListData>({ queryKey: ['fichas'], queryFn: () => get('/api/fichas') });
  const id = params.get('id');
  const nova = params.get('nova');
  if (list.error) return <ErrorBox error={list.error} onRetry={() => list.refetch()} />;
  if (!list.data) return <Spinner />;
  if (id || nova !== null) {
    return <Editor key={`${id}:${nova}`} list={list.data} fichaId={id ? Number(id) : null} machine={nova ?? ''}
      onClose={() => setParams({})} onOpen={(fid) => setParams({ id: String(fid) })} />;
  }
  return <FichaList data={list.data} onOpen={(fid) => setParams({ id: String(fid) })} onNew={(m) => setParams({ nova: m })} />;
}

// ------------------------------------------------------------------ list

function FichaList({ data, onOpen, onNew }: { data: ListData; onOpen: (id: number) => void; onNew: (machine: string) => void }) {
  const [machine, setMachine] = useState('');
  const [text, setText] = useState('');
  const [newOpen, setNewOpen] = useState(false);
  const [models, setModels] = useState(false);
  const machines = useMemo(() => [...new Set(data.models.filter((m) => m.active).flatMap((m) => m.machines))].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true })), [data.models]);
  const t = text.trim().toLowerCase();
  const rows = data.fichas.filter((f) => (!machine || f.machine === machine) && (!t || `${f.part_number} ${f.part_name ?? ''}`.toLowerCase().includes(t)));
  const pending = data.fichas.filter((f) => !f.sgi_at).length;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="flex items-center gap-2 text-2xl font-bold"><FileSpreadsheet className="text-brand-600" />Fichas técnicas de processo</h1>
          <p className="text-sm text-gray-600">Cada máquina e PN tem a sua ficha, no modelo da empresa. Quem salva cria uma nova revisão; o Excel sai igual ao modelo, para subir no SGI.</p>
        </div>
        {data.canManage && <Button onClick={() => setModels(true)}><Settings2 size={16} />Modelos</Button>}
        {data.canEdit && <Button kind="primary" onClick={() => setNewOpen(true)}><Plus size={16} />Nova ficha</Button>}
      </div>
      {data.canSgi && pending > 0 && (
        <div className="flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <AlertTriangle size={16} />{pending} ficha{pending === 1 ? '' : 's'} com revisão ainda não marcada como enviada ao SGI.
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <div className="w-48"><Select value={machine} onChange={(e) => setMachine(e.target.value)} aria-label="Máquina">
          <option value="">Todas as máquinas</option>
          {machines.map((m) => <option key={m} value={m}>Máquina {m}</option>)}
        </Select></div>
        <div className="w-full sm:w-72"><Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Buscar PN ou peça" /></div>
      </div>
      {rows.length === 0 ? <Empty>{data.fichas.length ? 'Nenhuma ficha com esse filtro.' : 'Nenhuma ficha cadastrada ainda. Clique em "Nova ficha" para começar.'}</Empty> : (
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-left text-xs uppercase text-gray-500">
              <tr><th className="px-3 py-2">Máquina</th><th className="px-3 py-2">Part number</th><th className="px-3 py-2">Peça</th><th className="px-3 py-2">Rev.</th><th className="px-3 py-2">Última alteração</th><th className="px-3 py-2">SGI</th></tr>
            </thead>
            <tbody>
              {rows.map((f) => (
                <tr key={f.id} className="cursor-pointer border-t border-gray-100 hover:bg-brand-50" onClick={() => onOpen(f.id)}>
                  <td className="px-3 py-2 font-semibold">{f.machine}</td>
                  <td className="px-3 py-2 font-mono">{f.part_number}</td>
                  <td className="px-3 py-2">{f.part_name ?? '—'}</td>
                  <td className="px-3 py-2">{pad(f.revision)}</td>
                  <td className="px-3 py-2 text-gray-600">
                    {fmtDateTime(f.updated_at)} · {f.updated_by_name ?? '—'}
                    {!!f.out_of_range && <span className="ml-2 inline-flex items-center gap-1 rounded bg-red-100 px-1.5 text-xs font-medium text-red-800" title="Parâmetros que saíram da faixa de tolerância da revisão anterior"><AlertTriangle size={12} />{f.out_of_range} fora da faixa anterior</span>}
                  </td>
                  <td className="px-3 py-2">{f.sgi_at ? <span className="inline-flex items-center gap-1 text-green-700"><CheckCircle2 size={14} />Enviada</span> : <span className="rounded bg-amber-100 px-1.5 text-xs font-medium text-amber-900">Aguardando</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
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

// ------------------------------------------------------------------ editor

function useLayout(versionId: number | undefined, rev: number | undefined) {
  return useQuery<LayoutData>({
    queryKey: ['ficha-layout', versionId, rev],
    queryFn: () => get(`/api/fichas/models/versions/${versionId}/layout?r=${rev}`),
    enabled: !!versionId,
    staleTime: Infinity,
  });
}

function Editor({ list, fichaId, machine: initialMachine, onClose, onOpen }: { list: ListData; fichaId: number | null; machine: string; onClose: () => void; onOpen: (id: number) => void }) {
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
      if (isNew) onOpen(r.id);
    } catch (e) {
      toast('error', errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={onClose}><ChevronLeft size={16} />Fichas</Button>
        <div className="min-w-[12rem] flex-1">
          <h1 className="truncate text-lg font-bold">
            {isNew ? 'Nova ficha' : `${ficha.data!.ficha.part_number}`} · Máquina {machine}
            {!isNew && <span className="ml-2 text-sm font-normal text-gray-500">Rev. {pad(ficha.data!.ficha.revision)}</span>}
          </h1>
          <p className="hidden text-xs text-gray-500 md:block">Modelo: {model.name} (versão {model.version}). Preencha os campos amarelos; as tolerâncias calculam sozinhas.</p>
        </div>
        {isNew && (
          <div className="w-40"><Select value={machine} onChange={(e) => setMachine(e.target.value)} aria-label="Máquina">
            {[...new Set(list.models.filter((m) => m.active).flatMap((m) => m.machines))].map((m) => <option key={m} value={m}>Máquina {m}</option>)}
          </Select></div>
        )}
        {list.canEdit && !adjust && <Button onClick={() => fileRef.current?.click()} title="Trazer os valores de uma ficha já preenchida (.xlsx deste modelo)"><Upload size={16} /><span className="hidden sm:inline">Importar planilha</span></Button>}
        {list.canEdit && !adjust && L.picture && <Button onClick={() => picRef.current?.click()}><ImagePlus size={16} /><span className="hidden sm:inline">Foto do produto</span></Button>}
        {!isNew && <Button onClick={() => setHistory(true)}><History size={16} /><span className="hidden sm:inline">Revisões</span></Button>}
        {!isNew && <a href={`/api/fichas/${fichaId}/revisions/${ficha.data!.ficha.revision}/xlsx`} className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-800 hover:bg-gray-50"><Download size={16} />Excel</a>}
        {list.canManage && <Button onClick={() => setAdjust((a) => !a)} kind={adjust ? 'primary' : 'secondary'} title="Escolher quais células do modelo são campos"><Settings2 size={16} /><span className="hidden sm:inline">{adjust ? 'Terminar ajuste' : 'Ajustar campos'}</span></Button>}
        {list.canEdit && !adjust && <Button kind="primary" disabled={!dirty} onClick={() => { setDescription(isNew ? 'Elaboração da ficha' : ''); setConfirm(true); }}><Save size={16} />Salvar</Button>}
        <input ref={fileRef} type="file" accept=".xlsx" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) importFile(f); }} />
        <input ref={picRef} type="file" accept="image/*" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) pickPicture(f); }} />
      </div>
      {outOfRange.length > 0 && (
        <div className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900">
          <b className="inline-flex items-center gap-1"><AlertTriangle size={15} />Fora da faixa da revisão anterior:</b> {outOfRange.map((c) => `${c.label} (${c.before} → ${c.after})`).join('; ')}. Confirme se a mudança foi validada antes de salvar.
        </div>
      )}
      {adjust && <AdjustBar layout={layout.data} />}
      <div className="flex items-center gap-1 text-sm text-gray-600">
        <Button size="sm" onClick={() => setZoom((z) => Math.max(0.4, +(z - 0.1).toFixed(2)))} aria-label="Diminuir"><Minus size={14} /></Button>
        <span className="w-12 text-center">{Math.round(zoom * 100)}%</span>
        <Button size="sm" onClick={() => setZoom((z) => Math.min(2, +(z + 0.1).toFixed(2)))} aria-label="Aumentar"><Plus size={14} /></Button>
        {picture !== 'keep' && picture !== null && <span className="ml-3 text-brand-700">Foto nova do produto (vai na próxima revisão)</span>}
        {pictureUrl && list.canEdit && !adjust && <button className="ml-3 inline-flex items-center gap-1 text-red-700 hover:underline" onClick={() => setPicture(null)}><Trash2 size={13} />Tirar a foto</button>}
      </div>
      <Sheet layout={L} values={values} base={isNew ? null : base} onChange={(ref, v) => setValues((s) => ({ ...s, [ref]: v }))}
        readOnly={!list.canEdit || adjust} zoom={zoom} versionId={layout.data.versionId} machine={machine} pictureUrl={pictureUrl}
        date={!isNew && !dirty && cur ? new Date(cur.created_at).toLocaleDateString('pt-BR') : new Date().toLocaleDateString('pt-BR')}
        revision={isNew ? 0 : ficha.data!.ficha.revision + (dirty ? 1 : 0)} adjust={adjust ? { versionId: layout.data.versionId } : undefined} />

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
