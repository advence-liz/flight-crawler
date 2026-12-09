import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { tripTelemetry } from './trip-telemetry';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import { maskTripData } from './trip-diagnostics';

it('exports only allowlisted metrics and links each operation to its turn', async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const telemetry = tripTelemetry(provider.getTracer('test'));
  await telemetry.turn(async () => {
    await telemetry.model('deepseek-flash', async usage => {
      usage({ input_tokens: 10, output_tokens: 2, total_tokens: 12 });
      return 'private model response';
    });
    await expect(telemetry.search(async () => { throw new Error('private search parameters'); })).rejects.toThrow();
  });
  const [model, search, turn] = exporter.getFinishedSpans();
  await telemetry.turn(async () => {
    telemetry.phase('search');
    await telemetry.model('deepseek-flash', async () => {});
    await telemetry.search(async () => telemetry.searchResult('partial', 2));
    telemetry.outcome('matches');
  }, { sessionId: '3a1736ae-6533-4a01-a0b0-291c8a1874ef' });
  const grouped = exporter.getFinishedSpans().slice(3);
  expect(grouped.map(s => s.attributes['session.id'])).toEqual(Array(3).fill('3a1736ae-6533-4a01-a0b0-291c8a1874ef'));
  expect(JSON.parse(String(grouped[2].attributes['langfuse.observation.output']))).toMatchObject({ outcome: 'matches', coverage: 'partial', resultCount: 2, modelAttempts: 1 });
  expect(model.parentSpanContext?.spanId).toBe(turn.spanContext().spanId);
  expect(search.parentSpanContext?.spanId).toBe(turn.spanContext().spanId);
  expect(model.attributes['langfuse.observation.usage_details']).toBe('{"input":10,"output":2,"total":12}');
  expect(search.attributes['langfuse.observation.status_message']).toBe('operation_failed');
  expect(JSON.stringify(exporter.getFinishedSpans().map(({ name, attributes, events, status }) => ({
    name, attributes, events, status,
  })))).not.toContain('private');
  await provider.shutdown();
});

it('records redacted conversation, model decisions and executed tool conditions', async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const telemetry = tripTelemetry(provider.getTracer('test'));
  const criteria = { origin: '上海', card: '666', startDate: '2026-12-11', endDate: '2026-12-13' };
  await telemetry.turn(async () => {
    telemetry.request([{ role: 'user', content: '上海出发；13800138000；周末往返' }], criteria);
    await telemetry.model('deepseek-flash', async report => {
      report({ input_tokens: 10 }, { text: '邮箱 fixture@example.test', toolCalls: [{ tool: 'search_round_trips', args: criteria }] });
    }, { name: 'trip-chat-system', version: 1 }, [{ role: 'user', content: '上海出发；13800138000' }]);
    telemetry.proposed(criteria);
    await telemetry.search(async () => telemetry.searchResult('full', 1, ['长沙']), criteria);
    telemetry.outcome('matches');
    telemetry.reply('找到长沙方案；请联系 fixture@example.test');
  }, { sessionId: 'random-session', turn: 3 });
  const [model, search, turn] = exporter.getFinishedSpans();
  const json = (span: typeof turn, key: string) => JSON.parse(String(span.attributes[`langfuse.observation.${key}`]));
  expect(json(turn, 'input')).toMatchObject({ entry: 'website_conversation', turn: 3,
    messages: [{ role: 'user', content: '上海出发；[电话]；周末往返' }], previous: criteria });
  expect(json(turn, 'output')).toMatchObject({ outcome: 'matches', reply: '找到长沙方案；请联系 [邮箱]', proposedCriteria: criteria });
  expect(json(model, 'input')).toEqual([{ role: 'user', content: '上海出发；[电话]' }]);
  expect(json(model, 'output')).toEqual({ text: '邮箱 [邮箱]', toolCalls: [{ tool: 'search_round_trips', args: criteria }] });
  expect(json(search, 'input')).toEqual(criteria);
  expect(json(search, 'output')).toEqual({ coverage: 'full', resultCount: 1, cities: ['长沙'] });
  expect(JSON.stringify(exporter.getFinishedSpans().map(s => s.attributes))).not.toMatch(/13800138000|fixture@example.test/);
  await provider.shutdown();
});

it('records a server clarification reason without inventing a reason for model text', async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const telemetry = tripTelemetry(provider.getTracer('test'));
  await telemetry.turn(async () => {
    telemetry.clarification('missing_origin');
    telemetry.reply('你想从哪里出发？');
    telemetry.outcome('invalid_criteria');
  });
  await telemetry.turn(async () => {
    telemetry.reply('想去哪里？');
    telemetry.outcome('assistant_reply');
  });
  const outputs = exporter.getFinishedSpans().map(s => JSON.parse(String(s.attributes['langfuse.observation.output'])));
  expect(outputs[0]).toMatchObject({ clarificationReason: 'missing_origin', reply: '你想从哪里出发？' });
  expect(outputs[1]).not.toHaveProperty('clarificationReason');
  await provider.shutdown();
});

it('applies the installed SDK mask hook before an actual exporter receives spans', async () => {
  const exporter = new InMemorySpanExporter();
  const processor = new LangfuseSpanProcessor({ publicKey: 'pk-lf-fixture', secretKey: 'sk-lf-fixture',
    exporter, mask: maskTripData, mediaUploadEnabled: false, flushAt: 1,
    shouldExportSpan: ({ otelSpan }) => otelSpan.instrumentationScope.name === 'trip-chat' });
  const provider = new BasicTracerProvider({ spanProcessors: [processor] });
  const span = provider.getTracer('trip-chat').startSpan('trip-chat', { attributes: {
    'langfuse.observation.input': JSON.stringify({ text: '上海出发；13800138000', cookie: 'private-fixture' }),
    'langfuse.observation.output': JSON.stringify({ text: 'fixture@example.test' }),
    'langfuse.observation.metadata': JSON.stringify({ apiKey: 'private-fixture', outcome: 'matches' }),
  } });
  span.end();
  await provider.forceFlush();
  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(1);
  const values = JSON.stringify(spans.map(s => s.attributes));
  expect(values).not.toMatch(/13800138000|fixture@example.test|private-fixture/);
  expect(values).toContain('上海出发');
  expect(values).toContain('[电话]');
  await provider.shutdown();
});
