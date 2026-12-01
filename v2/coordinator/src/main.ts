import { buildServer, VERSION } from './server.js';
import { createSeriesProvider, type SeriesProviderTrace } from './series-provider.js';
import { currentTrace, startTracing } from './tracing.js';
process.umask(0o077);
const seriesEnabled = process.env.WATCHPAIR_SERIES_FOLLOWS === 'true';
const malClientId = process.env.WATCHPAIR_MAL_CLIENT_ID;
if (seriesEnabled && !/^[A-Za-z0-9_-]{16,128}$/.test(malClientId ?? '')) {
  throw new Error('Series follows requires a valid WATCHPAIR_MAL_CLIENT_ID.');
}
let logSeries: (event: SeriesProviderTrace) => void = () => {};
const tracing = startTracing(VERSION);
const seriesProvider = seriesEnabled ? createSeriesProvider(malClientId, { trace: event => logSeries(event) }) : undefined;
const { app } = await buildServer({ database: process.env.WATCHPAIR_DATABASE ?? './data/watchpair-v2.sqlite', logger: true,
  trustProxy: process.env.WATCHPAIR_TRUST_PROXY === 'true',relayUrl:process.env.WATCHPAIR_RELAY_URL,
  relayKey:process.env.WATCHPAIR_RELAY_SECRET?Buffer.from(process.env.WATCHPAIR_RELAY_SECRET,'base64'):undefined, seriesProvider });
logSeries = event => {
  const span = currentTrace();
  app.log.info({ event: 'series_origin_http', ...event, traceId: span?.traceId, spanId: span?.spanId },
    'Series provider request completed');
};
await app.listen({ host: process.env.HOST ?? '127.0.0.1', port: Number(process.env.PORT ?? 8787) });
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
  void app.close().finally(() => tracing?.shutdown());
});
