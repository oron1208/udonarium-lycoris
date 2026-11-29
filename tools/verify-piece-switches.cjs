// The two switches of a piece's sheet (テーブルインベントリ非表示, 発言をしない) are flipped from the piece's own
// menu, where it is right-clicked. They take effect at once, reach the other member, and the sheet says the same.
// Real browsers on the fixture server.   LYCORIS_BUILD=<a built browser folder> node tools/verify-piece-switches.cjs
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { fixture, delay } = require('./lib/lightweight-browser.cjs');

const build = process.env.LYCORIS_BUILD || 'tmp/piece-switches/dev/browser';
const out = path.join(__dirname, '..', 'tmp', 'piece-switches');
const results = [];
let env;
const report = (name, ok, detail) => {
  results.push({ name, passed: !!ok, ...(detail ? { detail } : {}) });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' ' + JSON.stringify(detail).slice(0, 700) : ''));
  if (!ok) process.exitCode = 1;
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

async function openLobby(s) {
  await s.js('ng.applyChanges(document.querySelector("peer-menu")); true');
  await s.wait('(' + button('peer-menu', 'ロビー（ルーム一覧）を表示') + ')?.matches(":enabled")');
  await click(s, button('peer-menu', 'ロビー（ルーム一覧）を表示'));
  await s.wait('!!document.querySelector("lobby")');
}

// Every window on top goes, one after the other.
const closeModals = async s => {
  for (let n = 0; n < 6; n++) {
    const closed = await s.js('(() => { const b = document.querySelector("modal .title-button button"); if (b) b.click(); return !!b; })()');
    if (!closed) return;
    await delay(300);
  }
};

async function nameRoom(s, name) {
  await s.wait('!!document.querySelector("room-setting input")');
  await s.js('(() => { const e = document.querySelector("room-setting input"); e.value = ' + JSON.stringify(name) +
    '; e.dispatchEvent(new Event("input", { bubbles: true })); return true; })()');
}

const listed = name => '[...document.querySelectorAll("lobby tr")].some(tr => tr.textContent.includes(' + JSON.stringify(name) + '))';
async function joinRow(s, name) {
  const row = '[...document.querySelectorAll("lobby tr")].find(tr => tr.textContent.includes(' + JSON.stringify(name) + ') && tr.querySelector("button"))';
  await s.wait(row + ' !== undefined');
  await click(s, row + '.querySelector("button")');
}

// A point that is really on the piece, found by asking the page what lies there.
const pointOnPiece = (s, id) => s.js('(() => {' +
  ' const hosts = Array.from(document.querySelectorAll("game-character")).filter(h => {' +
  '   const c = ng.getComponent(h); return c && c.gameCharacter && c.gameCharacter.identifier === ' + JSON.stringify(id) + '; });' +
  ' for (const host of hosts) {' +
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
// A menu item by its words: whether its box is ticked.
const item = (s, words) => s.js('(() => { const li = ' + visibleItems + '.filter(li => li.textContent.includes(' + JSON.stringify(words) + ')).pop();' +
  ' return li ? { checked: !!(li.querySelector("input[type=checkbox]") || {}).checked } : null; })()');
const press = (s, words) => s.js('(() => { const li = ' + visibleItems + '.filter(li => li.textContent.includes(' + JSON.stringify(words) + ')).pop(); if (!li) return false; li.click(); return true; })()');

const switches = (s, id) => s.js('(() => { const c = gt.characters.find(c => c.identifier === ' + JSON.stringify(id) + '); return c ? { hidden: c.hideInventory, silent: c.nonTalkFlag } : null; })()');
const reaches = async (s, id, what, value) => s.wait('(() => { const c = gt.characters.find(c => c.identifier === ' + JSON.stringify(id) + '); return c && c.' + what + ' === ' + value + '; })()', 100);

(async () => {
  fs.mkdirSync(out, { recursive: true });
  try {
    env = await fixture(build, 'piece-switches', 14899, 20099);
    const a = await env.browser('a'), b = await env.browser('b');
    await showModals(a);
    await showModals(b);
    await openLobby(a);
    await click(a, button('lobby', '新しいルームを作成する'));
    await nameRoom(a, 'スイッチの部屋');
    await click(a, button('room-setting', '新しいルームを作成'));
    await a.wait('peer.networkService.isOpen && peer.networkService.peerContext.roomName === "スイッチの部屋"', 200);
    const piece = await a.js('(() => { const c = gt.characters.find(c => c.location.name === "table") || gt.characters[0]; return c ? { name: c.name, id: c.identifier } : null; })()');
    assert(piece && piece.id, 'No piece on the table');
    // The lobby's window is still on top after a room is made from it, and the chat's window floats over the table.
    await closeModals(a);
    await a.js('(() => { document.querySelectorAll(".draggable-panel").forEach(p => { p.style.display = "none"; }); return true; })()');
    await delay(300);
    await openLobby(b);
    await b.wait(listed('スイッチの部屋'), 300);
    await joinRow(b, 'スイッチの部屋');
    await b.wait('peer.networkService.isOpen && peer.networkService.peerContext.roomName === "スイッチの部屋" && peer.networkService.peerIds.length >= 2', 200);
    await b.wait('!!gt.characters.find(c => c.identifier === ' + JSON.stringify(piece.id) + ')', 200);
    const start = { a: await switches(a, piece.id), b: await switches(b, piece.id) };
    report('the-piece-starts-shown-and-talking', !start.a.hidden && !start.a.silent && !start.b.hidden && !start.b.silent, { piece, start });

    // 1. The menu has both, off.
    const point = await pointOnPiece(a, piece.id);
    assert(point, 'No point on the piece to click');
    await rightClick(a, point);
    const hiddenItem = await item(a, 'テーブルインベントリ非表示'), silentItem = await item(a, '発言をしない');
    report('the-menu-of-a-piece-has-the-two-switches-off',
      !!hiddenItem && hiddenItem.checked === false && !!silentItem && silentItem.checked === false, { hiddenItem, silentItem });

    // 2. Hidden from the menu: at once, on both sides.
    assert(await press(a, 'テーブルインベントリ非表示'), 'The item was not there to press');
    await reaches(a, piece.id, 'hideInventory', true);
    await reaches(b, piece.id, 'hideInventory', true);
    const hiddenNow = { a: await switches(a, piece.id), b: await switches(b, piece.id) };
    report('inventory-hidden-from-the-menu-reaches-the-other-member', hiddenNow.a.hidden && hiddenNow.b.hidden, hiddenNow);
    const inventoryLists = s => s.js('(() => { const el = document.querySelector("game-object-inventory"); if (!el) return null;' +
      ' return ng.getComponent(el).getGameObjects("table").map(o => o.identifier); })()');
    const listedA = await inventoryLists(a);
    if (listedA) report('the-table-inventory-stops-listing-the-piece', !listedA.includes(piece.id), { piecesListed: listedA.length });

    // 3. The menu shows it on, and turns it back.
    await rightClick(a, point);
    const ticked = await item(a, 'テーブルインベントリ非表示');
    await press(a, 'テーブルインベントリ非表示');
    await reaches(a, piece.id, 'hideInventory', false);
    await reaches(b, piece.id, 'hideInventory', false);
    const shownAgain = { a: await switches(a, piece.id), b: await switches(b, piece.id) };
    report('the-menu-shows-the-switch-on-and-turns-it-back', !!ticked && ticked.checked === true && !shownAgain.a.hidden && !shownAgain.b.hidden, { ticked, shownAgain });

    // 4. Silent from the menu: the chat leaves the piece out of its speakers.
    await rightClick(a, point);
    await press(a, '発言をしない');
    await reaches(a, piece.id, 'nonTalkFlag', true);
    await reaches(b, piece.id, 'nonTalkFlag', true);
    await delay(800);
    const speakers = s => s.js('(() => { const el = document.querySelector("chat-input"); if (!el) return null;' +
      ' return ng.getComponent(el).gameCharacters.map(c => c.identifier); })()');
    const silentNow = { a: await switches(a, piece.id), b: await switches(b, piece.id) };
    const speakersA = await speakers(a), speakersB = await speakers(b);
    report('silent-from-the-menu-reaches-the-other-member', silentNow.a.silent && silentNow.b.silent, silentNow);
    report('the-chat-leaves-a-silent-piece-out-of-its-speakers',
      (speakersA === null || !speakersA.includes(piece.id)) && (speakersB === null || !speakersB.includes(piece.id)),
      { speakersA: speakersA && speakersA.length, speakersB: speakersB && speakersB.length });

    // 5. And back.
    await rightClick(a, point);
    const silentTicked = await item(a, '発言をしない');
    await press(a, '発言をしない');
    await reaches(a, piece.id, 'nonTalkFlag', false);
    await reaches(b, piece.id, 'nonTalkFlag', false);
    const back = { a: await switches(a, piece.id), b: await switches(b, piece.id) };
    report('silent-turned-back-from-the-menu', !!silentTicked && silentTicked.checked === true && !back.a.silent && !back.b.silent, { silentTicked, back });

    // 6. The sheet says the same, whichever side is touched.
    await rightClick(a, point);
    await press(a, 'テーブルインベントリ非表示');
    await reaches(a, piece.id, 'hideInventory', true);
    await rightClick(a, point);
    assert(await press(a, '詳細を表示'), 'The sheet could not be opened from the menu');
    await a.wait('!!document.querySelector("game-character-sheet")', 100);
    await delay(400);
    const tab = '[...document.querySelectorAll("game-character-sheet .char-sheet-tab")].find(b => b.textContent.trim() === "表示")';
    await a.wait('!!(' + tab + ')', 50);
    await click(a, tab);
    await delay(300);
    const sheetBoxes = await a.js('(() => ({ hidden: document.querySelector("game-character-sheet input[name=hideInventory]")?.checked, silent: document.querySelector("game-character-sheet input[name=nonTalkFlag]")?.checked }))()');
    // Turned from the sheet: the menu follows.
    await a.js('(() => { const box = document.querySelector("game-character-sheet input[name=hideInventory]"); box.click(); return true; })()');
    await delay(400);
    await a.js('(() => { const sheet = document.querySelector("game-character-sheet"); for (let n = 0; n < 4 && sheet.closest("draggable-panel") && document.body.contains(sheet.closest("draggable-panel")); n++) {' +
      ' const b = sheet.closest("draggable-panel").querySelector(".title-button button"); if (!b) break; b.click(); }' +
      ' document.querySelectorAll(".draggable-panel").forEach(p => { if (p.querySelector("game-character-sheet")) p.style.display = "none"; }); return true; })()');
    await delay(400);
    await rightClick(a, point);
    const afterSheet = await item(a, 'テーブルインベントリ非表示');
    const sheetSide = { a: await switches(a, piece.id) };
    report('the-sheet-and-the-menu-say-the-same', sheetBoxes.hidden === true && !!afterSheet && afterSheet.checked === false && sheetSide.a.hidden === false, { sheetBoxes, afterSheet, sheetSide });

    report('no-page-exception', a.exceptions.length === 0 && b.exceptions.length === 0,
      { a: a.exceptions.slice(0, 2).map(x => x.text), b: b.exceptions.slice(0, 2).map(x => x.text) });
  } catch (error) {
    report('piece-switches-flow', false, { error: error.stack || String(error) });
  } finally {
    if (env) await env.close();
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(results, null, 1));
    const failed = results.filter(r => !r.passed).length;
    console.log(results.length - failed + ' passed, ' + failed + ' failed');
    if (failed) process.exitCode = 1;
  }
})();
