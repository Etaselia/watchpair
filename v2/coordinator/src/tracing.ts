import { ROOT_CONTEXT, context, propagation, trace, SpanStatusCode,
  type Context, type Span, type SpanContext, type SpanOptions } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';

const tracer = trace.getTracer('watchpair.series');

export function startTracing(version: string, endpoint = process.env.WATCHPAIR_OTEL_ENDPOINT) {
  if (!endpoint) return;
  const url = new URL(endpoint);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
      url.username || url.password || url.search || url.hash)
    throw new Error('Use an HTTPS or loopback OTLP trace endpoint without credentials in the URL.');
  const exporter = new OTLPTraceExporter({ url: url.href, timeoutMillis: 3000 });
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'watchpair-coordinator', 'service.version': version }),
    spanProcessors: [new BatchSpanProcessor({ exporter, maxQueueSize: 512, maxExportBatchSize: 32, scheduledDelayMillis: 300 })],
    spanLimits: { attributeCountLimit: 24, eventCountLimit: 16, linkCountLimit: 4, attributeValueLengthLimit: 128 },
  });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);
  return provider;
}

export async function inSpan<T>(name: string, action: (span: Span) => T | Promise<T>,
  options: SpanOptions = {}, parent = context.active()): Promise<T> {
  return tracer.startActiveSpan(name, options, parent, async span => {
    try { return await action(span); }
    catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally { span.end(); }
  });
}

export function currentTrace(): SpanContext | undefined {
  const span = trace.getActiveSpan();
  return span?.isRecording() ? span.spanContext() : undefined;
}

export function traceEvent(name: string, options: SpanOptions = {}): SpanContext | undefined {
  const span = tracer.startSpan(name, options);
  const recorded = span.isRecording() ? span.spanContext() : undefined;
  span.end();
  return recorded;
}

export function extractTrace(header: string | string[] | undefined): Context {
  return typeof header === 'string' && header.length <= 128 ?
    propagation.extract(ROOT_CONTEXT, { traceparent: header }) : ROOT_CONTEXT;
}

export function traceHeader(): string | undefined {
  if (!currentTrace()) return;
  const carrier: { traceparent?: string } = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent;
}
