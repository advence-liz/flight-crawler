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
  expect(model.parentSpanContext?.spanId).toBe(turn.spanContext().spanId);
  expect(search.parentSpanContext?.spanId).toBe(turn.spanContext().spanId);
  expect(model.attributes['langfuse.observation.usage_details']).toBe('{"input":10,"output":2,"total":12}');
  expect(search.attributes['langfuse.observation.status_message']).toBe('operation_failed');
  expect(JSON.stringify(exporter.getFinishedSpans().map(({ name, attributes, events, status }) => ({
    name, attributes, events, status,
  })))).not.toContain('private');
  await provider.shutdown();
});
