import { useState, useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Alert,
  Card,
  Form,
  DatePicker,
  Button,
  Space,
  message,
  InputNumber,
  Timeline,
  Tag,
  Empty,
  Select,
  Row,
  Col,
  Divider,
  Grid,
} from 'antd';
import {
  SearchOutlined,
  ClockCircleOutlined,
  RightOutlined,
  ArrowRightOutlined,
  AimOutlined,
  ShareAltOutlined,
} from '@ant-design/icons';
import dayjs from 'dayjs';
import {
  planRoute,
  planRoundTrip,
  exploreDestinations,
  RouteResult,
  type PlanRouteParams,
  RoundTripResult,
  ExploreDestination,
  getRouteDateWindow,
  RouteDateWindow,
  getTravelWindows,
  TravelWindow,
} from '@/api/route';
import { getAvailableCities, getDataFreshness } from '@/api/flight';
import { getDefaultOrigin, setOriginCookie, getDefaultDateRange, getDefaultFlightType, setFlightTypeCookie } from '@/utils/cookie';
import { PRESET_CITIES, mergeOriginOptions } from '@/utils/cities';
import { formatFlightTime } from '@/utils/datetime';
import { readSnapshot, writeSnapshot, snapshotKey, formatAge } from '@/utils/snapshot-cache';
import { buildHashShareUrl, compactShareParams, normalizeShareParams } from '@/utils/share';
import CuteLoader from '@/components/CuteLoader';
import ShareLinkModal from '@/components/ShareLinkModal';

/** 结果快照有效期：航班数据每天更新一次，12 小时内复用没问题（命中后仍会后台刷新） */
const SNAPSHOT_TTL_MS = 12 * 60 * 60 * 1000;
/** 冷启动提示阈值：超过这个时间还没结果就告诉用户后端在唤醒 */
const SLOW_HINT_MS = 4000;

const { useBreakpoint } = Grid;

/**
 * 权益卡筛选映射。
 * 后端语义：666 只保留支持 666 的航班；2666 因为可订全部航班，等价于"全部"。
 * 这里把 UI 上的三档显式映射成后端接受的两种值 / undefined。
 */
function toFlightTypeParam(value?: string): '666权益卡航班' | '2666权益卡航班' | undefined {
  if (value === '666权益卡航班') return '666权益卡航班';
  if (value === '2666权益卡航班') return '2666权益卡航班';
  return undefined;
}


// ─── 工具函数 ───────────────────────────────────────────────

function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h}h${m}m` : `${h}h`;
}

/** 航班时刻按北京墙钟时间存储，统一用 UTC 口径展示，避免 +8 时区偏移 8 小时 */
function formatDate(dt: string): string {
  return formatFlightTime(dt);
}

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 往返方案排序方式与展示名 */
const SORT_OPTIONS = [
  { value: 'leave', label: '请假最少' },
  { value: 'stay', label: '停留最久' },
  { value: 'departure', label: '出发最早' },
  { value: 'duration', label: '总耗时最短' },
];
/** 停留时长筛选（天），0 = 不限；默认 14 天，避免两个月行程排到第一 */
const STAY_OPTIONS = [
  { value: 0, label: '不限' },
  { value: 3, label: '≤ 3 天' },
  { value: 7, label: '≤ 7 天' },
  { value: 14, label: '≤ 14 天' },
  { value: 30, label: '≤ 30 天' },
];
const DEFAULT_MAX_STAY_DAYS = 14;
const VALID_FLIGHT_TYPES = new Set(['全部', '666权益卡航班', '2666权益卡航班']);
const VALID_SORT_VALUES = new Set(['leave', 'stay', 'departure', 'duration']);

function rangeDateValue(value: any): string {
  if (!value) return '';
  return typeof value.format === 'function' ? value.format('YYYY-MM-DD') : dayjs(value).format('YYYY-MM-DD');
}

/** 把当前表单条件整理成分享链接参数；所有会影响结果的选项都要带上 */
function routeShareParams(values: any): Record<string, string> {
  const destination = typeof values.destination === 'string' ? values.destination.trim() : '';
  const [depStart, depEnd] = values.departureRange || [];
  const [retStart, retEnd] = values.returnRange || [];
  const departureDate = rangeDateValue(depStart);
  const departureDateEnd = rangeDateValue(depEnd) || departureDate;
  const returnDate = rangeDateValue(retStart);
  const returnDateEnd = rangeDateValue(retEnd) || returnDate;
  const parseNumber = (value: unknown, fallback: number) => {
    if (value === null || value === undefined || value === '') return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const transfers = parseNumber(values.maxTransfers, 1);
  const stayDays = parseNumber(values.maxStayDays, DEFAULT_MAX_STAY_DAYS);
  return {
    tab: destination ? 'plan' : 'explore',
    origin: typeof values.origin === 'string' ? values.origin.trim() : '',
    ...(destination ? { destination } : {}),
    ...(departureDate ? { departureDate, departureDateEnd } : {}),
    ...(returnDate ? { returnDate, returnDateEnd } : {}),
    maxTransfers: String(transfers),
    flightType: typeof values.flightType === 'string' && values.flightType ? values.flightType : '全部',
    sortBy: typeof values.sortBy === 'string' && values.sortBy ? values.sortBy : 'leave',
    maxStayDays: String(stayDays),
  };
}

function routeShareSummary(values: any): string {
  const params = routeShareParams(values);
  const parts = [
    `${params.origin} → ${params.destination || '任意目的地'}`,
    `去程 ${params.departureDate}${params.departureDateEnd && params.departureDateEnd !== params.departureDate ? ` ~ ${params.departureDateEnd}` : ''}`,
    params.returnDate
      ? `返程 ${params.returnDate}${params.returnDateEnd && params.returnDateEnd !== params.returnDate ? ` ~ ${params.returnDateEnd}` : ''}`
      : '单程',
    `权益卡 ${params.flightType.replace('权益卡航班', '')}`,
    `中转 ≤ ${params.maxTransfers}`,
  ];
  return `分享当前行程条件：${parts.join(' · ')}`;
}

const SORT_LABELS: Record<string, string> = {
  leave: '请假成本优先',
  stay: '停留时长优先',
  departure: '出发时间优先',
  duration: '总耗时优先',
};

/**
 * 相对时间标签：本周 / 下周 / N 周后。
 * 用户扫一眼列表时最想知道的是"这是最近的周末还是一个月以后"，
 * 光看 11-13 这种绝对日期要在脑子里换算。
 */
function relativeWeekLabel(dateStr: string): string {
  const days = dayjs(dateStr).startOf('day').diff(dayjs().startOf('day'), 'day');
  if (!Number.isFinite(days) || days < 0) return '';
  const weeks = Math.floor(days / 7);
  if (weeks === 0) return '本周';
  if (weeks === 1) return '下周';
  return `${weeks} 周后`;
}

/** YYYY-MM-DD -> "09-25（周五）"。日期口径与后端一致，按 UTC 读取北京墙钟日期 */
function formatDayWithWeekday(dateStr: string): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  return `${dateStr.slice(5)}（${WEEKDAY_LABELS[d.getUTCDay()]}）`;
}

/** ISO UTC -> "11-09 13:50"（北京时间），数据新鲜度展示用 */
function freshnessLabel(iso: string): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return iso;
  const bj = new Date(t + 8 * 3600 * 1000); // 展示成北京墙钟时间
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())} ${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}`;
}

/** "666权益卡航班,2666权益卡航班" -> "666·2666"；单卡则只显示一种 */
function cardLabelOf(cardType?: string): string {
  if (!cardType) return '';
  const parts = cardType.split(',').map(t => t.trim());
  const has666 = parts.includes('666权益卡航班');
  const has2666 = parts.includes('2666权益卡航班');
  if (has666 && has2666) return '666·2666';
  if (has666) return '666';
  if (has2666) return '2666';
  return '';
}

// ─── 单程方案时间线 ─────────────────────────────────────────

interface RouteTimelineProps {
  route: RouteResult;
  color?: string;
}

function RouteTimeline({ route, color = 'blue' }: RouteTimelineProps) {
  const items: any[] = [];

  route.segments.forEach((seg, idx) => {
    items.push({
      color,
      children: (
        <div>
          <Space size={4}>
            <Tag style={{ fontFamily: 'monospace', fontSize: '0.6875rem' }}>{seg.flightNo}</Tag>
            {cardLabelOf(seg.cardType) && (
              <Tag color="purple" style={{ fontSize: '0.625rem' }}>{cardLabelOf(seg.cardType)}</Tag>
            )}
            <span style={{ fontWeight: 500 }}>{seg.origin}</span>
            <ArrowRightOutlined style={{ fontSize: '0.625rem', color: 'var(--label-2)' }} />
            <span style={{ fontWeight: 500 }}>{seg.destination}</span>
          </Space>
          <div style={{ color: 'var(--label-2)', fontSize: '0.75rem', marginTop: 2 }}>
            {formatDate(seg.departureTime)} → {formatDate(seg.arrivalTime)}
            <span style={{ marginLeft: 8, color: 'var(--label-2)' }}>({formatDuration(seg.duration)})</span>
          </div>
        </div>
      ),
    });

    // 中转停留
    if (idx < route.layovers.length) {
      const layover = route.layovers[idx];
      items.push({
        color: 'gray',
        dot: <ClockCircleOutlined style={{ fontSize: '0.625rem' }} />,
        children: (
          <div style={{ color: 'var(--label-2)', fontSize: '0.75rem' }}>
            在 <strong>{layover.city}</strong> 候机 {formatDuration(layover.duration)}
          </div>
        ),
      });
    }
  });

  return <Timeline items={items} style={{ marginTop: 8 }} />;
}

// ─── 往返方案卡片 ───────────────────────────────────────────

interface RoundTripCardProps {
  result: RoundTripResult;
  index: number;
}

function RoundTripCard({ result, index }: RoundTripCardProps) {
  const isDirectBoth = result.outbound.transferCount === 0 && result.return.transferCount === 0;

  const header = (
    <Space size={4} wrap>
      <span style={{ color: 'var(--label-2)', fontSize: '0.75rem' }}>#{index}</span>
      {result.noLeaveNeeded
        ? <Tag color="success" style={{ margin: 0 }}>不请假</Tag>
        : <Tag color="warning" style={{ margin: 0 }}>请 {result.leaveDays} 天</Tag>
      }
      {isDirectBoth ? <Tag color="green" style={{ margin: 0 }}>双直飞</Tag> : <Tag color="blue" style={{ margin: 0 }}>含中转</Tag>}
      {result.holiday && <Tag color="magenta" style={{ margin: 0 }}>{result.holiday}</Tag>}
      <Tag icon={<ClockCircleOutlined />} color="default" style={{ margin: 0 }}>总 {formatDuration(result.totalDuration)}</Tag>
    </Space>
  );

  // 在目的地实际停留多久（后端按 返程起飞 - 去程落地 算好，避免前后端口径分叉）
  const stayMinutes = result.stayDuration ?? 0;

  return (
    <Card size="small" style={{ height: '100%' }} title={header}>
      <div style={{ fontSize: '0.75rem', color: 'var(--label-2)', marginBottom: 8 }}>
        {relativeWeekLabel(result.departDate) && (
          <span style={{ color: 'var(--accent-text)', marginRight: 6 }}>{relativeWeekLabel(result.departDate)}</span>
        )}
        {formatDayWithWeekday(result.departDate)} 出发 · {formatDayWithWeekday(result.returnDate)} 返回
        {typeof result.nights === 'number' && (
          result.nights > 0
            ? ` · 住 ${result.nights} 晚`
            : ' · 当天往返'
        )}
        {stayMinutes > 0 && ` · 在目的地 ${formatDuration(stayMinutes)}`}
      </div>
      <div style={{ marginBottom: 4 }}>
        <Tag color="blue">✈ 去程</Tag>
        <span style={{ color: 'var(--label-2)', fontSize: '0.75rem', marginLeft: 4 }}>
          {formatDuration(result.outbound.totalDuration)}
          {result.outbound.transferCount > 0 && ` · ${result.outbound.transferCount} 次中转`}
        </span>
      </div>
      <RouteTimeline route={result.outbound} color="blue" />
      <Divider style={{ margin: '8px 0' }} dashed />
      <div style={{ marginBottom: 4 }}>
        <Tag color="orange">↩ 返程</Tag>
        <span style={{ color: 'var(--label-2)', fontSize: '0.75rem', marginLeft: 4 }}>
          {formatDuration(result.return.totalDuration)}
          {result.return.transferCount > 0 && ` · ${result.return.transferCount} 次中转`}
        </span>
      </div>
      <RouteTimeline route={result.return} color="orange" />
    </Card>
  );
}

// ─── 探索目的地卡片 ─────────────────────────────────────────

interface ExploreCardProps {
  dest: ExploreDestination;
  onViewAll: () => void;
}

function ExploreCard({ dest, onViewAll }: ExploreCardProps) {
  const out = dest.bestOutbound;
  const ret = dest.bestReturn;
  const isDirect = out.transferCount === 0 && ret.transferCount === 0;

  return (
    <Card
      size="small"
      style={{ height: '100%' }}
      title={
        <Space wrap>
          <span style={{ fontSize: '0.9375rem', fontWeight: 600 }}>{dest.city}</span>
          {isDirect
            ? <Tag color="green" style={{ fontSize: '0.6875rem' }}>直飞往返</Tag>
            : <Tag color="orange" style={{ fontSize: '0.6875rem' }}>含中转</Tag>
          }
          {dest.noLeaveNeeded
            ? <Tag color="success" style={{ fontSize: '0.6875rem' }}>不请假</Tag>
            : <Tag color="warning" style={{ fontSize: '0.6875rem' }}>请 {dest.leaveDays} 天</Tag>
          }
          {dest.holiday && <Tag color="magenta" style={{ fontSize: '0.6875rem' }}>{dest.holiday}</Tag>}
        </Space>
      }
      extra={
        <Button type="link" size="small" icon={<RightOutlined />} onClick={onViewAll}>
          查看方案
        </Button>
      }
    >
      <div style={{ fontSize: '0.75rem', color: 'var(--label-2)', marginBottom: 8 }}>
        {relativeWeekLabel(dest.departDate) && (
          <span style={{ color: 'var(--accent-text)', marginRight: 6 }}>{relativeWeekLabel(dest.departDate)}</span>
        )}
        {formatDayWithWeekday(dest.departDate)} 出发 · {formatDayWithWeekday(dest.returnDate)} 返回
        {typeof dest.nights === 'number' && (dest.nights > 0 ? ` · 住 ${dest.nights} 晚` : ' · 当天往返')}
      </div>
      <div style={{ marginBottom: 4 }}>
        <Tag color="blue">✈ 去程</Tag>
        <span style={{ color: 'var(--label-2)', fontSize: '0.75rem', marginLeft: 4 }}>
          {formatDuration(out.totalDuration)}
          {out.transferCount > 0 && ` · ${out.transferCount} 次中转`}
        </span>
      </div>
      <RouteTimeline route={out} color="blue" />

      <Divider dashed style={{ margin: '8px 0' }} />

      <div style={{ marginBottom: 4 }}>
        <Tag color="orange">↩ 返程</Tag>
        <span style={{ color: 'var(--label-2)', fontSize: '0.75rem', marginLeft: 4 }}>
          {formatDuration(ret.totalDuration)}
          {ret.transferCount > 0 && ` · ${ret.transferCount} 次中转`}
        </span>
      </div>
      <RouteTimeline route={ret} color="orange" />
    </Card>
  );
}

// ─── 行程查询（探索 + 规划合一） ──────────────────────────────

interface UrlParams {
  origin: string;
  destination: string;
  departureDate: string;
  departureDateEnd?: string;
  returnDate: string;
  returnDateEnd?: string;
  tab: string;
  maxTransfers?: string;
  flightType?: string;
  sortBy?: string;
  maxStayDays?: string;
}

interface TripTabProps {
  cities: string[];
  urlParams?: UrlParams;
  dateRange: { minDate: string | null; maxDate: string | null };
  dataFreshness?: string | null;
}

/**
 * 探索和规划本质是同一件事：给出发地 + 日期区间查行程。
 * 唯一区别是目的地填不填——留空就从这里出发找"能去哪"，填了就查"怎么去"。
 * 所以合成一个表单、一套日期语义，结果区按模式渲染。
 */
function TripTab({ cities, urlParams, dateRange, dataFreshness }: TripTabProps) {
  const [form] = Form.useForm();
  const [, setSearchParams] = useSearchParams();
  const updatedAt = dataFreshness ? Date.parse(dataFreshness) : NaN;
  const staleFlightData = Number.isFinite(updatedAt) && Date.now() - updatedAt > 24 * 60 * 60 * 1000;
  const [loading, setLoading] = useState(false);
  // explore：to=null，展示可往返目的地；plan：展示具体方案
  const [exploreResults, setExploreResults] = useState<ExploreDestination[]>([]);
  const [oneWayRoutes, setOneWayRoutes] = useState<RouteResult[]>([]);
  const [roundTripRoutes, setRoundTripRoutes] = useState<RoundTripResult[]>([]);
  const [mode, setMode] = useState<'explore' | 'plan'>('explore');
  const [searched, setSearched] = useState(false);
  /** 当前展示的结果来自本地快照时的年龄（毫秒），真实结果回来后清空 */
  const [snapshotAge, setSnapshotAge] = useState<number | null>(null);
  /** 探索模式可往返目的地总数（后端只返回最优的前若干个） */
  const [exploreTotal, setExploreTotal] = useState<number | null>(null);
  /** 请求超过阈值仍未返回 → 提示后端可能在冷启动 */
  const [slowHint, setSlowHint] = useState(false);
  /** 出行窗口（周末/节假日）快捷筛选 */
  const [windows, setWindows] = useState<TravelWindow[]>([]);
  const [activeWindow, setActiveWindow] = useState<string | null>(null);
  /** 用户手动选定的原始日期区间，点「全部」时恢复 */
  const baseRangesRef = useRef<{ dep: [string, string]; ret: [string, string] } | null>(null);
  /** 正在套用窗口的区间，这次提交不要覆盖 baseRanges */
  const applyingWindowRef = useRef(false);
  /** 移动端：查过一次后把筛选表单收成一行摘要，别让用户一屏只看到输入框 */
  const [formCollapsed, setFormCollapsed] = useState(false);
  const [searchSummary, setSearchSummary] = useState<string>('');
  const [shareUrl, setShareUrl] = useState('');
  const [shareSummary, setShareSummary] = useState('');
  const sortBy = Form.useWatch('sortBy', form) ?? 'leave';
  const maxStayDays = Form.useWatch('maxStayDays', form) ?? DEFAULT_MAX_STAY_DAYS;
  const triggeredRef = useRef(false);
  /** 表单字段只在挂载时初始化一次，避免 cities 接口返回后二次执行覆盖用户改动 */
  const initializedRef = useRef(false);
  /** 初始化时写入的去程区间，用来判断用户后来有没有手动改过 */
  const initialDepartureStrRef = useRef<{ start: string | null; end: string | null } | null>(null);
  const dbWindowAppliedRef = useRef(false);
  const retryDateWindowRef = useRef(false);
  /** 请求序号：只有最后一次查询的响应能落地，避免乱序返回覆盖 */
  const reqIdRef = useRef(0);
  const screens = useBreakpoint();
  const isMobile = !screens.md;

  // 请求迟迟不返回时给个解释：Render 免费实例休眠后首个请求要 15~40 秒
  useEffect(() => {
    if (!loading) {
      setSlowHint(false);
      return;
    }
    const timer = setTimeout(() => setSlowHint(true), SLOW_HINT_MS);
    return () => clearTimeout(timer);
  }, [loading]);

  /**
   * 把日期区间吸附到"离用户区间最近的可飞窗口"，而不是直接换成整库首尾。
   * 直接换首尾会把用户选的 12 月行程改成 11 月，跨度还可能拉成几个月。
   * 吸附时保留用户原本的行程长度（去程/返程区间各自的天数）。
   */
  const snapToWindow = (
    dates: string[],
    userStart: string | null,
    userEnd: string | null,
  ): [string, string] | null => {
    if (!dates.length) return null;
    const first = dates[0];
    const last = dates[dates.length - 1];
    const userSpan = userStart && userEnd
      ? Math.max(dayjs(userEnd).diff(dayjs(userStart), 'day'), 0)
      : 0;

    // 用户区间整体在可飞窗口之后 → 往回吸附到最后可飞日；否则吸附到最早可飞日
    const snapBackward = !!userStart && userStart > last;
    if (snapBackward) {
      const end = last;
      const start = dayjs(end).subtract(Math.min(userSpan, dayjs(end).diff(first, 'day')), 'day').format('YYYY-MM-DD');
      return [start, end];
    }
    const start = first;
    const end = dayjs(start).add(Math.min(userSpan, dayjs(last).diff(start, 'day')), 'day').format('YYYY-MM-DD');
    return [start, end];
  };

  const applyDateWindow = (win: RouteDateWindow): string[] => {
    const notes: string[] = [];
    const values = form.getFieldsValue();
    const toStr = (d: any) => (d ? dayjs(d).format('YYYY-MM-DD') : null);
    const overlaps = (dates: string[], s: string | null, e: string | null) =>
      !!s && !!e && dates.some(d => d >= s && d <= e);

    // 去程：当前区间内一天都没有航班时，吸附到最近的可飞窗口
    const [depStartDay, depEndDay] = values.departureRange || [];
    const depStart = toStr(depStartDay);
    const depEnd = toStr(depEndDay);
    if (!overlaps(win.outbound.dates, depStart, depEnd)) {
      const snapped = snapToWindow(win.outbound.dates, depStart, depEnd);
      if (snapped) {
        form.setFieldValue('departureRange', [dayjs(snapped[0]), dayjs(snapped[1])]);
        notes.push(`去程 ${snapped[0]} ~ ${snapped[1]}`);
      }
    }

    // 返程：用户本来就选的单程（区间为空）就不动；有返程区间但该航线没有返程航班，则退回单程
    const retStart = toStr((values.returnRange || [])[0]);
    const retEnd = toStr((values.returnRange || [])[1]);
    if (!retStart) {
      // 单程意图，保持
    } else if (!win.hasReturn) {
      form.setFieldValue('returnRange', [null, null]);
      notes.push('该航线没有返程航班，已切换为单程');
    } else if (!overlaps(win.return.dates, retStart, retEnd)) {
      const snapped = snapToWindow(win.return.dates, retStart, retEnd);
      if (snapped) {
        form.setFieldValue('returnRange', [dayjs(snapped[0]), dayjs(snapped[1])]);
        notes.push(`返程 ${snapped[0]} ~ ${snapped[1]}`);
      }
    }

    return notes;
  };

  /** Align defaults, or retry an empty deep-link search only if its dates actually change. */
  const alignDatesAndSearch = async (canRetry?: () => boolean): Promise<boolean> => {
    const values = form.getFieldsValue();
    const { origin, destination } = values;
    if (!canRetry) {
      setLoading(true);
      setMode('plan');
    }
    if (origin && destination && origin !== destination) {
      try {
        // 日期窗口按航线固定，12 小时内不会变——命中快照就不必多等一个 RTT
        const winParams = {
          origin,
          destination,
          maxTransfers: values.maxTransfers ?? 1,
          flightType: toFlightTypeParam(values.flightType),
        };
        const winKey = snapshotKey('date-window', winParams);
        const cachedWin = readSnapshot<RouteDateWindow>(winKey, SNAPSHOT_TTL_MS);
        let win: RouteDateWindow;
        if (cachedWin) {
          win = cachedWin.data;
        } else {
          win = await getRouteDateWindow(winParams);
          writeSnapshot(winKey, win);
        }
        // 对齐请求可能跑了很久，期间用户可能已经把航线改成别的了，
        // 这时旧航线的窗口不能套到新航线上
        const latest = form.getFieldsValue();
        if (latest.origin !== origin || latest.destination !== destination || (canRetry && !canRetry())) {
          if (!canRetry) setLoading(false);
          return false;
        }
        const notes = applyDateWindow(win);
        if (canRetry && notes.length === 0) return false;
        if (notes.length) {
          message.info(`已按该航线可飞日期自动调整：${notes.join('；')}`);
        }
      } catch {
        // A failed date-window request must not block the original dates or retry them again.
        if (canRetry) return false;
      }
    } else if (canRetry) {
      return false;
    }
    form.submit();
    return true;
  };

  useEffect(() => {
    // 字段初始化只做一次。dateRange.minDate 从 null 变成真实值时 effect 会再跑一遍，
    // 若无条件重写，会把用户在这期间手动改的日期静默覆盖掉。
    if (!initializedRef.current) {
      initializedRef.current = true;

      // 先按"有没有目的地"定好模式，否则带目的地跳进来时，
      // 日期对齐那几秒的加载文案会错误地显示成"正在发现可往返目的地"
      setMode(urlParams?.destination ? 'plan' : 'explore');

      // URL params 优先，否则用 cookie 默认值
      form.setFieldValue('origin', urlParams?.origin || getDefaultOrigin());
      if (urlParams?.destination) {
        form.setFieldValue('destination', urlParams.destination);
      }

      // 去程：URL 参数 > 默认今天~一个月后
      if (urlParams?.departureDate) {
        const dep = dayjs(urlParams.departureDate);
        const depEnd = urlParams.departureDateEnd ? dayjs(urlParams.departureDateEnd) : dep.add(2, 'day');
        form.setFieldValue('departureRange', [dep, depEnd]);
      } else {
        const [defStart, defEnd] = getDefaultDateRange();
        form.setFieldValue('departureRange', [dayjs(defStart), dayjs(defEnd)]);
      }

      // 返程：URL 参数有就设；带目的地跳进来的视为单程；否则默认今天~一个月后
      if (urlParams?.returnDate) {
        const ret = dayjs(urlParams.returnDate);
        const retEnd = urlParams.returnDateEnd ? dayjs(urlParams.returnDateEnd) : ret.add(2, 'day');
        form.setFieldValue('returnRange', [ret, retEnd]);
      } else if (urlParams?.destination) {
        form.setFieldValue('returnRange', [null, null]);
      } else {
        const [defStart, defEnd] = getDefaultDateRange();
        form.setFieldValue('returnRange', [dayjs(defStart), dayjs(defEnd)]);
      }

      if (urlParams?.maxTransfers !== undefined) {
        const parsed = parseInt(urlParams.maxTransfers, 10);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2) form.setFieldValue('maxTransfers', parsed);
      }
      if (urlParams?.flightType && VALID_FLIGHT_TYPES.has(urlParams.flightType)) {
        form.setFieldValue('flightType', urlParams.flightType);
      }
      if (urlParams?.sortBy && VALID_SORT_VALUES.has(urlParams.sortBy)) {
        form.setFieldValue('sortBy', urlParams.sortBy);
      }
      if (urlParams?.maxStayDays !== undefined) {
        const parsed = parseInt(urlParams.maxStayDays, 10);
        if (Number.isFinite(parsed) && parsed >= 0) form.setFieldValue('maxStayDays', parsed);
      }

      const [initDepStart, initDepEnd] = form.getFieldValue('departureRange') || [];
      initialDepartureStrRef.current = {
        start: initDepStart ? dayjs(initDepStart).format('YYYY-MM-DD') : null,
        end: initDepEnd ? dayjs(initDepEnd).format('YYYY-MM-DD') : null,
      };
    }

    // 没有 URL 日期时，"今天~+30 天"有可能和库里实际数据窗口完全不重叠
    // （本地库陈旧、爬虫停更时常见），结果就是永远空。这时改用数据窗口。
    // 只在用户还没动过去程日期时兜底一次。
    const hasUrlDates = !!(urlParams?.departureDate || urlParams?.returnDate);
    if (!hasUrlDates && !dbWindowAppliedRef.current && dateRange.minDate && dateRange.maxDate) {
      const dbStart = dayjs(dateRange.minDate);
      const dbEnd = dayjs(dateRange.maxDate);
      const [curStart, curEnd] = form.getFieldValue('departureRange') || [];
      const curStartStr = curStart ? dayjs(curStart).format('YYYY-MM-DD') : null;
      const curEndStr = curEnd ? dayjs(curEnd).format('YYYY-MM-DD') : null;
      const init = initialDepartureStrRef.current;
      const untouched = !!init && init.start === curStartStr && init.end === curEndStr;
      const overlaps = !!curStart && !!curEnd &&
        !curEnd.isBefore(dbStart, 'day') && !curStart.isAfter(dbEnd, 'day');
      if (untouched && !overlaps) {
        form.setFieldValue('departureRange', [dbStart, dbEnd]);
        form.setFieldValue('returnRange', [dbStart, dbEnd]);
      }
      dbWindowAppliedRef.current = true;
    }

    // Only inferred dates need the database window before their first request.
    const hasExplicitDeparture = Boolean(urlParams?.departureDate);
    if (triggeredRef.current || cities.length === 0 || (!hasExplicitDeparture && !dateRange.minDate)) return;
    triggeredRef.current = true;

    if (urlParams?.destination && !hasExplicitDeparture) {
      void alignDatesAndSearch();
    } else {
      retryDateWindowRef.current = Boolean(urlParams?.destination && hasExplicitDeparture);
      form.submit();
    }
  }, [cities, dateRange.minDate]);

  /** 从"目的地卡片"跳到该城市的方案：回填目的地后按规划模式查询 */
  const handleViewDest = (dest: ExploreDestination) => {
    form.setFieldValue('destination', dest.city);
    form.scrollToField?.('destination');
    void alignDatesAndSearch();
  };

  const handleSearch = async (values: any) => {
    const destination: string | undefined = values.destination?.trim() || undefined;
    const [depStart, depEnd] = values.departureRange || [];
    if (!depStart) return;

    // 请求序号：并发/重复提交时，只有最后一次的响应能落地
    const reqId = ++reqIdRef.current;
    const isStale = () => reqId !== reqIdRef.current;
    const finish = () => { if (!isStale()) setLoading(false); };

    const departureDate = depStart.format('YYYY-MM-DD');
    const departureDateEnd = depEnd ? depEnd.format('YYYY-MM-DD') : departureDate;
    const [retStart, retEnd] = values.returnRange || [];
    const returnDate: string | undefined = retStart?.format('YYYY-MM-DD');
    const returnDateEnd: string | undefined = retEnd ? retEnd.format('YYYY-MM-DD') : returnDate;
    const retryDateWindow = retryDateWindowRef.current;
    retryDateWindowRef.current = false;
    const canRetryDateWindow = () => {
      if (isStale()) return false;
      const latest = form.getFieldsValue();
      const sameRange = (current: dayjs.Dayjs[] | undefined, original: dayjs.Dayjs[] | undefined) =>
        [0, 1].every(index => current?.[index]?.format('YYYY-MM-DD') === original?.[index]?.format('YYYY-MM-DD'));
      return latest.origin === values.origin && latest.destination === values.destination &&
        latest.maxTransfers === values.maxTransfers && latest.flightType === values.flightType &&
        latest.sortBy === values.sortBy && latest.maxStayDays === values.maxStayDays &&
        sameRange(latest.departureRange, values.departureRange) && sameRange(latest.returnRange, values.returnRange);
    };
    const retryAlignedDates = () => retryDateWindow && canRetryDateWindow()
      ? alignDatesAndSearch(canRetryDateWindow)
      : Promise.resolve(false);

    const flightType = toFlightTypeParam(values.flightType);
    const sortByValue = values.sortBy ?? sortBy;
    // 地址栏同步当前条件（使用紧凑参数），用户复制浏览器地址也能得到同样的分享链接。
    setSearchParams(compactShareParams(routeShareParams(values)), { replace: true });

    setLoading(true);
    setSearched(true);
    // 移动端一屏放不下"表单 + 结果"，查完就把条件收成一行摘要
    setSearchSummary(
      [
        `${values.origin} → ${destination || '随便去哪'}`,
        `${departureDate.slice(5)} ~ ${departureDateEnd.slice(5)}`,
        returnDate ? `返 ${returnDate.slice(5)}~${returnDateEnd!.slice(5)}` : null,
      ]
        .filter(Boolean)
        .join(' · '),
    );
    if (isMobile) setFormCollapsed(true);
    setMode(destination ? 'plan' : 'explore');

    // 探索模式：记住用户自己选的区间，并算出这个区间里的周末/节假日窗口
    if (!destination) {
      const isApplyingWindow = applyingWindowRef.current;
      applyingWindowRef.current = false;
      if (!isApplyingWindow) {
        baseRangesRef.current = {
          dep: [departureDate, departureDateEnd],
          ret: [returnDate ?? departureDate, returnDateEnd ?? departureDate],
        };
        setActiveWindow(null);
        getTravelWindows({ startDate: departureDate, endDate: departureDateEnd })
          .then(r => setWindows(r.windows ?? []))
          .catch(() => setWindows([]));
      }
    } else {
      setWindows([]);
      setActiveWindow(null);
    }
    setExploreResults([]);
    setOneWayRoutes([]);
    setRoundTripRoutes([]);
    setSnapshotAge(null);
    setExploreTotal(null);
    setOriginCookie(values.origin);
    setFlightTypeCookie(values.flightType || '全部');

    // 目的地留空 → 探索：从这里出发能去哪
    if (!destination) {
      const exploreParams = {
        origin: values.origin,
        departureDate,
        departureDateEnd,
        returnDate: returnDate!,
        returnDateEnd: returnDateEnd!,
        maxTransfers: values.maxTransfers ?? 1,
        flightType,
      };
      const cacheKey = snapshotKey('explore-v2', exploreParams);
      // 先上本地快照：有的话立刻可见，不用干等后端（可能是 15~40 秒的冷启动）
      const snap = readSnapshot<{ items: ExploreDestination[]; total: number }>(cacheKey, SNAPSHOT_TTL_MS);
      if (snap) {
        setExploreResults(snap.data.items);
        setExploreTotal(snap.data.total ?? snap.data.items.length);
        setSnapshotAge(snap.ageMs);
        if (!isStale()) setLoading(false);
      }
      try {
        const resp = await exploreDestinations(exploreParams);
        if (isStale()) return;
        setExploreResults(resp.destinations);
        setExploreTotal(resp.total ?? resp.destinations.length);
        setSnapshotAge(null);
        writeSnapshot(cacheKey, {
          items: resp.destinations,
          total: resp.total ?? resp.destinations.length,
        });
        if (resp.destinations.length === 0) {
          message.warning('未找到可往返的目的地，请换个日期试试');
        } else if (!snap) {
          message.success(`发现 ${resp.destinations.length} 个可往返目的地`);
        }
      } catch {
        if (!isStale()) {
          if (snap) message.warning('最新数据暂时没取到，先显示上次的结果');
          else message.error('查询失败，请稍后重试');
        }
      } finally {
        finish();
      }
      return;
    }

    // 目的地填了 → 规划：具体怎么去
    let showedSnapshot = false;
    try {
      if (returnDate) {
        const planParams = {
          origin: values.origin,
          destination,
          departureDate,
          departureDateEnd,
          returnDate,
          returnDateEnd,
          maxTransfers: values.maxTransfers ?? 1,
          minLayoverHours: 2,
          maxLayoverHours: 24,
          flightType,
          sortBy: sortByValue,
          maxStayDays: values.maxStayDays ?? DEFAULT_MAX_STAY_DAYS,
        };
        const cacheKey = snapshotKey('plan-round-trip', planParams);
        const snap = readSnapshot<RoundTripResult[]>(cacheKey, SNAPSHOT_TTL_MS);
        if (snap && snap.data.length > 0) {
          setRoundTripRoutes(snap.data);
          setSnapshotAge(snap.ageMs);
          showedSnapshot = true;
          if (!isStale()) setLoading(false);
        }

        const resp = await planRoundTrip(planParams as Parameters<typeof planRoundTrip>[0]);
        if (isStale()) return;

        if (resp.routes.length > 0) {
          setRoundTripRoutes(resp.routes);
          setSnapshotAge(null);
          writeSnapshot(cacheKey, resp.routes);
          if (!snap) message.success(`找到 ${resp.routes.length} 个往返方案`);
        } else {
          if (retryDateWindow && await retryAlignedDates()) return;
          if (isStale()) return;
          // 往返为空时自动降级查单程：单程可达的城市（如北京→伊犁伊宁）
          // 否则会卡在"没有往返方案"的死胡同里
          const oneWay = await planRoute({
            origin: values.origin,
            destination,
            departureDate,
            endDate: departureDateEnd !== departureDate ? departureDateEnd : undefined,
            maxTransfers: values.maxTransfers ?? 2,
            minLayoverHours: 2,
            maxLayoverHours: 24,
            flightType,
            sortBy: sortByValue === 'duration' ? 'duration' : sortByValue === 'departure' ? 'departure' : 'score',
          });
          if (isStale()) return;
          setOneWayRoutes(oneWay.routes);
          setSnapshotAge(null);
          if (oneWay.routes.length > 0) {
            message.info('该日期区间没有往返方案，已改为展示单程方案');
          } else {
            message.warning('未找到合适的往返或单程方案');
          }
        }
      } else {
        const planParams = {
          origin: values.origin,
          destination,
          departureDate,
          endDate: departureDateEnd !== departureDate ? departureDateEnd : undefined,
          maxTransfers: values.maxTransfers ?? 2,
          minLayoverHours: 2,
          maxLayoverHours: 24,
          flightType,
          sortBy: sortByValue === 'duration' ? 'duration' : sortByValue === 'departure' ? 'departure' : 'score',
        } satisfies PlanRouteParams;
        const cacheKey = snapshotKey('plan-one-way', planParams);
        const snap = readSnapshot<RouteResult[]>(cacheKey, SNAPSHOT_TTL_MS);
        if (Array.isArray(snap?.data) && snap.data.length > 0) {
          setOneWayRoutes(snap.data);
          setSnapshotAge(snap.ageMs);
          showedSnapshot = true;
          setLoading(false);
        }
        const resp = await planRoute(planParams);
        if (isStale()) return;
        setOneWayRoutes(resp.routes);
        setSnapshotAge(null);
        // An authoritative empty result also invalidates any older nonempty snapshot.
        writeSnapshot(cacheKey, resp.routes);
        if (resp.routes.length === 0) {
          if (retryDateWindow && await retryAlignedDates()) return;
          if (!isStale()) message.warning('未找到合适的单程方案');
        } else {
          message.success(`找到 ${resp.routes.length} 个单程方案`);
        }
      }
    } catch {
      if (!isStale()) {
        if (showedSnapshot) message.warning('最新数据暂时没取到，先显示上次的结果');
        else message.error('查询失败，请稍后重试');
      }
    } finally {
      finish();
    }
  };

  /** 套用/取消某个出行窗口：等价于把去返程区间换成那个周末或假期的范围再查 */
  const applyWindow = (w: TravelWindow | null) => {
    const toStr = (d: any) => (d ? dayjs(d).format('YYYY-MM-DD') : '');
    if (!w) {
      const base = baseRangesRef.current;
      if (!base) return;
      form.setFieldValue('departureRange', [dayjs(base.dep[0]), dayjs(base.dep[1])]);
      form.setFieldValue('returnRange', [dayjs(base.ret[0]), dayjs(base.ret[1])]);
      setActiveWindow(null);
      applyingWindowRef.current = true;
      form.submit();
      return;
    }
    if (!baseRangesRef.current) {
      const v = form.getFieldsValue();
      baseRangesRef.current = {
        dep: [toStr(v.departureRange?.[0]), toStr(v.departureRange?.[1])],
        ret: [toStr(v.returnRange?.[0]), toStr(v.returnRange?.[1])],
      };
    }
    form.setFieldValue('departureRange', [dayjs(w.departStart), dayjs(w.departEnd)]);
    form.setFieldValue('returnRange', [dayjs(w.returnStart), dayjs(w.returnEnd)]);
    setActiveWindow(w.key);
    applyingWindowRef.current = true;
    form.submit();
  };

  const windowChipLabel = (w: TravelWindow): string => {
    if (w.type === 'holiday') return w.label;
    const rel = relativeWeekLabel(w.startDate);
    if (rel === '本周') return '本周末';
    if (rel === '下周') return '下周末';
    return rel ? `${rel}的周末` : `${w.startDate.slice(5)} 周末`;
  };

  const openShare = () => {
    const values = form.getFieldsValue();
    const origin = typeof values.origin === 'string' ? values.origin.trim() : '';
    const destination = typeof values.destination === 'string' ? values.destination.trim() : '';
    const [depStart] = values.departureRange || [];
    const [retStart] = values.returnRange || [];
    if (!origin) {
      message.warning('请先选择出发地');
      return;
    }
    if (!depStart) {
      message.warning('请先选择去程日期');
      return;
    }
    if (!destination && !retStart) {
      message.warning('探索模式请选择返程日期');
      return;
    }
    const shareValues = {
      ...form.getFieldsValue(),
      origin,
      destination,
      departureRange: values.departureRange,
      returnRange: values.returnRange,
    };
    setShareSummary(routeShareSummary(shareValues));
    setShareUrl(buildHashShareUrl('/route-planner', routeShareParams(shareValues)));
  };

  const isRoundTrip = roundTripRoutes.length > 0;
  const hasPlanResults = oneWayRoutes.length > 0 || roundTripRoutes.length > 0;
  const hasResults = mode === 'explore' ? exploreResults.length > 0 : hasPlanResults;

  const originSelect = (
    <Select placeholder="出发地" showSearch style={{ width: '100%' }}
      filterOption={(input, option) => (option?.value?.toString() || '').includes(input)}
      options={cities.map(c => ({ value: c, label: c }))} />
  );

  const destinationSelect = (
    <Select
      placeholder="留空则探索全部"
      allowClear
      showSearch
      style={{ width: '100%' }}
      filterOption={(input, option) => (option?.value?.toString() || '').includes(input)}
      options={cities.map(c => ({ value: c, label: c }))}
    />
  );

  return (
    <div>
      <header className="pageIntro">
        <p className="pageEyebrow"><AimOutlined aria-hidden="true" /> 随心飞 · 行程规划</p>
        <h1 className="pageTitle">比较怎么飞，找到最省假的行程</h1>
        <p className="pageSubtitle">选择出发地、日期范围和目的地；目的地留空可按出行窗口探索所有可往返城市。</p>
      </header>
      {staleFlightData && (
        <Alert type="warning" showIcon style={{ marginBottom: 16 }}
          message="航班数据已超过 24 小时未更新"
          description="当前结果可能不完整，未找到结果不代表没有航班；实际航班和余票请以海航 App 为准。" />
      )}
      <Card style={{ marginBottom: 16 }}>
        {isMobile && formCollapsed && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ flex: 1, fontSize: '0.8125rem', color: 'var(--label)', lineHeight: 1.5 }}>
              {searchSummary}
            </span>
            <Button size="small" icon={<ShareAltOutlined />} onClick={openShare}>
              分享
            </Button>
            <Button size="small" onClick={() => setFormCollapsed(false)}>
              修改
            </Button>
          </div>
        )}
        <div style={{ display: isMobile && formCollapsed ? 'none' : 'block' }}>
        <Form
          form={form}
          layout="vertical"
          onFinish={handleSearch}
          onFinishFailed={() => setLoading(false)}
          initialValues={{ maxTransfers: 1, flightType: getDefaultFlightType(), sortBy: 'leave', maxStayDays: DEFAULT_MAX_STAY_DAYS }}
        >
          <Form.Item name="sortBy" hidden>
            <input type="hidden" />
          </Form.Item>
          <Form.Item name="maxStayDays" hidden>
            <input type="hidden" />
          </Form.Item>
          {/* 所有筛选项排在同一行：出发地 → 目的地 → 去程 → 返程 → 中转 → 权益卡 → 查询。
              宽屏（xl）一屏排满，不再让次要选项单独占一行、左边空出一大片 */}
          <Row gutter={[12, 12]} style={{ width: '100%' }}>
            <Col xs={12} md={12} xl={3}>
              <Form.Item name="origin" label="出发地" rules={[{ required: true, message: '请选择出发地' }]} style={{ marginBottom: 0 }}>
                {originSelect}
              </Form.Item>
            </Col>
            <Col xs={12} md={12} xl={3}>
              <Form.Item name="destination" label="目的地" style={{ marginBottom: 0 }}>
                {destinationSelect}
              </Form.Item>
            </Col>
            <Col xs={24} md={12} xl={5}>
              <Form.Item name="departureRange" label="去程" rules={[{ required: true, message: '请选择去程日期' }]} style={{ marginBottom: 0 }}>
                <DatePicker.RangePicker placeholder={['最早', '最晚']} style={{ width: '100%' }}
                  getPopupContainer={(trigger) => trigger.parentElement || document.body} placement="bottomLeft" />
              </Form.Item>
            </Col>
            <Col xs={24} md={12} xl={5}>
              <Form.Item
                name="returnRange"
                label="返程"
                dependencies={['destination']}
                style={{ marginBottom: 0 }}
                rules={[({ getFieldValue }) => ({
                  validator(_, value) {
                    // 留空目的地（探索模式）必须给返程区间；规划模式可以只查单程
                    if (!getFieldValue('destination') && (!value || !value[0] || !value[1])) {
                      return Promise.reject(new Error('探索模式请选择返程日期'));
                    }
                    return Promise.resolve();
                  },
                })]}
              >
                <DatePicker.RangePicker placeholder={['最早', '最晚']} style={{ width: '100%' }} allowEmpty={[true, true]}
                  getPopupContainer={(trigger) => trigger.parentElement || document.body} placement="bottomLeft" />
              </Form.Item>
            </Col>
            <Col xs={12} md={6} xl={2}>
              <Form.Item name="maxTransfers" label="中转" style={{ marginBottom: 0 }}>
                <InputNumber min={0} max={2} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={12} md={6} xl={2}>
              <Form.Item name="flightType" label="权益卡" style={{ marginBottom: 0 }}>
                <Select style={{ width: '100%' }}>
                  <Select.Option value="全部">全部</Select.Option>
                  <Select.Option value="666权益卡航班">666</Select.Option>
                  <Select.Option value="2666权益卡航班">2666</Select.Option>
                </Select>
              </Form.Item>
            </Col>
            <Col xs={24} md={12} xl={4}>
              <Form.Item label=" " colon={false} style={{ marginBottom: 0 }}>
                <div style={{ display: 'flex', gap: 8 }}>
                  <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={loading} style={{ flex: 1 }}>
                    查询
                  </Button>
                  <Button icon={<ShareAltOutlined />} onClick={openShare} style={{ flex: 1 }}>
                    分享
                  </Button>
                </div>
              </Form.Item>
            </Col>
          </Row>
        </Form>
        </div>
      </Card>

      {loading && (
        <div style={{ textAlign: 'center', padding: 40 }}>
          <CuteLoader text={mode === 'explore' ? '正在发现可往返目的地...' : '正在规划路线...'} />
          {slowHint && (
            <div style={{ marginTop: 12, color: 'var(--label-2)', fontSize: '0.8125rem' }}>
              数据正在加载，首次打开会稍慢一些，请稍候…
            </div>
          )}
        </div>
      )}

      {/* 探索结果：能去哪 */}
      {!loading && mode === 'explore' && exploreResults.length > 0 && (
        <>
          {windows.length > 0 && (
            <Space size={6} wrap style={{ marginBottom: 10 }}>
              <Tag.CheckableTag checked={activeWindow === null} onChange={() => applyWindow(null)}>
                全部
              </Tag.CheckableTag>
              {windows.map(w => (
                <Tag.CheckableTag
                  key={w.key}
                  checked={activeWindow === w.key}
                  onChange={() => applyWindow(w)}
                >
                  {windowChipLabel(w)}
                </Tag.CheckableTag>
              ))}
            </Space>
          )}
          <div style={{ marginBottom: 12, color: 'var(--label-2)' }}>
            共找到 <strong>{exploreTotal ?? exploreResults.length}</strong> 个可往返目的地
            {exploreTotal && exploreTotal > exploreResults.length
              ? `，这里是最值得去的 ${exploreResults.length} 个（按请假成本优先排序）`
              : '（按请假成本优先排序）'}
            {snapshotAge !== null && (
              <Tag color="default" style={{ marginLeft: 8 }}>
                {formatAge(snapshotAge)}的数据 · 更新中
              </Tag>
            )}
          </div>
          <Row gutter={[12, 12]}>
            {exploreResults.map((dest) => (
              <Col key={dest.city} xs={24} sm={12} lg={8}>
                <ExploreCard dest={dest} onViewAll={() => handleViewDest(dest)} />
              </Col>
            ))}
          </Row>
        </>
      )}

      {/* 规划结果：怎么去 */}
      {!loading && mode === 'plan' && hasPlanResults && (
        <div>
          <div style={{
            marginBottom: 12, color: 'var(--label-2)', display: 'flex',
            justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap',
          }}>
            <span>
              <Button
                type="link"
                size="small"
                style={{ padding: 0, marginRight: 8 }}
                onClick={() => {
                  // 从"某条航线"退回"能去哪"：清空目的地再查一次
                  form.setFieldValue('destination', undefined);
                  form.submit();
                }}
              >
                ← 换个目的地
              </Button>
              共 {isRoundTrip ? roundTripRoutes.length : oneWayRoutes.length} 个方案
              {isRoundTrip ? `（往返，已按${SORT_LABELS[sortBy] || '请假成本优先'}排序）` : '（单程）'}
              {snapshotAge !== null && (
                <Tag color="default" style={{ marginLeft: 8 }}>
                  {formatAge(snapshotAge)}的缓存数据
                </Tag>
              )}
            </span>
            <Space size={8}>
              <Space size={4}>
                <span style={{ fontSize: '0.75rem' }}>停留</span>
                <Select
                  size="small"
                  style={{ width: 96 }}
                  value={maxStayDays}
                  options={STAY_OPTIONS}
                  onChange={(v) => {
                    form.setFieldValue('maxStayDays', v);
                    form.submit();
                  }}
                />
              </Space>
              <Space size={4}>
                <span style={{ fontSize: '0.75rem' }}>排序</span>
                <Select
                  size="small"
                  style={{ width: 120 }}
                  value={sortBy}
                  options={SORT_OPTIONS}
                  onChange={(v) => {
                    form.setFieldValue('sortBy', v);
                    form.submit();
                  }}
                />
              </Space>
              <Button size="small" icon={<ShareAltOutlined />} onClick={openShare}>
                分享
              </Button>
            </Space>
          </div>
          <Row gutter={[12, 12]}>
            {isRoundTrip
              ? roundTripRoutes.map((rt, idx) => (
                  <Col key={idx} xs={24} sm={12} lg={8}>
                    <RoundTripCard result={rt} index={idx + 1} />
                  </Col>
                ))
              : oneWayRoutes.map((route, idx) => (
                  <Col key={idx} xs={24} sm={12} lg={8}>
                    <Card
                      size="small"
                      style={{ height: '100%' }}
                      title={
                        <Space>
                          <span style={{ color: 'var(--label-2)', fontSize: '0.75rem' }}>#{idx + 1}</span>
                          {route.transferCount === 0
                            ? <Tag color="green" style={{ margin: 0 }}>直飞</Tag>
                            : <Tag color="blue" style={{ margin: 0 }}>{route.transferCount} 次中转</Tag>
                          }
                          <Tag icon={<ClockCircleOutlined />} color="default" style={{ margin: 0 }}>
                            {formatDuration(route.totalDuration)}
                          </Tag>
                        </Space>
                      }
                    >
                      <RouteTimeline route={route} color="blue" />
                    </Card>
                  </Col>
                ))
            }
          </Row>
        </div>
      )}

      {!loading && !hasResults && (
        <Card>
          <Empty
            description={
              !searched
                ? '选择出发地和日期，看看能飞去哪儿（目的地留空）'
                : mode === 'explore'
                  ? '这个日期区间没有找到可往返的目的地，换个日期试试'
                  : '没找到方案：换个日期或目的地，或把目的地留空看看能去哪'
            }
          />
        </Card>
      )}

      {/* 数据说明：海航给的是计划时刻，座位随时可能没了 */}
      {searched && dataFreshness && (
        <div style={{ marginTop: 20, paddingTop: 10, borderTop: '1px solid var(--separator)', color: 'var(--label-2)', fontSize: '0.75rem', lineHeight: 1.8 }}>
          航班数据更新于 {freshnessLabel(dataFreshness)}，为海航「随心飞」公开班表快照；实际余票请以海航 App 实时查询为准。
        </div>
      )}
      <ShareLinkModal
        open={Boolean(shareUrl)}
        title="分享行程"
        summary={shareSummary}
        url={shareUrl}
        onClose={() => setShareUrl('')}
      />
    </div>
  );
}

// ─── 主页面 ────────────────────────────────────────────────

function RoutePlanner() {
  // 预设兜底：出发地/目的地下拉框不必等接口返回，冷启动期间也能选
  const [cities, setCities] = useState<string[]>(PRESET_CITIES);
  const [dateRange, setDateRange] = useState<{ minDate: string | null; maxDate: string | null }>({ minDate: null, maxDate: null });
  /** 库里最新爬取时间：海航给的是计划时刻，不是实时余票，得让用户知道数据有多旧 */
  const [freshness, setFreshness] = useState<string | null>(null);
  const [searchParams] = useSearchParams();

  // 从 URL params 解析初始参数（兼容紧凑分享参数和旧的长参数）
  const shareParams = normalizeShareParams(searchParams);
  const urlParams = {
    origin: shareParams.get('origin') || '',
    destination: shareParams.get('destination') || '',
    departureDate: shareParams.get('departureDate') || '',
    departureDateEnd: shareParams.get('departureDateEnd') || undefined,
    returnDate: shareParams.get('returnDate') || '',
    returnDateEnd: shareParams.get('returnDateEnd') || undefined,
    // tab 只用于兼容老链接，实际模式由"目的地是否为空"决定
    tab: shareParams.get('tab') || '',
    maxTransfers: shareParams.get('maxTransfers') || undefined,
    flightType: shareParams.get('flightType') || undefined,
    sortBy: shareParams.get('sortBy') || undefined,
    maxStayDays: shareParams.get('maxStayDays') || undefined,
  };

  useEffect(() => {
    type CitiesWindow = { all: string[]; minDate: string | null; maxDate: string | null };
    const CITIES_KEY = snapshotKey('cities-window', {});

    const apply = (all: string[], minDate: string | null, maxDate: string | null) => {
      if (all.length) setCities(prev => mergeOriginOptions(prev, all));
      // minDate 决定"去程/返程"默认区间，进而决定探索查询的缓存键——
      // 后端冷启动时先用手上的窗口把日期定下来，才能命中上一次的结果快照
      if (minDate && maxDate) setDateRange({ minDate, maxDate });
    };

    // 先用本地快照把城市和日期窗口定下来，接口回来后再覆盖
    const cached = readSnapshot<CitiesWindow>(CITIES_KEY, SNAPSHOT_TTL_MS);
    if (cached) apply(cached.data.all, cached.data.minDate, cached.data.maxDate);

    getDataFreshness()
      .then(r => setFreshness(r.crawledAt))
      .catch(() => {});

    getAvailableCities()
      .then(({ cityList, origins, destinations, minDate, maxDate }) => {
        // 优先使用城市维度列表（北京/上海各出现一次），兼容旧接口
        const all = cityList?.length
          ? cityList
          : Array.from(new Set([...origins, ...destinations])).sort();
        apply(all, minDate, maxDate);
        writeSnapshot(CITIES_KEY, { all, minDate, maxDate });
      })
      .catch(() => {});
  }, []);

  return (
    <div style={{ padding: '0 4px' }}>
      <TripTab cities={cities} urlParams={urlParams} dateRange={dateRange} dataFreshness={freshness} />
    </div>
  );
}

export default RoutePlanner;
