import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { CloseOutlined, ExpandOutlined } from '@ant-design/icons';
import { Button, Spin } from 'antd';
import { useLocation, useNavigate } from 'react-router-dom';
import TripMascot from './TripMascot';
import styles from './TripAgentHost.module.css';

const TripAgent = lazy(() => import('./TripAgent'));
const GuestTripAgent = lazy(() => import('./GuestTripAgent'));

type Props = { signedIn: boolean; enabled: boolean; guestEnabled: boolean; guestDailyMessages: number; pageContainer: HTMLDivElement | null };

export default function TripAgentHost({ signedIn, enabled, guestEnabled, guestDailyMessages, pageContainer }: Props) {
  const location = useLocation();
  const navigate = useNavigate();
  const isPage = location.pathname === '/trip-agent';
  const [started, setStarted] = useState(false);
  const [open, setOpen] = useState(false);
  const [guestOpen, setGuestOpen] = useState(false);
  const [floatingContainer, setFloatingContainer] = useState<HTMLDivElement | null>(null);
  const previousPage = useRef('/destination');
  const dialog = useRef<HTMLElement>(null);
  const launcher = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (['/', '/destination', '/route-planner', '/flight-map', '/guide'].includes(location.pathname)) {
      previousPage.current = location.pathname + location.search;
    }
  }, [location.pathname, location.search]);
  useEffect(() => {
    if (!signedIn) { setStarted(false); setOpen(false); }
    else if (isPage) setStarted(true);
  }, [isPage, signedIn]);
  useEffect(() => { if (open && !isPage) dialog.current?.focus(); }, [open, isPage]);

  if (!signedIn) {
    if (!guestEnabled) return null;
    return <>
      {!isPage && <button type="button" className={styles.launcher}
        aria-label="打开游客行程助手" aria-expanded={guestOpen} onClick={() => setGuestOpen(value => !value)}>
        <span className={styles.launcherAvatar}><TripMascot size={36} /></span>
        <span className={styles.launcherLabel}>体验行程助手</span>
        <span className={styles.launcherSparkle} aria-hidden="true">✦</span>
      </button>}
      <section id="floating-guest-trip-agent" role={guestOpen ? 'dialog' : undefined} aria-modal="false" aria-label="游客行程助手"
        className={styles.window} hidden={!guestOpen} onKeyDown={event => { if (event.key === 'Escape') setGuestOpen(false); }}>
        <header className={styles.heading}><strong>
          <span className={styles.headingAvatar}><TripMascot size={26} /></span>
          <span>行程助手 · 游客体验</span>
        </strong><div>
          <Button type="text" icon={<CloseOutlined />} aria-label="收起游客行程助手" title="收起" onClick={() => setGuestOpen(false)} />
        </div></header>
        <div className={styles.body}>{guestOpen && <Suspense fallback={<div className={styles.loading} role="status"><Spin />正在加载行程助手…</div>}>
          <GuestTripAgent enabled={enabled} guestDailyMessages={guestDailyMessages} />
        </Suspense>}</div>
      </section>
    </>;
  }
  const close = () => { setOpen(false); launcher.current?.focus(); };
  const minimize = () => { setStarted(true); setOpen(true); navigate(previousPage.current); };
  const expand = () => { setOpen(false); navigate('/trip-agent'); };
  const container = isPage ? pageContainer : floatingContainer;

  return <>
    {!isPage && (enabled || started) && <button ref={launcher} type="button" className={styles.launcher}
      aria-label="打开浮动行程助手" aria-expanded={open} aria-controls="floating-trip-agent"
      onClick={() => { setStarted(true); setOpen(value => !value); }}>
      <span className={styles.launcherAvatar}><TripMascot size={36} /></span>
      <span className={styles.launcherLabel}>行程助手</span>
      <span className={styles.launcherSparkle} aria-hidden="true">✦</span>
    </button>}
    <section ref={dialog} id="floating-trip-agent" role={open && !isPage ? 'dialog' : undefined} aria-modal="false" aria-label="浮动行程助手"
      className={styles.window} hidden={!open || isPage} tabIndex={-1}
      onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
      <header className={styles.heading}><strong>
        <span className={styles.headingAvatar}><TripMascot size={26} /></span>
        <span>行程助手</span>
        <span className={styles.headingTag}>AI 小助手</span>
      </strong><div>
        <Button type="text" icon={<ExpandOutlined />} aria-label="打开完整行程助手" title="打开完整页面" onClick={expand} />
        <Button type="text" icon={<CloseOutlined />} aria-label="收起浮动行程助手" title="收起，保留对话" onClick={close} />
      </div></header>
      <div className={styles.body} ref={setFloatingContainer} />
    </section>
    {container && (started || isPage) && <Suspense fallback={<div className={styles.loading} role="status"><Spin />正在加载行程助手…</div>}>
      <TripAgent enabled={enabled} presentation={isPage ? 'page' : 'floating'} container={container} onMinimize={minimize} />
    </Suspense>}
  </>;
}
