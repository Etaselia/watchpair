import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Engine } from '../src/engine.js';
import { Store } from '../src/store.js';
import { DomainError, mergeCoverage, coverageSeconds, timelinePosition, type Command, type Status } from '../src/protocol.js';

const key = () => randomBytes(32).toString('base64url');
function fixture(database = ':memory:') {
  let time = 1_800_000_000_000;
  const store = new Store(database), engine = new Engine(store, () => time);
  const creatorKey = key(), host = engine.create('Friday watch', 'Host', creatorKey);
  const guest = engine.join(host.roomId, host.invite, 'Guest', key());
  const hostConnection = engine.connect(host.roomId, host.memberId), guestConnection = engine.connect(host.roomId, guest.memberId);
  const room = () => engine.room(host.roomId);
  const command = (c: Command, memberId = host.memberId, extra = {}) => engine.command(host.roomId, memberId, {
    operationId: randomUUID(), queueRevision: room().queueRevision, generation: room().playback.generation, command: c, ...extra,
  });
  const files = [1, 2, 10].map(i => ({ mediaId: `btih:fixture:${i}`, path: `Show/S01/E${i}.mkv`, label: `Episode ${i}`,
    fileIndex: i, size: 10_000_000, duration: 100, selected: true }));
  const add = () => command({ type: 'queue.add', source: { id: 'pack', kind: 'torrent', label: 'Show', uri: 'magnet:?xt=urn:btih:fixture', identity: 'btih:fixture' }, files });
  const status = (who: { memberId: string } = host, connection = hostConnection, overrides: Partial<Status> = {}) => {
    const p = room().playback;
    const entry = room().entries.find(e => e.id === p.entryId);
    engine.status(host.roomId, who.memberId, connection, { type: 'status', generation: p.generation,
      entryId: p.entryId, ready: true, reason: '', position: timelinePosition(p, time), duration: entry?.duration ?? null,
      identity: entry?.mediaId ?? '', audio: ['audio:0', 'audio:1'], subtitles: ['sub:0'], tracksKnown: true, ...overrides });
  };
  const start = () => { add(); command({ type: 'watch.join' }); command({ type: 'playback.play' }); status(); };
  const advance = (milliseconds: number) => { time += milliseconds; };
  return { store, engine, creatorKey, host, guest, hostConnection, guestConnection, room, command, files, add, status, start, advance, now: () => time };
}
function code(expected: string) { return (e: unknown) => e instanceof DomainError && e.code === expected; }

test('watched timestamps are integer Unix milliseconds even with the production fractional clock', t => {
  const f = fixture(); t.after(() => f.store.close()); f.add(); f.advance(0.875);
  const entry = f.room().entries[0]!;
  f.command({ type: 'history.mark', ids: [entry.id], watched: true });
  const saved = f.store.history(f.host.roomId)[0]!;
  assert.equal(saved.watchedAt, Math.trunc(f.now()));
  assert.equal(f.room().entries[0]!.watchedAt, saved.watchedAt);
  assert.equal(saved.path, entry.path);
  assert.equal(saved.sourceLabel, 'Show');
});

test('legacy fractional history migrates its JSON and SQLite order together without losing cursor pages', t => {
  const directory = mkdtempSync(join(tmpdir(), 'watchpair-history-ms-'));
  const path = join(directory, 'room.sqlite');
  const f = fixture(path); f.add();
  f.command({ type: 'history.mark', ids: f.room().entries.map(entry => entry.id), watched: true });
  const legacy = f.store.history(f.host.roomId);
  for (let i = 0; i < legacy.length; ++i) {
    const row = legacy[i]!, time = f.now() + (i + 1) / 10;
    f.store.db.prepare("UPDATE history SET watched_at=?,data=json_set(data,'$.watchedAt',?) WHERE room_id=? AND id=?")
      .run(time, time, f.host.roomId, row.id);
    f.store.db.prepare("UPDATE entries SET data=json_set(data,'$.watchedAt',?) WHERE room_id=? AND id=?")
      .run(time, f.host.roomId, row.entryId);
  }
  f.store.close();
  const reopened = new Store(path);
  t.after(() => { reopened.close(); rmSync(directory, { recursive: true, force: true }); });
  const expected = legacy.map(row => row.id).sort().reverse(), actual: string[] = [];
  let cursor: { time: number; id: string } | null = null;
  for (;;) {
    const rows = reopened.history(f.host.roomId, cursor, 1);
    if (!rows.length) break;
    const row = rows[0]!;
    assert.equal(row.watchedAt, Math.trunc(f.now()));
    actual.push(row.id); cursor = { time: row.watchedAt, id: row.id };
  }
  assert.deepEqual(actual, expected);
  assert.ok(reopened.load()[0]!.entries.every(entry => entry.watchedAt === Math.trunc(f.now())));
});

test('legacy same-name history gains exact entry/source context for season search without guessing removed entries', t => {
  const directory = mkdtempSync(join(tmpdir(), 'watchpair-history-context-'));
  const path = join(directory, 'room.sqlite');
  const f = fixture(path);
  f.command({ type: 'queue.add', source: { id: 'pack', kind: 'torrent', label: 'Skyline Stories', uri: 'magnet:?xt=urn:btih:fixture', identity: 'btih:fixture' },
    files: f.files.slice(0, 2).map((file, i) => ({ ...file, label: 'Episode 1', path: `Show/Season ${i + 1}/Episode 1.mkv` })) });
  f.command({ type: 'history.mark', ids: f.room().entries.map(entry => entry.id), watched: true });
  const historical = f.store.history(f.host.roomId)[0]!;
  f.store.save(f.room(), f.now(), { history: [{ ...historical, id: randomUUID(), entryId: 'removed-entry' }] });
  f.store.db.prepare("UPDATE history SET data=json_remove(data,'$.path','$.sourceId','$.sourceLabel') WHERE room_id=?").run(f.host.roomId);
  f.store.close();
  const reopened = new Store(path);
  t.after(() => { reopened.close(); rmSync(directory, { recursive: true, force: true }); });
  const season = reopened.history(f.host.roomId, null, 200, 'Season 2');
  assert.equal(season.length, 1);
  assert.equal(season[0]!.path, 'Show/Season 2/Episode 1.mkv');
  assert.equal(season[0]!.sourceId, 'pack');
  assert.equal(season[0]!.sourceLabel, 'Skyline Stories');
  assert.equal(reopened.history(f.host.roomId, null, 200, 'Skyline Stories').length, 2);
  const removed = reopened.history(f.host.roomId).find(row => row.entryId === 'removed-entry')!;
  assert.equal(removed.path, undefined);
  assert.equal(removed.sourceId, undefined);
  assert.equal(removed.sourceLabel, undefined);
});

test('all members may clear one shared tab atomically; watched clear removes every history page and replays once', t => {
  const f = fixture(); t.after(() => f.store.close()); f.add();
  const [first, second, third] = f.room().entries;
  f.command({ type: 'history.mark', ids: [first!.id, second!.id], watched: true });
  const history = f.store.history(f.host.roomId)[0]!;
  f.store.save(f.room(), f.now(), { history: Array.from({ length: 205 }, (_, i) => ({ ...history, id: randomUUID(), watchedAt: f.now() - i })) });
  assert.ok(f.store.history(f.host.roomId, null, 1000).length > 200);
  f.command({ type: 'playback.choose', entryId: first!.id });
  const revision = f.room().queueRevision;
  const clear = { operationId: randomUUID(), queueRevision: revision, command: { type: 'queue.clear' as const, scope: 'watched' as const } };
  f.engine.command(f.host.roomId, f.guest.memberId, clear);
  assert.deepEqual(f.room().entries.map(entry => entry.id), [third!.id]);
  assert.equal(f.room().entries[0]!.enabled, true);
  assert.equal(f.room().playback.entryId, third!.id);
  assert.equal(f.room().sources.length, 1);
  assert.equal(f.store.history(f.host.roomId, null, 1000).length, 0);
  assert.equal(f.room().historyGeneration, 1);
  assert.equal(f.store.load()[0]!.historyGeneration, 1);
  assert.equal(f.engine.command(f.host.roomId, f.guest.memberId, clear).replayed, true);
  assert.equal(f.room().historyGeneration, 1);
  assert.throws(() => f.command({ type: 'queue.clear', scope: 'upcoming' }, f.guest.memberId, { queueRevision: revision }), code('QUEUE_CONFLICT'));
  f.command({ type: 'queue.clear', scope: 'upcoming' }, f.guest.memberId);
  assert.equal(f.room().entries[0]!.enabled, false);
  assert.equal(f.room().historyGeneration, 1);
});

test('clearing Upcoming retains watched entries and shared history', t => {
  const f = fixture(); t.after(() => f.store.close()); f.add();
  const first = f.room().entries[0]!;
  f.command({ type: 'history.mark', ids: [first.id], watched: true });
  f.command({ type: 'queue.clear', scope: 'upcoming' }, f.guest.memberId);
  assert.equal(f.room().entries.length, 3);
  assert.deepEqual(f.room().entries.filter(entry => entry.enabled).map(entry => entry.id), [first.id]);
  assert.equal(f.store.history(f.host.roomId).length, 1);
  assert.equal(f.room().historyGeneration, 0);
});

test('removing a catalog source releases its manifest and preserves watched history', t => {
  const f = fixture(); t.after(() => f.store.close());f.add();
  const entry=f.room().entries[0]!;
  f.command({type:'history.mark',ids:[entry.id],watched:true});
  f.command({type:'playback.choose',entryId:entry.id});
  f.command({type:'source.remove',sourceId:'pack'},f.guest.memberId);
  assert.equal(f.room().sources.length,0);assert.equal(f.room().entries.length,0);assert.equal(f.room().playback.entryId,null);
  assert.equal(f.store.history(f.host.roomId,null).length,1);
  assert.equal(f.store.load().find(r=>r.id===f.host.roomId)!.sources.length,0);
});

test('interval union counts distinct viewing and clips to real media duration', () => {
  let intervals = mergeCoverage([], -1, 10, 100);
  intervals = mergeCoverage(intervals, 5, 20, 100);
  intervals = mergeCoverage(intervals, 50, 200, 100);
  intervals = mergeCoverage(intervals, 20, 50, 100);
  assert.deepEqual(intervals, [[0, 100]]); assert.equal(coverageSeconds(intervals), 100);
});

test('a delayed EOF or pause cannot move the shared timeline beyond the media duration',t=>{
  const f=fixture();t.after(()=>f.store.close());f.start();f.advance(102000);
  f.command({type:'playback.pause'});assert.equal(f.room().playback.position,100);
  const saved=JSON.parse(String(f.store.db.prepare('SELECT data FROM runtime WHERE room_id=?').get(f.host.roomId)!.data));assert.equal(saved.playback.position,100);
});

test('heartbeat jitter keeps running playback stable and pings cannot extend stale readiness indefinitely', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  f.command({ type: 'playback.rate', rate: 3 }); f.status();
  f.command({ type: 'watch.join' }, f.guest.memberId); f.status(f.guest, f.guestConnection);
  f.advance(500); f.status(); f.status(f.guest, f.guestConnection);
  const generation = f.room().playback.generation;
  for (let i = 0; i < 20; ++i) {
    f.advance(200); f.status(); f.engine.tick(); f.status(f.guest, f.guestConnection);
    assert.equal(f.room().playback.paused, false);
  }
  const ping = () => {
    f.engine.ping(f.host.roomId, f.host.memberId, f.hostConnection);
    f.engine.ping(f.host.roomId, f.guest.memberId, f.guestConnection);
  };
  f.advance(4000); ping(); f.engine.tick();
  assert.equal(f.room().playback.paused, false);
  assert.equal(f.room().playback.generation, generation);
  f.advance(1001); ping(); f.engine.tick();
  assert.equal(f.room().playback.paused, true);
  assert.ok(f.room().playback.generation > generation);
});

test('reported sample time masks delivery jitter while genuine buffering still pauses immediately', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  f.command({ type: 'playback.rate', rate: 3 }); f.status();
  f.command({ type: 'watch.join' }, f.guest.memberId); f.status(f.guest, f.guestConnection);
  const generation = f.room().playback.generation;
  f.advance(650); f.status();
  const reportedAt = f.now();
  const position = timelinePosition(f.room().playback, reportedAt);
  f.advance(1900);
  f.status(f.guest, f.guestConnection, { reportedAt, position });
  f.engine.tick();
  assert.equal(f.room().playback.paused, false);
  assert.equal(f.room().playback.generation, generation);

  f.status(f.guest, f.guestConnection, { reportedAt: f.now(), ready: false, reason: 'Buffering local copy' });
  assert.equal(f.room().playback.paused, true);
  assert.match(f.room().playback.reason, /Buffering local copy/);
  assert.ok(f.room().playback.generation > generation);
});

test('a seek still requires fresh readiness and matching media from every watcher', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  f.command({ type: 'watch.join' }, f.guest.memberId); f.status(f.guest, f.guestConnection);
  f.command({ type: 'playback.seek', position: 30 }); f.status();
  f.advance(1251); f.status(f.guest, f.guestConnection);
  assert.equal(f.room().playback.paused, true);
  f.status(f.host, f.hostConnection, { identity: 'wrong-media' });
  assert.equal(f.room().playback.paused, true);
  f.status();
  assert.equal(f.room().playback.paused, false);
  assert.equal(f.room().playback.position, 30);
});

test('exact-copy fingerprints cannot be overwritten; history search treats wildcard characters literally', t => {
  const f = fixture(); t.after(() => f.store.close()); f.add();
  const entry = f.room().entries[0]!;
  let event: { type: string; data: { entries?: unknown[]; sources?: unknown[] } } | undefined;
  f.engine.once('change', value => { event = value; });
  f.command({ type: 'queue.identify', entryId: entry.id, sha256: 'a'.repeat(64) });
  assert.equal(f.room().entries[0]!.sha256, 'a'.repeat(64));
  assert.equal(event?.type, 'state'); assert.equal(event?.data.entries?.length, 1); assert.equal(event?.data.sources, undefined);
  assert.equal(f.store.load().find(room => room.id === f.host.roomId)!.entries[0]!.sha256, 'a'.repeat(64));
  assert.equal(f.room().queueRevision, 1, 'background file identification must not invalidate a pending user queue edit');
  assert.throws(() => f.command({ type: 'queue.identify', entryId: entry.id, sha256: 'b'.repeat(64) }), code('FINGERPRINT_CONFLICT'));
  f.command({ type: 'queue.rename', entryId: entry.id, label: 'Episode 100%_complete' });
  f.command({ type: 'history.mark', ids: f.room().entries.map(e => e.id), watched: true });
  assert.equal(f.store.history(f.host.roomId, null, 200, '%_').length, 1);
  assert.equal(f.store.history(f.host.roomId, null, 200, 'EPISODE').length, 3);
  assert.equal(f.store.history(f.host.roomId, null, 200, 'unknown').length, 0);
});

test('private credentials are separate, create/join retries are stable, and snapshots do not expose credentials', t => {
  const f = fixture(); t.after(() => f.store.close());
  const replay = f.engine.create('Friday watch', 'Host', f.creatorKey);
  assert.deepEqual(replay, f.host);
  assert.throws(() => f.engine.authenticate(f.host.roomId, f.host.invite), code('UNAUTHORIZED'));
  assert.throws(() => f.engine.command(f.host.roomId, f.guest.memberId, { operationId: randomUUID(), command: { type: 'room.delete' } }), code('HOST_REQUIRED'));
  const snapshot = JSON.stringify(f.engine.snapshot(f.host.roomId));
  for (const secret of [f.host.token, f.host.invite, f.host.recovery, f.guest.token, 'tokenHash', 'inviteHash', 'recoveryHash', 'joinHash']) assert.ok(!snapshot.includes(secret));
  const retryKey = key(), joined = f.engine.join(f.host.roomId, f.host.invite, 'Third', retryKey);
  assert.deepEqual(f.engine.join(f.host.roomId, f.host.invite, 'Third', retryKey), joined);
  f.command({ type: 'room.rotate-invite' });
  assert.throws(() => f.engine.join(f.host.roomId, f.host.invite, 'Rejected', key()), code('INVITE_REVOKED'));
});

test('queue commands serialize revisions and operation IDs; metadata-only heartbeats do not invalidate queue edits', t => {
  const f = fixture(); t.after(() => f.store.close()); f.add();
  const ids = f.room().entries.map(e => e.id).reverse(), q = f.room().queueRevision;
  const envelope = { operationId: randomUUID(), queueRevision: q, command: { type: 'queue.reorder' as const, ids } };
  const ack = f.engine.command(f.host.roomId, f.guest.memberId, envelope);
  assert.equal(ack.replayed, false); assert.equal(f.engine.command(f.host.roomId, f.guest.memberId, envelope).replayed, true);
  assert.deepEqual(f.room().entries.map(e => e.id), ids);
  assert.throws(() => f.command({ type: 'queue.rename', entryId: ids[0]!, label: 'Stale' }, f.host.memberId, { queueRevision: q }), code('QUEUE_CONFLICT'));
  assert.throws(() => f.engine.command(f.host.roomId, f.guest.memberId, { ...envelope, command: { type: 'queue.reorder', ids: [...ids].reverse() } }), code('OPERATION_CONFLICT'));
  const revision = f.room().queueRevision; f.status(); f.advance(1000); f.status(); assert.equal(f.room().queueRevision, revision);
  f.add(); assert.deepEqual(f.room().entries.map(e => e.id), ids, 're-adding a pack must preserve manual order');
});

test('membership does not block playback; joining stages a watcher; stale readiness cannot finish a seek', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  assert.equal(f.room().playback.paused, false); assert.equal(f.room().members.find(m => m.id === f.guest.memberId)!.watch, 'idle');
  f.command({ type: 'watch.join' }, f.guest.memberId); assert.equal(f.room().playback.paused, false);
  f.status(f.guest, f.guestConnection); assert.equal(f.room().members.find(m => m.id === f.guest.memberId)!.watch, 'active');
  const oldGeneration = f.room().playback.generation;
  f.command({ type: 'playback.seek', position: 60 }); assert.equal(f.room().playback.paused, true);
  f.status(f.guest, f.guestConnection, { generation: oldGeneration }); assert.equal(f.room().playback.paused, true);
  f.status(); assert.equal(f.room().playback.paused, true);
  f.status(f.guest, f.guestConnection, { position: 0 }); assert.equal(f.room().playback.paused, true, 'ready must refer to the target position');
  f.status(f.guest, f.guestConnection); assert.equal(f.room().playback.paused, false);
  f.command({ type: 'playback.pause' }); f.status(); f.status(f.guest, f.guestConnection);
  assert.equal(f.room().playback.paused, true, 'readiness must not override a manual room pause');
});

test('disconnect pauses immediately, a superseded socket cannot disconnect the replacement, and host override excludes a watcher', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  f.command({ type: 'watch.join' }, f.guest.memberId); f.status(f.guest, f.guestConnection); f.advance(1500);
  f.engine.disconnect(f.host.roomId, f.guest.memberId, f.guestConnection);
  assert.equal(f.room().playback.paused, true); assert.match(f.room().playback.reason, /disconnected/);
  const replacement = f.engine.connect(f.host.roomId, f.guest.memberId);
  f.engine.disconnect(f.host.roomId, f.guest.memberId, f.guestConnection);
  assert.equal(f.room().members.find(m => m.id === f.guest.memberId)!.live!.connectionId, replacement);
  assert.throws(() => f.command({ type: 'watch.exclude', memberId: f.host.memberId }, f.guest.memberId), code('HOST_REQUIRED'));
  f.command({ type: 'watch.exclude', memberId: f.guest.memberId }); f.status(); assert.equal(f.room().playback.paused, false);
});

test('brief interruption can resume the same generation until transport grace expires', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  f.command({ type: 'watch.join' }, f.guest.memberId); f.status(f.guest, f.guestConnection);
  f.advance(1000); f.status(); f.status(f.guest, f.guestConnection);
  const generation = f.room().playback.generation;
  const { roomId } = f.host, { memberId } = f.guest;
  f.engine.interrupt(roomId, memberId, f.guestConnection);
  f.advance(1500); f.status(); f.engine.tick();
  assert.equal(f.room().playback.paused, false);
  const replacement = f.engine.connect(roomId, memberId, f.guestConnection);
  assert.notEqual(replacement, f.guestConnection);
  f.engine.disconnect(roomId, memberId, f.guestConnection);
  f.status(f.guest, replacement);
  assert.equal(f.room().playback.paused, false);
  assert.equal(f.room().playback.generation, generation);

  f.engine.interrupt(roomId, memberId, replacement);
  f.advance(3001); f.status(); f.engine.tick();
  assert.equal(f.room().playback.paused, true);
  assert.ok(f.room().playback.generation > generation);
  const late = f.engine.connect(roomId, memberId, replacement);
  assert.equal(f.room().playback.paused, true);
  f.status(); f.status(f.guest, late);
  assert.equal(f.room().playback.paused, false);
});

test('the interruption window cannot extend the running playback heartbeat deadline', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  f.command({ type: 'watch.join' }, f.guest.memberId); f.status(f.guest, f.guestConnection);
  f.advance(4000); f.status();
  f.engine.interrupt(f.host.roomId, f.guest.memberId, f.guestConnection);
  f.engine.tick();
  assert.equal(f.room().playback.paused, false);
  f.advance(1001); f.status(); f.engine.tick();
  assert.equal(f.room().playback.paused, true);
});

test('silent loss detection and host succession preserve pause authority', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  f.command({ type: 'room.successor', memberId: f.guest.memberId }); f.advance(5001);
  f.engine.ping(f.host.roomId, f.guest.memberId, f.guestConnection); f.engine.tick();
  assert.equal(f.room().playback.paused, true);
  assert.throws(() => f.command({ type: 'playback.play' }, f.guest.memberId), code('HOST_OFFLINE'));
  f.command({ type: 'room.claim-host' }, f.guest.memberId); assert.equal(f.room().hostId, f.guest.memberId);
  assert.throws(() => f.engine.recover(f.host.roomId, f.host.recovery, key()), code('INVALID_RECOVERY'));
});

test('shared track mismatches block the barrier and a common track clears it', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  f.command({ type: 'watch.join' }, f.guest.memberId); f.status(f.guest, f.guestConnection);
  f.command({ type: 'tracks.select', audio: 'audio:1', subtitle: 'sub:missing', subtitleDelay: 0.5 });
  f.status(); f.status(f.guest, f.guestConnection); assert.equal(f.room().playback.paused, true); assert.match(f.room().playback.reason, /subtitle track/);
  const pausedRevision = f.room().revision;
  for (let i = 0; i < 10; ++i) { f.advance(100); f.status(); f.status(f.guest, f.guestConnection); }
  assert.equal(f.room().revision, pausedRevision, 'an unchanged readiness barrier must not churn event revisions');
  f.command({ type: 'tracks.select', audio: 'audio:0', subtitle: 'sub:0', subtitleDelay: 0 }); f.status(); f.status(f.guest, f.guestConnection);
  assert.equal(f.room().playback.paused, false);
});

test('episode transitions preserve a shared subtitle only after fresh inventories from every active watcher', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  f.command({ type: 'watch.join' }, f.guest.memberId); f.status(f.guest, f.guestConnection);
  f.command({ type: 'tracks.select', audio: 'auto', subtitle: 'sub:0', subtitleDelay: 0.75 });
  f.status(); f.status(f.guest, f.guestConnection);
  const previous = { ...f.room().playback };
  f.command({ type: 'playback.next' });
  const transitionGeneration = f.room().playback.generation;
  assert.equal(f.room().playback.subtitleTransition, true);
  f.status(f.host, f.hostConnection, { ready: false, tracksKnown: false, subtitles: [] });
  assert.equal(f.room().playback.subtitle, 'sub:0', 'loading is not proof that a track is absent');
  f.status(f.guest, f.guestConnection, { generation: previous.generation, entryId: previous.entryId, subtitles: [] });
  f.status(f.guest, f.guestConnection, { identity: 'different-media', subtitles: [] });
  assert.equal(f.room().playback.subtitle, 'sub:0', 'stale and wrong-media inventories cannot choose fallback');
  f.status();
  assert.equal(f.room().playback.subtitleTransition, true);
  assert.equal(f.room().playback.paused, true);
  f.status(f.guest, f.guestConnection);
  assert.equal(f.room().playback.subtitleTransition, false);
  assert.equal(f.room().playback.subtitle, 'sub:0');
  assert.equal(f.room().playback.subtitleDelay, 0.75);
  assert.ok(f.room().playback.generation > transitionGeneration);
  assert.equal(f.room().playback.paused, true, 'provisional inventories are not applied-track readiness');
  f.status(f.host, f.hostConnection, { generation: transitionGeneration });
  f.status(f.guest, f.guestConnection, { generation: transitionGeneration });
  assert.equal(f.room().playback.paused, true, 'pre-resolution ready reports cannot start playback');
  f.status();
  assert.equal(f.room().playback.paused, true);
  f.status(f.guest, f.guestConnection);
  assert.equal(f.room().playback.paused, false);
});

test('one active watcher missing an inherited subtitle switches the whole room off and resumes normally', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  f.command({ type: 'watch.join' }, f.guest.memberId); f.status(f.guest, f.guestConnection);
  f.command({ type: 'tracks.select', audio: 'auto', subtitle: 'sub:0', subtitleDelay: 1.25 });
  f.status(); f.status(f.guest, f.guestConnection);
  f.command({ type: 'playback.next' });
  const generation = f.room().playback.generation;
  f.status();
  f.status(f.guest, f.guestConnection, { ready: false, subtitles: [] });
  assert.equal(f.room().playback.subtitle, 'off');
  assert.equal(f.room().playback.subtitleDelay, 0);
  assert.equal(f.room().playback.subtitleTransition, false);
  assert.ok(f.room().playback.generation > generation);
  assert.equal(f.room().playback.requested, true);
  f.status(); f.status(f.guest, f.guestConnection, { subtitles: [] });
  assert.equal(f.room().playback.paused, false);
});

test('manual episode choice resolves inherited subtitles while paused and ignores idle members', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  f.command({ type: 'tracks.select', audio: 'auto', subtitle: 'sub:0', subtitleDelay: -0.5 }); f.status();
  f.command({ type: 'playback.choose', entryId: f.room().entries[1]!.id });
  f.status(f.guest, f.guestConnection, { subtitles: [] });
  assert.equal(f.room().playback.subtitle, 'sub:0');
  f.status(f.host, f.hostConnection, { subtitles: [], ready: false });
  assert.equal(f.room().playback.subtitle, 'off');
  assert.equal(f.room().playback.subtitleDelay, 0);
  assert.equal(f.room().playback.requested, false);
  assert.equal(f.room().playback.paused, true);
});

test('an explicit selection supersedes inherited resolution and retains the same-episode mismatch barrier', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  f.command({ type: 'tracks.select', audio: 'auto', subtitle: 'sub:0', subtitleDelay: 0 }); f.status();
  f.command({ type: 'playback.next' });
  f.command({ type: 'tracks.select', audio: 'auto', subtitle: 'sub:explicit', subtitleDelay: 0.5 });
  f.status(f.host, f.hostConnection, { subtitles: [], ready: false });
  assert.equal(f.room().playback.subtitle, 'sub:explicit');
  assert.equal(f.room().playback.subtitleDelay, 0.5);
  assert.equal(f.room().playback.subtitleTransition, false);
  assert.equal(f.room().playback.paused, true);
  assert.match(f.room().playback.reason, /subtitle track/);
  f.command({ type: 'playback.choose', entryId: f.room().playback.entryId! });
  f.command({ type: 'playback.play' }); f.status(f.host, f.hostConnection, { subtitles: [], ready: false });
  assert.equal(f.room().playback.subtitle, 'sub:explicit', 'choosing the same episode is not a transition');
});

test('external subtitles and their delays never carry to another entry or beyond the end of the queue', t => {
  for (const transition of ['next', 'choose', 'remove', 'clear'] as const) {
    const f = fixture(); t.after(() => f.store.close()); f.start();
    f.command({ type: 'tracks.select', audio: 'auto', subtitle: `ext:${'a'.repeat(64)}`, subtitleDelay: 2 });
    if (transition === 'next') f.command({ type: 'playback.next' });
    else if (transition === 'choose') f.command({ type: 'playback.choose', entryId: f.room().entries[1]!.id });
    else if (transition === 'remove') f.command({ type: 'queue.remove', ids: [f.room().playback.entryId!] });
    else f.command({ type: 'queue.clear', scope: 'upcoming' });
    assert.equal(f.room().playback.subtitle, 'off', transition);
    assert.equal(f.room().playback.subtitleDelay, 0, transition);
    assert.equal(f.room().playback.subtitleTransition, false, transition);
  }
});

test('loss detection checkpoints the paused generation rather than an obsolete playing snapshot', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start(); f.advance(5001); f.engine.tick();
  const stored = JSON.parse(String(f.store.db.prepare('SELECT data FROM runtime WHERE room_id=?').get(f.host.roomId)!.data));
  assert.equal(stored.playback.paused, true); assert.equal(stored.playback.generation, f.room().playback.generation);
  assert.equal(stored.playback.position, f.room().playback.position);
});

test('room creation and its private retry mapping are one database transaction', t => {
  const store = new Store(':memory:'); t.after(() => store.close()); const engine = new Engine(store);
  store.db.exec("CREATE TRIGGER fail_creation BEFORE INSERT ON creations BEGIN SELECT RAISE(ABORT,'Simulated disk failure'); END;");
  const retryKey = key(); assert.throws(() => engine.create('Room', 'Host', retryKey), /Simulated disk failure/);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM rooms').get()!.n, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM runtime').get()!.n, 0);
  store.db.exec('DROP TRIGGER fail_creation'); const created = engine.create('Room', 'Host', retryKey);
  assert.deepEqual(engine.create('Room', 'Host', retryKey), created);
});

test('more than half of distinct shared coverage archives during playback and keeps its download selected', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  const currentId = f.room().playback.entryId!;
  f.advance(500); f.status();
  for (let i = 0; i < 50; ++i) { f.advance(1000); f.status(); f.engine.ping(f.host.roomId, f.guest.memberId, f.guestConnection); f.engine.tick(); }
  assert.equal(coverageSeconds(f.room().entries[0]!.coverage), 50);
  assert.equal(f.room().entries[0]!.watchedAt, null);
  f.advance(10); f.status();
  const entry = f.room().entries.find(e => e.id === currentId)!;
  assert.notEqual(entry.watchedAt, null); assert.equal(entry.enabled, true); assert.equal(f.room().playback.entryId, currentId); assert.equal(f.room().playback.paused, false);
  assert.equal(f.store.history(f.host.roomId).length, 1); assert.equal(f.store.history(f.host.roomId)[0]!.method, 'automatic');
  f.command({ type: 'history.mark', ids: [currentId], watched: false }, f.guest.memberId);
  assert.equal(f.room().entries.find(e => e.id === currentId)!.watchedAt, null); assert.equal(f.store.history(f.host.roomId).length, 1);
  f.command({ type: 'history.mark', ids: [currentId], watched: true }, f.guest.memberId); assert.equal(f.store.history(f.host.roomId).length, 2);
});

test('an episode archives on a switch at 80% of its timeline, even with less than half played', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  const [first, second, third] = f.room().entries;
  f.command({ type: 'playback.seek', position: 79.99 });
  f.command({ type: 'playback.choose', entryId: second!.id });
  assert.equal(f.room().entries[0]!.watchedAt, null);
  f.command({ type: 'playback.seek', position: 80 });
  assert.equal(f.room().entries[1]!.watchedAt, null);
  f.command({ type: 'playback.next' });
  assert.equal(f.room().playback.entryId, third!.id);
  assert.equal(f.room().entries[1]!.watchedAt, f.now());
  const history = f.store.history(f.host.roomId);
  assert.equal(history.length, 1);
  assert.equal(history[0]!.entryId, second!.id);
  assert.equal(history[0]!.coverage, 0);
});

test('seeking forward is not viewed coverage; removing the current episode advances and invalidates pending work', t => {
  const f = fixture(); t.after(() => f.store.close()); f.start();
  f.advance(1500); f.status(); f.command({ type: 'playback.seek', position: 80 }); f.status();
  for (let i = 0; i < 6; ++i) { f.advance(1000); f.status(); }
  const current = f.room().entries.find(e => e.id === f.room().playback.entryId)!;
  assert.equal(current.watchedAt, null); assert.ok(coverageSeconds(current.coverage) < 10);
  const generation = f.room().playback.generation;
  f.command({ type: 'queue.remove', ids: [current.id] }, f.guest.memberId);
  assert.notEqual(f.room().playback.entryId, current.id); assert.equal(f.room().playback.position, 0); assert.equal(f.room().playback.paused, true); assert.ok(f.room().playback.generation > generation);
  assert.ok(f.store.history(f.host.roomId)[0]!.coverage < 10);
});

test('recovery retries survive restart, revoke old host credentials, and durable state resumes paused', t => {
  const directory = mkdtempSync(join(tmpdir(), 'watchpair-coordinator-'));
  const path = join(directory, 'room.sqlite'), f = fixture(path); f.start(); f.advance(5000); f.status(); f.engine.tick();
  let originalOpen = true, reopened: Store | undefined;
  t.after(() => {
    if (originalOpen) f.store.close(); reopened?.close();
    assert.equal(dirname(directory), tmpdir()); assert.ok(basename(directory).startsWith('watchpair-coordinator-'));
    rmSync(directory, { recursive: true, force: true });
  });
  const requestKey = key(), recovered = f.engine.recover(f.host.roomId, f.host.recovery, requestKey);
  assert.throws(() => f.engine.authenticate(f.host.roomId, f.host.token), code('UNAUTHORIZED'));
  assert.throws(() => f.engine.recover(f.host.roomId, f.host.recovery, key()), code('INVALID_RECOVERY'));
  f.store.close(); originalOpen = false; const store = new Store(path); reopened = store; const engine = new Engine(store, f.now);
  assert.deepEqual(engine.recover(f.host.roomId, f.host.recovery, requestKey), recovered);
  assert.equal(engine.authenticate(f.host.roomId, recovered.token).id, f.host.memberId);
  const room = engine.room(f.host.roomId); assert.equal(room.entries.length, 3); assert.equal(room.playback.paused, true); assert.equal(room.playback.requested, false);
  assert.ok(room.members.every(m => !m.live && m.watch === 'idle'));
});

test('SQL failure does not acknowledge or apply a queue mutation; large packs retain original indexes and bounded commit time', t => {
  const f = fixture(); t.after(() => f.store.close());
  const files = Array.from({ length: 10_000 }, (_, i) => ({ mediaId: `asset:${i}`, path: `Seasons/Season${Math.floor(i / 100)}/Episode${i}.mkv`,
    label: `Episode ${i}`, fileIndex: i * 2 + 1, size: 1000, duration: 100, selected: true }));
  const begin = performance.now(); f.command({ type: 'queue.add', source: { id: 'huge', kind: 'torrent', label: 'Large pack', uri: 'magnet:?xt=urn:btih:large', identity: 'btih:large' }, files });
  assert.equal(f.room().entries.length, 10_000); assert.equal(new Set(f.room().entries.map(e => e.fileIndex)).size, 10_000);
  assert.ok(performance.now() - begin < 5000, '10,000 entries should not block for seconds on the reference machine');
  const before = JSON.stringify(f.engine.snapshot(f.host.roomId)), save = f.store.save.bind(f.store);
  f.store.save = () => { throw new Error('Simulated disk full'); };
  assert.throws(() => f.command({ type: 'queue.remove', ids: [f.room().entries[0]!.id] }), /disk full/);
  f.store.save = save; assert.equal(JSON.stringify(f.engine.snapshot(f.host.roomId)), before);
});

const day = 86_400_000;

test('room retention is host-only, persists and preserves history, disabled entries and current playback', t => {
  const f = fixture(); t.after(() => f.store.close()); f.add();
  const [first, second, third] = f.room().entries.map(e => e.id) as [string, string, string];
  assert.equal(f.engine.snapshot(f.host.roomId).retentionDays, 7);
  assert.throws(() => f.command({ type: 'room.retention', days: 0 }, f.guest.memberId), code('HOST_REQUIRED'));
  assert.throws(() => f.command({ type: 'room.retention', days: -1 } as unknown as Command), /Invalid/);
  f.command({ type: 'playback.choose', entryId: first });
  f.command({ type: 'queue.remove', ids: [third] });
  f.command({ type: 'history.mark', ids: [first, second], watched: true });
  f.command({ type: 'room.retention', days: 0 });
  assert.equal(f.store.load()[0]!.retentionDays, 0);
  f.advance(100 * day); f.engine.tick();
  assert.equal(f.room().entries.length, 3);
  f.command({ type: 'room.retention', days: 14 });
  const revision = f.room().queueRevision;
  f.advance(60_000); f.engine.tick();
  assert.equal(f.room().queueRevision, revision + 1);
  assert.deepEqual(f.room().entries.map(e => e.id), [first, third]);
  assert.equal(f.room().playback.entryId, first);
  assert.equal(f.room().sources.length, 1);
  assert.equal(f.room().entries[1]!.enabled, false);
  assert.equal(f.store.history(f.host.roomId).length, 2);
  assert.equal(f.store.load()[0]!.entries.length, 2);
  f.command({ type: 'history.rewatch', entryId: first });
  f.advance(day); f.engine.tick();
  assert.equal(f.room().entries.length, 2);
});

test('default cleanup frees a finished pack only after seven days and commits atomically', t => {
  const f = fixture(); t.after(() => f.store.close()); f.add();
  f.command({ type: 'history.mark', ids: f.room().entries.map(e => e.id), watched: true });
  f.advance(7 * day - 60_000); f.engine.tick();
  assert.equal(f.room().entries.length, 3);
  const before = f.room(), save = f.store.save.bind(f.store);
  f.advance(60_000);
  f.store.save = () => { throw new Error('disk full'); };
  assert.throws(() => f.engine.tick(), /disk full/);
  assert.equal(f.room(), before);
  assert.equal(f.store.load()[0]!.entries.length, 3);
  f.store.save = save;
  f.advance(60_000); f.engine.tick();
  assert.equal(f.room().entries.length, 0);
  assert.equal(f.room().sources.length, 0);
  assert.equal(f.store.load()[0]!.sources.length, 0);
  assert.equal(f.store.history(f.host.roomId).length, 3);
  assert.equal(f.room().historyGeneration, 0);
});

test('upgraded rooms drop empty sources but keep standalone subtitles and a restart-safe grace period', t => {
  const f = fixture(); t.after(() => f.store.close()); f.add();
  f.command({ type: 'history.mark', ids: f.room().entries.map(e => e.id), watched: true });
  const room = f.room();
  room.sources.push({ ...room.sources[0]!, id: 'empty' }, { ...room.sources[0]!, id: 'sub', kind: 'share',
    assets: [{ kind: 'subtitle', path: 'a.srt', size: 20, fileIndex: 0, sha256: 'a'.repeat(64), merkleRoot: 'b'.repeat(64) }] });
  f.store.save(room, f.now(), { metadata: true });
  f.store.db.exec("UPDATE rooms SET data=json_remove(data,'$.retentionDays','$.retentionStart')");
  f.advance(30 * day);
  const upgraded = new Engine(f.store, f.now);
  upgraded.tick();
  assert.deepEqual(upgraded.room(room.id).sources.map(s => s.id), ['pack', 'sub']);
  f.advance(6 * day);
  const restarted = new Engine(f.store, f.now);
  restarted.tick();
  assert.equal(restarted.room(room.id).entries.length, 3);
  f.advance(day); restarted.tick();
  assert.deepEqual(restarted.room(room.id).sources.map(s => s.id), ['sub']);
  assert.equal(f.store.history(room.id).length, 3);
});

test('manual clear releases the final source immediately even when timed cleanup is off', t => {
  const f = fixture(); t.after(() => f.store.close()); f.add();
  f.command({ type: 'room.retention', days: 0 });
  f.command({ type: 'history.mark', ids: f.room().entries.map(e => e.id), watched: true });
  f.command({ type: 'queue.clear', scope: 'watched' });
  assert.equal(f.room().sources.length, 0);
  assert.equal(f.store.load()[0]!.sources.length, 0);
  assert.equal(f.store.history(f.host.roomId).length, 0);
});

test('1,024 sources support queue edits and existing packs at capacity', t => {
  const f = fixture(); t.after(() => f.store.close()); f.add();
  const room = f.room();
  for (let i = 1; i < 1023; ++i) {
    const id = 'src-' + i;
    room.sources.push({ ...room.sources[0]!, id, identity: id });
    room.entries.push({ ...room.entries[0]!, id, sourceId: id, mediaId: id, viewingId: randomUUID() });
  }
  const add = (id: string, index: number) => f.command({ type: 'queue.add',
    source: { ...room.sources[0]!, id, identity: id },
    files: [{ ...f.files[0]!, mediaId: id + index, fileIndex: index }] });
  const start = performance.now();
  add('last', 1); add('last', 2);
  const snapshot = f.engine.snapshot(room.id);
  const bytes = Buffer.byteLength(JSON.stringify(snapshot));
  const elapsed = performance.now() - start;
  t.diagnostic('Two appends and snapshot: ' + Math.round(elapsed) + ' ms, ' + bytes + ' bytes');
  assert.ok(elapsed < 5000);
  assert.equal(snapshot.sources.length, 1024);
  assert.equal(snapshot.sourceLimit, 1024);
  assert.throws(() => add('overflow', 1), code('SOURCE_LIMIT'));
  assert.equal(f.store.load()[0]!.sources.length, 1024);
});
