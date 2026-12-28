import { useState, useEffect, useRef, Fragment } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Card,
  Form,
  DatePicker,
  Button,
  Table,
  Space,
  message,
  Select,
  Tag,
  Modal,
  Row,
  Col,
  Spin,
  Tabs,
  Badge,
  Alert,
  Grid,
  Empty,
} from 'antd';
import {
  SearchOutlined,
  SwapOutlined,
  ArrowRightOutlined,
  AimOutlined,
  NodeIndexOutlined,
  ClockCircleOutlined,
  InfoCircleOutlined,
  CompassOutlined,
  ShareAltOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import axios from 'axios';
import dayjs from 'dayjs';
import {
  queryDestinations,
  DestinationResult,
  DestinationsResponse,
  getAvailableCities,
  getDataFreshness,
  queryRoundTripFlights,
  RoundTripFlights,
  Flight,
  RouteResult,
  discoverTransferDestinations,
  TransferRoundTripDest,
  TransferOneWayDest,
} from '@/api/flight';
import { getDefaultOrigin, setOriginCookie, getDefaultDateRange } from '@/utils/cookie';
import { PRESET_CITIES, mergeOriginOptions } from '@/utils/cities';
import { formatBeijingDateTime, formatFlightTime } from '@/utils/datetime';
import { readSnapshot, writeSnapshot, snapshotKey, formatAge } from '@/utils/snapshot-cache';
import { buildHashShareUrl, compactShareParams, normalizeShareParams } from '@/utils/share';
import CuteLoader from '@/components/CuteLoader';
import ShareLinkModal from '@/components/ShareLinkModal';
import styles from './DestinationQuery.module.css';

const { RangePicker } = DatePicker;

/** 结果快照有效期：航班数据每天更新一次，12 小时内复用没问题（命中后仍会后台刷新） */
const SNAPSHOT_TTL_MS = 12 * 60 * 60 * 1000;
const { useBreakpoint } = Grid;

// 部署重启窗口内，请求可能落到正在被替换的旧实例（连接被重置）或尚未就绪的新实例。
// 只对两类"可恢复失败"重试：
//   1. 网络层失败（连接重置/超时，没有收到 HTTP 响应）——短暂退避重试；
//   2. Render 免费实例休眠唤醒的 503（响应头 X-Render-Routing: hibernate-wake-error）——
//      实例正在冷启动，轮询等待唤醒即可成功，不算"接口报错"。
// 其余 HTTP 错误响应（如普通 503）说明服务在线但接口报错，重试无益，直接走既有的 includeReturn 降级。
function isTransientNetworkError(error: unknown): boolean {
  return axios.isAxiosError(error) && !error.response;
}

function isHibernateWakeError(error: unknown): boolean {
  return axios.isAxiosError(error)
    && error.response?.status === 503
    && error.response.headers?.['x-render-routing'] === 'hibernate-wake-error';
}

// 免费实例从休眠唤醒需冷启动（十几秒到几十秒）。唤醒期间代理可能仍返回 503（含不带
// 上述响应头的普通 503）或网络层失败，都视为"仍在唤醒"，继续等待；遇到其它错误立即抛出。
const HIBERNATE_WAKE_RETRY_DELAY_MS = 6000;
const HIBERNATE_WAKE_MAX_WAIT_MS = 45000;

async function pollUntilWoken(
  params: Parameters<typeof queryDestinations>[0],
  signal: AbortSignal | undefined,
  firstError: unknown,
): Promise<DestinationsResponse> {
  const deadline = Date.now() + HIBERNATE_WAKE_MAX_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, HIBERNATE_WAKE_RETRY_DELAY_MS));
    if (signal?.aborted) throw firstError;
    try {
      return await queryDestinations(params, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (axios.isAxiosError(error) && error.response && error.response.status !== 503) throw error;
    }
  }
  throw firstError;
}

async function queryDestinationsWithRetry(
  params: Parameters<typeof queryDestinations>[0],
  signal?: AbortSignal,
  attempts = 2,
): Promise<DestinationsResponse> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await queryDestinations(params, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (isHibernateWakeError(error)) return pollUntilWoken(params, signal, error);
      if (!isTransientNetworkError(error)) throw error;
      lastError = error;
      if (attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
        if (signal?.aborted) throw error;
      }
    }
  }
  throw lastError;
}

// ─── 类型定义 ────────────────────────────────────────────────

type UnifiedRow =
  | { kind: 'direct'; dest: DestinationResult }
  | { kind: 'transfer-rt'; item: TransferRoundTripDest }
  | { kind: 'transfer-ow'; item: TransferOneWayDest };

// ─── 移动端卡片视图组件 ──────────────────────────────────────

interface DestinationCardProps {
  row: UnifiedRow;
  onShowDetail: (dest: DestinationResult) => void;
  onShowTransferRoutes: (city: string) => void;
  onPlan: (city: string) => void;
}

function bestRouteSummary(routes: RouteResult[]): string | null {
  const best = routes.filter(x => x.transferCount > 0)[0];
  if (!best) return null;
  const via = best.segments.slice(0, -1).map(s => s.destination).join('、');
  return `经 ${via} · ${Math.floor(best.totalDuration / 60)}h${best.totalDuration % 60}m`;
}

function DestinationCard({ row, onShowDetail, onShowTransferRoutes, onPlan }: DestinationCardProps) {
  const city = row.kind === 'direct' ? row.dest.destination : row.item.city;
  const isDirect = row.kind === 'direct';
  const isTransferRT = row.kind === 'transfer-rt';
  const isTransferOW = row.kind === 'transfer-ow';
  const transferSummary = isTransferRT
    ? [bestRouteSummary(row.item.outboundRoutes), bestRouteSummary(row.item.returnRoutes)]
    : isTransferOW ? [bestRouteSummary(row.item.routes)] : [];

  return (
    <article className={styles.destCard}>
      <header className={styles.destHead}>
        <h3 className={styles.destCity}>{city}</h3>
        <div className={styles.destTags}>
          {isDirect && row.dest.hasReturn && (
            <Tag color="success" icon={<SwapOutlined />} style={{ margin: 0 }}>往返</Tag>
          )}
          {isDirect && !row.dest.hasReturn && (
            <Tag icon={<ArrowRightOutlined />} style={{ margin: 0 }}>单程</Tag>
          )}
          {isTransferRT && (
            <Tag color="orange" icon={<NodeIndexOutlined />} style={{ margin: 0 }}>中转往返</Tag>
          )}
          {isTransferOW && (
            <Tag color="orange" icon={<NodeIndexOutlined />} style={{ margin: 0 }}>中转单程</Tag>
          )}
        </div>
      </header>

      <div className={styles.legs}>
        {isDirect ? (
          <>
            <div className={styles.leg}>
              <span className={styles.legLabel}>✈ 去程</span>
              <span className={`${styles.legCount} ${styles.countPrimary}`}>
                {row.dest.flightCount} 班 · {row.dest.availableDates.length} 天
              </span>
              <span className={styles.legDates}>
                {row.dest.availableDates[0]} ~ {row.dest.availableDates[row.dest.availableDates.length - 1]}
              </span>
            </div>
            {row.dest.hasReturn && (
              <div className={styles.leg}>
                <span className={styles.legLabel}>↩ 返程</span>
                <span className={`${styles.legCount} ${styles.countSuccess}`}>
                  {row.dest.returnFlightCount} 班 · {row.dest.returnAvailableDates?.length} 天
                </span>
                <span className={styles.legDates}>
                  {row.dest.returnAvailableDates?.[0]} ~ {row.dest.returnAvailableDates?.[row.dest.returnAvailableDates.length - 1]}
                </span>
              </div>
            )}
          </>
        ) : (
          <>
            <div className={styles.leg}>
              <span className={styles.legLabel}>✈ 去程</span>
              <span className={`${styles.legCount} ${styles.countTransfer}`}>
                {isTransferRT ? row.item.outboundCount : row.item.routeCount} 条方案
              </span>
              {transferSummary[0] && <span className={styles.legRoute}>{transferSummary[0]}</span>}
            </div>
            {isTransferRT && (
              <div className={styles.leg}>
                <span className={styles.legLabel}>↩ 返程</span>
                <span className={`${styles.legCount} ${styles.countTransfer}`}>
                  {row.item.returnCount} 条方案
                </span>
                {transferSummary[1] && <span className={styles.legRoute}>{transferSummary[1]}</span>}
              </div>
            )}
          </>
        )}
      </div>

      {isDirect && row.dest.cardTypes.length > 0 && (
        <div className={styles.cardTypes}>
          {row.dest.cardTypes.map(type => (
            <Tag key={type} color={type === '666权益卡航班' ? 'blue' : 'green'} style={{ margin: 0, fontSize: '0.75rem' }}>
              {type.replace('权益卡航班', '')}
            </Tag>
          ))}
        </div>
      )}

      <footer className={styles.cardActions}>
        {isDirect && (
          <Button type="primary" onClick={() => onShowDetail(row.dest)}>
            查看详情
          </Button>
        )}
        {(isTransferRT || isTransferOW) && (
          <Button
            type="primary"
            className={styles.transferPrimary}
            icon={<NodeIndexOutlined />}
            onClick={() => onShowTransferRoutes(city)}
          >
            中转方案
          </Button>
        )}
        <Button icon={<AimOutlined />} onClick={() => onPlan(city)}>
          行程规划
        </Button>
      </footer>
    </article>
  );
}

// ─── 主页面 ──────────────────────────────────────────────────

type LandingPreview = {
  query: { origin: string; startDate: string; endDate: string; flightType: string };
  result: { destinations: DestinationResult[] };
  crawledAt: string;
};

declare global {
  interface Window { __flightLandingPreview?: LandingPreview }
}

function loadLandingPreview() {
  const preview = window.__flightLandingPreview;
  if (!preview || !['', '#/', '#/destination'].includes(window.location.hash) || window.location.search) return;
  const [start, end] = getDefaultDateRange();
  const age = Date.now() - Date.parse(preview.crawledAt);
  if (getDefaultOrigin() === preview.query.origin && start === preview.query.startDate && end === preview.query.endDate &&
      age >= 0 && age <= 24 * 60 * 60 * 1000) return preview;
}

function DestinationQuery() {
  const [landingPreview] = useState(loadLandingPreview);
  const [form] = Form.useForm();
  const watchedOrigin = Form.useWatch('origin', form);
  const originLabel = (typeof watchedOrigin === 'string' && watchedOrigin) || getDefaultOrigin();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const screens = useBreakpoint();
  const isMobile = !screens.md; // < 768px
  const [loading, setLoading] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [destinations, setDestinations] = useState<DestinationResult[]>(() => landingPreview?.result.destinations ?? []);
  const [dataFreshness, setDataFreshness] = useState<string | null>(() => landingPreview?.crawledAt ?? null);
  const [snapshotAge, setSnapshotAge] = useState<number | null>(() => landingPreview ? Date.now() - Date.parse(landingPreview.crawledAt) : null);
  const initialPreview = useRef(landingPreview);
  /** 首屏先出"仅去程"结果，返程信息在后台补——补齐前明确告知用户，避免误以为没有往返 */
  const [enrichingReturn, setEnrichingReturn] = useState(false);
  const [availableOrigins, setAvailableOrigins] = useState<string[]>([]);
  const [selectedDestination, setSelectedDestination] = useState<DestinationResult | null>(null);
  const [roundTripFlights, setRoundTripFlights] = useState<RoundTripFlights | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [isModalVisible, setIsModalVisible] = useState(false);
  const [shareUrl, setShareUrl] = useState('');
  const [shareSummary, setShareSummary] = useState('');

  // 中转方案 Modal 状态（点击气泡后弹出，直接用已有数据）
  const [transferModalCity, setTransferModalCity] = useState<string | null>(null);

  // 中转目的地分区状态
  const [transferRoundTrip, setTransferRoundTrip] = useState<TransferRoundTripDest[]>([]);
  const [transferOneWay, setTransferOneWay] = useState<TransferOneWayDest[]>([]);
  const [discoverTransferLoading, setDiscoverTransferLoading] = useState(false);
  const [transferDiscovered, setTransferDiscovered] = useState(false);
  const activeSearch = useRef<AbortController | null>(null);
  useEffect(() => () => activeSearch.current?.abort(), []);

  // 跳转到行程规划
  const goToPlan = (destination: string) => {
    const values = form.getFieldsValue();
    const [startDate, endDate] = values.dateRange || [];
    // 直飞目的地：可往返的传 returnDate，仅单程的不传（避免查往返查不到结果）
    const directDest = destinations.find(d => d.destination === destination);
    const isDirectFlight = !!directDest;
    const canReturn = directDest?.hasReturn ?? false;
    // 中转目的地：判断是否有往返中转方案
    const hasTransferReturn = validTransferRoundTrip.some(i => i.city === destination);
    const shouldIncludeReturn = canReturn || hasTransferReturn;
    const params = compactShareParams({
      tab: 'plan',
      origin: values.origin || '',
      destination,
      departureDate: startDate ? startDate.format('YYYY-MM-DD') : '',
      ...(endDate ? { departureDateEnd: endDate.format('YYYY-MM-DD') } : {}),
      // 往返：returnDate 用 startDate（最早可返程），returnDateEnd 用 endDate（最晚可返程）
      ...(shouldIncludeReturn && startDate ? { returnDate: startDate.format('YYYY-MM-DD') } : {}),
      ...(shouldIncludeReturn && endDate ? { returnDateEnd: endDate.format('YYYY-MM-DD') } : {}),
      maxTransfers: isDirectFlight ? '0' : '1',
      ...(values.flightType ? { flightType: values.flightType } : {}),
    });
    navigate(`/route-planner?${params.toString()}`);
  };

  const goToExplore = () => {
    const values = form.getFieldsValue();
    const [startDate, endDate] = values.dateRange || [];
    const start = startDate ? startDate.format('YYYY-MM-DD') : '';
    const end = endDate ? endDate.format('YYYY-MM-DD') : '';
    const params = compactShareParams({
      tab: 'explore',
      origin: values.origin || '',
      departureDate: start,
      departureDateEnd: end,
      returnDate: start,
      returnDateEnd: end,
      ...(values.flightType ? { flightType: values.flightType } : {}),
    });
    navigate(`/route-planner?${params.toString()}`);
  };

  useEffect(() => {
    // 优先读取 URL 参数（从行程规划页面返回、或打开分享链接时携带），兼容新旧短链格式
    const urlParams = normalizeShareParams(searchParams);
    const urlOrigin = urlParams.get('origin');
    const urlDepartureDate = urlParams.get('departureDate');
    const urlDepartureDateEnd = urlParams.get('departureDateEnd') || urlParams.get('returnDate');
    const urlFlightType = urlParams.get('flightType');

    form.setFieldValue('origin', urlOrigin || getDefaultOrigin());
    if (urlDepartureDate && urlDepartureDateEnd) {
      form.setFieldValue('dateRange', [dayjs(urlDepartureDate), dayjs(urlDepartureDateEnd)]);
    } else {
      const [defStart, defEnd] = getDefaultDateRange();
      form.setFieldValue('dateRange', [dayjs(defStart), dayjs(defEnd)]);
    }
    if (urlFlightType === '666权益卡航班' || urlFlightType === '2666权益卡航班') {
      form.setFieldValue('flightType', urlFlightType);
    }

    // 预设出发地先用着（首屏即可选），接口回来后只做并集补新机场，
    // 这样 Render 冷启动几十秒的空窗里用户也能直接查询
    setAvailableOrigins(PRESET_CITIES);
    // 预设已经够用时不必等接口：直接触发首屏查询，接口只负责补充增量
    form.submit();

    getAvailableCities()
      .then(cities => {
        // 合并城市级（北京）与机场级（北京首都/北京大兴）选项并去重，
        // 让出发地既能按城市一键查全部、也能精确选具体机场（后端 expandCityToAirports 两者都支持）
        const merged = Array.from(new Set([...(cities.cityList || []), ...(cities.origins || [])]));
        setAvailableOrigins(prev => mergeOriginOptions(prev, merged.length ? merged : (cities.origins || [])));
      })
      .catch(console.error);

    getDataFreshness()
      .then(freshness => setDataFreshness(freshness.crawledAt))
      .catch(() => {});
  }, []);

  const handleSearch = async (values: any) => {
    const [startDate, endDate] = values.dateRange;
    const queryParams = {
      origin: values.origin,
      startDate: startDate.format('YYYY-MM-DD'),
      endDate: endDate.format('YYYY-MM-DD'),
      flightType: values.flightType,
    };

    // Cancel the previous search so older responses cannot replace the current results.
    activeSearch.current?.abort();
    const { signal } = (activeSearch.current = new AbortController());
    setTransferRoundTrip([]);
    setTransferOneWay([]);
    setTransferDiscovered(false);
    setDiscoverTransferLoading(false);

    const snapshotK = snapshotKey('destinations', queryParams);
    const saved = readSnapshot<DestinationResult[]>(snapshotK, SNAPSHOT_TTL_MS);
    const preview = initialPreview.current;
    initialPreview.current = undefined;
    const previewQuery = preview?.query;
    const snapshot = preview && previewQuery && previewQuery.origin === queryParams.origin && previewQuery.startDate === queryParams.startDate &&
      previewQuery.endDate === queryParams.endDate && previewQuery.flightType === queryParams.flightType
      ? { data: preview.result.destinations, ageMs: Date.now() - Date.parse(preview.crawledAt) }
      : saved;
    const hasSnapshot = Boolean(snapshot?.data.length);
    setDestinations(snapshot?.data ?? []);
    setSnapshotAge(hasSnapshot && snapshot ? snapshot.ageMs : null);
    setLoading(!hasSnapshot);
    setEnrichingReturn(hasSnapshot && snapshot === saved);

    let hasResult = hasSnapshot;

    // The complete lookup is one small response (and has a server cache). Use the
    // one-way endpoint only as a fallback, not as a prerequisite on every search.
    try {
      const result = await queryDestinationsWithRetry({ ...queryParams, includeReturn: true }, signal);
      if (signal.aborted) return;
      setDestinations(result.destinations);
      hasResult = true;
      setSnapshotAge(null);
      setOriginCookie(values.origin);
      writeSnapshot(snapshotK, result.destinations);
      if (!hasSnapshot) message.success(`查询成功，共 ${result.totalCount} 个目的地`);
    } catch {
      if (signal.aborted) return;
      if (hasSnapshot) {
        message.warning('最新数据暂时没取到，先显示上次的结果');
      } else {
        try {
          const result = await queryDestinationsWithRetry({ ...queryParams, includeReturn: false }, signal);
          if (signal.aborted) return;
          setDestinations(result.destinations);
          hasResult = true;
          setOriginCookie(values.origin);
          message.warning('返程信息加载失败，仅显示去程数据');
        } catch {
          if (!signal.aborted) message.error('查询失败，请稍后重试（服务可能正在重启）');
          return;
        }
      }
    } finally {
      if (!signal.aborted) {
        setHasSearched(hasResult);
        setEnrichingReturn(false);
        setLoading(false);
      }
    }

    // Run the more expensive exploratory request after the direct results are ready.
    setDiscoverTransferLoading(true);
    try {
      const result = await discoverTransferDestinations({
        origin: queryParams.origin,
        departureDate: queryParams.startDate,
        endDate: queryParams.endDate,
        maxTransfers: 1,
      }, signal);
      if (signal.aborted) return;
      setTransferRoundTrip(result.roundTrip);
      setTransferOneWay(result.oneWay);
      setTransferDiscovered(true);
    } catch {
      // An unavailable transfer search does not hide the direct results.
    } finally {
      if (!signal.aborted) setDiscoverTransferLoading(false);
    }
  };

  const handleShowDetail = async (dest: DestinationResult) => {
    setSelectedDestination(dest);
    setIsModalVisible(true);
    setDetailLoading(true);
    try {
      const values = form.getFieldsValue();
      const [startDate, endDate] = values.dateRange;
      const flights = await queryRoundTripFlights({
        origin: values.origin,
        destination: dest.destination,
        startDate: startDate.format('YYYY-MM-DD'),
        endDate: endDate.format('YYYY-MM-DD'),
        flightType: values.flightType,
      });
      setRoundTripFlights(flights);
    } catch {
      message.error('加载航班详情失败');
    } finally {
      setDetailLoading(false);
    }
  };

  // 点击中转目的地气泡，弹出该城市的中转路线 Modal（直接用已有数据，无需再请求）
  const handleShowTransferRoutes = (city: string) => {
    setTransferModalCity(city);
  };

  const openShare = () => {
    const values = form.getFieldsValue();
    const origin = typeof values.origin === 'string' ? values.origin.trim() : '';
    const [startDate, endDate] = values.dateRange || [];
    if (!origin) {
      message.warning('请先选择出发地');
      return;
    }
    if (!startDate || !endDate) {
      message.warning('请先选择日期范围');
      return;
    }
    const departureDate = startDate.format('YYYY-MM-DD');
    const departureDateEnd = endDate.format('YYYY-MM-DD');
    const flightType = values.flightType || '2666权益卡航班';
    setShareSummary(`分享当前查询条件：从 ${origin} 出发 · ${departureDate} ~ ${departureDateEnd} · 权益卡 ${flightType.replace('权益卡航班', '')}`);
    setShareUrl(buildHashShareUrl('/destination', {
      origin,
      departureDate,
      departureDateEnd,
      flightType,
    }));
  };

  // 统计
  const returnCount = destinations.filter(d => d.hasReturn).length;
  const oneWayCount = destinations.filter(d => !d.hasReturn).length;

  // 过滤掉「过滤直飞后无中转路线」的 item
  const validTransferRoundTrip = transferRoundTrip.filter(item =>
    item.outboundRoutes.some(r => r.transferCount > 0) &&
    item.returnRoutes.some(r => r.transferCount > 0),
  );
  const validTransferOneWay = transferOneWay.filter(item =>
    item.routes.some(r => r.transferCount > 0),
  );


  const flightDetailColumns: ColumnsType<Flight> = [
    { title: '航班号', dataIndex: 'flightNo', key: 'flightNo', width: 100 },
    {
      title: '出发时间',
      dataIndex: 'departureTime',
      key: 'departureTime',
      width: 120,
      render: (t: string) => formatFlightTime(t),
    },
    {
      title: '到达时间',
      dataIndex: 'arrivalTime',
      key: 'arrivalTime',
      width: 120,
      render: (t: string) => formatFlightTime(t),
    },
    {
      title: '权益卡',
      dataIndex: 'cardType',
      key: 'cardType',
      width: 140,
      render: (cardType: string) => (
        <Space>
          {cardType.split(',').map(t => t.trim()).map(type => (
            <Tag key={type} color={type === '666权益卡航班' ? 'blue' : 'green'}>
              {type.replace('权益卡航班', '')}
            </Tag>
          ))}
        </Space>
      ),
    },
  ];

  // 合并直飞 + 中转为统一数据
  const allRows: UnifiedRow[] = [
    ...destinations.map(d => ({ kind: 'direct' as const, dest: d })),
    ...validTransferRoundTrip.map(i => ({ kind: 'transfer-rt' as const, item: i })),
    ...validTransferOneWay.map(i => ({ kind: 'transfer-ow' as const, item: i })),
  ];

  const getCity = (r: UnifiedRow) =>
    r.kind === 'direct' ? r.dest.destination : r.item.city;

  const unifiedColumns: ColumnsType<UnifiedRow> = [
    {
      title: '目的地',
      width: 140,
      sorter: (a, b) => getCity(a).localeCompare(getCity(b)),
      render: (_, r) => {
        const city = getCity(r);
        if (r.kind === 'direct') {
          return (
            <div className={styles.cityCell}>
              <span className={styles.cityName}>{city}</span>
              {r.dest.hasReturn
                ? <Tag color="success" icon={<SwapOutlined />} style={{ margin: 0 }}>往返</Tag>
                : <Tag icon={<ArrowRightOutlined />} style={{ margin: 0 }}>单程</Tag>
              }
            </div>
          );
        }
        return (
          <div className={styles.cityCell}>
            <span className={styles.cityName}>{city}</span>
            <Tag color="orange" icon={<NodeIndexOutlined />} style={{ margin: 0 }}>
              {r.kind === 'transfer-rt' ? '中转往返' : '中转单程'}
            </Tag>
          </div>
        );
      },
    },
    {
      title: '去程',
      width: 160,
      sorter: (a, b) => {
        const ca = a.kind === 'direct' ? a.dest.flightCount : (a.kind === 'transfer-rt' ? a.item.outboundCount : a.item.routeCount);
        const cb = b.kind === 'direct' ? b.dest.flightCount : (b.kind === 'transfer-rt' ? b.item.outboundCount : b.item.routeCount);
        return ca - cb;
      },
      render: (_, r) => {
        if (r.kind === 'direct') {
          return (
            <div className={styles.cellStack}>
              <div>
                <span className={styles.countPrimary}>{r.dest.flightCount} 班</span>
                <span className={styles.cellMeta}>{r.dest.availableDates.length} 天</span>
              </div>
              <span className={styles.cellDates}>
                {r.dest.availableDates[0]} ~ {r.dest.availableDates[r.dest.availableDates.length - 1]}
              </span>
            </div>
          );
        }
        const routes = r.kind === 'transfer-rt'
          ? r.item.outboundRoutes.filter(x => x.transferCount > 0)
          : r.item.routes.filter(x => x.transferCount > 0);
        const best = routes[0];
        const count = r.kind === 'transfer-rt' ? r.item.outboundCount : r.item.routeCount;
        return best ? (
          <div className={styles.cellStack}>
            <span className={styles.countTransfer}>{count} 条方案</span>
            <span className={styles.cellDates}>
              经 {best.segments.slice(0, -1).map(s => s.destination).join('、')} · {Math.floor(best.totalDuration / 60)}h{best.totalDuration % 60}m
            </span>
          </div>
        ) : <span className={styles.emptyDash}>—</span>;
      },
    },
    {
      title: '返程',
      width: 160,
      sorter: (a, b) => {
        const ca = a.kind === 'direct' ? (a.dest.returnFlightCount ?? 0) : (a.kind === 'transfer-rt' ? a.item.returnCount : 0);
        const cb = b.kind === 'direct' ? (b.dest.returnFlightCount ?? 0) : (b.kind === 'transfer-rt' ? b.item.returnCount : 0);
        return ca - cb;
      },
      render: (_, r) => {
        if (r.kind === 'direct') {
          return r.dest.hasReturn ? (
            <div className={styles.cellStack}>
              <div>
                <span className={styles.countSuccess}>{r.dest.returnFlightCount} 班</span>
                <span className={styles.cellMeta}>{r.dest.returnAvailableDates?.length} 天</span>
              </div>
              <span className={styles.cellDates}>
                {r.dest.returnAvailableDates?.[0]} ~ {r.dest.returnAvailableDates?.[r.dest.returnAvailableDates.length - 1]}
              </span>
            </div>
          ) : <span className={styles.emptyDash}>—</span>;
        }
        if (r.kind === 'transfer-rt') {
          const routes = r.item.returnRoutes.filter(x => x.transferCount > 0);
          const best = routes[0];
          return best ? (
            <div className={styles.cellStack}>
              <span className={styles.countTransfer}>{r.item.returnCount} 条方案</span>
              <span className={styles.cellDates}>
                经 {best.segments.slice(0, -1).map(s => s.destination).join('、')} · {Math.floor(best.totalDuration / 60)}h{best.totalDuration % 60}m
              </span>
            </div>
          ) : <span className={styles.emptyDash}>—</span>;
        }
        return <span className={styles.emptyDash}>—</span>;
      },
    },
    {
      title: '权益卡',
      width: 120,
      render: (_, r) => {
        if (r.kind !== 'direct') return <span className={styles.emptyDash}>—</span>;
        return (
          <div className={styles.destTags}>
            {r.dest.cardTypes.map(type => (
              <Tag key={type} color={type === '666权益卡航班' ? 'blue' : 'green'} style={{ margin: 0, fontSize: '0.75rem' }}>
                {type.replace('权益卡航班', '')}
              </Tag>
            ))}
          </div>
        );
      },
    },
    {
      title: '操作',
      width: 170,
      render: (_, r) => {
        const city = getCity(r);
        return (
          <div className={styles.tableActions}>
            {r.kind === 'direct' && (
              <Button type="link" size="small" onClick={() => handleShowDetail(r.dest)}>详情</Button>
            )}
            {(r.kind === 'transfer-rt' || r.kind === 'transfer-ow') && (
              <Button type="link" size="small" className={styles.transferLink} icon={<NodeIndexOutlined />}
                onClick={() => handleShowTransferRoutes(city)}>
                方案
              </Button>
            )}
            <Button type="link" size="small" icon={<AimOutlined />} onClick={() => goToPlan(city)}>规划</Button>
          </div>
        );
      },
    },
  ];

  const tabItems = [
    {
      key: 'all',
      label: isMobile ? (
        <span>全部 <Badge count={allRows.length} color="var(--badge-neutral)" showZero /></span>
      ) : (
        <span>全部 <Badge count={allRows.length} color="var(--badge-neutral)" /></span>
      ),
      data: allRows,
    },
    {
      key: 'return',
      label: isMobile ? (
        <span>往返 <Badge count={returnCount} color="var(--badge-green)" showZero /></span>
      ) : (
        <span>直飞往返 <Badge count={returnCount} color="var(--badge-green)" /></span>
      ),
      data: allRows.filter(r => r.kind === 'direct' && r.dest.hasReturn),
    },
    {
      key: 'oneway',
      label: isMobile ? (
        <span>单程 <Badge count={oneWayCount} color="var(--badge-neutral)" showZero /></span>
      ) : (
        <span>直飞单程 <Badge count={oneWayCount} color="var(--badge-neutral)" /></span>
      ),
      data: allRows.filter(r => r.kind === 'direct' && !r.dest.hasReturn),
    },
    {
      key: 'transfer',
      label: isMobile ? (
        <span>
          中转{' '}
          {discoverTransferLoading
            ? <Spin size="small" style={{ marginLeft: 2 }} />
            : <Badge count={validTransferRoundTrip.length + validTransferOneWay.length} color="var(--badge-orange)" showZero />
          }
        </span>
      ) : (
        <span>
          中转可达{' '}
          {discoverTransferLoading
            ? <Spin size="small" style={{ marginLeft: 4 }} />
            : <Badge count={validTransferRoundTrip.length + validTransferOneWay.length} color="var(--badge-orange)" />
          }
        </span>
      ),
      data: allRows.filter(r => r.kind !== 'direct'),
    },
  ];

  const [activeTab, setActiveTab] = useState('all');

  return (
    <div className={styles.page}>
      <header className={styles.intro}>
        <div>
          <p className={styles.eyebrow}><CompassOutlined aria-hidden="true" /> 随心飞 · 目的地查询</p>
          <h1 className={styles.title}>从{originLabel}出发，能飞去哪？</h1>
          <p className={styles.subtitle}>选择出发地、日期范围和权益卡，查看直飞与中转可达的目的地。</p>
        </div>
        <div className={styles.introMetaStack}>
          <span className={`${styles.introMeta} ${styles.snapshotMeta}`}><InfoCircleOutlined aria-hidden="true" /> 公开班表快照 · 非实时余票</span>
          {dataFreshness && (
            <span className={`${styles.introMeta} ${styles.updatedMeta}`}>
              <ClockCircleOutlined aria-hidden="true" /> 航班数据更新于 {formatBeijingDateTime(dataFreshness)}（北京时间）
            </span>
          )}
        </div>
      </header>

      {/* 搜索表单 */}
      <Card className={styles.searchCard}>
        <Form
          form={form}
          layout="vertical"
          onFinish={handleSearch}
          initialValues={{
            flightType: '2666权益卡航班',
            dateRange: [dayjs(), dayjs().add(30, 'day')],
          }}
        >
          <Row gutter={[12, 12]} align="bottom">
            <Col xs={24} sm={12} md={5}>
              <Form.Item name="origin" label="出发地" rules={[{ required: true, message: '请选择出发地' }]}>
                <Select
                  placeholder="请选择出发地"
                  showSearch
                  filterOption={(input, option) =>
                    (option?.value?.toString() || '').toLowerCase().includes(input.toLowerCase())
                  }
                >
                  {availableOrigins.map(city => (
                    <Select.Option key={city} value={city}>{city}</Select.Option>
                  ))}
                </Select>
              </Form.Item>
            </Col>
            <Col xs={24} sm={24} md={9}>
              <Form.Item name="dateRange" label="日期范围" rules={[{ required: true, message: '请选择日期范围' }]}>
                <RangePicker
                  getPopupContainer={(trigger) => trigger.parentElement || document.body}
                  placement="bottomLeft"
                />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} md={4}>
              <Form.Item name="flightType" label="权益卡类型">
                <Select>
                  <Select.Option value="666权益卡航班">666</Select.Option>
                  <Select.Option value="2666权益卡航班">2666</Select.Option>
                </Select>
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} md={6}>
              <Form.Item label={isMobile ? undefined : ' '} colon={false}>
                <div style={{ display: 'flex', gap: 8 }}>
                  <Button
                    type="primary"
                    htmlType="submit"
                    icon={<SearchOutlined />}
                    loading={loading}
                    style={{ flex: 1 }}
                    className={styles.searchButton}
                  >
                    查询
                  </Button>
                  <Button icon={<ShareAltOutlined />} onClick={openShare} style={{ flex: 1 }} className={styles.searchButton}>
                    分享
                  </Button>
                </div>
              </Form.Item>
            </Col>
          </Row>
        </Form>
      </Card>

      {loading && destinations.length === 0 && (
        <Card className={styles.stateCard}>
          <CuteLoader text="正在获取航班数据..." />
        </Card>
      )}

      {!loading && hasSearched && allRows.length === 0 && (
        <Card className={styles.stateCard}>
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={discoverTransferLoading ? '正在搜索中转方案…' : '当前条件下暂无可用目的地'}
          />
          {!discoverTransferLoading && (
            <p className={styles.stateHint}>试试扩大日期范围，或切换权益卡类型后再查询。</p>
          )}
        </Card>
      )}

      {allRows.length > 0 && (
        <Card className={styles.resultsCard}>
          <div className={styles.summary}>
            <div className={styles.stat}>
              <span className={styles.statLabel}><SwapOutlined aria-hidden="true" /> 直飞往返</span>
              {enrichingReturn ? (
                <span className={styles.statPending}><Spin size="small" /> 统计中…</span>
              ) : (
                <span className={`${styles.statValue} ${styles.statGreen}`}>{returnCount}<small>个</small></span>
              )}
            </div>
            <div className={styles.stat}>
              <span className={styles.statLabel}><ArrowRightOutlined aria-hidden="true" /> 直飞单程</span>
              <span className={`${styles.statValue} ${styles.statMuted}`}>{oneWayCount}<small>个</small></span>
            </div>
            <div className={styles.stat}>
              <span className={styles.statLabel}>直飞合计</span>
              <span className={styles.statValue}>{destinations.length}<small>个</small></span>
            </div>
            <div className={styles.stat}>
              <span className={styles.statLabel}><NodeIndexOutlined aria-hidden="true" /> 中转可达</span>
              {discoverTransferLoading ? (
                <span className={styles.statPending}><Spin size="small" /> 搜索中…</span>
              ) : transferDiscovered ? (
                <span className={`${styles.statValue} ${styles.statOrange}`}>
                  {validTransferRoundTrip.length + validTransferOneWay.length}<small>个</small>
                </span>
              ) : (
                <span className={styles.statHintPending}>待查询</span>
              )}
            </div>
            <div className={styles.summaryAction}>
              <Button icon={<AimOutlined />} onClick={goToExplore}>行程规划</Button>
            </div>
          </div>

          {(snapshotAge !== null || enrichingReturn) && (
            <div className={styles.alerts}>
              {snapshotAge !== null && (
                <Alert
                  type="warning"
                  showIcon
                  message={`显示 ${formatAge(snapshotAge)}的航班快照（非实时余票）`}
                />
              )}
              {enrichingReturn && (
                <Alert
                  type="info"
                  showIcon
                  message="正在补充返程信息：往返标记和返程班次稍后更新，可先看去程结果"
                />
              )}
            </div>
          )}

          <Tabs
            className={styles.resultsTabs}
            activeKey={activeTab}
            onChange={setActiveTab}
            size="small"
            tabBarGutter={isMobile ? 12 : 24}
            items={tabItems.map(t => ({
              key: t.key,
              label: t.label,
              children: isMobile ? (
                // 移动端：卡片视图
                <div className={styles.mobileList}>
                  {loading && t.data.length === 0 ? (
                    <CuteLoader text="正在获取航班数据..." />
                  ) : t.data.length > 0 ? (
                    t.data.map(row => (
                      <DestinationCard
                        key={getCity(row)}
                        row={row}
                        onShowDetail={handleShowDetail}
                        onShowTransferRoutes={handleShowTransferRoutes}
                        onPlan={goToPlan}
                      />
                    ))
                  ) : (
                    <div className={styles.emptyTab}>暂无数据</div>
                  )}
                </div>
              ) : (
                // 桌面端：表格视图
                <div className={styles.tableWrap}>
                  <Table<UnifiedRow>
                    columns={unifiedColumns}
                    dataSource={t.data}
                    rowKey={r => getCity(r)}
                    size="small"
                    pagination={{ pageSize: 20, showSizeChanger: true, showTotal: total => `共 ${total} 个目的地` }}
                    loading={{ spinning: loading, indicator: <CuteLoader size={56} /> }}
                    scroll={{ x: 1000 }}
                  />
                </div>
              ),
            }))}
          />
        </Card>
      )}

      {/* 中转方案 Modal（直接使用已发现的数据，无需再请求） */}
      {(() => {
        const city = transferModalCity;
        const roundTripItem = transferRoundTrip.find(i => i.city === city);
        const oneWayItem = transferOneWay.find(i => i.city === city);
        const origin = form.getFieldValue('origin');

        const renderRoute = (route: RouteResult, label: string, color: string) => (
          <div className={`${styles.routeCard} ${color === 'orange' ? styles.routeCardOrange : styles.routeCardBlue}`}>
            <div className={styles.routeHead}>
              <div className={styles.routeMeta}>
                <Tag color={color} style={{ margin: 0 }}>{label}</Tag>
                <span className={styles.routeDuration}>
                  <ClockCircleOutlined aria-hidden="true" />
                  总耗时 {Math.floor(route.totalDuration / 60)}h{route.totalDuration % 60}m
                </span>
                <Tag color="orange" style={{ margin: 0 }}>{route.transferCount} 次中转</Tag>
              </div>
              <span className={styles.routeScore}>评分 {route.score.toFixed(1)}</span>
            </div>
            <div className={styles.routeSegments}>
              {route.segments.map((seg, si) => (
                <Fragment key={si}>
                  <div className={styles.segment}>
                    <div className={styles.segmentRoute}>{seg.origin} → {seg.destination}</div>
                    <div className={styles.segmentTimes}>
                      {seg.flightNo}&nbsp;
                      {new Date(seg.departureTime).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                      {' → '}
                      {new Date(seg.arrivalTime).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                    </div>
                    <div className={styles.segmentDuration}>飞行 {Math.floor(seg.duration / 60)}h{seg.duration % 60}m</div>
                  </div>
                  {si < route.layovers.length && (
                    <div className={styles.layover}>
                      <div aria-hidden="true">⏱</div>
                      <div>{route.layovers[si].city}</div>
                      <div>停 {Math.floor(route.layovers[si].duration / 60)}h{route.layovers[si].duration % 60}m</div>
                    </div>
                  )}
                </Fragment>
              ))}
            </div>
          </div>
        );

        return (
          <Modal
            title={
              <span className={styles.modalTitle}>
                <NodeIndexOutlined className={styles.modalTitleIcon} aria-hidden="true" />
                <span>中转方案：</span>
                <span>{origin}</span>
                <SwapOutlined className={styles.modalTitleIcon} aria-hidden="true" />
                <span>{city}</span>
              </span>
            }
            open={!!city}
            onCancel={() => setTransferModalCity(null)}
            width={screens.md ? 780 : '95%'}
            style={{ top: screens.md ? undefined : 20 }}
            footer={
              <Button
                type="primary"
                icon={<AimOutlined />}
                onClick={() => { setTransferModalCity(null); goToPlan(city!); }}
              >
                去行程规划
              </Button>
            }
          >
            {roundTripItem ? (
              <div>
                <h3 className={styles.routeSectionTitle}>
                  去程（共 {roundTripItem.outboundCount} 条，展示 Top {roundTripItem.outboundRoutes.length}）
                </h3>
                {roundTripItem.outboundRoutes.filter(r => r.transferCount > 0).map((r, i) => renderRoute(r, `去程 #${i + 1}`, 'orange'))}
                <h3 className={styles.routeSectionTitleMuted}>
                  返程（共 {roundTripItem.returnCount} 条，展示 Top {roundTripItem.returnRoutes.length}）
                </h3>
                {roundTripItem.returnRoutes.filter(r => r.transferCount > 0).map((r, i) => renderRoute(r, `返程 #${i + 1}`, 'orange'))}
              </div>
            ) : oneWayItem ? (
              <div>
                <h3 className={styles.routeSectionTitleMuted}>
                  去程（共 {oneWayItem.routeCount} 条，展示 Top {oneWayItem.routes.length}）
                </h3>
                {oneWayItem.routes.filter(r => r.transferCount > 0).map((r, i) => renderRoute(r, `去程 #${i + 1}`, 'blue'))}
                <p className={styles.stateHint} style={{ marginTop: 12 }}>无返程方案</p>
              </div>
            ) : (
              <div className={styles.emptyNote}>无中转方案数据</div>
            )}
          </Modal>
        );
      })()}

      {/* 往返航班详情 Modal */}
      <Modal
        title={
          <span className={styles.modalTitle}>
            <span>{form.getFieldValue('origin')}</span>
            <SwapOutlined className={styles.modalTitleIconGreen} aria-hidden="true" />
            <span>{selectedDestination?.destination}</span>
            {selectedDestination?.hasReturn
              ? <Tag color="success" style={{ margin: 0 }}>可往返</Tag>
              : <Tag color="default" style={{ margin: 0 }}>仅单程</Tag>
            }
          </span>
        }
        open={isModalVisible}
        onCancel={() => setIsModalVisible(false)}
        width={screens.md ? 1100 : '95%'}
        style={{ top: screens.md ? undefined : 20 }}
        footer={null}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          <div>
            <div className={`${styles.detailSectionTitle} ${styles.detailSectionTitleOutbound}`}>
              <span>✈ 去程：{form.getFieldValue('origin')} → {selectedDestination?.destination}</span>
              <span className={styles.detailCount}>
                共 {roundTripFlights?.outboundFlights?.length || 0} 班
              </span>
            </div>
            <Table
              columns={flightDetailColumns}
              dataSource={roundTripFlights?.outboundFlights || []}
              rowKey="id"
              loading={detailLoading}
              size="small"
              scroll={{ x: 480 }}
              pagination={{ pageSize: 5, showSizeChanger: false, showTotal: total => `共 ${total} 班` }}
            />
          </div>

          <div>
            <div className={`${styles.detailSectionTitle} ${styles.detailSectionTitleReturn}`}>
              <span>↩ 返程：{selectedDestination?.destination} → {form.getFieldValue('origin')}</span>
              <span className={styles.detailCount}>
                共 {roundTripFlights?.returnFlights?.length || 0} 班
              </span>
            </div>
            {roundTripFlights?.returnFlights?.length ? (
              <Table
                columns={flightDetailColumns}
                dataSource={roundTripFlights.returnFlights}
                rowKey="id"
                loading={detailLoading}
                size="small"
                scroll={{ x: 480 }}
                pagination={{ pageSize: 5, showSizeChanger: false, showTotal: total => `共 ${total} 班` }}
              />
            ) : (
              <div className={styles.emptyNote}>暂无返程航班</div>
            )}
          </div>
        </div>
      </Modal>
      <ShareLinkModal
        open={Boolean(shareUrl)}
        title="分享查询"
        summary={shareSummary}
        url={shareUrl}
        onClose={() => setShareUrl('')}
      />
    </div>
  );
}

export default DestinationQuery;
