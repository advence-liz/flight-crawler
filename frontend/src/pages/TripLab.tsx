import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Col, DatePicker, Form, Input, Row, Select, Space, Tag, Typography } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { runAiTripLab, runGraphTripLab, type TripLabGraph, type TripLabInput } from '@/api/site-auth';
import type { AiTripResults, TripAgentReply, TripSearchCriteria } from '@/api/ai-trip';

type Fields = { origin: string; destination?: string; dates: [Dayjs, Dayjs]; card?: '666' | '2666'; maxTransfers: 0 | 1; returnDepartAfter?: string };
type AiRun = { reply: TripAgentReply; durationMs: number };
const covered = { none: '无覆盖', partial: '部分覆盖', full: '完整覆盖' };
const steps = { prepare: '校验条件', search: '查航班', rank: '规则排序', outside_coverage: '无覆盖', no_matches: '无匹配' } as Record<string, string>;
const titles: Partial<Record<keyof TripSearchCriteria, string>> = {
  origin: '出发地', destination: '目的地', startDate: '起始日期', endDate: '结束日期', card: '权益卡',
  maxTransfers: '中转上限', returnDepartAfter: '返程起飞下限', maxLeaveDays: '请假天数', minStayHours: '最短停留',
  maxStayHours: '最长停留', departureWeekday: '去程星期', arrivalWeekday: '返程星期', departAfter: '去程起飞下限',
  arriveBefore: '返程落地上限', excludeDestinations: '排除目的地', unresolved: '未解析约束',
};
const comparableValue = (value: unknown) => JSON.stringify(value === undefined || (Array.isArray(value) && !value.length) ? null : value);
const diff = (a: TripSearchCriteria, b: TripSearchCriteria) => (Object.keys(titles) as Array<keyof TripSearchCriteria>)
  .filter(key => comparableValue(a[key]) !== comparableValue(b[key])).map(key => titles[key]);

function toPrompt(i: TripLabInput) {
  return `请查随心飞往返：${i.origin}出发，${i.destination ? `目的地${i.destination}` : '目的地不限'}，整趟旅行范围（含首尾）${i.startDate}至${i.endDate}，${i.card ? `${i.card}权益卡` : '权益卡不限'}，${i.maxTransfers ? '每方向最多中转一次' : '每方向只接受直飞'}。${i.returnDepartAfter ? `返程不早于北京时间${i.returnDepartAfter}起飞。` : '不限制返程起飞时刻。'}不要放宽这些条件。`;
}

function Results({ results }: { results?: AiTripResults }) {
  if (!results) return <Typography.Text type="secondary">没有执行航班查询</Typography.Text>;
  return <Space direction="vertical" size="small" style={{ width: '100%' }}>
    <Typography.Text>{covered[results.coverage]} · {results.destinations.length} 个方案</Typography.Text>
    {!results.destinations.length && <Typography.Text type="secondary">{results.coverage === 'none' ? '快照未覆盖该日期范围' : '在已覆盖的范围内没有匹配'}</Typography.Text>}
    {results.destinations.map(item => <Card size="small" key={item.city} title={item.city}>
      <div>去程：{item.bestOutbound.segments.map(s => `${s.flightNo} ${s.origin}→${s.destination}`).join(' / ')}</div>
      <div>返程：{item.bestReturn.segments.map(s => `${s.flightNo} ${s.origin}→${s.destination}`).join(' / ')}</div>
      <Typography.Text type="secondary">请假 {item.leaveDays} 天 · 往返 {item.travelMinutes} 分钟 · {item.reason}</Typography.Text>
    </Card>)}
  </Space>;
}

export default function TripLab() {
  const [form] = Form.useForm<Fields>();
  const [graph, setGraph] = useState<TripLabGraph & { requestMs: number }>();
  const [ai, setAi] = useState<AiRun>();
  const [busy, setBusy] = useState(false);
  const [runAi, setRunAi] = useState(false);
  const [graphError, setGraphError] = useState<string>();
  const [aiError, setAiError] = useState<string>();
  const active = useRef<AbortController>();
  useEffect(() => () => active.current?.abort(), []);
  const message = (error: unknown) => error instanceof Error ? error.message : '运行失败';

  async function execute(compare: boolean) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    try {
      const f = await form.validateFields().catch(() => undefined);
      if (!f || controller.signal.aborted) return;
      setGraph(undefined); setAi(undefined); setGraphError(undefined); setAiError(undefined); setRunAi(compare);
      const input: TripLabInput = { origin: f.origin.trim(), destination: f.destination?.trim() || null,
        startDate: f.dates[0].format('YYYY-MM-DD'), endDate: f.dates[1].format('YYYY-MM-DD'),
        maxTransfers: f.maxTransfers, card: f.card ?? null, returnDepartAfter: f.returnDepartAfter || null };
      try {
        const start = performance.now();
        const result = await runGraphTripLab(input, controller.signal);
        if (controller.signal.aborted) return;
        setGraph({ ...result, requestMs: Math.round(performance.now() - start) });
      } catch (error) { if (!controller.signal.aborted) setGraphError(message(error)); return; }
      if (!compare) return;
      try {
        const start = performance.now();
        const reply = await runAiTripLab(toPrompt(input), controller.signal);
        if (!controller.signal.aborted) setAi({ reply, durationMs: Math.round(performance.now() - start) });
      } catch (error) { if (!controller.signal.aborted) setAiError(message(error)); }
    } finally {
      active.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const differences = graph && ai?.reply.criteria ? diff(graph.criteria, ai.reply.criteria) : undefined;
  const sameSnapshot = Boolean(graph?.results.crawledAt && graph.results.crawledAt === ai?.reply.results?.crawledAt);
  const graphCities = graph?.results.destinations.map(item => item.city) ?? [];
  const aiCities = ai?.reply.results?.destinations.map(item => item.city) ?? [];
  const beijing = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  return <Space direction="vertical" size="large" style={{ display: 'flex', maxWidth: 1100, margin: '0 auto' }}>
    <div><Typography.Title level={2}>行程对照实验</Typography.Title>
      <Typography.Paragraph>同一组条件，两种编排：LangGraph 直接执行规则；现有 AI 助手从文字提取条件，再调用同一个航班搜索。仅管理员可用，不修改现有对话。</Typography.Paragraph></div>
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
    {graph && ai && <Alert showIcon type={sameSnapshot && differences?.length === 0 ? 'info' : 'warning'} message={
      !differences ? 'AI 未执行可对账的结构化查询' : differences.length ? `条件不一致：${differences.join('、')}` : !sameSnapshot ? '条件一致，快照不同或不可确认' :
        `条件与快照一致 · 共同目的地 ${graphCities.filter(city => aiCities.includes(city)).length} 个 · ${graphCities.join('|') === aiCities.join('|') ? '目的地及顺序相同' : '目的地或排序不同'}`} />}
    <Row gutter={[16, 16]}>
      <Col xs={24} md={12}><Card size="small" title="LangGraph · 确定性工作流">
        {graphError ? <Alert type="error" message={graphError} /> : graph ? <Space direction="vertical" style={{ width: '100%' }}>
          <div>{graph.steps.map(step => <Tag key={step}>{steps[step] ?? step}</Tag>)}</div><Typography.Text>请求往返 {graph.requestMs} ms · 服务端 {graph.durationMs} ms · 不调用模型</Typography.Text><Results results={graph.results} />
        </Space> : <Typography.Text type="secondary">尚未返回结果</Typography.Text>}
      </Card></Col>
      <Col xs={24} md={12}><Card size="small" title="现有 AI 助手 · 模型提取条件">
        {aiError ? <Alert type="error" message={aiError} /> : ai ? <Space direction="vertical" style={{ width: '100%' }}>
          <Typography.Text>请求往返 {ai.durationMs} ms · 含模型和网络</Typography.Text><Typography.Paragraph>{ai.reply.text}</Typography.Paragraph><Results results={ai.reply.results} />
        </Space> : <Typography.Text type="secondary">{busy && runAi ? '等待模型结果' : '仅在点击运行对照时调用'}</Typography.Text>}
      </Card></Col>
    </Row>
  </Space>;
}
