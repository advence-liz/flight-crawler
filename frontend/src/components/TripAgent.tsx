import { useEffect, useRef, useState } from 'react';
import { AimOutlined, PlusOutlined } from '@ant-design/icons';
import { Bubble, Sender } from '@ant-design/x';
import { Alert, Button, Modal } from 'antd';
import { useChat } from '@ai-sdk/react';
import { getTripConversation, resetTripConversation, SiteRequestError } from '@/api/site-auth';
import { restoreTripMessages, tripChatTransport, tripMessageText, type TripChatUiMessage } from '@/api/trip-chat-transport';
import type { AiTripResults, TripSearchCriteria } from '@/api/ai-trip';
import { formatFlightTime } from '@/utils/datetime';
import styles from './TripAgent.module.css';

const starters = ['上海出发，找个不用请假的周末，直飞往返。', '北京出发，666 卡，周五下班走、周日回，有哪些选择？'];
const welcome = '告诉我从哪儿出发、什么时候有空。我会直接查随心飞航班，你可以接着说「换个城市」或「返程晚一点」。';
const hours = (m: number) => `${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分` : ''}`;

function FlightOptions({ results }: { results: AiTripResults }) {
  if (!results.destinations.length) return null;
  return <div className={styles.options}>
    {results.destinations.map((item) => <details key={item.city} className={styles.option}>
      <summary><strong>{item.city}</strong><span>{item.departDate.slice(5)} 去 / {item.returnDate.slice(5)} 回</span>
        <small>请假 {item.leaveDays} 天 · 停留 {hours(item.stayMinutes)}</small>
      </summary>
      <div className={styles.segments}>
        <p>{item.reason} · 往返耗时 {hours(item.travelMinutes)}</p>
        {([['去程', item.bestOutbound], ['返程', item.bestReturn]] as const).map(([label, route]) =>
          <div key={label}>
            <strong>{label}</strong>
            {route.segments.map((flight) => <div key={`${flight.flightNo}-${flight.departureTime}`}>
              {flight.flightNo} · {flight.origin} {formatFlightTime(flight.departureTime)} → {flight.destination} {formatFlightTime(flight.arrivalTime)}
              {flight.cardType && <small>{flight.cardType.split(',').join(' / ')}</small>}
            </div>)}
          </div>)}
      </div>
    </details>)}
    {results.crawledAt && <small>最近采集：{new Date(results.crawledAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}（北京时间）</small>}
  </div>;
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

export default function TripAgent() {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [historyError, setHistoryError] = useState(false);
  const [resetError, setResetError] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [reload, setReload] = useState(0);
  const sending = useRef(false);
  const failed = useRef(false);
  const { messages, sendMessage, setMessages, status, error, clearError } = useChat<TripChatUiMessage>({
    transport: tripChatTransport,
    onError: () => { failed.current = true; },
  });
  useEffect(() => {
    const controller = new AbortController();
    void getTripConversation(controller.signal).then(({ turns }) => {
      if (!controller.signal.aborted) setMessages(restoreTripMessages(turns));
    }).catch(() => {
      if (!controller.signal.aborted) setHistoryError(true);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [reload, setMessages]);

  const pending = status === 'submitted' || status === 'streaming';
  const busy = pending || loading || resetting;
  const errorMessage = error instanceof SiteRequestError
    ? error.status === 401 ? '登录已失效，请重新登录。' : error.message
    : '没能连接到行程助手，请重试。';

  const last = useRef<HTMLDivElement>(null);
  useEffect(() => { if (open && messages.length) last.current?.scrollIntoView({ block: 'end' }); }, [open, messages.length, pending, error]);

  async function send(input: string) {
    const content = input.trim();
    if (!content || content.length > 500 || busy || historyError || sending.current) return;
    sending.current = true;
    failed.current = false;
    setDraft('');
    try {
      await sendMessage({ text: content });
      if (failed.current) {
        setMessages(messages);
        setDraft(current => current || content);
      }
    } finally {
      sending.current = false;
    }
  }

  async function reset() {
    if (busy || historyError || sending.current) return;
    setResetting(true);
    setResetError(false);
    try {
      await resetTripConversation();
      clearError();
      setMessages([]);
      setDraft('');
    } catch { setResetError(true); }
    finally { setResetting(false); }
  }

  return <>
    <Button type="primary" className={styles.launcher} icon={<AimOutlined />} onClick={() => setOpen(true)}>行程助手</Button>
    <Modal title={<div className={styles.title}><AimOutlined /><span>随心飞行程助手</span></div>}
      open={open} onCancel={() => setOpen(false)} footer={null} width={480} rootClassName={styles.dialog} transitionName="" >
      <div className={styles.panel}>
        <div className={styles.toolbar}><span>基于随心飞航班快照</span><Button size="small" type="text" icon={<PlusOutlined />} disabled={busy || historyError || (!messages.length && !draft)}
          onClick={() => void reset()}>新对话</Button></div>
        <div className={styles.history} role="log" aria-label="行程助手对话" aria-live="polite">
          <Bubble content={welcome} variant="borderless" />
          {!busy && !historyError && !messages.length && <div className={styles.starters}>{starters.map((prompt) =>
            <button key={prompt} type="button" onClick={() => void send(prompt)}>{prompt}</button>)}</div>}
          {messages.map(message => <div key={message.id} className={styles.turn}>
            <Bubble content={tripMessageText(message)} placement={message.role === 'user' ? 'end' : 'start'}
              variant={message.role === 'user' ? 'filled' : 'borderless'} styles={{ content: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }} />
            {message.parts.map((part, index) => part.type === 'data-flight-search' && <div key={index}>
              {!!part.data.unverifiedConstraints?.length && <Alert type="warning" showIcon
                message={`尚未核验：${part.data.unverifiedConstraints.join('、')}`}
                description="这些附加要求未参与航班筛选；候选不代表已满足全部要求。" />}
              {part.data.results && <FlightOptions results={part.data.results} />}
              {part.data.criteria && <SearchCriteria value={part.data.criteria} />}
            </div>)}
          </div>)}
          {loading && <Bubble content="正在恢复对话…" variant="borderless" />}
          {historyError && <Alert type="error" message="没能恢复对话" showIcon action={<Button size="small" onClick={() => {
            setLoading(true); setHistoryError(false); setReload(current => current + 1);
          }}>重试</Button>} />}
          {resetError && <Alert type="error" message="没能清空对话，请重试。" showIcon />}
          {pending && <Bubble content="正在查找行程…" variant="borderless" />}
          {error && <Alert type="error" message={errorMessage} showIcon />}
          <div ref={last} />
        </div>
        <div className={styles.composer}>
          <Sender value={draft} onChange={(value) => setDraft(value.slice(0, 500))} onSubmit={(value) => void send(value)}
            disabled={busy || historyError} placeholder="说说你想怎么飞" autoSize={{ minRows: 1, maxRows: 3 }} />
          <small>消息会发送给 DeepSeek 并保存在账号会话中；观测开启时，脱敏后的对话与查询条件会发送至 Langfuse Japan 用于排障。自动脱敏可能遗漏，请勿填写敏感信息。</small>
        </div>
      </div>
    </Modal>
  </>;
}
