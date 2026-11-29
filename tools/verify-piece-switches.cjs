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

// The items of the menu that is open now: the last one in the page. An older one may still be fading out.
const visibleItems = '(() => { const menus = Array.from(document.querySelectorAll("context-menu")).filter(m => m.offsetParent !== null);' +
  ' return menus.length ? Array.from(menus.pop().querySelectorAll("li")).filter(li => li.offsetParent !== null) : []; })()';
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

    // 7. Selected together, switched together.
    const others = await a.js('gt.characters.filter(c => c.identifier !== ' + JSON.stringify(piece.id) + ' && c.location.name === "table").map(c => c.identifier)');
    const chosen = [piece.id, ...others.slice(0, 2)];
    assert(chosen.length === 3, 'Not enough pieces on the table for a batch');
    // The menu of the step before is closed first.
    await a.js('(() => { for (const h of document.querySelectorAll("game-character")) { const c = ng.getComponent(h); if (c && c.contextMenuService) { c.contextMenuService.close(); break; } } return true; })()');
    await delay(500);
    // Nothing is focused, so that the press on the table is not taken as a click away from a selection.
    const focused = await a.js('(() => { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();' +
      ' gt.selectedCharacterIds = new Set(' + JSON.stringify(chosen) + '); return document.activeElement.tagName + " selected " + gt.selectedCharacterIds.size; })()');
    await rightClick(a, point);
    // The menu of several has no memo of its own to edit; the menu of one piece has.
    const batchMenu = await a.js(visibleItems + '.some(li => li.textContent.includes("コピーを作る")) && !' + visibleItems + '.some(li => li.textContent.includes("メモを編集"))');
    const batchHidden = await item(a, 'テーブルインベントリ非表示'), batchSilent = await item(a, '発言をしない');
    if (!batchMenu) {
      console.log('info: the menu that opened: ' + JSON.stringify(await a.js(visibleItems + '.map(li => li.textContent.trim())')) + ' focus: ' + focused);
      console.log('info: why: ' + JSON.stringify(await a.js('(() => {' +
        ' const host = Array.from(document.querySelectorAll("game-character")).find(h => ng.getComponent(h).gameCharacter.identifier === ' + JSON.stringify(piece.id) + ');' +
        ' const c = ng.getComponent(host);' +
        ' return { selectedNow: gt.selectedCharacterIds.size, batch: c.getSelectedCharactersForBatch().length, ids: Array.from(gt.selectedCharacterIds),' +
        '   pieces: ' + JSON.stringify(chosen) + '.map(id => { const o = gt.characters.find(x => x.identifier === id); return [id, o ? o.location.name : "missing", o ? Object.getPrototypeOf(o) === Object.getPrototypeOf(c.gameCharacter) : null]; }) }; })()')));
    }
    report('the-menu-of-selected-pieces-has-the-two-switches-off',
      batchMenu && !!batchHidden && batchHidden.checked === false && !!batchSilent && batchSilent.checked === false, { chosen, batchMenu, batchHidden, batchSilent });
    await press(a, 'テーブルインベントリ非表示');
    for (const id of chosen) { await reaches(a, id, 'hideInventory', true); await reaches(b, id, 'hideInventory', true); }
    report('one-press-hides-the-inventory-of-every-selected-piece-on-both-sides', true, { pieces: chosen.length });
    await rightClick(a, point);
    const batchTicked = await item(a, 'テーブルインベントリ非表示');
    await press(a, '発言をしない');
    for (const id of chosen) { await reaches(a, id, 'nonTalkFlag', true); await reaches(b, id, 'nonTalkFlag', true); }
    report('one-press-silences-every-selected-piece', !!batchTicked && batchTicked.checked === true, { batchTicked, pieces: chosen.length });
    // One of them turned back on its own: the batch reads as off, and one press turns them all on again.
    await a.js('gt.characters.find(c => c.identifier === ' + JSON.stringify(chosen[2]) + ').hideInventory = false; true');
    await reaches(b, chosen[2], 'hideInventory', false);
    await rightClick(a, point);
    const mixed = await item(a, 'テーブルインベントリ非表示');
    await press(a, 'テーブルインベントリ非表示');
    for (const id of chosen) { await reaches(a, id, 'hideInventory', true); await reaches(b, id, 'hideInventory', true); }
    report('a-mixed-selection-reads-as-off-and-one-press-turns-it-all-on', !!mixed && mixed.checked === false, { mixed });
    // And all back.
    await rightClick(a, point);
    await press(a, 'テーブルインベントリ非表示');
    await rightClick(a, point);
    await press(a, '発言をしない');
    for (const id of chosen) {
      await reaches(a, id, 'hideInventory', false); await reaches(b, id, 'hideInventory', false);
      await reaches(a, id, 'nonTalkFlag', false); await reaches(b, id, 'nonTalkFlag', false);
    }
    await a.js('gt.selectedCharacterIds = new Set(); true');
    report('one-press-turns-every-selected-piece-back', true, { pieces: chosen.length });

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
