// What an open tab asks of the server, in a real browser on the server file as it is now.
// Announcements every ten seconds and not from a tab nobody is looking at, the heartbeat every twenty seconds,
// the server status every minute and not from a hidden tab, and a snapshot of the whole room at most every twenty
// seconds of a client's own accord while a request from the server is answered at once.
//   node tools/verify-polling-load.cjs   (LYCORIS_BUILD= names the browser build; a development build is needed)
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const lycoris = path.resolve(__dirname, '..');
for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[key];
process.env.NO_PROXY = '127.0.0.1,localhost';
// At first the server never asks for a snapshot, so that what the tabs send of their own accord is seen alone.
process.env.EVENTS_SNAPSHOT_THRESHOLD = '1000000'; process.env.MIN_SNAPSHOT_EVENT_ADVANCE = '1'; process.env.MIN_SNAPSHOT_SAVE_INTERVAL_MS = '1';
const { fixture, delay } = require(path.join(lycoris, 'tools/lib/lightweight-browser.cjs'));
const build = process.env.LYCORIS_BUILD || path.join(lycoris, 'tmp/load-fix/dev/browser');
const out = path.join(lycoris, 'tmp/polling-load'); fs.mkdirSync(out, { recursive: true });
const results = [];
const record = (name, detail) => { results.push({ name, passed: true, ...(detail === undefined ? {} : { detail }) }); console.log('PASS ' + name + (detail === undefined ? '' : ' ' + JSON.stringify(detail))); };
const count = (browser, part) => browser.requests.filter(url => url.includes(part)).length;
let env, a, b;

(async () => {
  try {
    env = await fixture(build, 'polling-load', 14883, 19883);
    a = await env.browser('a');
    const intervals = await a.js('(() => { const app = window.app.constructor, status = ng.getComponent(document.querySelector("server-status")).constructor; return { announcements: app.ANNOUNCEMENT_POLL_MS, heartbeat: app.HEARTBEAT_MS, status: status.POLL_MS }; })()');
    assert.deepEqual(intervals, { announcements: 10000, heartbeat: 20000, status: 60000 });
    record('an-open-tab-asks-for-announcements-every-ten-seconds-and-sends-its-heartbeat-every-twenty', intervals);

    // What the tab asks in twenty-two seconds while it is looked at.
    const start = a.requests.length; await delay(22000);
    const seen = { announcements: count(a, '/api/dev/announcements'), heartbeat: count(a, '/api/dev/client-heartbeat'), status: count(a, '/api/status') };
    assert.ok(seen.announcements >= 2 && seen.announcements <= 3, JSON.stringify(seen));
    assert.ok(seen.heartbeat <= 2, JSON.stringify(seen));
    assert.ok(seen.status <= 1, JSON.stringify(seen));
    record('the-asking-of-one-tab-in-twenty-two-seconds', { ...seen, requests: a.requests.length - start });

    // A tab nobody is looking at asks nothing, and asks as soon as it is looked at again.
    await a.js('Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); document.dispatchEvent(new Event("visibilitychange")); true');
    const hidden = a.requests.length; await delay(12500);
    assert.equal(a.requests.length - hidden, 0, 'a hidden tab asked ' + (a.requests.length - hidden) + ' times');
    record('a-tab-that-nobody-is-looking-at-asks-nothing');
    await a.js('Object.defineProperty(document, "hidden", { configurable: true, get: () => false }); document.dispatchEvent(new Event("visibilitychange")); true');
    let waited = 0; while (count(a, '/api/dev/announcements') === seen.announcements && waited < 3000) { await delay(100); waited += 100; }
    assert.ok(count(a, '/api/dev/announcements') > seen.announcements, 'no request after the tab was looked at again');
    record('the-tab-asks-as-soon-as-it-is-looked-at-again', { afterMs: waited });

    // Snapshots of the whole room: what each tab sends is counted here, and when.
    const watch = browser => browser.js('(() => { const c = peer.networkService.connection; window.sentSnapshots = []; const send = c.sendSignal.bind(c); c.sendSignal = message => { if (message && message.type === "snapshot-save") window.sentSnapshots.push(Date.now()); return send(message); }; return true; })()');
    const OPEN = (user, room) => 'peer.networkService.open(' + JSON.stringify(user) + ',' + JSON.stringify(room) + ',"負荷","");true';
    const IN = room => 'peer.networkService.isOpen&&peer.networkService.peerContext.roomId===' + JSON.stringify(room);
    await a.wait('peer.networkService.isOpen');
    await a.js(OPEN('PollA', 'POL')); await a.wait(IN('POL')); await watch(a);
    await delay(6000);
    const alone = await a.js('window.sentSnapshots.length');
    assert.equal(alone, 0, 'a tab alone in a room sent ' + alone + ' snapshots');
    b = await env.browser('b');
    await b.wait('peer.networkService.isOpen');
    await b.js(OPEN('PollB', 'POL')); await b.wait(IN('POL')); await watch(b);
    await delay(9000);
    // The room has a second member: the first sends the room once, three seconds after the member came.
    let times = await a.js('window.sentSnapshots.slice()');
    assert.equal(times.length, 1, JSON.stringify(times));
    record('a-member-sends-the-room-once-when-someone-joins');

    // The second member leaves and comes back as a fresh page: the member that stayed sends the room no sooner
    // than twenty seconds after its last one.
    await b.js('peer.networkService.connection.close();true'); await delay(4000);
    await b.call('Page.navigate', { url: env.origin + '/' });
    await b.wait('!!window.ng && !!document.querySelector("game-table") && !!document.querySelector("game-character") && !!document.querySelector("peer-menu")');
    await b.js("window.app=ng.getComponent(document.querySelector('app-root'));window.peer=ng.getComponent(document.querySelector('peer-menu'));window.gt=ng.getComponent(document.querySelector('game-table'));true");
    await b.wait('peer.networkService.isOpen');
    await b.js(OPEN('PollB', 'POL')); await b.wait(IN('POL'));
    await watch(b);
    await delay(12000);
    times = await a.js('window.sentSnapshots.slice()');
    const gaps = times.slice(1).map((t, i) => t - times[i]);
    assert.ok(times.length <= 2 && gaps.every(gap => gap >= 19000), JSON.stringify(times));
    record('the-member-that-stayed-sends-the-room-no-oftener-than-every-twenty-seconds', { sends: times.length, gapsMs: gaps });

    // On a server that asks for the room once its log has moved, the request is answered at once.
    await env.close(); env = null;
    process.env.EVENTS_SNAPSHOT_THRESHOLD = '3';
    env = await fixture(build, 'polling-load-ask', 14885, 19885);
    a = await env.browser('a2');
    await a.wait('peer.networkService.isOpen');
    await a.js(OPEN('AskA', 'ASK')); await a.wait(IN('ASK')); await watch(a);
    await delay(3000);
    b = await env.browser('b2');
    await b.wait('peer.networkService.isOpen');
    await b.js(OPEN('AskB', 'ASK')); await b.wait(IN('ASK')); await watch(b);
    await delay(9000);
    const sent = async () => (await a.js('window.sentSnapshots.length')) + (await b.js('window.sentSnapshots.length'));
    const before = await sent();
    await a.js("window.token = gt.characters[0]; true");
    await a.js('(async () => { for (let i = 0; i < 6; i++) { token.location = { name: \"table\", x: 200 + i, y: 200 }; await new Promise(r => setTimeout(r, 120)); } return true; })()');
    let total = before; let elapsed = 0;
    while (total === before && elapsed < 15000) { await delay(250); elapsed += 250; total = await sent(); }
    assert.ok(total > before, 'the server asked for a snapshot and nobody answered');
    record('a-request-from-the-server-is-answered-at-once', { before, after: total, afterMs: elapsed });
    console.log(results.length + ' passed, 0 failed');
  } catch (error) {
    console.log('FAIL ' + (error.stack || error).toString().slice(0, 1800)); results.push({ name: 'failed', passed: false, error: String(error.message || error) }); process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(results, null, 1));
    try { if (env) await env.close(); } catch (_) { }
    console.log('POLLING_DONE');
  }
})();

