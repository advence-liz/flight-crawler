import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Modal, Space, Spin, Table } from 'antd';
import { useNavigate } from 'react-router-dom';
import { cleanupDatabaseCheckpoints, getDatabaseBudget, SiteRequestError,
  type CleanupReport, type DatabaseBudgetSnapshot, type CheckpointCleanupRequest } from '@/api/site-auth';
import { useAccountPage } from '@/hooks/useSiteSession';
import styles from './Analytics.module.css';

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const bytes = (value?: number) => finite(value) && value >= 0 ? `${value.toLocaleString()} B` : '不可用';
const count = (value?: number) => finite(value) && value >= 0 ? value.toLocaleString() : '不可用';
const timestamp = (value?: string) => value && Number.isFinite(Date.parse(value)) ? value : '不可用';
const levelLabels = { ok: '正常', warning: '警告', critical: '严重', unknown: '未知' };
const reportLabels = { ok: '完成', partial: '部分完成', failed: '失败' };
function cleanupStatus(target: CleanupReport['targets'][number]) {
  if (target.status === 'unavailable') return '不可用';
  const status = target.skipped ? '跳过' : '可用';
  const diagnostics = target.diagnostics;
  if (!diagnostics) return status;
  if ('passSkipReason' in diagnostics) return `${status} · ${diagnostics.passSkipReason === 'busy' ? '维护锁忙碌' : 'checkpoint 表缺失'}`;
  const labels = {
    candidateThreads: '候选线程', inspectedThreads: '已检查线程', inspectedCheckpoints: '已检查 checkpoint',
    busyThreads: '忙碌', malformedThreads: '格式异常', unsupportedThreads: '不支持', oversizedThreads: '超大',
    noEligibleThreads: '无可删项', deferredThreads: '批次上限暂缓',
  };
  return `${status} · 本批 ${Object.entries(labels).map(([key, label]) => `${label}：${count(diagnostics[key as keyof typeof labels])}`).join(' · ')}`;
}
function CleanupResult({ report, title }: { report: CleanupReport; title: string }) {
  return <section><h2>{title}</h2>
    <p>{timestamp(report.at)} · {report.dryRun ? '预览（未删除）' : '执行结果'} · {reportLabels[report.status]}</p>
    {report.status !== 'ok' && <Alert showIcon type="warning" message="部分目标不可用或清理失败；请核对各目标，不代表全部成功。" />}
    <Table size="small" rowKey="id" dataSource={report.targets} pagination={false} scroll={{ x: 760 }} columns={[
      { title: '数据库', dataIndex: 'id' }, { title: '用途', dataIndex: 'roles', render: (roles: string[]) => roles.join(' / ') },
      { title: '状态', dataIndex: 'status', render: (_: string, target: CleanupReport['targets'][number]) => cleanupStatus(target) },
      ...(['threads', 'checkpoints', 'blobs', 'writes'] as const).map(key => ({ title: key, dataIndex: key,
        render: (value: number, target: CleanupReport['targets'][number]) => target.status === 'unavailable' || target.skipped ? '不可用 / 跳过' : count(value) })),
    ]} />
  </section>;
}

export default function DatabaseBudget() {
  const [snapshot, setSnapshot] = useState<DatabaseBudgetSnapshot>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [report, setReport] = useState<CleanupReport>();
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const busy = useRef(false);
  const preview = useRef<CleanupReport>();
  const operation = useRef<AbortController>();
  const modal = useRef<ReturnType<typeof Modal.confirm>>();
  const navigate = useNavigate();
  const { accountSession } = useAccountPage();
  const clearSession = accountSession.clearSession;
  // Keep shared session handlers current without turning renders into automatic GETs.
  const auth = useRef({ clearSession, navigate });
  auth.current = { clearSession, navigate };

  function authFailure(failure: unknown) {
    const status = failure instanceof SiteRequestError ? failure.status : undefined;
    if (status !== 401 && status !== 403) return false;
    setSnapshot(undefined); setReport(undefined); preview.current = undefined;
    auth.current.clearSession(); auth.current.navigate('/account', { replace: true });
    return true;
  }
  const failureHandler = useRef(authFailure);
  failureHandler.current = authFailure;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(''); setSnapshot(undefined); setReport(undefined); preview.current = undefined;
    void getDatabaseBudget(controller.signal).then(value => {
      if (!controller.signal.aborted) setSnapshot(value);
    }).catch(failure => {
      if (!controller.signal.aborted && !failureHandler.current(failure)) setError('数据库读取失败，请手动刷新重试。失败不代表用量为零或数据库健康。');
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [refresh]);
  useEffect(() => () => { operation.current?.abort(); modal.current?.destroy(); }, []);

  async function cleanup(input: CheckpointCleanupRequest) {
    if (busy.current || loading || !snapshot?.enabled || snapshot.policy.enabled === false) return;
    if (input.mode === 'apply' && !preview.current) return;
    busy.current = true; setPending(true); setError(''); preview.current = undefined; setReport(undefined);
    const controller = new AbortController(); operation.current = controller;
    try {
      const result = await cleanupDatabaseCheckpoints(input, controller.signal);
      if (controller.signal.aborted) return;
      setReport(result);
      if (input.mode === 'preview' && result.dryRun && result.status !== 'failed') preview.current = result;
    } catch (failure) {
      if (!controller.signal.aborted && !failureHandler.current(failure)) setError('清理请求失败，未能确认结果。执行请求可能已经生效；请手动刷新核对最后清理记录，再重新预览，不要直接重复执行。');
    } finally { busy.current = false; if (!controller.signal.aborted) setPending(false); }
  }
  const canApply = !!preview.current && preview.current.targets.some(target => target.status === 'ok' && !target.skipped && target.checkpoints > 0);
  function confirmCleanup() {
    if (!canApply || pending || confirming || loading || !snapshot?.enabled || snapshot.policy.enabled === false) return;
    setConfirming(true);
    modal.current = Modal.confirm({ title: '确认删除旧 checkpoint 版本？',
      content: `只删除超过 ${count(snapshot.policy.minAgeHours)} 小时且不属于每个线程/命名空间最新 ${count(snapshot.policy.keepLatest)} 个版本的 checkpoint。此操作不可撤销；预览不是锁定快照，实际数量可能变化。`,
      okText: '确认删除', cancelText: '取消', okButtonProps: { danger: true },
      onCancel: () => setConfirming(false),
      onOk: async () => { try { await cleanup({ mode: 'apply', confirm: 'prune-checkpoints' }); } finally { setConfirming(false); } },
    });
  }
  return <main className={styles.page}>
    <h1>数据库预算</h1>
    <p>仅管理员可查看当前 PostgreSQL 数据库的存储采样与 checkpoint 清理；不是 Neon 项目总用量，也不是实际账单。</p>
    <Space wrap className={styles.filters}><Button loading={loading} disabled={pending || confirming} onClick={() => setRefresh(value => value + 1)}>刷新</Button></Space>
    <Alert type="info" showIcon message="平台用量不可用：CU-hours（计算）UNKNOWN · egress（出站流量）UNKNOWN"
      description="请在 Neon 平台 Usage 查看项目总用量与实际计费。本页不能推算免费套餐剩余额度；数据库存储预算是配置阈值，不是套餐承诺。" />
    {error && <Alert type="error" showIcon message={error} />}
    {loading && <div role="status"><Spin /> 正在读取数据库用量</div>}
    {snapshot && <>
      {(!snapshot.enabled || snapshot.policy.enabled === false) && <Alert type="warning" showIcon message="数据库预算维护未启用；不执行清理。可用采样仍仅代表当前数据库。" />}
      <section><h2>配置的存储阈值</h2><p>预算 {bytes(snapshot.limits.budgetBytes)} · 警告 {bytes(snapshot.limits.warningBytes)} · 严重 {bytes(snapshot.limits.criticalBytes)}</p>
        <p>每个数据库独立对照相同阈值；共享用途按数据库 ID 合并展示，不相加为 Neon 项目总量。仅手动刷新，不轮询。</p>
      </section>
      {snapshot.databases.length === 0 && <Alert type="warning" showIcon message="暂无数据库采样，无法判断存储健康状态。" />}
      {snapshot.databases.map(database => {
        const available = database.status === 'ok' && finite(database.bytes) && database.bytes >= 0;
        const level = available ? database.level : 'unknown';
        return <section key={database.id}><h2>{database.id} · {database.roles.join(' / ')}</h2>
          <p>当前存储：{available ? bytes(database.bytes) : '不可用'} · 状态：{levelLabels[level] ?? '未知'} · 采样时间：{timestamp(database.sampledAt)}</p>
          {!available && <Alert type="warning" showIcon message="数据库或字节指标不可用，不能视为零用量或健康。" />}
          <h3>占用最大的表</h3>
          <Table size="small" rowKey={row => `${row.schema}.${row.table}`} dataSource={database.tables} pagination={{ pageSize: 10, hideOnSinglePage: true }} scroll={{ x: 440 }}
            locale={{ emptyText: '暂无表大小采样' }} columns={[{ title: 'Schema', dataIndex: 'schema' }, { title: '表', dataIndex: 'table' }, { title: '存储', dataIndex: 'bytes', render: bytes }]} />
          <h3>采样历史与增长预测</h3>
          <p>日增长：{available && finite(database.growthBytesPerDay) ? `${database.growthBytesPerDay.toLocaleString()} B / 天` : '不可用'} · 达到配置预算：{available && finite(database.daysToBudget) && database.daysToBudget >= 0 ? `${database.daysToBudget.toLocaleString()} 天` : '不可用'}</p>
          <p>预测仅根据有限历史采样线性外推；写入、清理和存储回收会改变增长，不是容量保证或费用预测。缺少指标时不估算。</p>
          <Table size="small" rowKey="at" dataSource={database.history} pagination={{ pageSize: 5, hideOnSinglePage: true }} scroll={{ x: 440 }}
            locale={{ emptyText: '暂无历史采样，预测不可用' }} columns={[{ title: '采样时间', dataIndex: 'at', render: timestamp }, { title: '存储', dataIndex: 'bytes', render: bytes }]} />
        </section>;
      })}
      <section><h2>Checkpoint 版本清理</h2>
        <p>只删除超过 {count(snapshot.policy.minAgeHours)} 小时、且位于每个线程/命名空间最新 {count(snapshot.policy.keepLatest)} 个版本之外的 checkpoint。业务历史、已保存计划、金额账本、个人偏好和 stream tombstones 均不删除。</p>
        <p>服务端策略：最小年龄 {count(snapshot.policy.minAgeHours)} 小时，保留最新 {count(snapshot.policy.keepLatest)} 个；每批最多 {count(snapshot.policy.maxThreads)} 个线程 / {count(snapshot.policy.maxCheckpoints)} 个 checkpoint；计划频率 {snapshot.policy.schedule === 'daily' ? '每日' : '未知'}。</p>
        <p>读取本页不会触发清理。先预览，再明确确认执行；预览与执行之间数据可能变化。删除版本不保证 PostgreSQL 文件立即缩小。</p>
        <Space wrap><Button disabled={loading || pending || confirming || !snapshot.enabled || snapshot.policy.enabled === false} loading={pending} onClick={() => void cleanup({ mode: 'preview' })}>预览清理</Button>
          <Button danger disabled={!canApply || loading || pending || confirming || !snapshot.enabled || snapshot.policy.enabled === false} onClick={confirmCleanup}>确认执行清理</Button></Space>
      </section>
      {report && <CleanupResult report={report} title={report.dryRun ? '本次预览' : '执行结果'} />}
      {snapshot.lastCleanup && <CleanupResult report={snapshot.lastCleanup} title="最后清理记录（刷新时采样）" />}
    </>}
  </main>;
}
