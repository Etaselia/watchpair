import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const WebSocket = createRequire('/app/package.json')('ws');
const base = 'https://38-180-216-137.sslip.io:8443';
const protocol = { 'X-WatchPair-Protocol': '2' };
const retryKey = () => randomBytes(32).toString('base64url');
const auth = token => ({ authorization: `Bearer ${token}` });
const timeout = () => AbortSignal.timeout(10_000);

async function request(path, token, body) {
  const response = await fetch(base + path, { method: body ? 'POST' : 'GET', redirect: 'error', signal: timeout(),
    headers: { ...protocol, ...(token ? auth(token) : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body && JSON.stringify(body) });
  assert.equal(response.status, 200, 'The coordinator returned an unexpected HTTP status');
  return response.json();
}
function message(socket, accept) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('WebSocket message timed out')), 8000);
    function receive(bytes) {
      try { const data = JSON.parse(bytes.toString()); if (accept(data)) finish(null, data); }
      catch (error) { finish(error); }
    }
    function finish(error, data) {
      clearTimeout(timer);
      socket.off('message', receive);
      socket.off('error', finish);
      if (error) reject(error); else resolve(data);
    }
    socket.on('message', receive);
    socket.once('error', finish);
  });
}

const health = await request('/health');
assert.equal(health.ok, true);
assert.equal(health.protocol, 2);
const version = await request('/v2/version');
assert.equal(version.version, health.version);
assert.equal(version.seriesPendingFollows, true);
assert.equal(version.seriesSeasonFromWatched, true);
const host = await request('/v2/rooms', null, { name: 'Deployment verification', memberName: 'Host', retryKey: retryKey() });
const path = `/v2/rooms/${host.roomId}`;
const sockets = [];
const command = (member, body, queueRevision) => request(path + '/commands', member.token, {
  operationId: randomUUID(), ...(queueRevision === undefined ? {} : { queueRevision }), command: body,
});

try {
  const guest = await request(path + '/join', null, { invite: host.invite, name: 'Guest', retryKey: retryKey() });
  const participants = [host, guest].map(member => ({ member, pair: generateKeyPairSync('x25519') }));
  for (const { member, pair } of participants) {
    const socket = new WebSocket(base.replace('https:', 'wss:') + path + '/events', { headers: { ...protocol, ...auth(member.token) } });
    sockets.push(socket);
    const event = await message(socket, data => data.type === 'snapshot');
    assert.equal(event.seriesPreference, true);
    assert.equal(event.data.name, 'Deployment verification');
    const pending = message(socket, data => data.type === 'pong');
    socket.send(JSON.stringify({ type: 'ping', clientTime: Date.now() }));
    await pending;
    const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
    await command(member, { type: 'member.key', publicKey });
  }
  const guestQueue = message(sockets[1], data => data.type === 'snapshot' && data.data.entries.length === 1);
  const [event] = await Promise.all([guestQueue, command(host, { type: 'queue.add',
    source: { id: 'torrent:smoke', kind: 'torrent', identity: 'torrent:smoke', label: 'Fixture',
      uri: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    files: [{ mediaId: 'media:smoke', path: 'Episode.mkv', label: 'Fixture episode', fileIndex: 0,
      size: 1024, duration: 100, selected: true }] }, 0)]);
  const episode = event.data.entries[0];
  await command(guest, { type: 'history.mark', ids: [episode.id], watched: true }, event.data.queueRevision);
  const history = await request(path + '/history', host.token);
  assert.equal(history.items.length, 1);
  assert.equal(history.items[0].entryId, episode.id);
  console.log('Room passed authenticated WebSockets, guest queue delivery, and shared watched history.');

  const tickets = await Promise.all(participants.map(({ member }, index) => request(path + '/transfer-ticket', member.token, {
    peerId: participants[1 - index].member.memberId, listenPort: 0,
  })));
  const context = Buffer.from(`WatchPair/v2/share\0${host.roomId}\0${[host.memberId, guest.memberId].sort().join('\0')}`);
  const salt = createHash('sha256').update(context).digest();
  const keys = participants.map(({ pair }, index) => {
    const peer = participants[1 - index].pair.publicKey;
    assert.equal(tickets[index].peerPublicKey, peer.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64'));
    assert.equal(tickets[index].relayUrl, base);
    assert.ok(tickets[index].ticket);
    return Buffer.from(hkdfSync('sha256', diffieHellman({ privateKey: pair.privateKey, publicKey: peer }), salt, context, 32));
  });
  const endpoint = base + '/v2/relay/';
  for (const sender of [0, 1]) {
    const receiver = 1 - sender;
    const original = randomBytes(64 * 1024), nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', keys[sender], nonce);
    cipher.setAAD(context);
    const frame = Buffer.concat([nonce, cipher.update(original), cipher.final(), cipher.getAuthTag()]);
    const [received, sent] = await Promise.all([
      fetch(endpoint + 'receive', { headers: auth(tickets[receiver].ticket), signal: timeout(), redirect: 'error' }),
      fetch(endpoint + 'send', { method: 'POST', headers: { ...auth(tickets[sender].ticket),
        'content-type': 'application/octet-stream' }, body: frame, signal: timeout(), redirect: 'error' }),
    ]);
    assert.equal(sent.status, 202);
    assert.equal(received.status, 200);
    assert.ok(Number(sent.headers.get('x-ratelimit-limit')) > 0, 'Relay admission limit is missing');
    const delivered = Buffer.from(await received.arrayBuffer());
    assert.deepEqual(delivered, frame);
    const decipher = createDecipheriv('aes-256-gcm', keys[receiver], delivered.subarray(0, 12));
    decipher.setAAD(context);
    decipher.setAuthTag(delivered.subarray(-16));
    assert.deepEqual(Buffer.concat([decipher.update(delivered.subarray(12, -16)), decipher.final()]), original);
  }
  const unauthorized = await fetch(endpoint + 'receive', { signal: timeout(), redirect: 'error' });
  assert.equal(unauthorized.status, 401);
  await unauthorized.body?.cancel();
  console.log('Relay passed encrypted 64 KiB transfers in both directions with fresh coordinator tickets. Admission limit is active.');
} finally {
  for (const socket of sockets) socket.terminate();
  await command(host, { type: 'room.delete' });
  console.log('Removed the disposable verification room.');
}
