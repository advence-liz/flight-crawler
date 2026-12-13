import { lazy, Suspense } from 'react';
import { Navigate, Routes, Route } from 'react-router-dom';
import { Spin } from 'antd';
import Layout from './components/Layout';
import { useAccountPage } from './hooks/useSiteSession';

// 目的地查询是默认落地页，同步加载；其余页面按路由懒加载，避免 echarts/china-map-echarts/xlsx 等重库拖累首屏体积
import DestinationQuery from './pages/DestinationQuery';
const RoutePlanner = lazy(() => import('./pages/RoutePlanner'));
const DataManagement = lazy(() => import('./pages/DataManagement'));
const FlightManagement = lazy(() => import('./pages/FlightManagement'));
const AirportManagement = lazy(() => import('./pages/AirportManagement'));
const FlightMap = lazy(() => import('./pages/FlightMap'));
const UsageGuide = lazy(() => import('./pages/UsageGuide'));
const CacheManagement = lazy(() => import('./pages/CacheManagement'));
const CronManagement = lazy(() => import('./pages/CronManagement'));
const UserManagement = lazy(() => import('./pages/UserManagement'));
const AiSettings = lazy(() => import('./pages/AiSettings'));
const TripLab = lazy(() => import('./pages/TripLab'));
const Account = lazy(() => import('./pages/Account'));
const CliAuthorize = lazy(() => import('./pages/CliAuthorize'));
const Analytics = lazy(() => import('./pages/Analytics'));
const DatabaseBudget = lazy(() => import('./pages/DatabaseBudget'));

// Wait for the shared verified session before checking the server-issued role.
function AdminRoute({ children }: { children: React.ReactNode }) {
  const { accountSession: { session } } = useAccountPage();
  if (session.status === 'checking') return <PageFallback />;
  if (session.status !== 'member') return <Navigate to="/account" replace />;
  return session.account.isAdmin === true ? <>{children}</> : <Navigate to="/destination" replace />;
}

function SignedInRoute({ children }: { children: React.ReactNode }) {
  const { accountSession: { session } } = useAccountPage();
  if (session.status === 'checking') return <PageFallback />;
  return session.status === 'member' ? <>{children}</> : <Navigate to="/account" replace />;
}

const PageFallback = () => (
  <div style={{ display: 'flex', justifyContent: 'center', padding: '80px 0' }}>
    <Spin size="large" />
  </div>
);

function App() {
  return (
    <Suspense fallback={<PageFallback />}>
      <Routes>
        <Route path="/" element={<Layout />}>
          <Route index element={<DestinationQuery />} />
          <Route path="destination" element={<DestinationQuery />} />
          <Route path="route-planner" element={<RoutePlanner />} />
          <Route path="flight-map" element={<FlightMap />} />
          <Route path="guide" element={<UsageGuide />} />
          <Route path="account" element={<Account />} />
          <Route path="cli-authorize" element={<CliAuthorize />} />
          <Route path="trip-lab" element={<SignedInRoute><TripLab /></SignedInRoute>} />
          <Route path="trip-agent" element={<SignedInRoute><></></SignedInRoute>} />
          <Route path="ai-settings" element={<AdminRoute><AiSettings /></AdminRoute>} />
          <Route path="analytics" element={<AdminRoute><Analytics /></AdminRoute>} />
          <Route path="database-budget" element={<AdminRoute><DatabaseBudget /></AdminRoute>} />
          <Route path="user-management" element={<AdminRoute><UserManagement /></AdminRoute>} />
          <Route path="data-management" element={<AdminRoute><DataManagement /></AdminRoute>} />
          <Route path="flight-management" element={<AdminRoute><FlightManagement /></AdminRoute>} />
          <Route path="airport-management" element={<AdminRoute><AirportManagement /></AdminRoute>} />
          <Route path="cache-management" element={<AdminRoute><CacheManagement /></AdminRoute>} />
          <Route path="cron-management" element={<AdminRoute><CronManagement /></AdminRoute>} />
        </Route>
      </Routes>
    </Suspense>
  );
}

export default App;
