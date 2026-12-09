import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Col, DatePicker, Form, Input, Row, Select, Space, Table, Tag, Typography } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { runAiTripLab, runGraphTripLab, SiteRequestError, type TripLabGraph, type TripLabInput } from '@/api/site-auth';
import type { AiTripResults, TripSearchCriteria } from '@/api/ai-trip';

type Fields = { origin: string; destination?: string; dates: [Dayjs, Dayjs]; card?: '666' | '2666'; maxTransfers: 0 | 1; returnDepartAfter?: string };
type AiRun = Awaited<ReturnType<typeof runAiTripLab>> & { durationMs: number };
type GraphRun = TripLabGraph & { requestMs: number; input: TripLabInput; prompt: string };
type Itinerary = AiTripResults['destinations'][number];
const covered = { none: '无覆盖', partial: '部分覆盖', full: '完整覆盖' };
const steps = { prepare: '校验条件', search: '查航班', rank: '规则排序', outside_coverage: '无覆盖', no_matches: '无匹配' } as Record<string, string>;
const titles: Partial<Record<keyof TripSearchCriteria, string>> = {
  origin: '出发地', destination: '目的地', startDate: '起始日期', endDate: '结束日期', card: '权益卡',
  maxTransfers: '中转上限', returnDepartAfter: '返程起飞下限', maxLeaveDays: '请假天数', minStayHours: '最短停留',
  maxStayHours: '最长停留', departureWeekday: '去程星期', arrivalWeekday: '返程星期', departAfter: '去程起飞下限',
  arriveBefore: '返程落地上限', excludeDestinations: '排除目的地', unresolved: '未解析约束',
};
const comparableValue = (value: unknown) => JSON.stringify(value === undefined || (Array.isArray(value) && !value.length) ? null : value);
const displayValue = (value: unknown) => comparableValue(value) === 'null' ? '—' : Array.isArray(value) ? value.join('、') : String(value);
const compareConditions = (input: TripLabInput, graph: TripSearchCriteria, ai?: TripSearchCriteria) =>
  (Object.keys(titles) as Array<keyof TripSearchCriteria>).map(key => ({ key, label: titles[key],
    original: displayValue(input[key as keyof TripLabInput]), graph: displayValue(graph[key]), ai: displayValue(ai?.[key]),
    differs: Boolean(ai && comparableValue(graph[key]) !== comparableValue(ai[key])) }))
    .filter(row => row.original !== '—' || row.graph !== '—' || row.ai !== '—');
const flightKey = (item: Itinerary) => JSON.stringify([item.bestOutbound, item.bestReturn].map(route =>
  route.segments.map(s => [s.flightNo, s.origin, s.destination, s.departureTime, s.arrivalTime])));
const wallTime = (stamp: string) => stamp.replace('T', ' ').slice(0, 16); // Flight DTOs encode Beijing wall time in UTC fields.

function selectionRows(rules: AiTripResults, baseline: AiTripResults) {
  const first = rules.destinations, second = baseline.destinations;
  return [...new Set([...first, ...second].map(item => item.city))].map(city => {
    const a = first.findIndex(item => item.city === city), b = second.findIndex(item => item.city === city);
    return { city, rules: a < 0 ? '未入选' : `第 ${a + 1} 名`, baseline: b < 0 ? '未入选' : `第 ${b + 1} 名`,
      difference: a < 0 || b < 0 ? '仅一侧入选' : flightKey(first[a]) !== flightKey(second[b]) ? '相同目的地，航班不同' : a !== b ? '同一行程，名次不同' : '相同' };
  });
}

function toPrompt(i: TripLabInput) {
  return `请查随心飞往返：${i.origin}出发，${i.destination ? `目的地${i.destination}` : '目的地不限'}，整趟旅行范围（含首尾）${i.startDate}至${i.endDate}，${i.card ? `${i.card}权益卡` : '权益卡不限'}，${i.maxTransfers ? '每方向最多中转一次' : '每方向只接受直飞'}。${i.returnDepartAfter ? `返程不早于北京时间${i.returnDepartAfter}起飞。` : '不限制返程起飞时刻。'}不要放宽这些条件。`;
}

function Results({ results }: { results?: AiTripResults }) {
  if (!results) return <Typography.Text type="secondary">没有执行航班查询</Typography.Text>;
  return <Space direction="vertical" size="small" style={{ width: '100%' }}>
    <Typography.Text>{covered[results.coverage]} · {results.destinations.length} 个方案</Typography.Text>
    {!results.destinations.length && <Typography.Text type="secondary">{results.coverage === 'none' ? '快照未覆盖该日期范围' : '在已覆盖的范围内没有匹配'}</Typography.Text>}
    {results.destinations.map(item => <Card size="small" key={item.city} title={item.city}>
      {([['去程', item.bestOutbound], ['返程', item.bestReturn]] as const).map(([title, route]) => <div key={title}>
        <strong>{title}（北京时间）</strong>
        {route.segments.map((segment, i) => <div key={`${segment.flightNo}-${i}`}>{segment.flightNo} · {segment.origin} {wallTime(segment.departureTime)} → {segment.destination} {wallTime(segment.arrivalTime)}</div>)}
      </div>)}
      <Typography.Text type="secondary">请假 {item.leaveDays} 天 · 停留 {Math.floor(item.stayMinutes / 60)} 小时 {item.stayMinutes % 60} 分钟 · 往返 {item.travelMinutes} 分钟 · {item.reason}</Typography.Text>
    </Card>)}
  </Space>;
}

export default function TripLab() {
  const [form] = Form.useForm<Fields>();
  const [graph, setGraph] = useState<GraphRun>();
  const [ai, setAi] = useState<AiRun>();
  const [busy, setBusy] = useState(false);
  const [runAi, setRunAi] = useState(false);
  const [graphError, setGraphError] = useState<string>();
  const [aiError, setAiError] = useState<{ message: string; retryable: boolean }>();
  const active = useRef<AbortController>();
  useEffect(() => () => active.current?.abort(), []);
  const message = (error: unknown) => error instanceof Error ? error.message : '运行失败';

  async function requestAi(prompt: string, signal: AbortSignal) {
    setAiError(undefined);
    const start = performance.now();
    try {
      const result = await runAiTripLab(prompt, signal);
      if (!signal.aborted) setAi({ ...result, durationMs: Math.round(performance.now() - start) });
    } catch (error) {
      if (!signal.aborted) setAiError({ message: message(error), retryable: !(error instanceof SiteRequestError) || error.status >= 429 });
    }
  }

  async function execute(compare: boolean, retry?: GraphRun) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    try {
      if (retry) { setRunAi(true); await requestAi(retry.prompt, controller.signal); return; }
      const f = await form.validateFields().catch(() => undefined);
      if (!f || controller.signal.aborted) return;
      setGraph(undefined); setAi(undefined); setGraphError(undefined); setAiError(undefined); setRunAi(compare);
      const input: TripLabInput = { origin: f.origin.trim(), destination: f.destination?.trim() || null,
        startDate: f.dates[0].format('YYYY-MM-DD'), endDate: f.dates[1].format('YYYY-MM-DD'),
        maxTransfers: f.maxTransfers, card: f.card ?? null, returnDepartAfter: f.returnDepartAfter || null };
      const prompt = toPrompt(input);
      try {
        const start = performance.now();
        const result = await runGraphTripLab(input, controller.signal);
        if (controller.signal.aborted) return;
        setGraph({ ...result, input, prompt, requestMs: Math.round(performance.now() - start) });
      } catch (error) { if (!controller.signal.aborted) setGraphError(message(error)); return; }
      if (compare) await requestAi(prompt, controller.signal);
    } finally {
      active.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const conditionRows = graph ? compareConditions(graph.input, graph.criteria, ai?.reply.criteria) : [];
  const differences = conditionRows.filter(row => row.differs);
  const sameSnapshot = Boolean(graph?.results.crawledAt && graph.results.crawledAt === ai?.reply.results?.crawledAt);
  const aiComparison = graph && ai?.reply.results && sameSnapshot && ai.reply.criteria && !differences.length
    ? selectionRows(graph.results, ai.reply.results) : undefined;
  const beijing = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  return <Space direction="vertical" size="large" style={{ display: 'flex', maxWidth: 1100, margin: '0 auto' }}>
    <div><Typography.Title level={2}>行程对照实验</Typography.Title>
      <Typography.Paragraph>同一组条件，两种编排：LangGraph 直接执行规则；现有 AI 助手从文字提取条件，再调用同一个航班搜索。登录后可用，不修改现有对话；AI 对照使用站内助手额度。</Typography.Paragraph></div>
    <Card size="small" title="对照条件">
      <Form<Fields> form={form} layout="vertical" disabled={busy} initialValues={{ origin: '上海浦东', maxTransfers: 0, card: '666',
        dates: [dayjs(beijing).add(1, 'day'), dayjs(beijing).add(8, 'day')] }}>
        <Row gutter={16}>
          <Col xs={24} sm={8}><Form.Item name="origin" label="出发地" rules={[{ required: true, whitespace: true }]}><Input maxLength={40} /></Form.Item></Col>
          <Col xs={24} sm={8}><Form.Item name="destination" label="目的地"><Input maxLength={40} placeholder="不限" /></Form.Item></Col>
          <Col xs={24} sm={8}><Form.Item name="dates" label="整趟行程日期" rules={[{ required: true }]}><DatePicker.RangePicker style={{ width: '100%' }} /></Form.Item></Col>
          <Col xs={24} sm={8}><Form.Item name="card" label="权益卡"><Select allowClear placeholder="不限" options={[{ label: '666 卡', value: '666' }, { label: '2666 卡', value: '2666' }]} /></Form.Item></Col>
          <Col xs={24} sm={8}><Form.Item name="maxTransfers" label="每方向中转"><Select options={[{ label: '仅直飞', value: 0 }, { label: '最多一次', value: 1 }]} /></Form.Item></Col>
          <Col xs={24} sm={8}><Form.Item name="returnDepartAfter" label="返程最早起飞（北京时间）"><Input type="time" /></Form.Item></Col>
        </Row>
      </Form>
      <Space wrap><Button loading={busy && !runAi} disabled={busy} onClick={() => void execute(false)}>只跑 LangGraph</Button>
        <Button type="primary" loading={busy && runAi} disabled={busy} onClick={() => void execute(true)}>运行对照（会调用模型）</Button></Space>
    </Card>
    {graph && <Card size="small" title="1. 条件对账：AI 是否理解正确">
      {ai && <Alert showIcon style={{ marginBottom: 12 }} type={aiComparison ? 'info' : 'warning'} message={
        !ai.reply.criteria ? 'AI 未执行可对账的结构化查询' : differences.length ? `条件不一致：${differences.map(row => row.label).join('、')}` :
          !sameSnapshot ? '条件一致，快照不同或不可确认' :
            `条件与快照一致 · 共同目的地 ${aiComparison?.filter(row => row.difference !== '仅一侧入选').length} 个 · ${aiComparison?.every(row => row.difference === '相同') ? '目的地及顺序相同' : '目的地、航班或排序不同'}`} />}
      <Table size="small" pagination={false} rowKey="key" dataSource={conditionRows} columns={[
        { title: '条件', dataIndex: 'label' }, { title: '原始输入', dataIndex: 'original' }, { title: 'LangGraph 执行值', dataIndex: 'graph' },
        { title: 'AI 执行值', dataIndex: 'ai', render: (value, row) => row.differs ? <Typography.Text type="danger">{value === '—' ? '未提取' : value}</Typography.Text> : value },
      ]} />
      <details style={{ marginTop: 12 }}><summary>查看发给助手的原文</summary>{graph.prompt}</details>
      {aiComparison?.some(row => row.difference !== '相同') && <details style={{ marginTop: 12 }}>
        <summary>查看两路实际航班或名次差异</summary>
        <ul>{aiComparison.filter(row => row.difference !== '相同').map(row => <li key={row.city}>
          {row.city}：LangGraph {row.rules}，AI {row.baseline} · {row.difference}
        </li>)}</ul>
      </details>}
    </Card>}
    {graph && <Card size="small" title="2. 同批候选：两种策略如何选 Top 3">
      <Typography.Paragraph type="secondary">共享搜索返回 {graph.candidateCount} 个候选。此处只比较排序，不调用模型；两种策略各自选前三名。</Typography.Paragraph>
      <Table size="small" rowKey="city" pagination={false} dataSource={selectionRows(graph.results, graph.baseline)} columns={[
        { title: '目的地', dataIndex: 'city' }, { title: '少请假／少耗时', dataIndex: 'rules' },
        { title: '现有多样化', dataIndex: 'baseline' }, { title: '差异', dataIndex: 'difference' },
      ]} />
    </Card>}
    <Row gutter={[16, 16]}>
      <Col xs={24} md={12}><Card size="small" title="LangGraph · 确定性工作流">
        {graphError ? <Alert type="error" message={graphError} /> : graph ? <Space direction="vertical" style={{ width: '100%' }}>
          <div>{graph.steps.map(step => <Tag key={step}>{steps[step] ?? step}</Tag>)}</div><Typography.Text>请求往返 {graph.requestMs} ms · 服务端 {graph.durationMs} ms（查航班 {graph.searchMs} ms） · 不调用模型</Typography.Text><Results results={graph.results} />
        </Space> : <Typography.Text type="secondary">尚未返回结果</Typography.Text>}
      </Card></Col>
      <Col xs={24} md={12}><Card size="small" title="现有 AI 助手 · 实际查询结果">
        {aiError ? <Alert type="error" message={aiError.message} action={aiError.retryable && graph && <Button size="small" disabled={busy} onClick={() => void execute(true, graph)}>只重试 AI（原条件）</Button>} /> : ai ? <Space direction="vertical" style={{ width: '100%' }}>
          <Typography.Text>请求往返 {ai.durationMs} ms · 模型阶段 {ai.timings.modelMs ?? "—"} ms · 查航班 {ai.timings.searchMs ?? "—"} ms</Typography.Text><Typography.Paragraph>{ai.reply.text}</Typography.Paragraph>
          {!!ai.reply.unverifiedConstraints?.length && <Alert type="warning" showIcon message={`尚未核验：${ai.reply.unverifiedConstraints.join('、')}`} description="这些附加要求未参与航班筛选；候选不代表已满足全部要求。" />}
          <Results results={ai.reply.results} />
        </Space> : <Typography.Text type="secondary">{busy && runAi ? '等待模型结果' : '仅在点击运行对照时调用'}</Typography.Text>}
      </Card></Col>
    </Row>
  </Space>;
}
