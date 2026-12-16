import { useEffect, useState } from 'react';
import { Layout as AntLayout, Menu, Drawer, Button, Grid } from 'antd';
import { Link, Outlet, useNavigate, useLocation } from 'react-router-dom';
import { CompassOutlined, AimOutlined, DatabaseOutlined, UnorderedListOutlined, EnvironmentOutlined, GlobalOutlined, HddOutlined, MenuOutlined, FieldTimeOutlined, BookOutlined, TeamOutlined, UserOutlined, SettingOutlined, CalendarOutlined, GithubOutlined } from '@ant-design/icons';
import { getAiTripStatus } from '@/api/ai-trip';
import { useSiteSession } from '@/hooks/useSiteSession';
import TripAgentHost from './TripAgentHost';
import PageviewTracker from './PageviewTracker';
import styles from './Layout.module.css';

const { Header, Content, Footer } = AntLayout;
const { useBreakpoint } = Grid;
const friendLinks = [
  { href: 'https://moyu-calendar.onrender.com/', label: '摸鱼日历', icon: <CalendarOutlined aria-hidden="true" /> },
  { href: 'https://github.com/advence-liz/flight-crawler', label: 'GitHub · 给个 Star', icon: <GithubOutlined aria-hidden="true" /> },
];

function Layout() {
  const navigate = useNavigate();
  const location = useLocation();
  const [drawerVisible, setDrawerVisible] = useState(false);
  const [tripAgentEnabled, setTripAgentEnabled] = useState(false);
  const [guestTripEnabled, setGuestTripEnabled] = useState(false);
  const [guestDailyMessages, setGuestDailyMessages] = useState(0);
  const [assistantContainer, setAssistantContainer] = useState<HTMLDivElement | null>(null);
  const accountSession = useSiteSession();
  const { session, options } = accountSession;
  useEffect(() => {
    try { localStorage.removeItem('admin_token'); } catch { /* Old storage is optional. */ }
    let active = true;
    getAiTripStatus().then(status => {
      if (!active) return;
      setTripAgentEnabled(status.chatEnabled === true);
      setGuestTripEnabled(status.guestEnabled === true);
      setGuestDailyMessages(typeof status.guestDailyMessages === 'number' ? status.guestDailyMessages : 0);
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  const isMobile = !useBreakpoint().md;
  const signedIn = session.status === 'member';
  const isAdmin = session.status === 'member' && session.account.isAdmin === true;
  const checking = session.status === 'checking';
  const label = signedIn ? '已登录' : session.status === 'guest' ? '登录' : '账号';
  const accountEntry = (session.status !== 'guest' || (options && Object.values(options).some(Boolean))) && (
    <Link to="/account" className={styles.account} aria-current={location.pathname === '/account' ? 'page' : undefined}
      aria-label={signedIn ? '已登录，打开我的账号' : checking ? '正在确认登录状态，打开账号页' : `${label}，打开账号页`}>
      <UserOutlined aria-hidden="true" />
      {signedIn && <span className={styles.dot} aria-hidden="true" />}
      <span>{isAdmin ? '管理员' : label}</span>
    </Link>
  );

  const allMenuItems = [
    { key: '/destination', icon: <CompassOutlined />, label: '目的地查询' },
    { key: '/flight-map', icon: <GlobalOutlined />, label: '航线地图' },
    { key: '/route-planner', icon: <AimOutlined />, label: '行程规划' },
    ...(signedIn && tripAgentEnabled ? [{ key: '/trip-agent', icon: <AimOutlined />, label: '行程助手' }] : []),
    { key: '/guide', icon: <BookOutlined />, label: '使用指南' },
    { key: '/trip-lab', icon: <AimOutlined />, label: '行程对照实验', signedInOnly: true },
    { key: '/ai-settings', icon: <SettingOutlined />, label: 'AI 设置', adminOnly: true },
    { key: '/analytics', icon: <UnorderedListOutlined />, label: '访问统计', adminOnly: true },
    { key: '/database-budget', icon: <DatabaseOutlined />, label: '数据库预算', adminOnly: true },
    { key: '/user-management', icon: <TeamOutlined />, label: '用户管理', adminOnly: true },
    { key: '/flight-management', icon: <UnorderedListOutlined />, label: '航班管理', adminOnly: true },
    { key: '/airport-management', icon: <EnvironmentOutlined />, label: '机场管理', adminOnly: true },
    { key: '/data-management', icon: <DatabaseOutlined />, label: '数据管理', adminOnly: true },
    { key: '/cache-management', icon: <HddOutlined />, label: '缓存管理', adminOnly: true },
    { key: '/cron-management', icon: <FieldTimeOutlined />, label: '定时任务', adminOnly: true },
  ];
  const menuItems = allMenuItems.filter(item => (!item.adminOnly || isAdmin) && (!item.signedInOnly || signedIn));
  const currentPath = location.pathname === '/' ? '/destination' : location.pathname;
  const headerFriendLinks = (
    <nav aria-label="友情链接" className={styles.headerFriendLinks}>
      {friendLinks.map(({ href, label, icon }) => (
        <a key={href} href={href} target="_blank" rel="noopener noreferrer"
          title={label} aria-label={`${label}（新窗口打开）`}>
          {icon}<span className={styles.headerLinkLabel}>{label}</span>
        </a>
      ))}
    </nav>
  );

  return (
    <AntLayout style={{ minHeight: '100vh', ...(currentPath === '/trip-agent' ? { height: '100dvh' } : {}) }}>
      <PageviewTracker />
      <Header style={{ display: 'flex', alignItems: 'center', padding: isMobile ? '0 16px' : '0 50px' }}>
        <Link to="/guide" aria-label="随心飞分析工具：使用指南" style={{
          display: 'flex', alignItems: 'center', gap: isMobile ? 16 : 8, color: 'white',
          fontSize: isMobile ? '16px' : '20px', marginRight: isMobile ? 'auto' : '50px',
          whiteSpace: 'nowrap', lineHeight: 1.4,
        }}>
          <img src="/logo.svg" alt="" style={{ width: isMobile ? 28 : 36, height: isMobile ? 28 : 36 }} />
          <span className={styles.fullBrand}>随心飞分析工具</span>
          <span className={styles.shortBrand}>随心飞</span>
        </Link>
        {isMobile ? (
          <>
            {headerFriendLinks}
            {accountEntry}
            <Button type="text" icon={<MenuOutlined />} aria-label="打开导航菜单"
              onClick={() => setDrawerVisible(true)} style={{ color: 'white' }} />
            <Drawer title="导航菜单" placement="right" onClose={() => setDrawerVisible(false)} open={drawerVisible}>
              <Menu mode="inline" selectedKeys={[currentPath]} items={menuItems}
                onClick={({ key }) => { navigate(key); setDrawerVisible(false); }} />
            </Drawer>
          </>
        ) : (
          <>
            <Menu theme="dark" mode="horizontal" selectedKeys={[currentPath]} items={menuItems}
              onClick={({ key }) => navigate(key)} style={{ flex: 1, minWidth: 0 }} />
            {headerFriendLinks}
            {accountEntry}
          </>
        )}
      </Header>
      <Content className={currentPath === '/trip-agent' ? styles.workbenchContent : undefined}
        style={{ padding: isMobile ? '16px' : '24px', background: '#f0f2f5' }}>
        <Outlet context={{ accountSession, tripAgentEnabled }} />
        <div ref={setAssistantContainer} className={styles.assistantPage} hidden={currentPath !== '/trip-agent' || !signedIn} />
      </Content>
      <Footer className={styles.friendLinks}>
        <span>友情链接</span>
        {friendLinks.map(({ href, label }) => (
          <a key={href} href={href} target="_blank" rel="noopener noreferrer">{label}</a>
        ))}
      </Footer>
      <TripAgentHost signedIn={signedIn} enabled={tripAgentEnabled} guestEnabled={guestTripEnabled}
        guestDailyMessages={guestDailyMessages} pageContainer={assistantContainer} />
    </AntLayout>
  );
}

export default Layout;
