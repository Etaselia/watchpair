import Fastify, { LogController, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import rateLimit from '@fastify/rate-limit';
import { WebSocket } from 'ws';
import { z, ZodError } from 'zod';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { performance } from 'node:perf_hooks';
import { issueTicket } from './relay.js';
import { Store } from './store.js';
import { Engine } from './engine.js';
import { PROTOCOL, DomainError, socketMessageSchema, type Change } from './protocol.js';
import { SeriesService } from './series.js';
import { MAX_SERIES_METADATA_BYTES, sharedSeriesMetadata, type SeriesProvider } from './series-provider.js';
import { SpanKind, type SpanContext } from '@opentelemetry/api';
import { currentTrace, extractTrace, inSpan, traceEvent, traceHeader } from './tracing.js';

const name = z.string().trim().min(1).max(100).refine(v => !/[\x00-\x1f\x7f]/.test(v));
export const VERSION = '2.0.7';
const MAX_COMMAND_BYTES = 12 * 1024 * 1024;
const capability = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const createBody = z.object({ name, memberName: name, retryKey: capability }).strict();
const joinBody = z.object({ invite: capability, name, retryKey: capability }).strict();
const recoveryBody = z.object({ recovery: capability, retryKey: capability }).strict();
const episodeNumber = z.number().int().min(1).max(99_999);
const seriesAirtime = z.number().int().min(0).max(Date.UTC(2100, 0, 1)).nullable();
const seriesEntryId = z.string().regex(/^[a-f0-9]{64}$/);
const seriesPreview = z.object({ input: z.string().trim().max(300), malId: z.number().int().min(1).max(999_999_999).optional(),
  listingId: z.number().int().min(1).max(999_999_999_999).optional(), entryId: seriesEntryId.optional(),
  exactWatched: z.literal(true).optional(), deferMetadata: z.literal(true).optional() }).strict()
  .refine(value => Boolean(value.input || value.entryId), 'Enter a title or link or choose a room episode.');
const seasonQuery = z.object({ year: z.coerce.number().int().min(1900).max(2100),
  season: z.enum(['winter', 'spring', 'summer', 'fall']) }).strict();
const seriesConfirm = z.object({ draftId: z.string().uuid(), expectedAirAt: seriesAirtime.optional(),
  finalEpisode: episodeNumber.nullable().optional(), catalogEpisode: episodeNumber.optional() }).strict();
const seriesAction = z.object({ revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  action: z.enum(['pause', 'resume', 'stop', 'check', 'skip', 'approve-alternate', 'dismiss-alternate', 'set-airtime', 'set-finale', 'replace-source', 'link-existing', 'remove-completed']),
  expectedAirAt: seriesAirtime.optional(), finalEpisode: episodeNumber.nullable().optional(), alternativeId: z.string().uuid().optional(),
  draftId: z.string().uuid().optional(), entryId: seriesEntryId.optional() }).strict();
type Socket = { ws: WebSocket; roomId: string; memberId: string; token: string; connectionId: string;
  helpsSeries: boolean; helpsLookup: boolean; seriesEvents: boolean; receiveTrace: boolean; network: string | null };

function networkAddress(address: string) {
  const ip = address.toLowerCase().split('%', 1)[0]!;
  const version = isIP(ip);
  if (version !== 6) return version === 4 ? ip : null;
  const normalized = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/.exec(normalized);
  if (!mapped) return normalized;
  const upper = parseInt(mapped[1]!, 16), lower = parseInt(mapped[2]!, 16);
  return [upper >> 8, upper & 255, lower >> 8, lower & 255].join('.');
}
export type ServerOptions = { database?: string; now?: () => number; logger?: boolean; trustProxy?: boolean; relayUrl?:string; relayKey?:Buffer;
  seriesProvider?: SeriesProvider; seriesTimer?: boolean };

export async function buildServer(options: ServerOptions = {}) {
  if (Boolean(options.relayUrl) !== Boolean(options.relayKey) ||
      (options.relayKey && options.relayKey.length < 32))
    throw new Error('Configure both WATCHPAIR_RELAY_URL and a relay secret of at least 32 random bytes');
  if (options.relayUrl) {
    const relay = new URL(options.relayUrl);
    if ((relay.protocol !== 'https:' && !(relay.protocol === 'http:' &&
        ['127.0.0.1', '[::1]', 'localhost'].includes(relay.hostname))) || relay.username || relay.password ||
        relay.search || relay.hash || relay.pathname !== '/')
      throw new Error('Use an HTTPS relay origin, or loopback HTTP for local testing');
  }
  const epoch = Date.now() - performance.now();
  const store = new Store(options.database ?? ':memory:');
  const engine = new Engine(store, options.now ?? (() => Math.trunc(epoch + performance.now())));
  const app = Fastify({
    logger: options.logger ? { level: 'info', redact: ['req.headers.authorization', 'req.headers.cookie'] } : false,
    logController: new LogController({ disableRequestLogging: true }), bodyLimit: 2048, requestTimeout: 20_000,
    trustProxy: options.trustProxy ?? false, genReqId: () => randomUUID(),
  });
  await app.register(rateLimit, { max: 600, timeWindow: '1 minute' });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
  const sockets = new Set<Socket>();
  let closing = false;
  const send = (ws: WebSocket, value: unknown) => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > 4 * 1024 * 1024) { ws.close(1013, 'Reconnect for a fresh snapshot'); return false; }
    ws.send(JSON.stringify(value));
    return true;
  };
  const series = options.seriesProvider ? new SeriesService(engine, options.seriesProvider, (room, request, tried, preferred) => {
    for (const connection of sockets) {
      const { memberId, connectionId, network } = connection;
      if (connection.roomId !== room || !network || tried.has(network) || (preferred && preferred !== connectionId) ||
          (request.type === 'series.lookup' ? !connection.helpsLookup : !connection.helpsSeries)) continue;
      try {
        if (engine.authenticate(room, connection.token).live?.connectionId !== connectionId) continue;
      }
      catch { continue; }
      const traceparent = connection.receiveTrace ? traceHeader() : undefined;
      if (send(connection.ws, { ...request, reportFailure: true, traceparent })) {
        const trace = traceEvent('series.desktop.assigned', { attributes: { 'watchpair.lookup.kind':
          request.type === 'series.metadata' ? 'metadata' : request.kind } });
        app.log.info({ event: 'series_desktop_request', operation: request.requestId, traceId: trace?.traceId, spanId: trace?.spanId,
          kind: request.type === 'series.metadata' ? 'metadata' : request.kind }, 'Series lookup assigned to desktop');
        return { memberId, connectionId, network };
      }
    }
  }) : null;
  const token = (request: FastifyRequest) => {
    const value = request.headers.authorization;
    if (!value?.startsWith('Bearer ') || !/^[A-Za-z0-9_-]{43}$/.test(value.slice(7)))
      throw new DomainError('UNAUTHORIZED', 'Open your saved room or use a valid invite.', 401);
    return value.slice(7);
  };
  const roomId = (request: FastifyRequest) => (request.params as { roomId: string }).roomId;
  const auth = (request: FastifyRequest) => engine.authenticate(roomId(request), token(request));
  const requireMember = async (request: FastifyRequest) => { auth(request); };
  const sourceRef = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 16);
  const publishedTraces = new Map<string, { context: SpanContext; at: number }>();
  const traceKey = (room: string, source: string) => room + '/' + source;
  engine.on('seriesEpisodeAdded', (room: string, sourceId: string) => {
    const published = traceEvent('series.episode.queued', { attributes: { 'watchpair.source.ref': sourceRef(sourceId) } });
    app.log.info({ event: 'series_episode_queued', sourceRef: sourceRef(sourceId), traceId: published?.traceId,
      spanId: published?.spanId }, 'Series episode queued');
    if (published) {
      if (publishedTraces.size >= 1024) publishedTraces.delete(publishedTraces.keys().next().value!);
      publishedTraces.set(traceKey(room, sourceId), { context: published, at: engine.now() });
    }
  });
  app.addHook('onRequest', async (request, reply) => {
    if (request.routeOptions.url?.startsWith('/v2/rooms')) reply.header('Cache-Control', 'no-store');
    if (request.url.startsWith('/v2/')) reply.header('X-WatchPair-Request-Id', request.id);
    if (request.url.startsWith('/v2/') && request.headers['x-watchpair-protocol'] !== String(PROTOCOL))
      throw new DomainError('UPDATE_REQUIRED', 'This coordinator requires WatchPair protocol 2. Update the desktop app.', 426);
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof DomainError) return reply.code(error.status).send({ error: { code: error.code, message: error.message }, requestId: request.id });
    if (error instanceof ZodError) return reply.code(400).send({ error: { code: 'INVALID_REQUEST', message: 'Check the request fields.', fields: error.issues.slice(0, 8).map(i => ({ path: i.path.join('.'), message: i.message })) }, requestId: request.id });
    const status = typeof error === 'object' && error !== null && 'statusCode' in error ? Number(error.statusCode) : 500;
    if (status >= 400 && status < 500) return reply.code(status).send({ error: { code: status === 429 ? 'RATE_LIMITED' : 'INVALID_REQUEST', message: status === 429 ? 'Too many requests. Try again shortly.' : 'The request could not be accepted.' }, requestId: request.id });
    app.log.error({ err: error, requestId: request.id }, 'Coordinator operation failed');
    return reply.code(503).send({ error: { code: 'STORAGE_UNAVAILABLE', message: 'The coordinator could not safely save this change. Try again after service recovery.' }, requestId: request.id });
  });
  app.get('/health', async () => ({ ok: true, protocol: PROTOCOL, version: VERSION }));
  app.get('/r/:roomId', async (request, reply) => {
    const id = z.string().uuid().parse((request.params as {roomId:string}).roomId);
    const nonce = randomBytes(24).toString('base64');
    return reply.type('text/html; charset=utf-8').header('Cache-Control','no-store')
      .header('Referrer-Policy','no-referrer').header('X-Content-Type-Options','nosniff')
      .header('Content-Security-Policy',`default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`)
      .send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Join WatchPair</title>
      <style nonce="${nonce}">:root{color-scheme:dark;font:17px system-ui;background:#0c1421;color:#dce8fa}body{max-width:620px;margin:12vh auto;padding:24px}h1{font-size:40px}p{line-height:1.6;color:#a8bdd8}a,button{display:inline-block;background:#5285cf;color:white;padding:14px 20px;border:0;border-radius:8px;font:inherit;text-decoration:none;cursor:pointer;margin:8px 8px 8px 0}input{width:100%;box-sizing:border-box;background:#14233a;border:1px solid #36506e;color:#dce8fa;padding:12px;border-radius:6px}small{color:#8ba4c5}#open{display:none}</style>
      <h1>Make room for a good watch.</h1><p id="message">Open this private invite in the WatchPair desktop app. Each person keeps their own video copy.</p>
      <a id="open">Open WatchPair</a><a href="/downloads/">Get the desktop app</a><p>Already installed? You can also paste this link into Join room.</p><input id="link" readonly aria-label="Private room link"><button id="copy">Copy link</button><p><small>The private part of this link stays in your browser. Share recovery links only with the room owner.</small></p>
      <script nonce="${nonce}">const fragment=location.hash.slice(1);const match=/^(invite|recovery)=([A-Za-z0-9_-]{43})$/.exec(fragment);const input=document.getElementById('link');input.value=location.href;if(match){const a=document.getElementById('open');a.href='watchpair://room?server='+encodeURIComponent(location.origin)+'&room=${id}#'+fragment;a.style.display='inline-block';if(match[1]==='recovery')document.getElementById('message').textContent='This private recovery link restores host control. Open it only on a device you trust.';}else document.getElementById('message').textContent='This link is incomplete. Ask the host for the full invite, including the private part after #.';document.getElementById('copy').onclick=async()=>{try{await navigator.clipboard.writeText(input.value);document.getElementById('copy').textContent='Copied';}catch{input.select();}};</script></html>`);
  });
  app.get('/v2/version', async () => ({ protocol: PROTOCOL, version: VERSION, operationRetryWindow: 10_000,
    seriesFollows: series !== null, seriesFollowFromEntry: series !== null, seriesPendingFollows: series !== null,
    seriesInteractive: series !== null, seriesSeasonFromWatched: Boolean(options.seriesProvider?.season) }));
  app.post('/v2/rooms', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async request => {
    const body = createBody.parse(request.body); return engine.create(body.name, body.memberName, body.retryKey);
  });
  app.post('/v2/rooms/:roomId/join', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async request => {
    const body = joinBody.parse(request.body); return engine.join(roomId(request), body.invite, body.name, body.retryKey);
  });
  app.post('/v2/rooms/:roomId/recover', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async request => {
    const body = recoveryBody.parse(request.body); return engine.recover(roomId(request), body.recovery, body.retryKey);
  });
  app.get('/v2/rooms/:roomId', async request => { auth(request); return engine.snapshot(roomId(request)); });
  app.get('/v2/rooms/:roomId/torrent-metadata/:hash', { config: { rateLimit: { max: 150, timeWindow: '1 minute' } },
    onRequest: requireMember }, async request => {
    const hash = z.string().regex(/^[a-f0-9]{40}$/).parse((request.params as { hash: string }).hash);
    const sourceId = `bt:${hash}`, room = engine.room(roomId(request));
    const source = room.sources.find(item => item.id === sourceId && item.identity === sourceId &&
      item.kind === 'torrent' && /^https:\/\/nyaa\.si\/download\/[0-9]+\.torrent$/.test(item.uri));
    const published = source && publishedTraces.get(traceKey(room.id, sourceId));
    const links = published && engine.now() - published.at < 48 * 60 * 60_000 ? [{ context: published.context }] : [];
    return inSpan('room.torrent_metadata', span => {
      const cached = source && store.getSeriesMetadata(hash, engine.now());
      const bytes = cached && sharedSeriesMetadata(cached, hash);
      span.setAttribute('watchpair.cache.hit', Boolean(bytes));
      span.setAttribute('http.response.status_code', bytes ? 200 : 404);
      const active = currentTrace();
      app.log.info({ event: 'room_torrent_metadata', requestId: request.id, cacheHit: Boolean(bytes),
        sourceRef: sourceRef(sourceId), traceId: active?.traceId, spanId: active?.spanId }, 'Room torrent metadata requested');
      if (!bytes) throw new DomainError('TORRENT_METADATA_UNAVAILABLE', 'Verified torrent metadata is not cached.', 404);
      return { metadata: bytes.toString('base64') };
    }, { kind: SpanKind.SERVER, links, attributes: { 'watchpair.source.ref': sourceRef(sourceId) } },
    extractTrace(request.headers.traceparent));
  });
  app.post('/v2/rooms/:roomId/commands', { bodyLimit: MAX_COMMAND_BYTES, onRequest: requireMember },
    async request => engine.command(roomId(request), auth(request).id, request.body));
  const requireSeries = () => {
    if (!series) throw new DomainError('SERIES_DISABLED', 'Series follows are disabled on this coordinator.', 404);
    return series;
  };
  app.get('/v2/rooms/:roomId/series', async request => {
    auth(request);
    return series?.list(roomId(request)) ?? { enabled: false, items: [] };
  });
  app.get('/v2/rooms/:roomId/series/season', { config: { rateLimit: { max: 6, timeWindow: '1 minute' } },
    onRequest: requireMember }, async request => {
    const { year, season } = seasonQuery.parse(request.query);
    const result = await requireSeries().seasonFromWatched(roomId(request), year, season);
    auth(request);
    return result;
  });
  app.post('/v2/rooms/:roomId/series/preview', { config: { rateLimit: { max: 24, timeWindow: '1 minute' } }, onRequest: requireMember }, async request => {
    const member = auth(request);
    const ip = networkAddress(request.ip);
    const local = [...sockets].find(c => c.roomId === roomId(request) && c.memberId === member.id &&
      c.connectionId === member.live?.connectionId && c.network === ip && (c.helpsSeries || c.helpsLookup) &&
      c.ws.readyState === WebSocket.OPEN);
    const mode = request.headers['x-watchpair-series-interactive'] === '1' ?
      { connectionId: local?.connectionId, signal: AbortSignal.timeout(23_000) } : undefined;
    const result = await inSpan('series.preview', () =>
      requireSeries().preview(roomId(request), member.id, seriesPreview.parse(request.body),
        !mode && request.headers['x-watchpair-series-lookup'] === '1', mode),
    { kind: SpanKind.SERVER }, extractTrace(request.headers.traceparent));
    auth(request);
    return result;
  });
  app.post('/v2/rooms/:roomId/series', { onRequest: requireMember }, async request => {
    const member = auth(request);
    return inSpan('series.follow.create', () => requireSeries().add(roomId(request), member.id, seriesConfirm.parse(request.body)),
      { kind: SpanKind.SERVER }, extractTrace(request.headers.traceparent));
  });
  app.addContentTypeParser(['application/vnd.watchpair.torrent', 'application/vnd.watchpair.nyaa'], { parseAs: 'buffer' },
    (_request, body, done) => done(null, body));
  for (const kind of ['metadata', 'lookup'] as const) {
    app.post(`/v2/rooms/:roomId/series/${kind}/:requestId`, {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } }, bodyLimit: MAX_SERIES_METADATA_BYTES,
      onRequest: async request => { auth(request); requireSeries(); },
    }, async request => {
      const member = auth(request);
      const id = z.string().uuid().parse((request.params as { requestId: string }).requestId);
      if (!Buffer.isBuffer(request.body))
        throw new DomainError('SERIES_METADATA_INVALID', 'Send the Nyaa response as a binary body.', 415);
      const body = request.body;
      return inSpan('series.desktop.result', () =>
        requireSeries().acceptMetadata(roomId(request), member.id, member.live?.connectionId ?? '', id, body, kind === 'lookup'),
      { kind: SpanKind.SERVER, attributes: { 'watchpair.lookup.kind': kind } }, extractTrace(request.headers.traceparent));
    });
  }
  app.post('/v2/rooms/:roomId/series/:seriesId/actions', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } }, onRequest: requireMember }, async request => {
    const member = auth(request);
    const id = z.string().uuid().parse((request.params as { seriesId: string }).seriesId);
    return requireSeries().action(roomId(request), id, member.id, seriesAction.parse(request.body), () => { auth(request); });
  });
  app.post('/v2/rooms/:roomId/transfer-ticket', { onRequest: requireMember }, async request=>{
    const member=auth(request),id=roomId(request);
    const body=z.object({peerId:z.string().uuid(),listenPort:z.number().int().min(0).max(65535)}).strict().parse(request.body);
    const peer=engine.room(id).members.find(m=>m.id===body.peerId);
    if(!peer||peer.id===member.id||!member.publicKey||!peer.publicKey)throw new DomainError('PEER_NOT_READY','Wait for both devices to initialize private sharing.');
    engine.advertise(id,member.id,request.ip.replace(/^::ffff:/,''),body.listenPort);
    return {relayUrl:options.relayUrl??null,ticket:options.relayKey?issueTicket(options.relayKey,id,member.id,peer.id):null,
      expiresAt:Date.now()+60_000,peerEndpoint:peer.live?peer.endpoint??null:null,peerPublicKey:peer.publicKey};
  });
  app.get('/v2/rooms/:roomId/history', async request => {
    auth(request);
    const query = z.object({ beforeTime: z.coerce.number().int().min(0).optional(), beforeId: z.string().uuid().optional(), search: z.string().trim().max(200).optional() }).strict().parse(request.query);
    if ((query.beforeTime === undefined) !== (query.beforeId === undefined)) throw new DomainError('INVALID_CURSOR', 'Supply both history cursor fields.', 400);
    return { items: store.history(roomId(request), query.beforeTime !== undefined ? { time: query.beforeTime, id: query.beforeId! } : null, 200, query.search) };
  });
  app.get('/v2/rooms/:roomId/events', { websocket: true, preValidation: async request => { auth(request); } }, (ws, request) => {
    const id = roomId(request), credential = token(request), memberId = auth(request).id;
    const canResume = request.headers['x-watchpair-playback-resume'] === '1';
    const resume = canResume ? z.string().uuid().safeParse(request.headers['x-watchpair-resume-connection']) : undefined;
    const connectionId = engine.connect(id, memberId, resume?.data);
    for (const old of sockets) if (old.roomId === id && old.memberId === memberId) old.ws.close(4001, 'Connected from another session');
    const connection: Socket = { ws, roomId: id, memberId, token: credential, connectionId,
      helpsSeries: request.headers['x-watchpair-series-metadata'] === '1',
      helpsLookup: request.headers['x-watchpair-series-lookup'] === '1',
      seriesEvents: request.headers['x-watchpair-series-events'] === '1' || request.headers['x-watchpair-series-metadata'] === '1',
      receiveTrace: request.headers['x-watchpair-trace'] === '1',
      network: networkAddress(request.ip) };
    sockets.add(connection);
    let windowAt = engine.now(), messages = 0;
    ws.on('message', bytes => {
      try {
        if (engine.now() - windowAt >= 1000) { windowAt = engine.now(); messages = 0; }
        if (++messages > 20) { ws.close(1013, 'Status rate limit exceeded'); return; }
        engine.authenticate(id, credential);
        const message = socketMessageSchema.parse(JSON.parse(bytes.toString()));
        if (message.type === 'ping') {
          engine.ping(id, memberId, connectionId); send(ws, { type: 'pong', clientTime: message.clientTime, serverTime: engine.now() });
        } else if (message.type === 'series.failed') {
          series?.desktopFailed(id, memberId, connectionId, message.requestId, message.retryAfterMs);
        } else if (message.type === 'series.preference') {
          if (engine.authenticate(id, credential).live?.connectionId !== connectionId) return;
          if (connection.helpsSeries === message.enabled && connection.helpsLookup === message.enabled) return;
          connection.helpsSeries = connection.helpsLookup = message.enabled;
          if (message.enabled) series?.desktopOnline(id);
          else series?.desktopOffline(connectionId);
        } else engine.status(id, memberId, connectionId, message);
      } catch (error) {
        if(error instanceof DomainError&&error.code==='CONNECTION_REPLACED'){
          const live=engine.room(id).members.find(m=>m.id===memberId)?.live;
          ws.close(live?4001:1012,live?'Connected from another session':'Live session expired; reconnect');return;
        }
        if(error instanceof DomainError&&error.code==='ROOM_NOT_FOUND'){ws.close(4004,'Room deleted');return;}
        if (error instanceof DomainError && error.status === 401) { ws.close(4003, 'Room access revoked'); return; }
        send(ws, { type: 'error', error: { code: error instanceof DomainError ? error.code : 'INVALID_STATUS', message: error instanceof DomainError ? error.message : 'Send a valid version 2 status message.' } });
      }
    });
    ws.on('close', code => {
      sockets.delete(connection);
      if (closing) return;
      series?.desktopOffline(connectionId);
      try {
        if (canResume && (code === 1005 || code === 1006)) engine.interrupt(id, memberId, connectionId);
        else engine.disconnect(id, memberId, connectionId);
      } catch (error) { app.log.error({ err: error }, 'Could not checkpoint a disconnection'); }
    });
    ws.on('error', () => ws.terminate());
    send(ws, { type: 'snapshot', revision: engine.room(id).revision, data: engine.snapshot(id), seriesPreference: !!series,
      playbackConnectionId: canResume ? connectionId : undefined });
    if (connection.helpsSeries || connection.helpsLookup) series?.desktopOnline(id);
  });
  const change = (event: Change) => {
    for (const connection of sockets) if (connection.roomId === event.roomId) {
      if (event.type === 'deleted') { send(connection.ws, event); connection.ws.close(4004, 'Room deleted'); continue; }
      try { engine.authenticate(event.roomId, connection.token); }
      catch { connection.ws.close(4003, 'Room access revoked'); continue; }
      send(connection.ws, event);
    }
  };
  const seriesChanged = (id: string) => {
    if (!series) return;
    let event: { type: 'series.changed'; data: ReturnType<SeriesService['list']> } | undefined;
    for (const connection of sockets) if (connection.roomId === id && connection.seriesEvents) {
      try { engine.authenticate(id, connection.token); }
      catch { continue; }
      event ??= { type: 'series.changed', data: series.list(id) };
      send(connection.ws, event);
    }
  };
  engine.on('change', change);
  engine.on('seriesChanged', seriesChanged);
  const timer = setInterval(() => { try { engine.tick(); } catch (error) { app.log.error({ err: error }, 'Room checkpoint failed'); } }, 500);
  timer.unref();
  if (options.seriesTimer !== false) series?.start(error => app.log.error({ err: error }, 'Series follow check failed'));
  app.addHook('onClose', async () => {
    closing = true; clearInterval(timer); engine.off('change', change); engine.off('seriesChanged', seriesChanged);
    try {
      await series?.close();
      for (const connection of sockets) {
        engine.disconnect(connection.roomId, connection.memberId, connection.connectionId);
        connection.ws.terminate();
      }
      sockets.clear(); engine.tick();
    } finally { store.close(); }
  });
  return { app, engine, store, series };
}
