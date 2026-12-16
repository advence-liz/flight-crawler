import { useEffect, useState } from 'react';
import { Alert, Button, Card, Space, Spin, Table, Typography } from 'antd';
import { getTripCosts } from '@/api/site-auth';
import { costActorLabel, costSourceLabel, formatNanoCny, questionCostText, type AllTripCosts, type TripCostSummary } from '@/api/trip-cost';

export function CostSummaryDetails({ summary }: { summary: TripCostSummary }) {
  if (!summary.questionCount) return <p>暂无已关联的问题记录。历史记录不会补计为零成本。</p>;
  return <>
    <p>{summary.questionCount} 个问题 · 已知费用 {formatNanoCny(summary.totalEstimatedNanoCny)} · 预算计入 {formatNanoCny(summary.totalAccountedNanoCny)}</p>
    <p>平均每题 {formatNanoCny(summary.averageEstimatedNanoCny)}（仅 {summary.settledQuestionCount} 个已结算问题）</p>
    {!!summary.unknownQuestionCount && <p>{summary.unknownQuestionCount} 个问题用量未确认，不计入均价，也不视为免费。</p>}
    {!!summary.pendingQuestionCount && <p>{summary.pendingQuestionCount} 个问题仍在结算中，不计入均价。</p>}
  </>;
}

// Mounted only on the existing admin route; the API independently enforces AdminGuard.
export default function TripCostStatistics() {
  const [data, setData] = useState<AllTripCosts>();
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setData(undefined); setError(false);
    void getTripCosts(controller.signal).then(value => {
      if (!controller.signal.aborted) {
        if (!value || typeof value.startDate !== 'string' || !value.user || !value.overall || !Array.isArray(value.questions)) throw new Error('Invalid cost statistics');
        setData(value);
      }
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [revision]);
  return <Card title="近 7 天模型成本（仅管理员）" extra={<Button size="small" onClick={() => setRevision(value => value + 1)}>刷新成本</Button>}>
    {error ? <Alert type="warning" showIcon message="无权读取或成本账本暂不可用，不能将缺失数据视为零成本。" /> : !data ? <Spin size="small" /> : <>
      <Typography.Text type="secondary">{data.startDate} 至 {data.endDate} · 北京时间</Typography.Text>
      <Typography.Title level={5}>全站总费用</Typography.Title>
      <p>{data.overall.attempts} 次模型调用 · 已知费用 {formatNanoCny(data.overall.totalEstimatedNanoCny)} · 预算计入 {formatNanoCny(data.overall.totalAccountedNanoCny)}</p>
      <p>包含真实用户、游客体验、回归测试及未关联历史调用；未确认用量的调用仍保留预算计入，不视为免费。</p>
      <Typography.Title level={5}>真实用户整体</Typography.Title><CostSummaryDetails summary={data.user} />
      <Typography.Title level={5}>回归测试（单列）</Typography.Title><CostSummaryDetails summary={data.regression} />
      <Typography.Title level={5}>按用户统计</Typography.Title>
      <Table rowKey="userId" size="small" dataSource={data.users} pagination={{ pageSize: 10, showSizeChanger: false }} scroll={{ x: 660 }}
        locale={{ emptyText: '暂无已关联的用户问题' }} columns={[
          { title: '用户 ID', dataIndex: 'userId', render: (id: string) => <span title={id}>{costActorLabel(id)}</span> },
          { title: '问题数', dataIndex: 'questionCount' },
          { title: '已知费用', dataIndex: 'totalEstimatedNanoCny', render: formatNanoCny },
          { title: '已结算均价', dataIndex: 'averageEstimatedNanoCny', render: formatNanoCny },
          { title: '未确认 / 结算中', render: (_, row) => `${row.unknownQuestionCount} / ${row.pendingQuestionCount}` },
        ]} />
      <Typography.Title level={5}>统计窗口内每个问题的费用</Typography.Title>
      <Table rowKey="questionId" size="small" dataSource={data.questions} pagination={{ pageSize: 10, showSizeChanger: false }} scroll={{ x: 760 }}
        locale={{ emptyText: '暂无已关联的问题明细' }} columns={[
          { title: '问题 ID', dataIndex: 'messageId', render: (id: string | null) => id ? <span title={id}>{id.slice(0, 12)}…</span> : '未记录' },
          { title: '用户 ID', dataIndex: 'userId', render: (id: string) => <span title={id}>{costActorLabel(id)}</span> },
          { title: '来源', render: (_, row) => costSourceLabel(row.source, row.userId) },
          { title: '费用与状态', dataIndex: 'cost', render: questionCostText },
          { title: '预算计入', render: (_, row) => formatNanoCny(row.cost.accountedNanoCny) },
        ]} />
      {data.questionDetailsTruncated && <p>只展示最近 200 个问题明细；上方整体和用户汇总仍覆盖完整统计窗口。</p>}
      <p>历史未关联模型调用：{data.historicalUnmappedAttemptCount} 次，不纳入问题或用户均价。可在「用户管理」按账号名称查看对应费用。</p>
      <Space direction="vertical" size={0} style={{ marginTop: 8 }}><Typography.Text type="secondary">每个问题统计本窗口内发生的回答、重试和摘要调用；旧问题在窗口内重试也纳入，窗口外费用不计入。重新加载同一问题不重复计数。</Typography.Text>
        <Typography.Text type="secondary">费用按供应商用量及当前费率估算，预算计入包含保守预留；不是供应商最终账单。不含服务器、数据库费用。</Typography.Text></Space>
    </>}
  </Card>;
}
