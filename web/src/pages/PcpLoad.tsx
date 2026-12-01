import { useQuery } from '@tanstack/react-query';
import { Factory } from 'lucide-react';
import { ErrorBox, Spinner } from '../components/ui';
import { get } from '../lib/api';
import { CoproductsSection } from '../components/Coproducts';
import { StandardsSection, type Options } from './Production';

/**
 * Carga máquina (João, 30/11/2026): which PN runs on which machine, with cycle and cavities. The PCP keeps it up to date
 * here (type, change, take off, or import the planning spreadsheet); the daily planning warns when a PN is put on a
 * machine outside it.
 */
export function PcpLoadPage() {
  const r = useQuery<Options>({ queryKey: ['producao', 'opcoes'], queryFn: () => get('/api/producao/opcoes') });
  if (r.error) return <ErrorBox error={r.error} onRetry={() => r.refetch()} />;
  if (!r.data) return <Spinner />;
  return (
    <div className="space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold"><Factory className="text-brand-600" />Carga máquina</h1>
        <p className="text-sm text-gray-600">Em quais máquinas cada PN pode rodar, com ciclo e cavidades. O Planejamento diário avisa quando um PN é colocado fora daqui, e as metas da produção usam estes ciclos. Clique numa linha para editar; importe a planilha do PCP para trazer de uma vez o que ela tem.</p>
      </div>
      <StandardsSection o={r.data} title="PN × máquina" alwaysOpen />
      <CoproductsSection canEdit={r.data.canEditStandards} />
    </div>
  );
}
