// 拡張ダイスボット: 同じ発言の中で振った出目を $1, $2 … で使い回す。Real browsers on the fixture server.
//   LYCORIS_BUILD=<a built browser folder> node tools/verify-roll-reuse.cjs
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { fixture, delay } = require('./lib/lightweight-browser.cjs');

const build = process.env.LYCORIS_BUILD || 'tmp/roll-reuse/dev/browser';
const out = path.join(__dirname, '..', 'tmp', 'roll-reuse');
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

// One line of chat, said by a piece. The dice bot changes the numbers of the piece the line is about.
const say = (s, id, text) => s.js('(() => { const cw = ng.getComponent(document.querySelector("chat-window"));' +
  ' cw.sendChat({ text: ' + JSON.stringify(text) + ', gameSystem: null, sendFrom: ' + JSON.stringify(id) + ', sendTo: "", tachieNum: 0, messColor: "#000000" }); return true; })()');
const numbers = (s, id) => s.js('(() => { const c = gt.characters.find(c => c.identifier === ' + JSON.stringify(id) + ');' +
  ' return c ? { hp: c.getStatusValue("HP", "now"), mp: c.getStatusValue("MP", "now") } : null; })()');
// What the dice bot said last, when it said anything.
const lastWord = s => s.js('(() => { const cw = ng.getComponent(document.querySelector("chat-window"));' +
  ' const m = cw.chatTab.chatMessages.filter(x => x.from === "System-BCDice" || x.from === "System").slice(-1)[0]; return m ? m.text : null; })()');
const both = async (s, t, id) => ({ a: await numbers(s, id), b: await numbers(t, id) });
const same = (x, y) => x && y && x.hp === y.hp && x.mp === y.mp;
const moved = (s, id, was) => s.wait('(() => { const c = gt.characters.find(c => c.identifier === ' + JSON.stringify(id) + ');' +
  ' return c.getStatusValue("HP", "now") !== ' + was.hp + ' || c.getStatusValue("MP", "now") !== ' + was.mp + '; })()', 120);
const switchOn = async (s, t, on) => {
  await s.js('(() => { gt.currentTable.extendedDiceBotEnabled = ' + on + '; gt.currentTable.update(); return true; })()');
  await t.wait('gt.currentTable.extendedDiceBotEnabled === ' + on, 100);
};

(async () => {
  fs.mkdirSync(out, { recursive: true });
  try {
    env = await fixture(build, 'roll-reuse', 14899, 20099);
    const a = await env.browser('a'), b = await env.browser('b');
    await showModals(a);
    await showModals(b);
    await openLobby(a);
    await click(a, button('lobby', '新しいルームを作成する'));
    await nameRoom(a, '出目の部屋');
    await click(a, button('room-setting', '新しいルームを作成'));
    await a.wait('peer.networkService.isOpen && peer.networkService.peerContext.roomName === "出目の部屋"', 200);
    const piece = await a.js('(() => { const c = gt.characters.find(c => c.location.name === "table" && c.getStatusValue("HP", "now") !== null && c.getStatusValue("MP", "now") !== null);' +
      ' return c ? { name: c.name, id: c.identifier } : null; })()');
    assert(piece, 'No piece with HP and MP on the table');
    await openLobby(b);
    await b.wait(listed('出目の部屋'), 300);
    await joinRow(b, '出目の部屋');
    await b.wait('peer.networkService.isOpen && peer.networkService.peerContext.roomName === "出目の部屋" && peer.networkService.peerIds.length >= 2', 200);
    await b.wait('!!gt.characters.find(c => c.identifier === ' + JSON.stringify(piece.id) + ')', 200);
    await b.wait('(() => { const c = gt.characters.find(c => c.identifier === ' + JSON.stringify(piece.id) + '); return c.getStatusValue("MP", "now") !== null; })()', 100);

    // 1. The switch off: $1 is nothing the dice bot knows, so the line changes nothing.
    let before = await both(a, b, piece.id);
    await say(a, piece.id, 'オフで :HP-1d10 :MP-$1');
    await delay(1500);
    const off = await both(a, b, piece.id);
    report('with-the-switch-off-a-line-with-$1-changes-nothing', same(off.a, before.a) && same(off.b, before.b), { before, off, word: await lastWord(a) });

    // 2. The switch of the table on: one roll, two numbers, the same amount, on both sides.
    await switchOn(a, b, true);
    before = await both(a, b, piece.id);
    await say(a, piece.id, 'リザレクト風 :HP-1d10 :MP-$1');
    await moved(a, piece.id, before.a);
    await moved(b, piece.id, before.b);
    await delay(700);
    const one = await both(a, b, piece.id);
    const lost = before.a.hp - one.a.hp;
    report('one-roll-changes-two-numbers-by-the-same-amount',
      1 <= lost && lost <= 10 && before.a.mp - one.a.mp === lost && one.b.hp === one.a.hp && one.b.mp === one.a.mp,
      { lost, mp: before.a.mp - one.a.mp, one, word: await lastWord(a) });

    // 3. The reused roll can be worked on, and a second roll follows it.
    before = await both(a, b, piece.id);
    await say(a, piece.id, ':HP-1d10 :MP-($1*2) :HP-1d6');
    await moved(a, piece.id, before.a);
    await moved(b, piece.id, before.b);
    await delay(700);
    const two = await both(a, b, piece.id);
    const first = (before.a.mp - two.a.mp) / 2, second = (before.a.hp - two.a.hp) - first;
    report('the-reused-roll-can-be-multiplied-and-a-second-roll-follows',
      Number.isInteger(first) && 1 <= first && first <= 10 && 1 <= second && second <= 6 && two.b.hp === two.a.hp && two.b.mp === two.a.mp,
      { first, second, word: await lastWord(a) });

    // 3b. Dice groups in one command count one by one: -(1d10+2d6) rolls $1 and $2.
    before = await both(a, b, piece.id);
    await say(a, piece.id, ':HP-(1d10+2d6) :MP-$2');
    await moved(a, piece.id, before.a);
    await moved(b, piece.id, before.b);
    await delay(700);
    const groups = await both(a, b, piece.id);
    const lostAll = before.a.hp - groups.a.hp, lostSecond = before.a.mp - groups.a.mp, lostFirst = lostAll - lostSecond;
    report('each-group-of-dice-in-one-command-has-its-own-number',
      1 <= lostFirst && lostFirst <= 10 && 2 <= lostSecond && lostSecond <= 12 && groups.b.hp === groups.a.hp && groups.b.mp === groups.a.mp,
      { lostFirst, lostSecond, word: await lastWord(a) });

    // 3c. The same without the parentheses: 1d10-2d6 rolls $1 and $2.
    before = await both(a, b, piece.id);
    await say(a, piece.id, ':HP-1d10-2d6 :MP-$2');
    await moved(a, piece.id, before.a);
    await moved(b, piece.id, before.b);
    await delay(700);
    const open = await both(a, b, piece.id);
    const openAll = before.a.hp - open.a.hp, openSecond = before.a.mp - open.a.mp, openFirst = openAll - openSecond;
    report('two-groups-without-parentheses-count-one-by-one',
      1 <= openFirst && openFirst <= 10 && 2 <= openSecond && openSecond <= 12 && open.b.hp === open.a.hp && open.b.mp === open.a.mp,
      { openFirst, openSecond, word: await lastWord(a) });

    // 3d. The same with spaces around the +: the line is not cut there. HP moves by -1d10 + 2d6 (the sign of the command is on the first
    //     term only, as without the spaces) and MP by twice the 2d6: the two groups are counted, $2 is the 2d6.
    before = await both(a, b, piece.id);
    await say(a, piece.id, ':HP-1d10 + 2d6 :MP-($2*2)');
    await moved(a, piece.id, before.a);
    await moved(b, piece.id, before.b);
    await delay(700);
    const spaced = await both(a, b, piece.id);
    const spacedSecond = (before.a.mp - spaced.a.mp) / 2, spacedFirst = spacedSecond - (spaced.a.hp - before.a.hp);
    report('a-space-around-the-plus-does-not-cut-the-command',
      Number.isInteger(spacedSecond) && 1 <= spacedFirst && spacedFirst <= 10 && 2 <= spacedSecond && spacedSecond <= 12 &&
        spaced.b.hp === spaced.a.hp && spaced.b.mp === spaced.a.mp,
      { spacedFirst, spacedSecond, word: await lastWord(a) });

    // 3e. A word after an operator is still left out, as before: :HP-1d10 - コボルト is the command :HP-1d10.
    before = await both(a, b, piece.id);
    await say(a, piece.id, ':HP-1d10 - コボルト :MP-$1');
    await moved(a, piece.id, before.a);
    await moved(b, piece.id, before.b);
    await delay(700);
    const worded = await both(a, b, piece.id);
    const wordedLost = before.a.hp - worded.a.hp, wordedMp = before.a.mp - worded.a.mp;
    report('a-word-after-an-operator-is-still-left-out',
      1 <= wordedLost && wordedLost <= 10 && wordedMp === wordedLost && worded.b.hp === worded.a.hp && worded.b.mp === worded.a.mp,
      { wordedLost, wordedMp, word: await lastWord(a) });

    // 3f. Words at the end are left out as before: the line with them moves the numbers exactly like 3d.
    before = await both(a, b, piece.id);
    await say(a, piece.id, ':HP-1d10 + 2d6 くらえ！ :MP-($2*2)');
    await moved(a, piece.id, before.a);
    await moved(b, piece.id, before.b);
    await delay(700);
    const tailed = await both(a, b, piece.id);
    const tailedSecond = (before.a.mp - tailed.a.mp) / 2, tailedFirst = tailedSecond - (tailed.a.hp - before.a.hp);
    report('words-at-the-end-of-a-command-are-still-left-out',
      Number.isInteger(tailedSecond) && 1 <= tailedFirst && tailedFirst <= 10 && 2 <= tailedSecond && tailedSecond <= 12 &&
        tailed.b.hp === tailed.a.hp && tailed.b.mp === tailed.a.mp,
      { tailedFirst, tailedSecond, word: await lastWord(a) });

    // 3g. A word that starts with an operator and a digit is not glued: :HP-1d10 -5点の毒 is the command :HP-1d10.
    before = await both(a, b, piece.id);
    await say(a, piece.id, ':HP-1d10 -5点の毒 :MP-$1');
    await moved(a, piece.id, before.a);
    await moved(b, piece.id, before.b);
    await delay(700);
    const poison = await both(a, b, piece.id);
    const poisonLost = before.a.hp - poison.a.hp, poisonMp = before.a.mp - poison.a.mp;
    report('a-word-that-starts-with-an-operator-and-a-digit-is-not-glued',
      1 <= poisonLost && poisonLost <= 10 && poisonMp === poisonLost && poison.b.hp === poison.a.hp && poison.b.mp === poison.a.mp,
      { poisonLost, poisonMp, word: await lastWord(a) });

    // 3h. A roll with words after it is a roll, as it always was: nothing of the line is cut or glued.
    before = await both(a, b, piece.id);
    await say(a, piece.id, '1d100 会心の一撃！くらえ！');
    await delay(1500);
    const rolled = await lastWord(a), afterRoll = await both(a, b, piece.id);
    report('a-roll-with-words-after-it-still-rolls', !!rolled && /1d100/i.test(rolled) && /(＞|→)\s*\d+/.test(rolled) && same(afterRoll.a, before.a), { word: rolled });

    // 4a. A roll without a colon, in a line with a command, is rolled once and is $1: "1d10 :HP-$1".
    const log = s => s.js('(() => { const cw = ng.getComponent(document.querySelector("chat-window")); return cw.chatTab.chatMessages.slice(-30).map(m => (m.from || "?") + "|" + (m.name || "") + "|" + m.text); })()');
    before = await both(a, b, piece.id);
    await say(a, piece.id, '1d10 :HP-$1'); await delay(1500);
    const plainLog = await log(a), plainAfter = await both(a, b, piece.id);
    const plainLine = plainLog.filter(t => /DiceBot : \(1D10\) → \d+$/.test(t)).pop() || '';
    const plainK = Number((plainLine.match(/→ (\d+)$/) || [])[1]);
    report('a-roll-without-a-colon-is-rolled-once-and-is-the-first-number',
      !!plainLine && plainLog.filter(t => /\(1D10\)/.test(t)).length === 1 && before.a.hp - plainAfter.a.hp === plainK && plainAfter.a.mp === before.a.mp && plainAfter.b.hp === plainAfter.a.hp,
      { plainK, hp: before.a.hp + '->' + plainAfter.a.hp, roll: plainLine, last: await lastWord(a) });

    // 4b. A roll without a colon can use the numbers itself: ":HP-1d10 2d6+1+($1*5)". HP moves by the 1d10 only.
    before = await both(a, b, piece.id);
    await say(a, piece.id, ':HP-1d10 2d6+1+($1*5)'); await delay(1500);
    const reusedLog = await log(a), reusedAfter = await both(a, b, piece.id);
    const commandWord = String(await lastWord(a)).match(/HP:(\d+)-(\d+)\[\2\]/) || [];
    const commandK = Number(commandWord[2]);
    const plainWord = reusedLog.filter(t => /\(2d6\+1\+\(\$1\(/.test(t)).pop() || '';
    const plainTotal = Number((plainWord.match(/→ (\d+)$/) || [])[1]);
    const six = plainTotal - 5 * commandK - 1;
    report('a-roll-without-a-colon-can-use-the-numbers-itself',
      commandK >= 1 && plainWord.includes('($1(' + commandK + ')*5)') && six >= 2 && six <= 12 && before.a.hp - reusedAfter.a.hp === commandK && reusedAfter.a.mp === before.a.mp,
      { commandK, plainTotal, six, plain: plainWord.slice(-100) });

    // 4c. A roll without a colon after a command that cannot be read is still rolled: ":HP-$5 1d6".
    before = await both(a, b, piece.id);
    await say(a, piece.id, ':HP-$5 1d6'); await delay(1500);
    const refusedLog = await log(a), refusedAfter = await both(a, b, piece.id);
    report('a-roll-without-a-colon-after-an-unread-command-is-still-rolled',
      same(refusedAfter.a, before.a) && refusedAfter.b.hp === before.b.hp && refusedAfter.b.mp === before.b.mp && refusedLog.some(t => /DiceBot : \(1D6\) → \d+$/.test(t)),
      { tail: refusedLog.slice(-3) });

    // 4d. A secret roll without a colon is rolled in secret and is not $1: "s1d6 :HP-$1".
    before = await both(a, b, piece.id);
    await say(a, piece.id, 's1d6 :HP-$1'); await delay(1500);
    const hiddenLog = await log(a), hiddenAfter = await both(a, b, piece.id);
    report('a-secret-roll-without-a-colon-is-not-a-number-to-reuse',
      same(hiddenAfter.a, before.a) && hiddenAfter.b.hp === before.b.hp && hiddenLog.some(t => /Secret-BCDice/.test(t)),
      { tail: hiddenLog.slice(-3) });

    // 4e-4h. With DX3rd chosen for the tab, its own way of writing works inside a command and as a roll without a colon.
    const sendWith = (s, id, type, text) => s.js('(() => { const ci = ng.getComponent(document.querySelector("chat-window chat-input")); ci.gameType = ' + JSON.stringify(type) + '; ci.sendFrom = ' + JSON.stringify(id) + '; ci.text = ' + JSON.stringify(text) + '; ci.sendChat(null); return ci.gameType; })()');
    const dxLines = [];
    for (const line of [':HP-(2dx+5)', ':HP-(2dx+5) :MP-$1', '2dx+5 :HP-$1', ':HP-1d10 :MP-$1']) {
      const n0 = await both(a, b, piece.id);
      await sendWith(a, piece.id, 'DoubleCross', line); await delay(1800);
      const n1 = await both(a, b, piece.id);
      dxLines.push({ line, hp: n0.a.hp - n1.a.hp, mp: n0.a.mp - n1.a.mp, sameOnB: n1.b.hp === n1.a.hp && n1.b.mp === n1.a.mp, tail: (await log(a)).slice(-3) });
    }
    await sendWith(a, piece.id, 'DiceBot', '1d6'); await delay(1200);
    const lastNum = t => Number((String(t).match(/(\d+)\s*$/) || [])[1]);
    const [dx1, dx2, dx3, dx4] = dxLines;
    const dxValue = Number(((dx1.tail[2] || '').match(/\(2dx\+5 → (\d+)\)/) || [])[1]);
    report('the-games-own-way-of-writing-works-inside-a-command', dx1.hp >= 7 && dx1.hp === dxValue && dx1.sameOnB, dx1);
    report('the-games-own-roll-is-a-number-to-reuse', dx2.hp >= 7 && dx2.mp === dx2.hp && dx2.sameOnB, dx2);
    report('the-games-own-roll-without-a-colon-is-rolled-once-and-is-the-first-number', dx3.hp >= 7 && dx3.hp === lastNum(dx3.tail[1]) && dx3.mp === 0 && dx3.sameOnB, dx3);
    report('the-usual-way-still-works-with-the-game-chosen', dx4.hp >= 1 && dx4.hp <= 10 && dx4.mp === dx4.hp && dx4.sameOnB, dx4);

    // 4i-4l. The same with Sword World 2.5 and D&D 5th; and a line without a command is rolled once, as always.
    for (const [type, lines, name] of [
      ['SwordWorld2.5', [':HP-(k20@10+5) :MP-$1', 'k20@10+5 :HP-$1', 'k20@10+5'], 'sword-world'],
      ['DungeonsAndDragons5', [':HP-(1d20+5)', '1d20+5 :HP-$1', '1d20+5'], 'd-and-d'],
    ]) {
      const got = [];
      for (const line of lines) {
        const n0 = await both(a, b, piece.id);
        await sendWith(a, piece.id, type, line); await delay(1800);
        const n1 = await both(a, b, piece.id);
        got.push({ line, hp: n0.a.hp - n1.a.hp, mp: n0.a.mp - n1.a.mp, sameOnB: n1.b.hp === n1.a.hp && n1.b.mp === n1.a.mp, tail: (await log(a)).slice(-3) });
      }
      const [inside, plain, alone] = got;
      const plainTotal = Number((String(plain.tail[1]).match(/→ (\d+)( ＞ .*?)?$/) || [])[1]);
      const aloneResults = alone.tail.filter(t => t.startsWith('System-BCDice|'));
      report(name + '-works-inside-a-command-and-as-a-number-to-reuse',
        (type === 'SwordWorld2.5' ? inside.hp >= 2 && inside.mp === inside.hp : inside.hp >= 6 && inside.mp === 0) && inside.sameOnB &&
        plain.hp >= 2 && plain.hp === plainTotal && plain.mp === 0 && plain.sameOnB, { inside: { hp: inside.hp, mp: inside.mp }, plain: { hp: plain.hp, mp: plain.mp, total: plainTotal } });
      report(name + '-line-without-a-command-is-rolled-once', aloneResults.length === 1 && alone.hp === 0, { results: aloneResults.length, tail: alone.tail });
    }
    await sendWith(a, piece.id, 'DiceBot', '1d6'); await delay(1200);

    // 4. A number that was never rolled: the line is not understood, and nothing changes, as with any line the dice bot cannot read.
    before = await both(a, b, piece.id);
    await say(a, piece.id, ':HP-1d10 :MP-$5');
    await delay(1500);
    const none = await both(a, b, piece.id);
    report('a-number-that-was-never-rolled-changes-nothing', same(none.a, before.a) && same(none.b, before.b), { none, word: await lastWord(a) });

    // 5. The other member, from the other side.
    before = await both(a, b, piece.id);
    await say(b, piece.id, '向こうから :HP+1d10 :MP+$1');
    await moved(b, piece.id, before.b);
    await moved(a, piece.id, before.a);
    await delay(700);
    const there = await both(a, b, piece.id);
    const gained = there.b.hp - before.b.hp;
    report('the-other-member-can-do-the-same-and-add', 1 <= gained && gained <= 10 && there.b.mp - before.b.mp === gained && there.a.hp === there.b.hp && there.a.mp === there.b.mp,
      { gained, word: await lastWord(b) });

    // 6. Switched off again, the line is no longer understood.
    await switchOn(a, b, false);
    before = await both(a, b, piece.id);
    await say(a, piece.id, 'またオフで :HP-1d10 :MP-$1');
    await delay(1500);
    const again = await both(a, b, piece.id);
    report('turned-off-the-line-is-no-longer-understood', same(again.a, before.a) && same(again.b, before.b), { again, word: await lastWord(a) });

    report('no-page-exception', a.exceptions.length === 0 && b.exceptions.length === 0,
      { a: a.exceptions.slice(0, 2).map(x => x.text), b: b.exceptions.slice(0, 2).map(x => x.text) });
  } catch (error) {
    report('roll-reuse-flow', false, { error: error.stack || String(error) });
  } finally {
    if (env) await env.close();
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(results, null, 1));
    const failed = results.filter(r => !r.passed).length;
    console.log(results.length - failed + ' passed, ' + failed + ' failed');
    if (failed) process.exitCode = 1;
  }
})();
