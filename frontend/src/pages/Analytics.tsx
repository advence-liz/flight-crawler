import { useEffect, useState } from 'react';
import { Alert, Button, DatePicker, Space, Spin, Table } from 'antd';
import dayjs from 'dayjs';
import { getAnalyticsSummary, type AnalyticsSummary } from '@/api/analytics';
import { getFeatureUsage, type FeatureUsageRow } from '@/api/usage';
import styles from './Analytics.module.css';

const PAGE_LABELS: Record<string, string> = {
  '/destination': '目的地查询', '/route-planner': '行程规划', '/flight-map': '航线地图',
  '/guide': '使用指南', '/account': '我的账号',
};
const DIMENSION_LABELS: Record<string, string> = {
  city_search: '城市搜索', ai_chat: 'AI 对话', mcp: 'MCP 航班查询', route_plan: '路线规划',
};
const AI_CHAT_KEY_LABELS: Record<string, string> = {
  conversation: '普通对话', guest: '游客体验', chat: '对话', lab: '实验室',
};
const fmtBeijing = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Date(d.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 16).replace('T', ' ');
};
const today = () => new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
const countColumns = [
  { title: 'PV（浏览次数）', dataIndex: 'pv', key: 'pv' },
  { title: 'UV（独立浏览器）', dataIndex: 'uv', key: 'uv' },
];
const usageColumns = [
  { title: '维度', dataIndex: 'dimension', key: 'dimension', render: (dimension: string) => DIMENSION_LABELS[dimension] || dimension },
  { title: '键', dataIndex: 'key', key: 'key', render: (key: string, row: FeatureUsageRow) => row.dimension === 'ai_chat' ? (AI_CHAT_KEY_LABELS[key] || key) : key },
  { title: '次数', dataIndex: 'count', key: 'count', render: (count: number) => count.toLocaleString() },
  { title: '最近使用（北京时间）', dataIndex: 'lastSeenAt', key: 'lastSeenAt', render: (lastSeenAt: string) => fmtBeijing(lastSeenAt) },
];

export default function Analytics() {
  const [range, setRange] = useState<[string, string]>(() => [dayjs(today()).subtract(6, 'day').format('YYYY-MM-DD'), today()]);
  const [summary, setSummary] = useState<AnalyticsSummary>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [startDate, endDate] = range;
  const [usage, setUsage] = useState<FeatureUsageRow[]>([]);
  const [usageError, setUsageError] = useState('');
  const [usageLoading, setUsageLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    setUsageLoading(true); setUsageError('');
    getFeatureUsage(controller.signal).then(result => {
      if (!controller.signal.aborted) setUsage(result.rows ?? []);
    }).catch((failure: { code?: string; response?: { status?: number } }) => {
      if (controller.signal.aborted) return;
      if (failure.response?.status === 503) setUsageError('功能使用统计暂不可用（未配置统计数据库）。');
      else if (failure.code === 'ECONNABORTED') setUsageError('功能使用统计查询超时，请稍后重试。');
      else setUsageError('暂时无法读取功能使用统计，请重试。');
    }).finally(() => { if (!controller.signal.aborted) setUsageLoading(false); });
    return () => controller.abort();
  }, [refresh]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(''); setSummary(undefined);
    getAnalyticsSummary(startDate, endDate, controller.signal).then(result => {
      if (!controller.signal.aborted) setSummary(result);
    }).catch((failure: { code?: string; response?: { status?: number; data?: { code?: string } } }) => {
      if (controller.signal.aborted) return;
      if (failure.response?.data?.code === 'ANALYTICS_DISABLED') {
        setError('访问统计未启用。请管理员确认后端 ANALYTICS_ENABLED=true 且 NODE_ENV=production。');
      } else if (failure.response?.status === 503) {
        setError('统计服务暂时不可用，请稍后重试。当前请求失败不代表统计未启用。');
      } else if (failure.code === 'ECONNABORTED') {
        setError('统计查询超时，请稍后重试。');
      } else {
        setError('暂时无法读取访问统计，请重试。');
      }
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [startDate, endDate, refresh]);

  return <main className={styles.page}>
    <h1>访问统计</h1>
    <p>查看生产网站的页面访问。日期按北京时间统计，最多查询最近 90 天。</p>
    <Space wrap className={styles.filters}>
      <DatePicker.RangePicker aria-label="统计日期范围" allowClear={false}
        value={[dayjs(startDate), dayjs(endDate)]}
        disabledDate={date => date.format('YYYY-MM-DD') > today() || date.format('YYYY-MM-DD') < dayjs(today()).subtract(89, 'day').format('YYYY-MM-DD')}
        onChange={dates => { if (dates?.[0] && dates[1]) setRange([dates[0].format('YYYY-MM-DD'), dates[1].format('YYYY-MM-DD')]); }} />
      <Button loading={loading} onClick={() => setRefresh(value => value + 1)}>刷新</Button>
    </Space>
    {error && <Alert type="error" showIcon message={error} action={<Button onClick={() => setRefresh(value => value + 1)}>重试</Button>} />}
    {loading && <div role="status"><Spin /> 正在读取访问统计</div>}
    {summary && <>
      <p className={styles.total} aria-label="所选日期总计">{summary.startDate} 至 {summary.endDate}：<strong>PV {summary.pv.toLocaleString()}</strong> · <strong>UV {summary.uv.toLocaleString()}</strong></p>
      {summary.pv === 0 && <Alert type="info" showIcon message="所选日期暂无访问记录。统计从功能上线后开始累积。" />}
      <section><h2>每日访问</h2>
        <Table size="small" rowKey="date" dataSource={summary.daily} columns={[{ title: '日期', dataIndex: 'date', key: 'date' }, ...countColumns]}
          pagination={{ pageSize: 10, hideOnSinglePage: true }} scroll={{ x: 420 }} locale={{ emptyText: '暂无访问记录' }} />
      </section>
      <section><h2>热门页面</h2>
        <Table size="small" rowKey="path" dataSource={summary.pages} columns={[{ title: '页面', dataIndex: 'path', key: 'path', render: (path: string) => PAGE_LABELS[path] || path }, ...countColumns]}
          pagination={false} scroll={{ x: 420 }} locale={{ emptyText: '暂无访问记录' }} />
      </section>
      <section><h2>访问来源</h2>
        <p>仅记录进入网站时的外部来源域名；未提供来源和站内导航记为直接 / 站内访问。</p>
        <Table size="small" rowKey="referrer" dataSource={summary.sources} columns={[{ title: '来源域名', dataIndex: 'referrer', key: 'referrer', render: (referrer: string) => referrer || '直接 / 站内访问' }, ...countColumns]}
          pagination={{ pageSize: 10, hideOnSinglePage: true }} scroll={{ x: 420 }} locale={{ emptyText: '暂无访问记录' }} />
      </section>
    </>}
    <section>
      <h2>功能使用统计</h2>
      <p>各功能维度的累计使用次数，用于观测城市热度、AI 对话、MCP 与路线规划用量。</p>
      {usageError && <Alert type="error" showIcon message={usageError} />}
      {usageLoading && <div role="status"><Spin /> 正在读取功能使用统计</div>}
      {!usageLoading && !usageError && <Table size="small" rowKey={row => `${row.dimension}:${row.key}`} dataSource={usage}
        columns={usageColumns} pagination={false} scroll={{ x: 560 }} locale={{ emptyText: '暂无使用记录' }} />}
    </section>
    <aside className={styles.note}>
      <h2>统计口径</h2>
      <p>PV 是页面进入次数，刷新也计入；仅查询参数变化不重复计数。UV 按随机浏览器标识去重，所选日期的总 UV 不是每日 UV 相加。</p>
      <p>同一人换设备、使用无痕窗口或清除本地存储，会被视为不同访客。统计不包含本地开发、后台管理页面和启用 Do Not Track 的浏览器；广告拦截或网络失败可能造成漏记。</p>
      <p>访问记录保留 90 天。不上报姓名、邮箱、手机号、IP、查询参数或用户对话。</p>
    </aside>
  </main>;
}
