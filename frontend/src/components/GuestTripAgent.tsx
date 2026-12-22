import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRightOutlined, LoginOutlined } from '@ant-design/icons';
import { Sender } from '@ant-design/x';
import { Alert, Button, Spin } from 'antd';
import { useChat } from '@ai-sdk/react';
import { getGuestTripConversation, SiteRequestError } from '@/api/site-auth';
import { guestTripChatTransport, restoreTripMessages, tripMessageText, type TripChatUiMessage } from '@/api/trip-chat-transport';
import TripMarkdown from './TripMarkdown';
import { FlightOptions, SearchCriteria } from './TripResult';
import TripMascot from './TripMascot';
import TripToolActivity from './TripToolActivity';
import { tripActiveStep } from '../utils/trip-process';
import styles from './TripAgent.module.css';

const starters = ['上海出发，找个不用请假的周末，直飞往返。', '北京出发，666 卡，周五下班走、周日回，有哪些选择？'];

function GuestError({ error, fallback }: { error: unknown; fallback: string }) {
  const message = error instanceof SiteRequestError ? error.message
    : error instanceof Error && error.message ? error.message : fallback;
  return <Alert type="error" message={message} />;
}

export default function GuestTripAgent({ enabled, guestDailyMessages }: { enabled: boolean; guestDailyMessages: number }) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [historyError, setHistoryError] = useState<unknown>();
  const [draft, setDraft] = useState('');
  const [actionError, setActionError] = useState('');
  const mounted = useRef(true);
  const sending = useRef(false);
  const history = useRef<HTMLDivElement>(null);
  const last = useRef<HTMLDivElement>(null);
  const { messages, sendMessage, setMessages, status, error, clearError, stop } = useChat<TripChatUiMessage>({
    transport: guestTripChatTransport,
    onFinish: ({ message, isError, isAbort }) => {
      if (mounted.current && !isError && !isAbort && message.metadata?.sessionId) setSessionId(message.metadata.sessionId);
    },
  });
  const pending = status === 'submitted' || status === 'streaming';
  const lastParts = messages[messages.length - 1]?.parts ?? [];
  const progress = lastParts.slice().reverse().flatMap(part => part.type === 'data-trip-progress' ? [part.data.stage] : [])[0];
  const processPart = lastParts.slice().reverse().find(part => part.type === 'data-trip-process');
  const activeStep = processPart?.type === 'data-trip-process' ? tripActiveStep(processPart.data.steps) : undefined;
  const pendingText = progress === 'recovering' ? '连接中断，正在恢复本次结果…'
    : activeStep ? `正在${activeStep.label}${activeStep.detail ? `：${activeStep.detail}` : ''}…`
      : progress === 'searching' ? '正在查询航班快照…' : progress === 'answering' ? '正在整理回答…' : '正在处理需求…';
  const busy = pending || loading;

  const restore = useCallback(async (signal?: AbortSignal) => {
    setLoading(true); setHistoryError(undefined);
    try {
      const page = await getGuestTripConversation(signal);
      if (!mounted.current) return;
      setSessionId(page.sessionId);
      setMessages(restoreTripMessages(page.turns));
      clearError();
    } catch (err) {
      if (mounted.current && !signal?.aborted) setHistoryError(err);
    } finally { if (mounted.current) setLoading(false); }
  }, [clearError, setMessages]);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void restore(controller.signal);
    return () => { mounted.current = false; controller.abort(); void stop(); };
  }, [restore, stop]);
  useEffect(() => {
    if (messages.length) last.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, pending, error]);

  async function send(input: string) {
    const content = input.trim();
    if (!content || content.length > 500 || busy || historyError || !enabled || sending.current) return;
    sending.current = true; setDraft(''); setActionError('');
    try {
      await sendMessage({ id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text: content }], metadata: { sessionId } });
    } catch (err) {
      if (mounted.current) setActionError(err instanceof Error ? err.message : '游客对话发送失败，请重试。');
    } finally { sending.current = false; }
  }

  return <div className={`${styles.workbench} ${styles.floatingWorkbench}`} data-testid="guest-trip-workbench">
    <main className={styles.conversation} data-testid="guest-conversation-pane">
      <header className={styles.conversationHeading}>
        <div className={styles.headingText}>
          <span className={styles.agentLabel}><TripMascot size={16} />游客体验</span>
          <h1>行程助手</h1>
          <p>每天 {guestDailyMessages} 次体验，不保存长期偏好，不提供跨设备历史</p>
        </div>
        <Link to="/account" className={styles.refreshConversation}><LoginOutlined /> 登录保存会话与行程</Link>
      </header>
      <div ref={history} className={styles.history} role="log" aria-label="游客行程助手对话" aria-live="polite">
        {!loading && !historyError && !messages.length && <div className={styles.welcome}>
          <div className={styles.departureMark}><TripMascot size={52} /></div>
          <h2>下一次，飞去哪里？</h2>
          <p>无需登录，告诉我从哪儿出发、什么时候有空。<br />我会直接查随心飞航班，你可以接着调整条件。</p>
          <Alert type="info" showIcon message={`游客每天最多 ${guestDailyMessages} 次对话，按北京时间零点重置；不保存长期偏好，也不支持跨设备历史。`} />
          <div className={styles.starters}>{starters.map(prompt => <button key={prompt} type="button" disabled={busy || !enabled} onClick={() => void send(prompt)}>{prompt}<ArrowRightOutlined /></button>)}</div>
        </div>}
        {messages.map(message => <article key={message.id} className={`${styles.turn} ${message.role === 'user' ? styles.userTurn : ''}`}>
          <div className={styles.messageRole}>{message.role === 'user' ? '你' : <><TripMascot size={18} />行程助手</>}</div>
          {message.role === 'user' ? <div className={styles.messageText}>{tripMessageText(message)}</div> : <>
            <span className={styles.answerState} data-testid="trip-answer-state">{message.parts.some(part => part.type === 'data-flight-search') ? '最终回答 · 游客临时对话' : pending && message.id === messages[messages.length - 1]?.id ? '生成中 · 部分输出，以最终回答为准' : '未确认完成 · 请重新加载体验'}</span>
            <TripMarkdown text={tripMessageText(message)} partial={!message.parts.some(part => part.type === 'data-flight-search')} />
            {message.parts.map((part, index) => part.type === 'data-trip-process' && <TripToolActivity key={index} steps={part.data.steps} complete={message.parts.some(item => item.type === 'data-flight-search')} />)}
          </>}
          {message.parts.map((part, index) => part.type === 'data-flight-search' && (part.data.results || part.data.criteria || !!part.data.unverifiedConstraints?.length) && <div className={styles.toolResult} key={index}>
            {!!part.data.unverifiedConstraints?.length && <Alert type="warning" showIcon message={`尚未核验：${part.data.unverifiedConstraints.join('、')}`} description="这些附加要求未参与航班筛选；候选不代表已满足全部要求。" />}
            {part.data.results && <><p className={styles.searchReceipt}><span />已查询航班快照 · {part.data.results.destinations.length} 个候选</p><FlightOptions results={part.data.results} /></>}
            {part.data.criteria && <SearchCriteria value={part.data.criteria} />}
          </div>)}
        </article>)}
        {loading && <div className={styles.loading} role="status"><Spin size="small" />正在加载游客临时对话…</div>}
        {historyError !== undefined && <Alert type="error" message={historyError instanceof SiteRequestError ? historyError.message : '没能加载游客对话，请重试。'}
          action={<Button size="small" onClick={() => void restore()}>重试</Button>} />}
        {pending && <div className={styles.loading} role="status"><Spin size="small" />{pendingText}<Button size="small" onClick={() => void stop()}>停止等待</Button></div>}
        {error && <GuestError error={error} fallback="没能连接到行程助手，请重试。" />}
        <div ref={last} />
      </div>
      <div className={styles.composer}>
        {actionError && <Alert type="error" closable onClose={() => setActionError('')} message={actionError} />}
        {!enabled && <Alert type="info" message="行程助手当前暂停，请稍后再试或登录后查看历史。" />}
        <Sender value={draft} onChange={value => setDraft(value.slice(0, 500))} onSubmit={value => void send(value)}
          disabled={busy || !!historyError || !enabled} placeholder="说说你想怎么飞" autoSize={{ minRows: 2, maxRows: 5 }} />
        <small>游客模式每天最多 {guestDailyMessages} 次，按北京时间零点重置；临时对话绑定当前浏览器，不提供个人长期记忆。消息发送给 DeepSeek；请勿填写敏感信息。</small>
        <details className={styles.privacyDetails}><summary>游客模式与隐私说明</summary>
          <p>游客对话以服务端签名的匿名 Cookie（保存 7 天）区分，不读取或保存账号身份；同一网络另有每日限流，防止匿名接口被滥用。临时对话仅用于本浏览器继续追问，不提供会话列表、重命名、归档或跨设备历史。</p>
          <p>游客不能使用“记住/忘记”等跨会话个人偏好。登录后可使用正式行程助手，保存会话和行程草稿。</p>
          <p>观测开启时脱敏信息发送至 Langfuse Japan，自动脱敏可能遗漏，请勿填写敏感信息。</p>
        </details>
      </div>
    </main>
  </div>;
}
