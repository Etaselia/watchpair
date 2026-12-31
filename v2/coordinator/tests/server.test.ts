import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { buildServer } from '../src/server.js';
import { WebSocket } from 'ws';
const key = () => randomBytes(32).toString('base64url');
const headers = { 'x-watchpair-protocol': '2' };

test('HTTP boundary enforces protocol, input validation and membership before accepting shared commands', async t => {
  const { app } = await buildServer(); t.after(() => app.close()); await app.ready();
  const wrongVersion = await app.inject({ method: 'POST', url: '/v2/rooms', payload: {} });
  assert.equal(wrongVersion.statusCode, 426); assert.equal(wrongVersion.json().error.code, 'UPDATE_REQUIRED');
  const badInput = await app.inject({ method: 'POST', url: '/v2/rooms', headers, payload: { name: 'Test', memberName: 'Host', retryKey: key(), hostId: 'spoof' } });
  assert.equal(badInput.statusCode, 400);
  const created = await app.inject({ method: 'POST', url: '/v2/rooms', headers, payload: { name: 'Test', memberName: 'Host', retryKey: key() } });
  assert.equal(created.statusCode, 200); const room = created.json();
  assert.equal(created.headers['cache-control'], 'no-store');
  const unauthorized = await app.inject({ method: 'GET', url: `/v2/rooms/${room.roomId}`, headers }); assert.equal(unauthorized.statusCode, 401);
  assert.equal(unauthorized.headers['cache-control'], 'no-store');
  const inviteAsAuth = await app.inject({ method: 'GET', url: `/v2/rooms/${room.roomId}`, headers: { ...headers, authorization: `Bearer ${room.invite}` } }); assert.equal(inviteAsAuth.statusCode, 401);
  const auth = { ...headers, authorization: `Bearer ${room.token}` };
  const snapshot = await app.inject({ method: 'GET', url: `/v2/rooms/${room.roomId}`, headers: auth });
  assert.equal(snapshot.statusCode, 200); assert.equal(snapshot.json().hostId, room.memberId);
  assert.equal(snapshot.headers['cache-control'], 'no-store');
  assert.ok(!snapshot.body.includes(room.token)); assert.ok(!snapshot.body.includes(room.recovery));
  const renamed = await app.inject({ method: 'POST', url: `/v2/rooms/${room.roomId}/commands`, headers: auth,
    payload: { operationId: randomUUID(), command: { type: 'room.rename', name: 'Renamed' } } });
  assert.equal(renamed.statusCode, 200);
});

test('small room endpoints bound request bodies and commands authenticate before JSON parsing', async t => {
  const { app, engine } = await buildServer(); t.after(() => app.close());
  const room = engine.create('Test', 'Host', key());
  const oversized = await app.inject({ method: 'POST', url: '/v2/rooms', headers,
    payload: { name: 'x'.repeat(2048), memberName: 'Host', retryKey: key() } });
  assert.equal(oversized.statusCode, 413);
  const oversizedBinary = await app.inject({ method: 'POST', url: '/v2/rooms',
    headers: { ...headers, 'content-type': 'application/vnd.watchpair.torrent' }, payload: Buffer.alloc(2049) });
  assert.equal(oversizedBinary.statusCode, 413);

  const command = { method: 'POST' as const, url: `/v2/rooms/${room.roomId}/commands`, payload: '{',
    headers: { ...headers, 'content-type': 'application/json' } };
  const unauthorized = await app.inject(command);
  assert.equal(unauthorized.statusCode, 401);
  const authenticated = await app.inject({ ...command, headers: { ...command.headers, authorization: `Bearer ${room.token}` } });
  assert.equal(authenticated.statusCode, 400);
});

test('real WebSocket snapshots, heartbeat and credential revocation use authenticated connections', async t => {
  const { app, engine } = await buildServer(); let ws: WebSocket | undefined;
  t.after(async () => { ws?.terminate(); await app.close(); });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const room = engine.create('Socket room', 'Host', key());
  const messages: Record<string, unknown>[] = [];
  const address = app.server.address(); assert.ok(address && typeof address !== 'string');
  ws = new WebSocket(`ws://127.0.0.1:${address.port}/v2/rooms/${room.roomId}/events`, { headers: { ...headers, authorization: `Bearer ${room.token}` } });
  ws.on('message', bytes => messages.push(JSON.parse(bytes.toString())));
  await new Promise<void>((resolve, reject) => { ws!.once('open', resolve); ws!.once('error', reject); });
  await waitFor(() => messages.some(m => m.type === 'snapshot'));
  assert.equal(messages.find(m => m.type === 'snapshot')!.playbackConnectionId, undefined);
  ws.send(JSON.stringify({ type: 'ping', clientTime: 123 })); await waitFor(() => messages.some(m => m.type === 'pong'));
  assert.equal(messages.find(m => m.type === 'pong')!.clientTime, 123);
  const closed = new Promise<number>(resolve => ws.once('close', code => resolve(code)));
  engine.recover(room.roomId, room.recovery, key());
  assert.equal(await closed, 4003);
});

test('resume-capable WebSockets ride out a transport failure but a normal close pauses the room', async t => {
  let now = 1_800_000_000_000;
  const { app, engine } = await buildServer({ now: () => now });
  const sockets: WebSocket[] = [];
  t.after(async () => { for (const ws of sockets) ws.terminate(); await app.close(); });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const room = engine.create('Resume room', 'Host', key());
  const path = `/v2/rooms/${room.roomId}`;
  const address = app.server.address(); assert.ok(address && typeof address !== 'string');
  const playback = () => engine.room(room.roomId).playback;
  const live = () => engine.room(room.roomId).members.find(member => member.id === room.memberId)?.live;
  const connect = async (previous?: string) => {
    const messages: { type: string; playbackConnectionId?: string }[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}${path}/events`, { headers: {
      ...headers, authorization: `Bearer ${room.token}`, 'x-watchpair-playback-resume': '1',
      ...(previous ? { 'x-watchpair-resume-connection': previous } : {}),
    } });
    sockets.push(ws);
    ws.on('message', bytes => messages.push(JSON.parse(bytes.toString())));
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await waitFor(() => messages.some(message => message.type === 'snapshot'));
    const connection = messages.find(message => message.type === 'snapshot')!.playbackConnectionId;
    assert.ok(connection);
    assert.equal(connection, live()?.connectionId);
    return { ws, messages, connection };
  };
  const original = await connect();
  const command = (command: object) => engine.command(room.roomId, room.memberId, {
    operationId: randomUUID(), queueRevision: engine.room(room.roomId).queueRevision,
    generation: playback().generation, command,
  });
  command({ type: 'queue.add',
    source: { id: 'pack', kind: 'torrent', label: 'Show', uri: 'magnet:?xt=urn:btih:fixture', identity: 'btih:fixture' },
    files: [{ mediaId: 'media:episode', path: 'Episode.mkv', label: 'Episode', fileIndex: 0, size: 1000, duration: 100, selected: true }] });
  command({ type: 'watch.join' }); command({ type: 'playback.play' });
  original.ws.send(JSON.stringify({ type: 'status', generation: playback().generation, entryId: playback().entryId,
    identity: 'media:episode', ready: true, reason: '', position: 0, duration: 100, audio: [], subtitles: [], reportedAt: now }));
  await waitFor(() => !playback().paused);
  const generation = playback().generation;

  original.ws.terminate();
  await waitFor(() => live()?.interruptedAt === now);
  now += 1800; engine.tick();
  assert.equal(playback().paused, false);
  const resumed = await connect(original.connection);
  assert.notEqual(resumed.connection, original.connection);
  assert.equal(playback().generation, generation);
  assert.equal(playback().paused, false);
  const publicSnapshot = await app.inject({ url: path, headers: { ...headers, authorization: `Bearer ${room.token}` } });
  assert.equal(publicSnapshot.statusCode, 200);
  assert.equal(publicSnapshot.json().playbackConnectionId, undefined);

  resumed.ws.close(1000);
  await waitFor(() => playback().paused);
  assert.equal(live(), null);
  assert.ok(playback().generation > generation);
});

async function waitFor(fn: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!fn() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(fn(), 'Expected a WebSocket event before timeout');
}

test('large packs cross the actual HTTP boundary and browser invites keep capabilities in the fragment',async t=>{
  const {app,engine}=await buildServer();t.after(()=>app.close());
  const room=engine.create('Large pack','Host',key());
  const files=Array.from({length:10000},(_,i)=>({mediaId:`media:${i}`,path:`Season ${Math.floor(i/100)}/Episode ${i}.mkv`,label:`Episode ${i}`,fileIndex:i,size:1000000,duration:null,selected:true}));
  const result=await app.inject({method:'POST',url:`/v2/rooms/${room.roomId}/commands`,headers:{...headers,authorization:`Bearer ${room.token}`},
    payload:{operationId:randomUUID(),queueRevision:0,command:{type:'queue.add',source:{id:'torrent:pack',kind:'torrent',identity:'torrent:pack',label:'Pack',uri:'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'},files}}});
  assert.equal(result.statusCode,200,result.body);assert.equal(engine.room(room.roomId).entries.length,10000);
  const landing=await app.inject(`/r/${room.roomId}`);assert.equal(landing.statusCode,200);
  assert.ok(landing.headers['content-security-policy']);assert.equal(landing.headers['referrer-policy'],'no-referrer');
  assert.ok(!landing.body.includes(room.token));assert.ok(!landing.body.includes(room.invite));assert.ok(landing.body.includes('location.hash'));
});
