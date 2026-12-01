import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2, Upload } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage, get, post, qs } from '../lib/api';
import { Button, Card, Empty, ErrorBox, Field, Input, Modal, Spinner } from './ui';

interface Pair { main: string; co: string }

/**
 * Co-produtos (João, 01/12/2026): PNs that come out of the same shot of a family mould. The main PN carries the
 * machine time; in the hour round the co-products are saved with the same quantity, and the OEE counts the machine
 * time once.
 */
export function CoproductsSection({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const r = useQuery<{ items: Pair[] }>({ queryKey: ['producao', 'coprodutos'], queryFn: () => get('/api/producao/coprodutos') });
  const [form, setForm] = useState({ main: '', co: '' });
  const [filter, setFilter] = useState('');
  const [importing, setImporting] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ['producao'] });
  const add = useMutation({
    mutationFn: () => post('/api/producao/coprodutos', form),
    onSuccess: () => { setForm({ main: form.main, co: '' }); refresh(); },
  });
  const remove = useMutation({
    mutationFn: (p: Pair) => api('DELETE', `/api/producao/coprodutos${qs({ main: p.main, co: p.co })}`),
    onSuccess: refresh,
  });
  if (r.error) return <ErrorBox error={r.error} onRetry={() => r.refetch()} />;
  if (!r.data) return <Spinner />;
  // grouped by the main PN: one mould, its co-products beside it
  const term = filter.trim().toUpperCase();
  const groups = new Map<string, string[]>();
  for (const p of r.data.items) if (!term || p.main.includes(term) || p.co.includes(term)) (groups.get(p.main) ?? groups.set(p.main, []).get(p.main)!).push(p.co);
  return (
    <>
      {importing && <ImportModal onClose={() => setImporting(false)} />}
      <Card title={<span className="flex items-center gap-2">Co-produtos (molde família) <span className="rounded-full bg-gray-100 px-2 text-xs text-gray-600">{r.data.items.length}</span></span>}
        actions={canEdit ? <Button size="sm" kind="primary" onClick={() => setImporting(true)}><Upload className="h-3.5 w-3.5" />Importar lista</Button> : undefined}>
        <div className="space-y-3">
          <p className="text-sm text-gray-600">PNs que saem na mesma batida do PN principal. Na rodada da hora, o co-produto é salvo com a mesma quantidade do principal (dá para corrigir depois), e o tempo da máquina conta uma vez só no OEE.</p>
          {canEdit && (
            <div className="grid items-end gap-2 sm:grid-cols-[1fr_1fr_auto]">
              <Field label="PN principal"><Input value={form.main} onChange={(e) => setForm({ ...form, main: e.target.value })} /></Field>
              <Field label="Co-produto"><Input value={form.co} onChange={(e) => setForm({ ...form, co: e.target.value })} /></Field>
              <Button kind="primary" loading={add.isPending} disabled={form.main.trim().length < 2 || form.co.trim().length < 2} onClick={() => add.mutate()}>Incluir</Button>
            </div>
          )}
          {add.error && <p className="text-sm text-red-700">{errorMessage(add.error)}</p>}
          {remove.error && <p className="text-sm text-red-700">{errorMessage(remove.error)}</p>}
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filtrar por PN" />
          {groups.size === 0 ? <Empty>{term ? 'Nenhum co-produto nesse filtro.' : 'Nenhum co-produto cadastrado ainda. Importe a lista da empresa.'}</Empty> : (
            <div className="max-h-96 overflow-auto rounded-lg border border-gray-200">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-gray-50 text-left text-xs text-gray-500"><tr><th className="px-3 py-2">PN principal</th><th className="px-3 py-2">Co-produtos</th></tr></thead>
                <tbody className="divide-y divide-gray-100">
                  {[...groups].map(([main, cos]) => (
                    <tr key={main}>
                      <td className="px-3 py-1.5 font-semibold tabular">{main}</td>
                      <td className="px-3 py-1.5">
                        <div className="flex flex-wrap gap-1.5">
                          {cos.map((co) => (
                            <span key={co} className="inline-flex items-center gap-1 rounded-full bg-gray-100 py-0.5 pl-2.5 pr-1 tabular">
                              {co}
                              {canEdit && (
                                <button type="button" title="Tirar este co-produto" disabled={remove.isPending}
                                  onClick={() => { if (window.confirm(`Tirar ${co} dos co-produtos de ${main}? Ele volta a contar o tempo da máquina por conta própria.`)) remove.mutate({ main, co }); }}
                                  className="rounded-full p-0.5 text-gray-400 hover:bg-red-50 hover:text-red-700"><Trash2 className="h-3.5 w-3.5" /></button>
                              )}
                            </span>
                          ))}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </Card>
    </>
  );
}

function ImportModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<{ found: number; added: number; same: number } | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const send = async (commit: boolean) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    setBusy(true); setError(null);
    try {
      setPreview(await post(`/api/producao/coprodutos/importar?commit=${commit ? 1 : 0}`, fd));
      if (commit) { setDone(true); qc.invalidateQueries({ queryKey: ['producao'] }); }
    } catch (e) { setError(errorMessage(e)); setPreview(null); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} title="Importar lista de co-produtos"
      footer={done ? <Button kind="primary" onClick={onClose}>Fechar</Button> : <>
        <Button onClick={onClose}>Cancelar</Button>
        {preview ? <Button kind="primary" loading={busy} disabled={!preview.added} onClick={() => send(true)}>Incluir {preview.added}</Button>
          : <Button kind="primary" loading={busy} disabled={!file} onClick={() => send(false)}>Conferir planilha</Button>}
      </>}>
      <div className="space-y-3 text-sm">
        <p className="text-gray-600">Planilha (.xlsx) com as colunas COD_PRINCIPAL e COD_SECUNDARIO, uma linha por co-produto. Os pares novos são incluídos; nenhum par já cadastrado é apagado.</p>
        {!done && <input type="file" accept=".xlsx,.xlsm" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null); }} />}
        {error && <p className="text-red-700">{error}</p>}
        {preview && (
          <p className="rounded-lg border border-gray-200 bg-gray-50 p-3">
            {done ? `${preview.added} pares incluídos.` : `${preview.found} pares na planilha: ${preview.added} novos, ${preview.same} já cadastrados.`}
          </p>
        )}
      </div>
    </Modal>
  );
}
