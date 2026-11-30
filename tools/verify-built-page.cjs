// The pages as built for production, served by the fixture server and driven through what is on screen. Such a
// build has no test hooks (window.ng), so nothing here reads a component: only the page is believed.
// SkyWay is shut out of the page on purpose, as by security software or a strict network.
//   LYCORIS_BUILD=<a built browser folder> node tools/verify-built-page.cjs
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { fixture, delay, shutSkyWay } = require('./lib/lightweight-browser.cjs');

const build = process.env.LYCORIS_BUILD || 'tmp/p2p-shutout/prod/browser';
const out = path.join(__dirname, '..', 'tmp', 'p2p-shut-out');
const results = [];
let env;
const report = (name, ok, detail) => {
  results.push({ name, passed: !!ok, ...(detail ? { detail } : {}) });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' ' + JSON.stringify(detail).slice(0, 700) : ''));
};
const button = (selector, text) => '[...document.querySelectorAll("' + selector + ' button")].find(b => b.textContent.trim() === ' + JSON.stringify(text) + ')';
const modalSaying = words => '[...document.querySelectorAll("modal")].find(m => m.textContent.includes(' + JSON.stringify(words) + '))';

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
  await delay(300);
}

async function nameRoom(s, name) {
  await s.wait('!!document.querySelector("room-setting input")', 100);
  await s.js('(() => { const e = document.querySelector("room-setting input"); e.value = ' + JSON.stringify(name) +
    '; e.dispatchEvent(new Event("input", { bubbles: true })); return true; })()');
}

// A point that is really on a piece on the table, found by asking the page what lies there. The floating windows go out of the way first.
const pointOnAPiece = s => s.js('(() => {' +
  ' const panels = Array.from(document.querySelectorAll(".draggable-panel")).filter(p => !p.matches("peer-menu") && !p.closest("peer-menu") && !p.querySelector("peer-menu"));' +
  ' panels.forEach(p => { p.style.display = "none"; });' +
  ' for (const host of Array.from(document.querySelectorAll("game-character"))) {' +
  '   for (const e of [host, ...host.querySelectorAll("*")]) {' +
  '     const r = e.getBoundingClientRect(); if (r.width < 12 || r.height < 12) continue;' +
  '     const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);' +
  '     if (x < 5 || y < 5 || x > innerWidth - 5 || y > innerHeight - 5) continue;' +
  '     const hit = document.elementFromPoint(x, y);' +
  '     if (hit && hit.closest("game-character") === host) return { x, y };' +
  '   }' +
  ' }' +
  ' return null; })()');

async function rightClick(s, point) {
  await s.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await s.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'right', buttons: 2, clickCount: 1 });
  await s.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'right', buttons: 2, clickCount: 1 });
  await delay(600);
}

const visibleItems = 'Array.from(document.querySelectorAll("context-menu li")).filter(li => li.offsetParent !== null)';
// A menu item by its words: whether its box is ticked, or null when there is no such item.
const menuItem = (s, words) => s.js('(() => { const li = ' + visibleItems + '.filter(li => li.textContent.includes(' + JSON.stringify(words) + ')).pop();' +
  ' return li ? { checked: !!(li.querySelector("input[type=checkbox]") || {}).checked } : null; })()');
const pressItem = (s, words) => s.js('(() => { const li = ' + visibleItems + '.filter(li => li.textContent.includes(' + JSON.stringify(words) + ')).pop(); if (!li) return false; li.click(); return true; })()');

(async () => {
  fs.mkdirSync(out, { recursive: true });
  // The fixture's server says that it issues SkyWay tokens. SkyWay itself is never reached.
  process.env.SKYWAY_APP_ID = 'test-app';
  process.env.SKYWAY_SECRET_KEY = 'test-secret';
  try {
    // LYCORIS_SERVER_SOURCE points at another server file to try with these pages, as a package under test does.
    env = await fixture(build, 'built-page', 14879, 20079, process.env.LYCORIS_SERVER_SOURCE ? { serverSource: path.resolve(process.env.LYCORIS_SERVER_SOURCE) } : {});
    const a = await env.browser('a', { before: shutSkyWay('silent'), hooks: false });
    const main = await a.js('[...document.scripts].map(s => s.src.split("/").pop()).find(n => /^main-/.test(n)) || "main.js"');
    const hooks = await a.js('typeof window.ng');
    report('the-built-page-opens', main.length > 4 && hooks === 'undefined', { main, hooks });

    // A page just opened has its window on top. It goes, one after the other.
    for (let n = 0; n < 6; n++) {
      const closed = await a.js('(() => { const b = document.querySelector("modal .title-button button"); if (b) b.click(); return !!b; })()');
      if (!closed) break;
      await delay(400);
    }

    // The two switches of a piece's sheet are in the piece's own menu, right where it is right-clicked.
    const onPiece = await pointOnAPiece(a);
    assert(onPiece, 'No piece on the table to click');
    await rightClick(a, onPiece);
    const hiddenBox = await menuItem(a, 'テーブルインベントリ非表示'), silentBox = await menuItem(a, '発言をしない');
    report('the-menu-of-a-piece-has-the-two-switches', !!hiddenBox && hiddenBox.checked === false && !!silentBox && silentBox.checked === false, { hiddenBox, silentBox });
    await pressItem(a, 'テーブルインベントリ非表示');
    await rightClick(a, onPiece);
    const ticked = await menuItem(a, 'テーブルインベントリ非表示');
    await pressItem(a, 'テーブルインベントリ非表示');
    report('a-switch-is-flipped-from-the-menu', !!ticked && ticked.checked === true, { ticked });

    const lobbyButton = button('peer-menu', 'ロビー（ルーム一覧）を表示');
    await a.wait('(' + lobbyButton + ')?.matches(":enabled")', 150);
    await click(a, lobbyButton);
    await a.wait('!!document.querySelector("lobby")', 100);
    const lookStart = Date.now();
    await a.wait('document.querySelector("lobby").textContent.includes("探せませんでした")', 200);
    const lookMs = Date.now() - lookStart;
    report('the-lobby-gives-up-on-skyway-and-says-so', 7000 <= lookMs && lookMs < 15000, { lookMs });

    await click(a, button('lobby', '新しいルームを作成する'));
    await a.wait('!!document.querySelector("room-setting input[name=roomTransport]")', 100);
    await click(a, 'document.querySelector("room-setting input[name=roomTransport][value=p2p]")');
    await nameRoom(a, 'あえてP2P');
    await click(a, button('room-setting', '新しいルームを作成'));
    const madeStart = Date.now();
    await a.wait('!!(' + modalSaying('サーバー通信で開きました') + ')', 300);
    const madeMs = Date.now() - madeStart;
    report('a-p2p-room-is-opened-again-by-the-server-and-the-person-is-told', 13000 <= madeMs && madeMs < 25000, { madeMs });
    await click(a, modalSaying('サーバー通信で開きました') + '.querySelector(".title-button button")');

    if (!(await a.js('!!document.querySelector("lobby")'))) {
      await a.wait('(' + lobbyButton + ')?.matches(":enabled")', 150);
      await click(a, lobbyButton);
    }
    await a.wait('!!document.querySelector("lobby")', 100);
    await click(a, button('lobby', '一覧を更新'));
    const row = '[...document.querySelectorAll("lobby tr")].find(tr => tr.textContent.includes("あえてP2P"))';
    await a.wait('!!(' + row + ')', 150);
    const badge = await a.js(row + '.querySelector(".transport-badge").textContent.trim()');
    report('the-lobby-names-the-room-the-server-carries', badge === 'サーバー通信', { badge });
    report('no-page-exception', a.exceptions.length === 0, { a: a.exceptions.slice(0, 2).map(x => x.text) });
  } catch (error) {
    report('built-page-flow', false, { error: error.stack || String(error) });
  } finally {
    if (env) await env.close();
    fs.writeFileSync(path.join(out, 'built-page-results.json'), JSON.stringify(results, null, 1));
    const failed = results.filter(r => !r.passed).length;
    console.log(results.length - failed + ' passed, ' + failed + ' failed');
    if (failed) process.exitCode = 1;
  }
})();
