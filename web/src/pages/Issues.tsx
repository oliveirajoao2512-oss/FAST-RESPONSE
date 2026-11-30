import { useQueryClient } from '@tanstack/react-query';
import { Download, FileUp, KanbanSquare, List } from 'lucide-react';
import { useState } from 'react';
import { FormError } from '../components/actions';
import { FilterBar, toApi, useFilters } from '../components/Filters';
import { IssueTable, Kanban } from '../components/issues';
import { Button, ErrorBox, Modal, Segmented, Spinner } from '../components/ui';
import { errorMessage, post, qs, withSlot } from '../lib/api';
import { useIssues, usePersistentState } from '../lib/hooks';
import { useMeta } from '../lib/meta';
import { can, useMe } from '../lib/session';
import { useToast } from '../lib/toast';

export function IssuesPage() {
  const f = useFilters({ flag: 'open' });
  const [view, setView] = usePersistentState<'kanban' | 'list'>('fr:view:all', 'list');
  const params = toApi(f.values);
  const q = useIssues({ ...params, limit: 500 });
  const me = useMe();
  const [importing, setImporting] = useState(false);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">Pendências {q.data && <span className="text-base font-normal text-gray-500">({q.data.total})</span>}</h1>
        <div className="flex items-center gap-2">
          {can.manageSettings(me) && <Button onClick={() => setImporting(true)}><FileUp size={16} />Importar planilha</Button>}
          <a className="inline-flex items-center gap-1 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm hover:bg-gray-50" href={withSlot(`/api/issues/export.csv${qs(params)}`)}><Download size={16} />Exportar CSV</a>
          <ViewToggle view={view} setView={setView} />
        </div>
      </div>
      <FilterBar f={f} />
      <IssueResults q={q} view={view} />
      {importing && <ProblemImportModal onClose={() => setImporting(false)} />}
    </div>
  );
}

const fmtDay = (d: string | null) => (d ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : '—');

/** administrator: "Problemas Diário" spreadsheet → pendências with their real dates; the area of each line can be changed */
function ProblemImportModal({ onClose }: { onClose: () => void }) {
  const meta = useMeta();
  const qc = useQueryClient();
  const toast = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [rows, setRows] = useState<any[] | null>(null);
  const [areas, setAreas] = useState<Record<number, number>>({});
  const [error, setError] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const active = (meta?.areas ?? []).filter((a: any) => a.active !== false);
  const send = async (commit: boolean) => {
    if (!file) return;
    const fd = new FormData();
    if (commit) fd.append('areas', JSON.stringify(areas));
    fd.append('file', file);
    setBusy(true); setError(null);
    try {
      const r = await post(`/api/admin/issues/import?commit=${commit ? 1 : 0}`, fd);
      if (!commit) {
        setRows(r.rows);
        setAreas(Object.fromEntries(r.rows.map((x: any) => [x.line, active.find((a: any) => a.slug === x.suggestedArea)?.id]).filter((e: any) => e[1])));
        return;
      }
      toast('ok', `${r.created} pendências criadas (${r.finished} já concluídas)${r.skipped ? `, ${r.skipped} já importadas antes` : ''}`);
      qc.invalidateQueries();
      onClose();
    } catch (e) { setError({ msg: errorMessage(e) }); } finally { setBusy(false); }
  };
  return (
    <Modal open wide onClose={onClose} title="Importar planilha de problemas" footer={<><Button onClick={onClose}>Cancelar</Button>
      {rows ? <Button kind="primary" loading={busy} onClick={() => send(true)}>Importar {rows.length}</Button>
        : <Button kind="primary" loading={busy} disabled={!file} onClick={() => send(false)}>Conferir planilha</Button>}</>}>
      <FormError error={error} />
      <div className="space-y-3 text-sm">
        <p className="text-gray-600">Planilha com as colunas Data, Part number, Máquina, Problema, Responsável, Ação, Data finalização e Finalizado. Cada linha vira uma pendência aberta na data da planilha. As finalizadas entram concluídas na data de finalização, creditadas ao gerente da área. As abertas ficam sem responsável, para os gerentes atribuírem. O responsável da planilha fica anotado na descrição. Importar de novo não duplica.</p>
        <input type="file" accept=".xlsx,.xlsm" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setRows(null); }} />
        {rows && (
          <div className="max-h-[55vh] overflow-auto rounded-lg border border-gray-200">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-gray-50 text-left text-gray-600"><tr><th className="p-2">Data</th><th className="p-2">Problema</th><th className="p-2">Máq.</th><th className="p-2">Responsável na planilha</th><th className="p-2">Situação</th><th className="p-2">Área</th></tr></thead>
              <tbody>{rows.map((r) => (
                <tr key={r.line} className="border-t border-gray-100 align-top">
                  <td className="p-2 whitespace-nowrap">{fmtDay(r.openedOn)}</td>
                  <td className="p-2">{r.problem}{r.pn && <span className="block text-gray-500">PN {r.pn}</span>}</td>
                  <td className="p-2">{r.machine ?? '—'}</td>
                  <td className="p-2">{r.responsible ?? '—'}</td>
                  <td className="p-2 whitespace-nowrap">{r.finished ? <span className="text-emerald-700">Finalizado {fmtDay(r.finishedOn)}</span> : <span className="font-semibold text-amber-700">Em aberto</span>}</td>
                  <td className="p-2">
                    <select className="rounded border border-gray-300 px-1 py-0.5" value={areas[r.line] ?? ''} onChange={(e) => setAreas({ ...areas, [r.line]: Number(e.target.value) })}>
                      {active.map((a: any) => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </div>
    </Modal>
  );
}

export function ViewToggle({ view, setView }: { view: 'kanban' | 'list'; setView: (v: 'kanban' | 'list') => void }) {
  return <Segmented value={view} onChange={setView} options={[{ value: 'kanban', label: <><KanbanSquare size={14} />Kanban</> }, { value: 'list', label: <><List size={14} />Lista</> }]} />;
}

export function IssueResults({ q, view, showArea = true }: { q: ReturnType<typeof useIssues>; view: 'kanban' | 'list'; showArea?: boolean }) {
  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;
  return (
    <div className={q.isFetching ? 'opacity-70 transition-opacity' : ''}>
      {view === 'kanban' ? <Kanban items={q.data.items} showArea={showArea} /> : <IssueTable items={q.data.items} showArea={showArea} />}
      {q.data.total > q.data.items.length && <p className="mt-2 text-xs text-gray-500">Mostrando {q.data.items.length} de {q.data.total}. Refine os filtros para ver as demais.</p>}
    </div>
  );
}
