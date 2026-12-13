import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AimOutlined, ArrowRightOutlined, FolderOpenOutlined, HistoryOutlined, PlusOutlined } from '@ant-design/icons';
import { Sender } from '@ant-design/x';
import { Alert, Button, Drawer, Grid, Modal, Spin } from 'antd';
import { useChat } from '@ai-sdk/react';
import {
  getTripConversation, getTripConversationSessions, getTripPlans, resetTripConversation, resumeTripConversation,
  saveTripPlan, SiteRequestError, updateTripPlan, updateTripSession,
  type TripConversationPage, type TripConversationSession, type TripPlan, type TripSessionFilters,
} from '@/api/site-auth';
import { restoreTripMessages, tripChatTransport, tripMessageText, type TripChatUiMessage } from '@/api/trip-chat-transport';
import type { AiTripResults, TripSearchCriteria } from '@/api/ai-trip';
import { formatFlightTime } from '@/utils/datetime';
import TripMarkdown from './TripMarkdown';
import TripToolActivity from './TripToolActivity';
import styles from './TripAgent.module.css';

const starters = ['上海出发，找个不用请假的周末，直飞往返。', '北京出发，666 卡，周五下班走、周日回，有哪些选择？'];
const hours = (m: number) => `${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分` : ''}`;
const timestamp = (value: string) => new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const problem = (error: unknown, fallback: string) => error instanceof SiteRequestError
  ? error.status === 401 ? '登录已失效，请重新登录。' : error.message : fallback;
type Option = AiTripResults['destinations'][number];

function FlightDetails({ option }: { option: Option }) {
  return <div className={styles.segments}>
    <p>{option.reason} · 往返耗时 {hours(option.travelMinutes)}</p>
    {([['去程', option.bestOutbound], ['返程', option.bestReturn]] as const).map(([label, route]) =>
      <div className={styles.routeLeg} key={label}><strong>{label}</strong>
        {route.segments.map(flight => <div className={styles.flight} key={`${flight.flightNo}-${flight.departureTime}`}>
          <div><b>{flight.origin}</b><ArrowRightOutlined /><b>{flight.destination}</b></div>
          <span>{formatFlightTime(flight.departureTime)} → {formatFlightTime(flight.arrivalTime)}</span>
          <small>{flight.flightNo}{flight.cardType && ` · ${flight.cardType.split(',').join(' / ')}`}</small>
        </div>)}
      </div>)}
  </div>;
}

function FlightOptions({ results }: { results: AiTripResults }) {
  return <div className={styles.options}>{results.destinations.map(item => <details key={item.city} className={styles.option}>
    <summary><strong>{item.city}</strong><span>{item.departDate.slice(5)} 去 / {item.returnDate.slice(5)} 回</span>
      <small>请假 {item.leaveDays} 天 · 停留 {hours(item.stayMinutes)}</small></summary>
    <FlightDetails option={item} />
  </details>)}</div>;
}

function SearchCriteria({ value }: { value: TripSearchCriteria }) {
  const day = (i: number) => `周${'日一二三四五六'[i]}`;
  const items = [
    value.origin && `${value.origin}出发`, value.destination ? `前往${value.destination}` : '目的地不限',
    value.startDate && value.endDate && `${value.startDate} 至 ${value.endDate}`,
    value.card ? `${value.card} 卡` : '权益卡不限', value.maxTransfers ? '单程最多中转一次' : '仅直飞',
    value.departureWeekday != null && `去程${day(value.departureWeekday)}`, value.arrivalWeekday != null && `回程${day(value.arrivalWeekday)}落地`,
    value.departAfter && `去程 ${value.departAfter} 后起飞`, value.returnDepartAfter && `返程 ${value.returnDepartAfter} 后起飞`,
    value.arriveBefore && `返程 ${value.arriveBefore} 前落地`, value.maxLeaveDays != null && `最多请假 ${value.maxLeaveDays} 天`,
    value.minStayHours != null && `至少停留 ${value.minStayHours} 小时`, value.maxStayHours != null && `最多停留 ${value.maxStayHours} 小时`,
    !!value.excludeDestinations?.length && `排除 ${value.excludeDestinations.join('、')}`,
  ];
  return <details className={styles.criteria}><summary>本次查询条件</summary><p>{items.filter(Boolean).join(' · ')}</p></details>;
}

type TripAgentProps = { enabled: boolean; presentation: 'page' | 'floating'; container: HTMLDivElement; onMinimize: () => void };

export default function TripAgent({ enabled: tripAgentEnabled, presentation, container, onMinimize }: TripAgentProps) {
  const screens = Grid.useBreakpoint();
  const floating = presentation === 'floating';
  const compact = floating || !screens.xl;
  const mobile = floating || !screens.md;
  const [session, setSession] = useState<TripConversationSession | null>(null);
  const [sessions, setSessions] = useState<TripConversationSession[]>([]);
  const [query, setQuery] = useState('');
  const [sessionState, setSessionState] = useState('active');
  const [groupFilter, setGroupFilter] = useState('');
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState('');
  const [sidebarRevision, setSidebarRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [hasMore, setHasMore] = useState(false);
  const [before, setBefore] = useState<number | null>(null);
  const [earlierLoading, setEarlierLoading] = useState(false);
  const [draft, setDraft] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newGroup, setNewGroup] = useState('');
  const [mobileSessions, setMobileSessions] = useState(false);
  const [mobilePlan, setMobilePlan] = useState(false);
  const [planTab, setPlanTab] = useState<'candidates' | 'saved'>('candidates');
  const [selectedCity, setSelectedCity] = useState('');
  const [comparedCities, setComparedCities] = useState<string[]>([]);
  const [plans, setPlans] = useState<TripPlan[]>([]);
  const [plansNext, setPlansNext] = useState<number | null>(null);
  const [plansError, setPlansError] = useState('');
  const [planId, setPlanId] = useState<string>();
  const [planTitle, setPlanTitle] = useState('');
  const [planNotes, setPlanNotes] = useState('');
  const mounted = useRef(true);
  const selectedId = useRef<string | null>(null);
  const sending = useRef(false);
  const failed = useRef(false);
  const cancelled = useRef(false);
  const retry = useRef<{ id: string; text: string; sessionId: string | null }>();
  const listGeneration = useRef(0);
  const history = useRef<HTMLDivElement>(null);
  const last = useRef<HTMLDivElement>(null);
  const drafts = useRef(new Map<string, string>());
  const scrollRestore = useRef<{ height: number; top: number }>();
  const controller = useRef(new AbortController());
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const finished = useRef<(id: string) => void>(() => {});
  const exclusive = useCallback(<T,>(run: () => Promise<T>): Promise<T> => {
    const result = queue.current.then(() => { controller.current.signal.throwIfAborted(); return run(); });
    queue.current = result.catch(() => {});
    return result;
  }, []);
  const { messages, sendMessage, setMessages, status, error, clearError, stop } = useChat<TripChatUiMessage>({
    transport: tripChatTransport,
    onError: () => { failed.current = true; },
    onFinish: ({ message, isError, isAbort }) => {
      if (mounted.current && !isError && !isAbort && message.metadata?.sessionId) finished.current(message.metadata.sessionId);
    },
  });
  const pending = status === 'submitted' || status === 'streaming';
  const progress = messages[messages.length - 1]?.parts.slice().reverse().flatMap(part => part.type === 'data-trip-progress' ? [part.data.stage] : [])[0];
  const pendingText = progress === 'searching' ? '正在查询航班快照…' : progress === 'answering' ? '正在整理回答…' : progress === 'recovering' ? '连接中断，正在恢复本次结果…' : '正在处理需求…';
  const busy = pending || loading || working || earlierLoading;
  const archived = session?.archived === true;
  const selectedPlan = plans.find(plan => plan.id === planId);
  const planDirty = !!selectedPlan && (planTitle !== selectedPlan.title || planNotes !== selectedPlan.notes);
  const filters = useMemo<TripSessionFilters>(() => ({ q: query.trim(), group: groupFilter.trim(),
    ...(sessionState === 'all' ? {} : { archived: sessionState === 'archived' }) }), [query, groupFilter, sessionState]);

  const loadSessions = useCallback(async (offset = 0) => {
    const generation = ++listGeneration.current;
    setSessionsLoading(true);
    setSessionsError('');
    try {
      const page = await exclusive(() => generation === listGeneration.current
        ? getTripConversationSessions(offset, controller.current.signal, filters) : Promise.resolve(null));
      if (!page || !mounted.current || listGeneration.current !== generation) return;
      setSessions(current => offset ? [...current, ...page.sessions.filter(item => !current.some(existing => existing.id === item.id))] : page.sessions);
      setNextOffset(page.nextOffset);
    } catch (error) {
      if (mounted.current && listGeneration.current === generation && !controller.current.signal.aborted) setSessionsError(problem(error, '没能加载会话列表，请重试。'));
    } finally { if (mounted.current && listGeneration.current === generation) setSessionsLoading(false); }
  }, [exclusive, filters]);

  const applyPage = useCallback((page: TripConversationPage) => {
    const attempt = retry.current;
    if (attempt && page.turns.some(({ message }) => message.id === attempt.id && message.text === attempt.text)) {
      const key = attempt.sessionId ?? 'new';
      const pendingDraft = drafts.current.get(key);
      if (pendingDraft === attempt.text) drafts.current.delete(key);
      else if (page.sessionId && key !== page.sessionId && pendingDraft !== undefined) {
        drafts.current.set(page.sessionId, pendingDraft);
        drafts.current.delete(key);
      }
    }
    selectedId.current = page.sessionId;
    setSession(page.session);
    setNewGroup(page.session?.group ?? '');
    setMessages(restoreTripMessages(page.turns));
    setHasMore(page.hasMore);
    setBefore(page.before);
    setDraft(drafts.current.get(page.sessionId ?? 'new') ?? '');
    setSelectedCity(''); setComparedCities([]); setPlans([]); setPlansNext(null); setPlanId(undefined); setPlanTab('candidates');
    setPlanTitle(''); setPlanNotes(''); setPlansError(''); setNotice('');
    scrollRestore.current = undefined;
    retry.current = undefined;
    clearError();
  }, [clearError, setMessages]);

  const loadPlans = useCallback(async (id: string, offset = 0) => {
    const page = await exclusive(() => getTripPlans(id, offset, controller.current.signal));
    if (!mounted.current || selectedId.current !== id) return;
    setPlans(current => offset ? [...current, ...page.plans.filter(plan => !current.some(old => old.id === plan.id))] : page.plans);
    setPlansNext(page.nextOffset);
    setPlansError('');
  }, [exclusive]);

  const restoreCurrent = useCallback(async (id?: string, activate = false) => {
    setLoading(true); setHistoryError('');
    try {
      let page = await exclusive(() => getTripConversation(controller.current.signal, id ? { sessionId: id } : {}));
      if (activate && id && !page.session?.archived) page = await exclusive(() => resumeTripConversation(id, controller.current.signal));
      if (!mounted.current) return;
      applyPage(page);
      if (page.sessionId) await loadPlans(page.sessionId).catch(error => { if (mounted.current) setPlansError(problem(error, '没能加载行程草稿，请重试。')); });
    } catch (error) {
      if (mounted.current && !controller.current.signal.aborted) setHistoryError(problem(error, '没能恢复对话，请重试。'));
    } finally { if (mounted.current) setLoading(false); }
  }, [applyPage, exclusive, loadPlans]);

  useEffect(() => {
    mounted.current = true;
    controller.current = new AbortController();
    void restoreCurrent();
    return () => { mounted.current = false; controller.current.abort(); void stop(); };
  }, [restoreCurrent, stop]);
  useEffect(() => {
    if (loading || pending || working || sending.current) return;
    const timer = window.setTimeout(() => { if (!sending.current) void loadSessions(); }, 200);
    return () => { window.clearTimeout(timer); listGeneration.current += 1; };
  }, [loadSessions, loading, pending, working, sidebarRevision]);
  useEffect(() => {
    const preventLoss = (event: BeforeUnloadEvent) => {
      if (draft || planDirty || [...drafts.current].some(([id, text]) => id !== (selectedId.current ?? 'new') && !!text)) { event.preventDefault(); event.returnValue = ''; }
    };
    window.addEventListener('beforeunload', preventLoss);
    return () => window.removeEventListener('beforeunload', preventLoss);
  }, [draft, planDirty]);
  useLayoutEffect(() => {
    const element = history.current;
    if (element && scrollRestore.current) {
      element.scrollTop = scrollRestore.current.top + element.scrollHeight - scrollRestore.current.height;
      scrollRestore.current = undefined;
    } else if (messages.length) last.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, pending, error, presentation]);

  finished.current = id => {
    retry.current = undefined;
    const previousId = selectedId.current;
    selectedId.current = id;
    drafts.current.delete(previousId ?? 'new');
    setWorking(true);
    void exclusive(() => getTripConversation(controller.current.signal, { sessionId: id })).then(page => {
      if (mounted.current && selectedId.current === id) { setSession(page.session); setNewGroup(page.session?.group ?? ''); }
    }).catch(error => { if (mounted.current) setActionError(problem(error, '回答已生成，但没能更新会话信息，请刷新恢复。')); })
      .finally(() => { if (mounted.current) { setWorking(false); setSidebarRevision(value => value + 1); } });
  };

  function canLeavePlan() { return !planDirty || window.confirm('行程修改尚未保存，确定放弃这些修改？'); }
  function rememberDraft() { drafts.current.set(selectedId.current ?? 'new', draft); }

  async function openSession(item: TripConversationSession) {
    if (busy || sending.current || item.id === selectedId.current || !canLeavePlan()) return;
    rememberDraft(); setWorking(true); setActionError(''); setHistoryError(''); setMobileSessions(false);
    try {
      const page = await exclusive(() => item.archived || item.expired ? getTripConversation(controller.current.signal, { sessionId: item.id })
        : resumeTripConversation(item.id, controller.current.signal));
      if (!mounted.current) return;
      applyPage(page);
      await loadPlans(item.id).catch(error => { if (mounted.current) setPlansError(problem(error, '没能加载行程草稿，请重试。')); });
    } catch (error) { if (mounted.current) setActionError(problem(error, '没能切换会话，当前内容已保留。')); }
    finally { if (mounted.current) setWorking(false); }
  }

  async function newConversation() {
    if (busy || sending.current || !canLeavePlan()) return;
    rememberDraft(); setWorking(true); setActionError('');
    try {
      await exclusive(resetTripConversation);
      if (!mounted.current) return;
      applyPage({ sessionId: null, session: null, turns: [], hasMore: false, before: null });
      setMobileSessions(false); setSidebarRevision(value => value + 1);
    } catch (error) { if (mounted.current) setActionError(problem(error, '没能开始新对话，请重试。')); }
    finally { if (mounted.current) setWorking(false); }
  }

  async function loadEarlier() {
    const id = selectedId.current;
    if (busy || before === null || !id) return;
    setEarlierLoading(true); setActionError('');
    try {
      const page = await exclusive(() => getTripConversation(controller.current.signal, { sessionId: id, before }));
      if (!mounted.current || selectedId.current !== id) return;
      const element = history.current;
      if (element && page.turns.length) scrollRestore.current = { height: element.scrollHeight, top: element.scrollTop };
      setMessages(current => [...restoreTripMessages(page.turns), ...current]);
      setHasMore(page.hasMore); setBefore(page.before);
    } catch (error) { if (mounted.current) setActionError(problem(error, '没能加载更早消息，请重试。')); }
    finally { if (mounted.current) setEarlierLoading(false); }
  }

  async function send(input: string) {
    const content = input.trim();
    if (!content || content.length > 500 || busy || historyError || archived || !tripAgentEnabled || sending.current) return;
    sending.current = true; failed.current = false; cancelled.current = false; setDraft(''); setActionError(''); setNotice('');
    const attempt = retry.current?.text === content && retry.current.sessionId === selectedId.current
      ? retry.current : { id: crypto.randomUUID(), text: content, sessionId: selectedId.current };
    retry.current = attempt;
    try {
      await sendMessage({ id: attempt.id, role: 'user', parts: [{ type: 'text', text: content }], metadata: { sessionId: attempt.sessionId } });
      if (mounted.current && (failed.current || cancelled.current)) {
        setMessages(messages); setDraft(current => current || content);
        if (cancelled.current) setNotice('已停止等待。请求可能仍在服务端处理，稍后可重新加载对话查看结果。');
      }
    } finally { sending.current = false; }
  }

  function refreshConversation() {
    if (busy || sending.current || !canLeavePlan()) return;
    rememberDraft();
    void restoreCurrent(selectedId.current ?? undefined, true);
  }

  async function editSession(patch: Partial<Pick<TripConversationSession, 'title' | 'group' | 'archived'>>) {
    if (!session || busy || sending.current || (patch.archived !== undefined && !canLeavePlan())) return;
    if (patch.archived !== undefined) rememberDraft();
    setWorking(true); setActionError('');
    const id = session.id;
    try {
      const updated = await exclusive(() => updateTripSession(id, patch));
      if (!mounted.current) return;
      setSession(updated); setNewGroup(updated.group); setRenaming(false);
      if (patch.archived === false) {
        const page = await exclusive(() => resumeTripConversation(id, controller.current.signal));
        if (mounted.current) applyPage(page);
        await loadPlans(id);
      }
      if (patch.archived !== undefined) setSessionState(patch.archived ? 'archived' : 'active');
      setSidebarRevision(value => value + 1);
      setNotice(patch.archived === true ? '会话已归档，完整历史和行程草稿仍会保留。' : patch.archived === false ? '会话已恢复，可以继续规划。' : '会话信息已保存。');
    } catch (error) { if (mounted.current) setActionError(problem(error, '没能保存会话信息，请重试。')); }
    finally { if (mounted.current) setWorking(false); }
  }

  const evidence = useMemo(() => [...messages].reverse().flatMap(message => message.parts.flatMap(part =>
    part.type === 'data-flight-search' && part.data.results ? [{ ...part.data, messageId: message.id.replace(/^reply-/, '') }] : []))[0], [messages]);
  const options = evidence?.results?.destinations ?? [];
  const selectedOption = options.find(option => option.city === selectedCity) ?? options[0];
  const compared = options.filter(option => comparedCities.includes(option.city));
  const unchecked = [...messages].reverse().flatMap(message => message.parts.flatMap(part =>
    part.type === 'data-flight-search' && part.data.unverifiedConstraints !== undefined ? [part.data.unverifiedConstraints] : []))[0] ?? [];

  useEffect(() => { setSelectedCity(''); setComparedCities([]); }, [evidence?.messageId]);

  function choosePlan(plan: TripPlan) {
    if (!canLeavePlan()) return;
    setPlanId(plan.id); setPlanTitle(plan.title); setPlanNotes(plan.notes); setNotice('');
  }

  async function saveCandidate() {
    if (!session || !evidence || !selectedOption || busy || archived || !canLeavePlan()) return;
    const id = session.id;
    setWorking(true); setActionError(''); setPlansError('');
    try {
      const plan = await exclusive(() => saveTripPlan(id, { messageId: evidence.messageId, city: selectedOption.city }));
      if (!mounted.current || selectedId.current !== id) return;
      setPlans(current => [plan, ...current.filter(item => item.id !== plan.id)]);
      setPlanId(plan.id); setPlanTitle(plan.title); setPlanNotes(plan.notes); setPlanTab('saved');
      setNotice('行程草稿已保存，刷新或下次打开仍可继续编辑。');
    } catch (error) { if (mounted.current) setPlansError(problem(error, '没能保存行程草稿，请重试。')); }
    finally { if (mounted.current) setWorking(false); }
  }

  async function saveChanges() {
    if (!session || !selectedPlan || !planDirty || !planTitle.trim() || busy || archived) return;
    setWorking(true); setActionError(''); setPlansError('');
    try {
      const updated = await exclusive(() => updateTripPlan(session.id, selectedPlan.id, { revision: selectedPlan.revision, title: planTitle.trim(), notes: planNotes }));
      if (!mounted.current) return;
      setPlans(current => current.map(plan => plan.id === updated.id ? updated : plan));
      setPlanTitle(updated.title); setPlanNotes(updated.notes); setNotice('行程修改已保存。');
    } catch (error) { if (mounted.current) setPlansError(problem(error, '没能保存行程修改，请重试。')); }
    finally { if (mounted.current) setWorking(false); }
  }

  async function reloadPlans(offset = 0) {
    if (!session || busy || (!offset && !canLeavePlan())) return;
    setWorking(true);
    try { await loadPlans(session.id, offset); if (!offset) setPlanId(undefined); }
    catch (error) { if (mounted.current) setPlansError(problem(error, '没能加载行程草稿，请重试。')); }
    finally { if (mounted.current) setWorking(false); }
  }

  const sessionActions = session && <div className={styles.sessionActions}><Button size="small" disabled={busy} onClick={() => { setNewTitle(session.title); setRenaming(true); }}>重命名</Button><Button size="small" disabled={busy} onClick={() => void editSession({ archived: !archived })}>{archived ? '恢复会话' : '归档会话'}</Button></div>;
  const groupEditor = session && <div className={styles.groupEditor}><label htmlFor="trip-session-group">分组</label><input id="trip-session-group" aria-label="会话分组" placeholder="未分组" maxLength={40} value={newGroup} disabled={busy} onChange={event => setNewGroup(event.target.value)} /><Button size="small" disabled={busy || newGroup.trim() === session.group} onClick={() => void editSession({ group: newGroup.trim() })}>保存分组</Button></div>;
  const groups = [...new Set(sessions.map(item => item.group || '未分组'))];
  const sidebar = <div className={styles.sidebar} data-testid="session-sidebar">
    <div className={styles.sidebarHeading}><h2>我的会话</h2><Button type="primary" icon={<PlusOutlined />} onClick={() => void newConversation()} disabled={busy}>新对话</Button></div>
    {floating && <section className={styles.drawerManagement} aria-label="当前会话管理"><strong>{session?.title ?? '新对话'}</strong>{sessionActions}<Button size="small" disabled={busy} onClick={refreshConversation}>重新加载对话</Button>{groupEditor}</section>}
    <label className={styles.search}><HistoryOutlined /><input aria-label="搜索会话" placeholder="搜索会话或分组" maxLength={80} value={query} disabled={pending || working} onChange={event => setQuery(event.target.value)} /></label>
    <div className={styles.filters}><select aria-label="会话状态" value={sessionState} disabled={pending || working} onChange={event => setSessionState(event.target.value)}>
      <option value="active">进行中</option><option value="archived">已归档</option><option value="all">全部会话</option>
    </select><input aria-label="筛选分组" placeholder="筛选分组" value={groupFilter} maxLength={40} disabled={pending || working} onChange={event => setGroupFilter(event.target.value)} /></div>
    <div className={styles.sessionList} aria-label="会话列表">
      {groups.map(group => <section key={group}><h3>{group}</h3>{sessions.filter(item => (item.group || '未分组') === group).map(item =>
        <button key={item.id} type="button" className={item.id === session?.id ? styles.activeSession : undefined} aria-label={`打开会话：${item.title}`} aria-current={item.id === session?.id ? 'page' : undefined}
          disabled={busy || sessionsLoading} onClick={() => void openSession(item)}><span>{item.title}</span><small>{timestamp(item.updatedAt)}{item.archived ? ' · 已归档' : ''}</small></button>)}</section>)}
      {sessionsLoading && <p role="status">正在加载会话…</p>}
      {!sessionsLoading && !sessionsError && !sessions.length && <p className={styles.muted}>{query || groupFilter ? '没有匹配的会话，试试其他关键词。' : sessionState === 'archived' ? '还没有归档会话。' : '开始一次规划，完成的对话会保存在这里。'}</p>}
      {sessionsError && <Alert type="error" message={sessionsError} action={<Button size="small" disabled={busy || sessionsLoading} onClick={() => void loadSessions()}>重试</Button>} />}
      {nextOffset !== null && <Button block disabled={busy || sessionsLoading} onClick={() => void loadSessions(nextOffset)}>更多历史会话</Button>}
    </div><p className={styles.sidebarFoot}>会话与行程按账号保存<br />新对话不会删除旧记录</p>
  </div>;

  const planPanel = <aside className={styles.planPanel} data-testid="plan-pane" aria-label="行程面板">
    <header><h2>行程面板</h2><span className={styles.savedCount}>{plans.length ? `${plans.length} 份草稿` : '随对话逐步成形'}</span></header>
    <div className={styles.planTabs}><button type="button" aria-pressed={planTab === 'candidates'} onClick={() => setPlanTab('candidates')}>航班候选</button><button type="button" aria-pressed={planTab === 'saved'} onClick={() => setPlanTab('saved')}>已存行程</button></div>
    <div className={styles.planBody}>
      {planTab === 'candidates' ? <>
        {!evidence && <div className={styles.panelEmpty}><AimOutlined /><h3>先聊聊你想怎么飞</h3><p>查询结果会在这里展开。对比候选后，把选中的航班保存为行程草稿。</p></div>}
        {evidence && <>
          <p className={styles.muted}>最近一次实际查询 · {options.length} 个候选</p>
          {!!unchecked.length && <Alert type="warning" showIcon message={`尚未核验：${unchecked.join('、')}`} description="这些要求未参与航班筛选。" />}
          {evidence.criteria && <SearchCriteria value={evidence.criteria} />}
          {!options.length && <p>这次没有可展示的航班候选，请在对话中调整条件。</p>}
          <div className={styles.candidateList}>{options.map(option => <div className={styles.candidate} key={option.city}>
            <button type="button" aria-label={`选择方案：${option.city}`} aria-pressed={selectedOption?.city === option.city} onClick={() => setSelectedCity(option.city)}>
              <b>{option.city}</b><span>{option.departDate.slice(5)} — {option.returnDate.slice(5)}</span><small>请假 {option.leaveDays} 天 · 停留 {hours(option.stayMinutes)}</small>
            </button><label><input type="checkbox" aria-label={`对比方案：${option.city}`} checked={comparedCities.includes(option.city)} disabled={!comparedCities.includes(option.city) && comparedCities.length >= 3}
              onChange={event => setComparedCities(current => event.target.checked ? [...current, option.city] : current.filter(city => city !== option.city))} />对比</label>
          </div>)}</div>
          {!!compared.length && <section className={styles.comparison} aria-label="方案对比"><h3>方案对比 <small>最多 3 个</small></h3>{compared.map(option => <div key={option.city}><b>{option.city}</b><span>{option.departDate.slice(5)} 去 / {option.returnDate.slice(5)} 回</span><span>请假 {option.leaveDays} 天</span><span>往返 {hours(option.travelMinutes)}</span><span>停留 {hours(option.stayMinutes)}</span></div>)}</section>}
          {selectedOption && <section className={styles.selectedOption}><h3>{evidence.criteria?.origin} <ArrowRightOutlined /> {selectedOption.city}</h3><FlightDetails option={selectedOption} />
            <Button type="primary" block disabled={busy || archived || !session} onClick={() => void saveCandidate()}>保存行程草稿</Button></section>}
          {evidence.results?.crawledAt && <p className={styles.muted}>最近采集：{new Date(evidence.results.crawledAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}（北京时间）</p>}
        </>}
      </> : <>
        <div className={styles.savedHeading}><h3>已存行程</h3><Button size="small" disabled={busy || !session} onClick={() => void reloadPlans()}>重新加载方案</Button></div>
        {!plans.length && !plansError && <p className={styles.muted}>还没有行程草稿。在航班候选中选择一个方案并保存。</p>}
        <div className={styles.savedPlans}>{plans.map(plan => <button type="button" key={plan.id} aria-label={`打开行程：${plan.title}`} aria-pressed={plan.id === planId} disabled={busy} onClick={() => choosePlan(plan)}><b>{plan.title}</b><small>{plan.option.departDate} — {plan.option.returnDate}</small></button>)}</div>
        {plansNext !== null && <Button block disabled={busy} onClick={() => void reloadPlans(plansNext)}>更多行程草稿</Button>}
        {selectedPlan && <section className={styles.planEditor} aria-label="行程草稿编辑">
          <label>行程名称<input aria-label="行程名称" maxLength={80} value={planTitle} disabled={busy || archived} onChange={event => setPlanTitle(event.target.value)} /></label>
          <div className={styles.draftRoute}><b>{selectedPlan.criteria.origin}</b><ArrowRightOutlined /><b>{selectedPlan.city}</b><small>{selectedPlan.option.departDate} 去 / {selectedPlan.option.returnDate} 回</small></div>
          <FlightDetails option={selectedPlan.option} />
          {!!selectedPlan.unverifiedConstraints.length && <Alert type="warning" message={`保存时尚未核验：${selectedPlan.unverifiedConstraints.join('、')}`} />}
          <label>行程备注<textarea aria-label="行程备注" rows={5} maxLength={2000} value={planNotes} disabled={busy || archived} onChange={event => setPlanNotes(event.target.value)} placeholder="记录当天安排、待确认事项和出行准备；备注不代表已核验信息。" /></label>
          <div className={styles.editorActions}><small>{planDirty ? '有未保存修改' : `版本 ${selectedPlan.revision} · ${timestamp(selectedPlan.updatedAt)}`}</small><Button type="primary" disabled={busy || archived || !planDirty || !planTitle.trim()} onClick={() => void saveChanges()}>保存修改</Button></div>
          <p className={styles.muted}>航班来自保存时的快照，不会因后续对话自动改写；调整航班后可另存新草稿。</p>
          {selectedPlan.crawledAt && <p className={styles.muted}>快照采集：{new Date(selectedPlan.crawledAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}（北京时间）</p>}
        </section>}
      </>}
      {plansError && <Alert type="error" message={plansError} action={<Button size="small" disabled={busy} onClick={() => void reloadPlans()}>重试</Button>} />}
      <p className={styles.caveat}>采集结果不代表实时余票，兑换前请到航司核验。天气、酒店和景点信息未经查询不会被标为已确认。</p>
    </div>
  </aside>;

  const workbench = <div className={`${styles.workbench} ${floating ? styles.floatingWorkbench : ''}`} data-testid="trip-workbench">
    {!compact && <div className={styles.desktopSidebar}>{sidebar}</div>}
    <main className={styles.conversation} data-testid="conversation-pane">
      <header className={styles.conversationHeading}>
        <div className={styles.mobileControls}><Button icon={<HistoryOutlined />} aria-label="会话列表" onClick={() => setMobileSessions(true)}>会话</Button><Button icon={<FolderOpenOutlined />} aria-label="行程面板" onClick={() => setMobilePlan(true)}>行程</Button></div>
        {floating ? <span className={styles.floatingContext} title={session?.title}>{session?.title ?? '新的出发计划'}{archived && ' · 只读'}</span> : <>
          <div className={styles.headingText}><span className={styles.agentLabel}><AimOutlined />行程助手</span><h1>{session?.title ?? '新的出发计划'}</h1><p>{archived ? '已归档 · 历史会话只读' : '查航班、比较选择，把想法变成可以继续完善的行程'}</p></div>
          {sessionActions}
          <Button className={styles.refreshConversation} size="small" disabled={busy} onClick={refreshConversation}>重新加载对话</Button>
          <Button size="small" aria-label="收起为浮动窗" onClick={onMinimize}>浮动窗</Button>
        </>}
      </header>
      {!floating && groupEditor}
      <div ref={history} className={styles.history} role="log" aria-label="行程助手对话" aria-live="polite">
        {!loading && !historyError && !messages.length && <div className={styles.welcome}><div className={styles.departureMark}><AimOutlined /></div><h2>下一次，飞去哪里？</h2><p>告诉我从哪儿出发、什么时候有空。<br />我会直接查随心飞航班，你可以接着调整条件。</p><div className={styles.starters}>{starters.map(prompt => <button key={prompt} type="button" disabled={busy || !tripAgentEnabled} onClick={() => void send(prompt)}>{prompt}<ArrowRightOutlined /></button>)}</div></div>}
        {hasMore && <Button block size="small" disabled={busy} loading={earlierLoading} onClick={() => void loadEarlier()}>加载更早消息</Button>}
        {messages.map(message => <article key={message.id} className={`${styles.turn} ${message.role === 'user' ? styles.userTurn : ''}`}>
          <div className={styles.messageRole}>{message.role === 'user' ? '你' : <><AimOutlined />行程助手</>}</div>
          {message.role === 'user' ? <div className={styles.messageText}>{tripMessageText(message)}</div> : <>
            <span className={styles.answerState} data-testid="trip-answer-state">{message.parts.some(part => part.type === 'data-flight-search') ? '最终回答 · 对话已保存' : pending && message.id === messages[messages.length - 1]?.id ? '生成中 · 部分输出，以最终回答为准' : '未确认完成 · 请重新加载对话核对'}</span>
            <TripMarkdown text={tripMessageText(message)} partial={!message.parts.some(part => part.type === 'data-flight-search')} />
            {message.parts.map((part, index) => part.type === 'data-trip-process' && <TripToolActivity key={index} steps={part.data.steps} complete={message.parts.some(item => item.type === 'data-flight-search')} />)}
          </>}
          {message.parts.map((part, index) => part.type === 'data-flight-search' && (part.data.results || part.data.criteria || !!part.data.unverifiedConstraints?.length) && <div className={styles.toolResult} key={index}>
            {!!part.data.unverifiedConstraints?.length && <Alert type="warning" showIcon message={`尚未核验：${part.data.unverifiedConstraints.join('、')}`} description="这些附加要求未参与航班筛选；候选不代表已满足全部要求。" />}
            {part.data.results && <><p className={styles.searchReceipt}><span />已查询航班快照 · {part.data.results.destinations.length} 个候选</p><FlightOptions results={part.data.results} /></>}
            {part.data.criteria && <SearchCriteria value={part.data.criteria} />}
          </div>)}
        </article>)}
        {loading && <div className={styles.loading} role="status"><Spin size="small" />正在恢复对话与行程…</div>}
        {historyError && <Alert type="error" message={historyError} action={<Button size="small" onClick={() => void restoreCurrent()}>重试</Button>} />}
        {pending && <div className={styles.loading} role="status"><Spin size="small" />{pendingText}<Button size="small" onClick={() => { cancelled.current = true; void stop(); }}>停止等待</Button></div>}
        {error && <Alert type="error" message={problem(error, '没能连接到行程助手，请重试。')} />}
        <div ref={last} />
      </div>
      <div className={styles.composer}>
        {actionError && <Alert type="error" closable onClose={() => setActionError('')} message={actionError} />}
        {notice && <p className={styles.notice} role="status">{notice}</p>}
        {archived && <Alert type="info" message="历史会话只读，恢复会话后可继续规划。" />}
        {session?.expired && <Alert type="info" message="这段聊天记录已超过 90 天保留期限，原文已清理且暂不提供恢复。请新建对话；已保存行程仍可查看。" />}
        {!tripAgentEnabled && <Alert type="info" message="行程助手当前暂停，仍可查看历史和管理行程草稿。" />}
        <Sender value={draft} onChange={value => setDraft(value.slice(0, 500))} onSubmit={value => void send(value)} disabled={busy || !!historyError || archived || session?.expired || !tripAgentEnabled} placeholder="说说你想怎么飞" autoSize={{ minRows: 2, maxRows: 5 }} />
        <small>消息发送给 DeepSeek；请勿填写敏感信息。</small>
        <details className={styles.privacyDetails}><summary>上下文与隐私说明</summary><p>短期上下文最多保留最近 5 轮对话；长回复在模型上下文中可能被截断，保留期限内的完整回复仍保留。更早对话会滚动摘要，摘要有信息损失。完整聊天记录保留 90 天，超期清理且暂不提供恢复；必要的去重标记与已保存行程独立保留。</p><p>跨会话旅行偏好需明确说“记住”或“忘记”。“忘记”只移除未来默认使用的偏好，不会删除已有对话、历史或摘要中的副本；新对话不会清除已保存的长期偏好。</p><p>观测开启时脱敏信息发送至 Langfuse Japan，自动脱敏可能遗漏，请勿填写敏感信息。</p></details>
      </div>
    </main>
    {!mobile && <div className={styles.desktopPlan}>{planPanel}</div>}
    {compact && <Drawer title="会话列表" placement="left" width="min(320px, 100vw)" open={mobileSessions} destroyOnClose onClose={() => setMobileSessions(false)} rootClassName={styles.mobileDrawer}>{sidebar}</Drawer>}
    {mobile && <Drawer title="行程面板" placement="right" width="min(420px, 100vw)" open={mobilePlan} destroyOnClose onClose={() => setMobilePlan(false)} rootClassName={styles.mobileDrawer}>{planPanel}</Drawer>}
    <Modal title="重命名会话" open={renaming} onCancel={() => setRenaming(false)} okText="保存名称" cancelText="取消" confirmLoading={working} okButtonProps={{ disabled: !newTitle.trim() || newTitle.trim() === session?.title }} onOk={() => void editSession({ title: newTitle.trim() })}>
      <label className={styles.renameLabel}>会话名称<input aria-label="会话名称" autoFocus maxLength={80} value={newTitle} onChange={event => setNewTitle(event.target.value)} /></label>
    </Modal>
  </div>;
  return createPortal(workbench, container);
}
