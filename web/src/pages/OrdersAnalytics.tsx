import { useState } from 'react';
import { orderAnalyticsDomains, type WoDomain } from '@shared/maintenance';
import { canSeeProductionPanel } from '@shared/production';
import { AnalyticsDashboard } from '../components/os/Analytics';
import { WoDetail } from '../components/os/WoDetail';
import { cx } from '../components/ui';
import { useMe } from '../lib/session';
import { WoDomainProvider } from '../lib/workOrders';
import { ProductionPanel } from './ProductionPanel';

type View = WoDomain | 'producao';

/** Indicadores → "Manutenção e ajustes": the analytical dashboard of OS or OA on a single page (who sees which module: orderAnalyticsDomains),
 *  and Produção (plan × real, OEE, scrap) for the administrator, plant manager and gestor of Produção. */
export function OrdersAnalyticsPage({ only }: { only?: View }) {
  const me = useMe();
  const allowed = orderAnalyticsDomains(me, me.area?.slug, me.indicatorsGranted);
  const prod = canSeeProductionPanel(me, me.area?.slug, me.pcpGranted || me.indicatorsGranted);
  // inside a sector's menu (Manutenção, Engenharia de Processos, Produção) the page shows only that sector's dashboard
  const views: [View, string][] = [...([['manutencao', 'Manutenção (OS)'], ['ajuste', 'Ajustes (OA)']] as [WoDomain, string][]).filter(([v]) => allowed.includes(v)), ...(prod ? [['producao', 'Produção'] as [View, string]] : [])]
    .filter(([v]) => !only || v === only);
  const [domain, setDomain] = useState<View>(views[0]?.[0] ?? 'manutencao');
  const single = views.length === 1;
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-bold">{single ? (domain === 'manutencao' ? 'Indicadores de manutenção' : domain === 'ajuste' ? 'Indicadores de ajustes' : 'Indicadores de produção') : prod ? 'Manutenção, ajustes e produção' : 'Manutenção e ajustes'}</h1>
        {!single && <div className="inline-flex rounded-lg border border-gray-200 bg-white p-0.5" role="radiogroup" aria-label="Módulo">
          {views.map(([v, l]) => (
            <button key={v} role="radio" aria-checked={domain === v} onClick={() => { setDomain(v); setOpen(null); }}
              className={cx('rounded-md px-3 py-1.5 text-sm font-medium', domain === v ? 'bg-brand-600 text-white' : 'text-gray-600 hover:text-gray-900')}>{l}</button>
          ))}
        </div>}
      </div>
      {domain === 'producao' ? <ProductionPanel /> : (
        <WoDomainProvider value={domain}>
          <AnalyticsDashboard key={domain} onOpen={setOpen} />
          {open && <WoDetail id={open} onClose={() => setOpen(null)} />}
        </WoDomainProvider>
      )}
    </div>
  );
}
