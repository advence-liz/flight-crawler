import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { tripTelemetry } from './trip-telemetry';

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
