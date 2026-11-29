// Someone whose line shuts SkyWay out: security software, a strict network. Real browsers on the fixture server,
// which says that it issues SkyWay tokens. SkyWay itself is never reached: the socket to it is replaced in the page
// before any script runs.   LYCORIS_BUILD=<a built browser folder> node tools/verify-p2p-shut-out.cjs
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const WS = require('ws');
const { fixture, delay, shutSkyWay } = require('./lib/lightweight-browser.cjs');

const build = process.env.LYCORIS_BUILD || 'tmp/p2p-shutout/dev/browser';
const out = path.join(__dirname, '..', 'tmp', 'p2p-shut-out');
const results = [];
let env;
const sockets = [];
const report = (name, ok, detail) => {
  results.push({ name, passed: !!ok, ...(detail ? { detail } : {}) });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' ' + JSON.stringify(detail).slice(0, 700) : ''));
};
const button = (selector, text) => '[...document.querySelectorAll("' + selector + ' button")].find(b => b.textContent.trim() === ' + JSON.stringify(text) + ')';

async function click(s, expression) {
  const wrapped = '(() => { const e = (' + expression + '); if (!e) throw Error("Missing click target");' +
    ' e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect();' +
    ' const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);' +
    ' return { x: r.left + r.width / 2, y: r.top + r.height / 2, hit: e === hit || e.contains(hit) }; })()';
  const point = await s.js(wrapped);
  assert(point.hit, 'Click blocked: ' + expression);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await s.call('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', clickCount: 1 });
  }
  await delay(250);
}

// The fixture keeps every modal out of the way for tests that drive components directly. This one uses the lobby's.
async function showModals(s) {
  const shown = await s.js('(() => { const style = [...document.querySelectorAll("style")].find(s => s.textContent === "modal,.modal-background{display:none!important}");' +
    ' if (style) style.textContent = ".modal-background{display:none!important}"; return !!style; })()');
  assert(shown, 'The fixture style that hides modals was not found');
}

// Rooms are opened from outside Angular here, so the menu's own state is brought up to date first.
async function openLobby(s) {
  await s.js('ng.applyChanges(document.querySelector("peer-menu")); true');
  await s.wait('(' + button('peer-menu', 'ロビー（ルーム一覧）を表示') + ')?.matches(":enabled")');
  await click(s, button('peer-menu', 'ロビー（ルーム一覧）を表示'));
  await s.wait('!!document.querySelector("lobby")');
}

async function nameRoom(s, name) {
  await s.wait('!!document.querySelector("room-setting input")');
  await s.js('(() => { const e = document.querySelector("room-setting input"); e.value = ' + JSON.stringify(name) +
    '; e.dispatchEvent(new Event("input", { bubbles: true })); return true; })()');
}

const state = s => s.js('(() => { const n = window.peer.networkService, c = n.connection;' +
  ' return { open: n.isOpen, room: n.peerContext.roomName, isRoom: n.peerContext.isRoom, transport: n.transport, peers: n.peerIds.length,' +
  ' socket: c && c.socket ? c.socket.readyState : null, skyway: c && c.p2pAvailable }; })()');

// What Network says when it gives up on SkyWay. What it said before is kept, so that the page is told as well.
const hook = s => s.js('(() => { window.shutOuts = []; const n = peer.networkService, prev = n.callback.onShutOut;' +
  ' n.callback.onShutOut = (context, carried, reason) => { shutOuts.push({ carried, reason, roomId: context.roomId, roomName: context.roomName });' +
  ' if (prev) prev(context, carried, reason); }; return typeof prev; })()');

const look = s => s.js('(() => { const n = peer.networkService, l = ng.getComponent(document.querySelector("lobby"));' +
  ' return { note: n.peerToPeerLookNote, shown: l.p2pLookNote, delayed: n.peerToPeerLookDelayed,' +
  ' stored: Number(localStorage.getItem("udonarium.p2pLookNotBefore.v1") || 0) > Date.now(),' +
  ' inPage: document.querySelector("lobby").textContent.includes("SkyWay") }; })()');

const modalSaying = words => '[...document.querySelectorAll("modal")].find(m => m.textContent.includes(' + JSON.stringify(words) + '))';
const tight = text => String(text || '').split('').filter(c => 32 < c.charCodeAt(0)).join('');
// The modal with these words in it: what it says, then it is closed.
const readModal = async (s, words) => {
  await s.wait('!!(' + modalSaying(words) + ')', 150);
  const text = await s.js(modalSaying(words) + '.textContent');
  const closed = await s.js('(() => { const b = ' + modalSaying(words) + '.querySelector(".title-button button"); if (b) b.click(); return !!b; })()');
  assert(closed, 'The modal has no button to close it');
  await delay(250);
  return tight(text);
};

// Every window on top goes, one after the other.
const closeModals = async s => {
  for (let n = 0; n < 6; n++) {
    const closed = await s.js('(() => { const b = document.querySelector("modal .title-button button"); if (b) b.click(); return !!b; })()');
    if (!closed) return;
    await delay(300);
  }
};

// Peers that are nothing but a socket to the server.
function rawSocket(message, done) {
  return new Promise((resolve, reject) => {
    const socket = new WS(env.origin.replace('http:', 'ws:') + '/signaling');
    sockets.push(socket);
    const timer = setTimeout(() => { socket.close(); reject(Error('socket timeout')); }, 5000);
    socket.on('open', () => socket.send(JSON.stringify(message)));
    socket.on('message', raw => {
      const reply = JSON.parse(raw.toString());
      if (!done(reply)) return;
      clearTimeout(timer);
      if (reply.type === 'error') { socket.close(); reject(Error(reply.errorType + ': ' + reply.message)); return; }
      resolve(reply);
    });
    socket.on('error', reject);
  });
}
// What the server lists. The socket has done its job and goes.
const listRooms = () => rawSocket({ type: 'list' }, reply => {
  if (reply.type !== 'peers') return false;
  sockets[sockets.length - 1].close();
  return true;
});

const lobbySettled = '!(document.querySelector("lobby") && ng.getComponent(document.querySelector("lobby")).isReloading)';

(async () => {
  fs.mkdirSync(out, { recursive: true });
  // The fixture's server says that it issues SkyWay tokens. What it signs is for no real app, and SkyWay is not reached anyway.
  process.env.SKYWAY_APP_ID = 'test-app';
  process.env.SKYWAY_SECRET_KEY = 'test-secret';
  try {
    // 1. The line drops SkyWay without a word.
    env = await fixture(build, 'p2p-shut-out-silent', 14859, 20059);
    const a = await env.browser('a', { before: shutSkyWay('silent') });
    await showModals(a);
    assert.equal(await hook(a), 'function', 'Network does not tell when SkyWay is shut out');
    await openLobby(a);
    const firstStart = Date.now();
    await a.wait(lobbySettled, 250);
    const firstMs = Date.now() - firstStart;
    const first = await look(a);
    report('when-skyway-never-answers-the-lobby-gives-the-look-up-after-ten-seconds',
      7000 <= firstMs && firstMs < 14000 && first.note.includes('探せませんでした') && first.stored && first.inPage,
      { firstMs, ...first, skywaySockets: await a.js('window.skywaySockets || 0') });

    await click(a, button('lobby', '一覧を更新'));
    const secondStart = Date.now();
    await a.wait(lobbySettled, 100);
    const secondMs = Date.now() - secondStart;
    const second = await look(a);
    report('the-lobby-does-not-wait-for-skyway-a-second-time',
      secondMs < 3000 && second.delayed && second.note.includes('探していません') && second.inPage, { secondMs, ...second });

    // 2. A room made as P2P on purpose is opened again by the server.
    await click(a, button('lobby', '新しいルームを作成する'));
    await a.wait('!!document.querySelector("room-setting input[name=roomTransport]")');
    await click(a, 'document.querySelector("room-setting input[name=roomTransport][value=p2p]")');
    await nameRoom(a, 'あえてP2P');
    const madeStart = Date.now();
    await click(a, button('room-setting', '新しいルームを作成'));
    await a.wait('peer.networkService.isOpen && peer.networkService.peerContext.roomName === "あえてP2P" && peer.networkService.transport === "relay"', 450);
    const madeMs = Date.now() - madeStart;
    const made = await state(a);
    const remembered = await a.js('JSON.parse(localStorage.getItem("udonarium.roomTransports.v1") || "{}")[peer.networkService.peerContext.roomId + peer.networkService.peerContext.roomName]');
    const shutOuts = await a.js('shutOuts');
    const told = await readModal(a, 'サーバー通信で開きました');
    report('a-room-made-as-p2p-is-opened-again-by-the-server',
      made.open && made.isRoom && madeMs >= 13000 && shutOuts.length === 1 && shutOuts[0].carried === true && shutOuts[0].reason === 'no-answer' && remembered === 'relay',
      { madeMs, ...made, shutOuts, remembered });
    report('the-person-is-told-that-the-room-is-carried-by-the-server', told.includes(tight('接続方式を変えました')) && told.includes('あえてP2P'), { told: told.slice(0, 120) });
    const message = await listRooms();
    const announced = Object.keys(message.transports || {});
    const madeRoom = await a.js('peer.networkService.peerContext.roomId');
    report('the-server-carries-the-room-that-was-made-as-p2p', announced.length === 0 && message.peers.some(peer => peer.includes(madeRoom)), { announced, peers: message.peers.length, madeRoom });

    // 3. A room that is only joined is carried by SkyWay for its members: there is no other way in.
    await a.js('peer.networkService.open("joiner", "z9z", "入れないP2P", "", "p2p"); true');
    const joinStart = Date.now();
    await a.wait('shutOuts.some(s => !s.carried) && peer.networkService.transport === "relay" && !peer.networkService.peerContext.isRoom && peer.networkService.isOpen', 450);
    const joinMs = Date.now() - joinStart;
    const back = await state(a);
    const refused = await a.js('shutOuts.filter(s => !s.carried)');
    const said = await readModal(a, 'P2P の部屋に入れません');
    report('a-p2p-room-that-cannot-be-entered-is-left-and-the-person-is-told',
      back.open && !back.isRoom && back.transport === 'relay' && refused.length === 1 && refused[0].roomId === 'z9z' && refused[0].reason === 'no-answer' && joinMs >= 13000,
      { joinMs, ...back, refused });
    report('the-message-says-what-is-wrong-and-what-to-do', said.includes(tight('SkyWay に接続できませんでした')) && said.includes('サーバー通信'), { said: said.slice(0, 160) });

    // 4. None of that keeps the person out of a room made the usual way.
    await closeModals(a);
    await openLobby(a);
    const againStart = Date.now();
    await a.wait(lobbySettled, 100);
    const againMs = Date.now() - againStart;
    const third = await look(a);
    await click(a, button('lobby', '新しいルームを作成する'));
    await a.wait('!!document.querySelector("room-setting input")');
    await nameRoom(a, '鯖の部屋');
    await click(a, button('room-setting', '新しいルームを作成'));
    await a.wait('peer.networkService.isOpen && peer.networkService.peerContext.roomName === "鯖の部屋"', 100);
    const usual = await state(a);
    report('a-room-made-the-usual-way-needs-no-skyway', usual.transport === 'relay' && usual.open && againMs < 3000 && third.note.includes('探していません'), { againMs, ...usual });
    await env.close();
    env = null;

    // 5. SkyWay closes the socket at once.
    env = await fixture(build, 'p2p-shut-out-refused', 14869, 20069);
    const b = await env.browser('b', { before: shutSkyWay('refused') });
    await showModals(b);
    await hook(b);
    await openLobby(b);
    const bStart = Date.now();
    await b.wait(lobbySettled, 250);
    const bMs = Date.now() - bStart;
    const bLook = await look(b);
    report('when-skyway-refuses-at-once-the-lobby-loses-little-time', bMs < 8000 && bLook.note.includes('探せませんでした') && bLook.stored, { bMs, ...bLook });
    await click(b, button('lobby', '新しいルームを作成する'));
    await b.wait('!!document.querySelector("room-setting input[name=roomTransport]")');
    await click(b, 'document.querySelector("room-setting input[name=roomTransport][value=p2p]")');
    await nameRoom(b, '拒まれてP2P');
    const bMadeStart = Date.now();
    await click(b, button('room-setting', '新しいルームを作成'));
    await b.wait('peer.networkService.isOpen && peer.networkService.peerContext.roomName === "拒まれてP2P" && peer.networkService.transport === "relay"', 300);
    const bMadeMs = Date.now() - bMadeStart;
    const bMade = await state(b);
    const bShut = await b.js('shutOuts');
    const bTold = await readModal(b, 'サーバー通信で開きました');
    report('a-room-made-as-p2p-is-opened-again-by-the-server-without-waiting-for-the-limit',
      bMade.open && bMade.isRoom && bMadeMs < 14000 && bShut.length === 1 && bShut[0].carried === true && bShut[0].reason !== 'no-answer' && bTold.includes(tight('接続方式を変えました')),
      { bMadeMs, ...bMade, bShut });
    report('no-page-exception', a.exceptions.length === 0 && b.exceptions.length === 0, { a: a.exceptions.slice(0, 2).map(x => x.text), b: b.exceptions.slice(0, 2).map(x => x.text) });
  } catch (error) {
    report('p2p-shut-out-flow', false, { error: error.stack || String(error) });
  } finally {
    for (const socket of sockets) socket.close();
    if (env) await env.close();
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(results, null, 1));
    const failed = results.filter(r => !r.passed).length;
    console.log(results.length - failed + ' passed, ' + failed + ' failed');
    if (failed) process.exitCode = 1;
  }
})();
