// The server when it carries rooms: /api/status stays short whatever the store holds, its two figures that need
// the whole store are right and follow a change, the server keeps answering while they are gathered, the developer
// media pages list the whole folder, the room file follows off the loop, and shutdown writes every room.
// The walk that the request used to do is timed on the same data for comparison.
//   node tools/test-server-status-cost.cjs
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net'), crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[key];
process.env.NO_PROXY = '127.0.0.1,localhost';
const root = path.resolve(__dirname, '..');
const WS = require(path.join(root, 'node_modules/ws')), mp = require(path.join(root, 'node_modules/msgpack-lite')), lz = require(path.join(root, 'node_modules/lzbase62'));
const results = [];
const record = (name, detail) => { results.push({ name, passed: true, ...(detail === undefined ? {} : { detail }) }); console.log('PASS ' + name + (detail === undefined ? '' : ' ' + JSON.stringify(detail))); };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const ROOM_NAME = lz.compress('負荷'); // lzbase62.compress must be called once in a process: a second call never returns
const hash = n => crypto.createHash('sha256').update('lycoris-status-cost-' + n).digest('hex');
const ROOMS = 4, OBJECTS = 3000, EVENTS_AFTER_SNAPSHOT = 1500, MEDIA_FILES = 12000, REFERENCED = 10;
const SAVED = MEDIA_FILES + REFERENCED;

// A piece with text attributes, one image in every three hundred, and a hash inside a packed JSON attribute.
function object(index, room) {
  const image = index % 300 === 0 ? hash(index % REFERENCED) : '';
  const pack = JSON.stringify({ list: [index % 7 === 0 ? hash(index % REFERENCED) : 'none', 'item'] });
  return { identifier: 'object-' + index, aliasName: 'data', majorVersion: 1, minorVersion: 0.1, syncData: { parentIdentifier: index ? 'object-0' : '', value: 'v'.repeat(160), attributes: { name: 'コマ ' + index, note: 'n'.repeat(200), room, imageIdentifier: image, pack } } };
}

function makeData(server) {
  const rooms = path.join(server, 'data', 'rooms'), media = path.join(server, 'data', 'media');
  for (const kind of ['image', 'audio', 'model']) fs.mkdirSync(path.join(media, kind), { recursive: true });
  fs.mkdirSync(rooms, { recursive: true });
  const upd = data => ({ eventName: 'UPDATE_GAME_OBJECT', data });
  const roomFiles = [];
  for (let room = 0; room < ROOMS; room++) {
    // The first room is the one a member can enter without a password; the others differ by the password digest.
    const roomKey = room === 0 ? 'room:RSC:' + ROOM_NAME + ':' : 'room:RSC:' + ROOM_NAME + ':digest' + room;
    const objects = []; for (let i = 0; i < OBJECTS; i++) objects.push(object(i, room));
    const events = [];
    for (let i = 0; i < EVENTS_AFTER_SNAPSHOT; i++) events.push({ seq: OBJECTS + i + 1, at: 1700000000000 + i, from: 'peer', container: { data: Buffer.from(mp.encode([upd(object(i % OBJECTS, room))])).toString('base64'), isCompressed: false } });
    const file = path.join(rooms, Buffer.from(roomKey).toString('base64url') + '.json');
    fs.writeFileSync(file, JSON.stringify({ roomKey, seq: OBJECTS + EVENTS_AFTER_SNAPSHOT, snapshotSeq: OBJECTS, snapshot: { at: 1, from: 'peer', data: { objects } }, events, updatedAt: new Date().toISOString(), lastEmptyAt: null }));
    roomFiles.push({ roomKey, file });
  }
  for (let i = 0; i < SAVED; i++) fs.writeFileSync(path.join(media, 'image', hash(i)), '');
  return roomFiles;
}

function freePort() { return new Promise(resolve => { const probe = net.createServer(); probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); }); }); }

async function start(base, port) {
  const server = path.join(base, 'server');
  fs.mkdirSync(server, { recursive: true });
  fs.copyFileSync(path.join(root, 'unified-server.js'), path.join(server, 'unified-server.js'));
  for (const name of ['node_modules', 'signaling-server']) fs.symlinkSync(path.join(root, name), path.join(server, name), 'dir');
  const roomFiles = makeData(server);
  const log = fs.openSync(path.join(base, 'server.log'), 'w');
  const child = spawn(process.execPath, [path.join(server, 'unified-server.js')], { cwd: server, stdio: ['ignore', log, log], env: { ...process.env, PORT: String(port), STATUS_MEDIA_REFRESH_MS: '400', MEDIA_GC_INTERVAL_MS: '3600000', ROOM_GC_INTERVAL_MS: '3600000', DEV_ADMIN_TOKEN: 'status-cost-token' } });
  for (let n = 0; n < 200; n++) { try { if ((await fetch('http://127.0.0.1:' + port + '/v1/status')).ok) return { child, roomFiles, server }; } catch (_) { } await delay(100); }
  throw Error('The server did not come up: ' + fs.readFileSync(path.join(base, 'server.log'), 'utf8').slice(-600));
}
const stop = child => new Promise(resolve => { if (child.exitCode != null) return resolve(child.exitCode); child.once('exit', code => resolve(code)); child.kill('SIGTERM'); });

const origin = port => 'http://127.0.0.1:' + port;
const getJson = async (url, headers) => { const t = performance.now(); const response = await fetch(url, { headers }); const body = await response.json(); return { ms: performance.now() - t, response, body }; };
const stats = values => { const sorted = values.slice().sort((a, b) => a - b); return { p50: Math.round(sorted[Math.floor(sorted.length * .5)]), p95: Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * .95))]), max: Math.round(sorted[sorted.length - 1]) }; };
async function until(test, label, tries = 100, wait = 100) { let last; for (let n = 0; n < tries; n++) { last = await test(); if (last) return last; await delay(wait); } throw Error('Timeout ' + label + ' ' + JSON.stringify(last).slice(0, 300)); }

(async () => {
  let running;
  try {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lycoris-status-cost-'));
    const port = await freePort();
    running = await start(base, port);
    const { child, roomFiles, server } = running;
    const data = fs.readdirSync(path.join(server, 'data', 'rooms')).map(name => JSON.parse(fs.readFileSync(path.join(server, 'data', 'rooms', name), 'utf8')));
    assert.equal(data.length, ROOMS);

    // While the first figures are gathered (every room walked, the whole folder read), the server keeps answering.
    const early = []; for (let n = 0; n < 40; n++) { early.push(await getJson(origin(port) + '/api/dev/announcements?since=0')); await delay(40); }
    const earlyStats = stats(early.map(x => x.ms));
    assert.ok(early.every(x => x.response.status === 200) && earlyStats.p95 < 120 && earlyStats.max < 600, JSON.stringify(earlyStats));
    record('the-server-keeps-answering-while-the-first-figures-are-gathered', earlyStats);

    // The figures cover every room and the whole folder.
    const first = await until(async () => { const { body } = await getJson(origin(port) + '/api/status'); return body.media.figuresAt > 0 ? body : null; }, 'the first figures');
    assert.equal(first.media.saved, SAVED); assert.equal(first.media.referenced, REFERENCED);
    assert.equal(first.roomDetails.length, ROOMS); assert.ok(first.roomDetails.every(room => room.snapshotObjects === OBJECTS && room.events === EVENTS_AFTER_SNAPSHOT));
    record('the-status-figures-cover-every-room-and-the-whole-media-folder', { saved: first.media.saved, referenced: first.media.referenced });

    // The request itself.
    const quick = []; for (let n = 0; n < 60; n++) quick.push(await getJson(origin(port) + '/api/status'));
    const quickStats = stats(quick.map(x => x.ms));
    assert.ok(quickStats.p95 < 100, JSON.stringify(quickStats));
    record('the-status-request-stays-short-with-rooms-of-thousands-of-objects', quickStats);

    // The walk the request used to do, on the same data, in this process: every room serialized and scanned, the folder listed.
    const pattern = /\b[a-f0-9]{64}\b/ig;
    const oldWalk = () => {
      const hashes = new Set();
      for (const room of data) { const text = JSON.stringify({ snapshot: room.snapshot || null, events: room.events || [] }); pattern.lastIndex = 0; let match; while ((match = pattern.exec(text))) hashes.add(match[0].toLowerCase()); }
      let count = 0; for (const kind of ['image', 'audio', 'model']) for (const name of fs.readdirSync(path.join(server, 'data', 'media', kind))) if (/^[a-f0-9]{64}$/i.test(name)) count++;
      return { hashes: hashes.size, count };
    };
    const walkTimes = []; let walked;
    for (let n = 0; n < 5; n++) { const t = performance.now(); walked = oldWalk(); walkTimes.push(Math.round(performance.now() - t)); }
    const walkMedian = stats(walkTimes).p50;
    assert.deepEqual(walked, { hashes: REFERENCED, count: SAVED });
    // Half of the walks cost more than this, against the middle request: the second figure of a request moves with what else the machine does.
    assert.ok(quickStats.p50 <= 10 && walkMedian >= 10 * quickStats.p50, 'walk ' + walkMedian + 'ms against request ' + quickStats.p50 + 'ms');
    record('the-walk-the-request-used-to-do-costs-far-more-than-the-request', { walkMedianMs: walkMedian, requestP50Ms: quickStats.p50, requestP95Ms: quickStats.p95 });

    // The developer pages list the whole folder.
    const admin = { Authorization: 'Bearer status-cost-token' };
    const devStatus = await getJson(origin(port) + '/api/dev/status', admin);
    const media = await getJson(origin(port) + '/api/dev/media?limit=5', admin);
    assert.equal(devStatus.body.media.count, SAVED); assert.equal(media.body.total, SAVED); assert.equal(media.body.media.length, 5);
    record('the-developer-pages-list-the-whole-media-folder', { count: devStatus.body.media.count, ms: Math.round(devStatus.ms) });

    // A member saves a snapshot with a new image in it: it is walked and counted.
    const socket = new WS(origin(port).replace('http:', 'ws:') + '/signaling');
    const inbox = []; socket.on('message', raw => inbox.push(JSON.parse(raw.toString())));
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    const take = types => until(() => { const found = inbox.find(m => types.includes(m.type)); if (found) inbox.splice(inbox.indexOf(found), 1); return found; }, 'message ' + types, 100, 50);
    socket.send(JSON.stringify({ type: 'register', mode: 'relay', id: 'tsc001RSC' + ROOM_NAME + '-' }));
    assert.equal((await take(['registered', 'error'])).type, 'registered');
    const extra = object(OBJECTS, 0); extra.identifier = 'object-new'; extra.syncData.attributes.imageIdentifier = hash(424242);
    const objects = data[0].snapshot.data.objects.concat([extra]);
    socket.send(JSON.stringify({ type: 'snapshot-save', snapshot: { objects } }));
    const ack = await take(['snapshot-ack', 'snapshot-rejected']);
    assert.equal(ack.type, 'snapshot-ack', JSON.stringify(ack));
    const after = await until(async () => { const { body } = await getJson(origin(port) + '/api/status'); return body.media.referenced === REFERENCED + 1 ? body : null; }, 'the new image counted', 100);
    record('a-new-snapshot-is-walked-and-its-image-counted', { referenced: after.media.referenced, objects: after.roomDetails.find(room => room.roomKey === roomFiles[0].roomKey).snapshotObjects });

    // The room file follows, written off the loop, and nothing is left half written.
    const written = await until(() => { const text = fs.readFileSync(roomFiles[0].file, 'utf8'); return text.includes('"snapshotSeq":' + ack.snapshotSeq + ',') ? JSON.parse(text) : null; }, 'the room file', 100);
    await delay(1200);
    assert.ok(!fs.readdirSync(path.join(server, 'data', 'rooms')).some(name => name.includes('.tmp')), 'a temporary file was left');
    assert.equal(written.snapshot.data.objects.length, OBJECTS + 1);
    record('the-room-file-follows-with-nothing-left-half-written', { snapshotSeq: written.snapshotSeq });

    // Shutdown writes every room.
    socket.close();
    assert.equal(await stop(child), 0);
    const kept = JSON.parse(fs.readFileSync(roomFiles[0].file, 'utf8'));
    assert.equal(kept.seq, ack.seq); assert.equal(kept.snapshot.data.objects.length, OBJECTS + 1);
    record('shutdown-writes-every-room-before-it-ends', { seq: kept.seq });
    console.log(results.length + ' passed, 0 failed');
  } catch (error) {
    console.log('FAIL ' + (error.stack || error).toString().slice(0, 2000)); results.push({ name: 'failed', passed: false }); process.exitCode = 1;
  } finally {
    if (running && running.child.exitCode == null) await stop(running.child);
  }
})();

