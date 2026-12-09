import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { WO_DOMAIN, orderAnalyticsDomains, plantPanelDomains } from '@shared/maintenance';
import { canSeeProductionPanel, canViewProduction } from '@shared/production';
import { canProgram, canRunSetup, canSeeSetupDashboard } from '@shared/pcp';
import { canEditFichas } from '@shared/fichas';
import { Layout, MaintainerLayout } from './components/Layout';
import { Spinner } from './components/ui';
import { useQualityAccess } from './lib/quality';
import { can, useSession } from './lib/session';
import { AuditPage, CatalogsPage, SettingsPage, UsersPage } from './pages/Admin';
import { ApprovalsPage } from './pages/Approvals';
import { AreaPage } from './pages/Area';
import { ChangePasswordPage, LoginPage } from './pages/Auth';
import { FastResponsePage } from './pages/FastResponse';
import { IssuesPage } from './pages/Issues';
import { MinePage } from './pages/Mine';
import { NotificationsPage } from './pages/Notifications';
import { RankingPage } from './pages/Ranking';
import { ReportsPage } from './pages/Reports';

// Quality module loads on demand (only its leaders/managers open it).
// the chart pages load on demand: the OS/OA, setup and production tablets do not download the chart library
const DashboardPage = lazy(() => import('./pages/Dashboard').then((m) => ({ default: m.DashboardPage })));
const OrdersAnalyticsPage = lazy(() => import('./pages/OrdersAnalytics').then((m) => ({ default: m.OrdersAnalyticsPage })));
const QualityPage = lazy(() => import('./pages/Quality').then((m) => ({ default: m.QualityPage })));
const WorkOrdersPage = lazy(() => import('./pages/WorkOrders').then((m) => ({ default: m.WorkOrdersPage })));
const osPage = <Suspense fallback={<Spinner />}><WorkOrdersPage domain="manutencao" /></Suspense>;
const SetupDashboardPage = lazy(() => import('./pages/Setup').then((m) => ({ default: m.SetupDashboardPage })));
const PlantPanelPage = lazy(() => import('./pages/PlantPanel').then((m) => ({ default: m.PlantPanelPage })));
const ProductionPage = lazy(() => import('./pages/Production').then((m) => ({ default: m.ProductionPage })));
const PcpPage = lazy(() => import('./pages/Pcp').then((m) => ({ default: m.PcpPage })));
const PcpLoadPage = lazy(() => import('./pages/PcpLoad').then((m) => ({ default: m.PcpLoadPage })));
const SetupPage = lazy(() => import('./pages/Setup').then((m) => ({ default: m.SetupPage })));
const StatusBoardPage = lazy(() => import('./pages/StatusBoard').then((m) => ({ default: m.StatusBoardPage })));
const FichasPage = lazy(() => import('./pages/Fichas').then((m) => ({ default: m.FichasPage })));
const fichasPage = <Suspense fallback={<Spinner />}><FichasPage /></Suspense>;
const adjPage = <Suspense fallback={<Spinner />}><WorkOrdersPage domain="ajuste" /></Suspense>;

// leadership lands on the factory status screen once per login in each window; reloading or going back stays in the app
const LANDED = 'fr-landed';
function firstLanding(userId: string) {
  try {
    if (sessionStorage.getItem(LANDED) === userId) return false;
    sessionStorage.setItem(LANDED, userId);
  } catch { /* storage blocked: still show it */ }
  return true;
}

export function App() {
  const { me, loading } = useSession();
  const quality = useQualityAccess(me);
  const { pathname } = useLocation();
  if (loading) return <Spinner label="Carregando Fast Response…" />;
  if (!me) {
    return (
      <Routes>
        <Route path="*" element={<LoginPage />} />
      </Routes>
    );
  }
  if (me.mustChangePassword) return <ChangePasswordPage forced />;
  // maintainers only see the maintenance orders, process technicians only the adjustment orders (the server refuses everything else too)
  // the setup team: the Setup board, and opening and following maintenance and adjustment orders
  if (me.role === 'setupista') {
    return (
      <Routes>
        <Route element={<MaintainerLayout domain="setup" />}>
          <Route path="setup" element={<Suspense fallback={<Spinner />}><SetupPage /></Suspense>} />
          <Route path="os" element={osPage} />
          <Route path="ajustes" element={adjPage} />
          <Route path="notificacoes" element={<NotificationsPage />} />
          <Route path="trocar-senha" element={<ChangePasswordPage />} />
          <Route path="*" element={<Navigate to="/setup" replace />} />
        </Route>
      </Routes>
    );
  }
  if (me.role === 'manutentor' || me.role === 'tecnico_processo') {
    const domain = me.role === 'manutentor' ? 'manutencao' : 'ajuste';
    const home = WO_DOMAIN[domain].path;
    return (
      <Routes>
        <Route element={<MaintainerLayout domain={domain} />}>
          <Route path={home.slice(1)} element={domain === 'manutencao' ? osPage : adjPage} />
          {/* they may also open (and follow) an order of the other module, without working on it */}
          <Route path={WO_DOMAIN[domain === 'manutencao' ? 'ajuste' : 'manutencao'].path.slice(1)} element={domain === 'manutencao' ? adjPage : osPage} />
          {me.role === 'tecnico_processo' && canEditFichas(me, null, me.fichasReleased) && <Route path="fichas" element={fichasPage} />}
          <Route path="notificacoes" element={<NotificationsPage />} />
          <Route path="trocar-senha" element={<ChangePasswordPage />} />
          <Route path="*" element={<Navigate to={home} replace />} />
        </Route>
      </Routes>
    );
  }
  const board = can.viewStatusBoard(me);
  const orderDash = orderAnalyticsDomains(me, me.area?.slug, me.indicatorsGranted);
  const prodDash = canSeeProductionPanel(me, me.area?.slug, me.pcpGranted || me.indicatorsGranted);
  if (board && pathname === '/' && firstLanding(me.id)) return <Navigate to="/tela" replace />;
  return (
    <Routes>
      {board && <Route path="tela" element={<Suspense fallback={<Spinner />}><StatusBoardPage /></Suspense>} />}
      <Route element={<Layout />}>
        <Route index element={<Suspense fallback={<Spinner />}><DashboardPage /></Suspense>} />
        <Route path="fast-response" element={<FastResponsePage />} />
        <Route path="minhas" element={<MinePage />} />
        <Route path="pendencias" element={<IssuesPage />} />
        <Route path="pendencias/:id" element={<IssueRedirect />} />
        <Route path="areas/:slug" element={<AreaPage />} />
        <Route path="aprovacoes" element={<ApprovalsPage />} />
        <Route path="os" element={osPage} />
        <Route path="ajustes" element={adjPage} />
        {canViewProduction(me, me.area?.slug, me.pcpGranted, me.prodLauncher) && <Route path="producao" element={<Suspense fallback={<Spinner />}><ProductionPage /></Suspense>} />}
        <Route path="apontamento-novo" element={<Navigate to="/producao" replace />} />
        {plantPanelDomains(me, me.area?.slug).length > 0 && <Route path="painel-planta" element={<Suspense fallback={<Spinner />}><PlantPanelPage /></Suspense>} />}
        {/* each sector's menu has its own indicators; the old combined address goes to the first one the person may see */}
        {orderDash.includes('manutencao') && <Route path="indicadores/manutencao" element={<Suspense fallback={<Spinner />}><OrdersAnalyticsPage only="manutencao" /></Suspense>} />}
        {orderDash.includes('ajuste') && <Route path="indicadores/ajustes" element={<Suspense fallback={<Spinner />}><OrdersAnalyticsPage only="ajuste" /></Suspense>} />}
        {prodDash && <Route path="indicadores/producao" element={<Suspense fallback={<Spinner />}><OrdersAnalyticsPage only="producao" /></Suspense>} />}
        {(orderDash.length > 0 || prodDash) && <Route path="indicadores-ordens" element={<Navigate to={orderDash.includes('manutencao') ? '/indicadores/manutencao' : orderDash.includes('ajuste') ? '/indicadores/ajustes' : '/indicadores/producao'} replace />} />}
        {canProgram(me, me.area?.slug, me.pcpReleased, me.pcpGranted) && <Route path="pcp" element={<Suspense fallback={<Spinner />}><PcpPage /></Suspense>} />}
        {canProgram(me, me.area?.slug, me.pcpReleased, me.pcpGranted) && <Route path="carga-maquina" element={<Suspense fallback={<Spinner />}><PcpLoadPage /></Suspense>} />}
        {canSeeSetupDashboard(me, me.area?.slug, me.setupDashReleased) && <Route path="indicadores-setup" element={<Suspense fallback={<Spinner />}><SetupDashboardPage /></Suspense>} />}
        {canRunSetup(me, me.area?.slug, me.pcpReleased) && <Route path="setup" element={<Suspense fallback={<Spinner />}><SetupPage /></Suspense>} />}
        {(canEditFichas(me, me.area?.slug, me.fichasReleased) || me.fichasNotify) && <Route path="fichas" element={fichasPage} />}
        <Route path="ranking" element={<RankingPage />} />
        {can.viewReports(me) && <Route path="relatorios" element={<ReportsPage />} />}
        <Route path="notificacoes" element={<NotificationsPage />} />
        <Route path="trocar-senha" element={<ChangePasswordPage />} />
        {can.manageUsers(me) && <Route path="admin/usuarios" element={<UsersPage />} />}
        {(can.manageSettings(me) || can.viewAudit(me)) && <Route path="admin/configuracoes" element={<SettingsPage />} />}
        {can.manageCatalog(me) && <Route path="admin/cadastros" element={<CatalogsPage />} />}
        {can.viewAudit(me) && <Route path="admin/auditoria" element={<AuditPage />} />}
        {quality && <Route path="qualidade" element={<Suspense fallback={<Spinner />}><QualityPage /></Suspense>} />}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}

/** Links from e-mails (/pendencias/:id) open the issue overlay on the list page. */
function IssueRedirect() {
  const id = location.pathname.split('/').pop();
  return <Navigate to={`/minhas?p=${id}`} replace />;
}
