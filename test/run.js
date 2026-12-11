const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const { CaptionTracker } = require('../extension/tracker.js');

// --- tracker: 字幕から確定した発言を取り出す（update 1回 = 0.5秒ごとの読み取り1回） ---
{
  const { CaptionTracker, extendFull } = require('../extension/tracker.js');
  const join = (outs) => outs.map((o) => o.text).join('');
  const read = (t, key, speaker, text, now = 0) => t.update([{ key, speaker, text }], now);

  // 3回続けて同じ部分だけ確定。続きは cont 付きで差分だけ
  {
    const t = new CaptionTracker({ stableReads: 2 });
    const A = {};
    assert.deepStrictEqual(read(t, A, '田中', '今日は', 0), []);
    assert.deepStrictEqual(read(t, A, '田中', '今日はよろしく', 500), []);
    let out = read(t, A, '田中', '今日はよろしく', 1000); // 3回とも同じなのは「今日は」
    assert.deepStrictEqual(out.map((o) => [o.text, o.cont, o.at]), [['今日は', false, 0]]);
    out = read(t, A, '田中', '今日はよろしく', 1500); // 「よろしく」は2回目に初めて見えて、2回あとの今回で3回目
    assert.deepStrictEqual(out.map((o) => [o.text, o.cont]), [['よろしく', true]]);
    read(t, A, '田中', '今日はよろしく お願いします');
    read(t, A, '田中', '今日はよろしく お願いします');
    out = read(t, A, '田中', '今日はよろしく お願いします');
    assert.deepStrictEqual(out.map((o) => [o.text, o.cont]), [[' お願いします', true]]); // 空白も含めてそのままつながる
    assert.deepStrictEqual(t.update([], 0), []); // 消えても残りがなければ何も出ない
  }

  // 時間は見ない: 読み取りの間隔がずれても、3回目で確定する
  {
    const t = new CaptionTracker({ stableReads: 2 });
    const A = {};
    read(t, A, '田中', 'はい', 0);
    read(t, A, '田中', 'はい', 480);
    assert.deepStrictEqual(read(t, A, '田中', 'はい', 990).map((o) => o.text), ['はい']);
  }

  // 息継ぎなしで長く話し続けても、変わらなくなった前半から少しずつ確定する
  {
    const t = new CaptionTracker({ stableReads: 2 });
    const A = {};
    const full = 'これはとても長い発言で息継ぎをせずにずっと話し続けている場合の確認です'.repeat(3);
    const outs = [];
    let firstRead = null;
    for (let i = 1, n = 0; i <= full.length; i += 3, n++) {
      const o = read(t, A, '田中', full.slice(0, i));
      if (o.length && firstRead === null) firstRead = n;
      outs.push(...o);
    }
    outs.push(...read(t, A, '田中', full)); // 最後まで話し終えた字幕
    outs.push(...t.update([], 0));
    assert.strictEqual(join(outs), full);
    assert.ok(firstRead !== null && firstRead <= 3, '話し続けている途中で確定し始める');
  }

  // Meetが古い行を消していっても（見えるのは末尾の30文字だけ）、全文を取りこぼさない
  {
    const t = new CaptionTracker({ stableReads: 2 });
    const A = {};
    const full = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん'.repeat(2);
    const outs = [];
    for (let i = 1; i <= full.length; i += 3) outs.push(...read(t, A, '田中', full.slice(Math.max(0, i - 30), i)));
    outs.push(...read(t, A, '田中', full.slice(-30)));
    outs.push(...t.update([], 0));
    assert.strictEqual(join(outs), full);
    assert.strictEqual(extendFull('あいうえおかきくけこさしすせそ', 'かきくけこさしすせそたちつ'), 'あいうえおかきくけこさしすせそたちつ');
  }

  // 送った後にMeetが書き直した場合: 伸びていなければ出さない。伸びたら食い違った所から出す
  {
    const t = new CaptionTracker({ stableReads: 2 });
    const C = {};
    for (let i = 0; i < 3; i++) read(t, C, '鈴木', 'こんにちわ');
    for (let i = 0; i < 3; i++) assert.deepStrictEqual(read(t, C, '鈴木', 'こんにちは'), []);
    read(t, C, '鈴木', 'こんにちは、始めます');
    read(t, C, '鈴木', 'こんにちは、始めます');
    const out = read(t, C, '鈴木', 'こんにちは、始めます');
    assert.deepStrictEqual(out.map((o) => o.text), ['は、始めます']);
  }
  console.log('tracker OK');
}

// --- Apps Script: 見出しのすぐ下に、新しいものほど上に入るか ---
const H = { NORMAL: 'N', TITLE: 'T', SUBTITLE: 'S', HEADING1: 'H1', HEADING2: 'H2', HEADING3: 'H3', HEADING4: 'H4', HEADING5: 'H5', HEADING6: 'H6' };
function makeBody(items) {
  const para = (text, h = 'N') => ({ text, h, getType: () => 'PARAGRAPH',
    asParagraph() { return this; }, getText() { return this.text; }, getHeading() { return this.h; },
    setHeading(x) { this.h = x; }, appendText(t) { this.text += t; } });
  const kids = items.map(([t, h]) => para(t, h));
  return {
    kids,
    getNumChildren: () => kids.length,
    getChild: i => kids[i],
    insertParagraph(i, t) { const p = para(t); kids.splice(i, 0, p); return p; },
    appendParagraph(t) { const p = para(t); kids.push(p); return p; },
  };
}
function runScript(body, req, docs, extra = {}) {
  const logs = [];
  const ctx = {
    console: { log: (m) => logs.push(m), error: (...m) => logs.push(m.join(' ')) },
    DocumentApp: { ParagraphHeading: H, ElementType: { PARAGRAPH: 'PARAGRAPH', LIST_ITEM: 'LIST_ITEM' },
      openById: (id) => {
        const b = docs ? docs[id] : body;
        if (!b) throw new Error('not found');
        return { getBody: () => b, getName: () => `doc-${id}`, saveAndClose() {} };
      } },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => 'pw' }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    Utilities: { sleep() {} },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: s => ({ setMimeType: () => JSON.parse(s) }) },
    ...extra,
  };
  runScript.logs = logs;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/../apps-script/Code.gs', 'utf8'), ctx);
  return ctx.doPost({ postData: { contents: JSON.stringify({ secret: 'pw', docId: 'x', ...req }) } });
}
{
  const body = makeBody([['定例会議', 'T'], ['決定事項', 'H2'], ['', 'N'], ['文字起こし', 'H2'], ['', 'N'], ['次回', 'H2']]);
  assert.deepStrictEqual(runScript(body, { heading: '文字起こし', lines: ['[10:00] 田中：a', '[10:00] 佐藤：b'] }), { ok: true });
  runScript(body, { heading: '文字起こし', lines: ['[10:01] 田中：c'] });
  assert.deepStrictEqual(body.kids.map(k => k.text),
    ['定例会議', '決定事項', '', '文字起こし', '[10:01] 田中：c', '[10:00] 佐藤：b', '[10:00] 田中：a', '', '次回']);
  // 末尾の節（後ろに見出しがない）
  const b2 = makeBody([['議題', 'H1'], ['メモ', 'H2']]);
  runScript(b2, { heading: 'メモ', lines: ['x', 'y'] });
  assert.deepStrictEqual(b2.kids.map(k => k.text), ['議題', 'メモ', 'y', 'x']);
  // 見出しスタイルでない目印（通常段落）→ 次の見出しの手前まで
  const b3 = makeBody([['■ 文字起こし', 'N'], ['既存', 'N'], ['まとめ', 'H3']]);
  runScript(b3, { heading: '文字起こし', lines: ['z'] });
  assert.deepStrictEqual(b3.kids.map(k => k.text), ['■ 文字起こし', 'z', '既存', 'まとめ']);
  // 下位の見出しは節の中として扱う
  const b4 = makeBody([['文字起こし', 'H2'], ['前半', 'H3'], ['p', 'N'], ['次', 'H2']]);
  runScript(b4, { heading: '文字起こし', lines: ['q'] });
  assert.deepStrictEqual(b4.kids.map(k => k.text), ['文字起こし', 'q', '前半', 'p', '次']);
  // エラー
  assert.strictEqual(runScript(makeBody([['a', 'H1']]), { heading: 'なし', lines: ['x'] }).ok, false);
  assert.strictEqual(runScript(body, { secret: 'bad', heading: '文字起こし', lines: [] }).ok, false);

  // 発言（entries）: 同じ話者が続けば、いちばん上の段落につなげる。バッチをまたいでもつながる
  const b5 = makeBody([['リアルタイム議事録', 'H2'], ['', 'N'], ['次', 'H2']]);
  runScript(b5, { heading: 'リアルタイム議事録', entries: [
    { time: '10:00', speaker: '田中', text: 'では始めます' },
    { time: '10:00', speaker: '田中', text: '今日は2点' },
    { time: '10:01', speaker: '佐藤', text: 'はい。' },
  ] });
  runScript(b5, { heading: 'リアルタイム議事録', entries: [
    { time: '10:01', speaker: '佐藤', text: 'お願いします' },
    { time: '10:02', speaker: '田中', text: '1点目は' },
    { time: '10:02', speaker: '田中', text: '  ' }, // 空の発言は無視
  ] });
  assert.deepStrictEqual(b5.kids.map(k => k.text), ['リアルタイム議事録',
    '[10:02] 田中：1点目は', '[10:01] 佐藤：はい。お願いします', '[10:00] 田中：では始めます今日は2点', '', '次']);
  // cont（同じ字幕の続き）は空白を足さずにそのままつなげる
  const b9 = makeBody([['目印', 'H2']]);
  runScript(b9, { heading: '目印', entries: [
    { time: '10:00', speaker: '田中', text: 'これは長い発' },
    { time: '10:00', speaker: '田中', text: '言です', cont: true },
    { time: '10:00', speaker: '田中', text: ' そして次', cont: true },
    { time: '10:01', speaker: '田中', text: '別の字幕' },
  ] });
  assert.deepStrictEqual(b9.kids.map(k => k.text), ['目印', '[10:00] 田中：これは長い発言です そして次別の字幕']);
  // 英数字の単語どうしは空白を挟む
  const b10 = makeBody([['目印', 'H2']]);
  runScript(b10, { heading: '目印', entries: [
    { time: '10:00', speaker: 'Tom', text: 'Hello' }, { time: '10:00', speaker: 'Tom', text: 'world' }] });
  assert.deepStrictEqual(b10.kids.map(k => k.text), ['目印', '[10:00] Tom：Hello world']);
  // 見出し自体や、形式の違う段落にはつなげない
  const b6 = makeBody([['田中', 'H2'], ['メモ書き', 'N']]);
  runScript(b6, { heading: '田中', entries: [{ time: '10:00', speaker: '田中', text: 'a' }] });
  assert.deepStrictEqual(b6.kids.map(k => k.text), ['田中', '[10:00] 田中：a', 'メモ書き']);

  // check: 完全一致の見出しがあるか・その下が空か
  const docs = {
    fresh: makeBody([['10/5 定例', 'T'], ['リアルタイム議事録', 'H2'], ['', 'N'], ['決定事項', 'H2'], ['x', 'N']]),
    used: makeBody([['リアルタイム議事録', 'H2'], ['[10:00] 田中：a', 'N']]),
    partial: makeBody([['リアルタイム議事録の件', 'N']]),
    none: makeBody([['企画書', 'T'], ['本文', 'N']]),
  };
  const r = runScript(null, { action: 'check', heading: 'リアルタイム議事録', docIds: ['fresh', 'used', 'partial', 'none', 'missing'] }, docs);
  assert.strictEqual(r.ok, true);
  const by = Object.fromEntries(r.results.map(x => [x.docId, x]));
  assert.deepStrictEqual([by.fresh.hasHeading, by.fresh.empty, by.fresh.title], [true, true, 'doc-fresh']);
  assert.deepStrictEqual([by.used.hasHeading, by.used.empty], [true, false]);
  assert.deepStrictEqual([by.partial.hasHeading, by.partial.empty], [false, false]);
  assert.deepStrictEqual([by.none.hasHeading, by.none.empty], [false, false]);
  assert.ok(by.missing.error);

  // 開始と終了の目印で挟む: 見出しスタイルがなくても、開始の目印のすぐ下に入る
  const S = '【Meet自動書き起こし：開始】', E = '【Meet自動書き起こし：終了】';
  const b7 = makeBody([['決定事項', 'N'], [S, 'N'], ['', 'N'], [E, 'N'], ['ToDo', 'N'], ['・x', 'N']]);
  runScript(b7, { heading: S, endMarker: E, entries: [
    { time: '10:00', speaker: '田中', text: 'a' }, { time: '10:01', speaker: '佐藤', text: 'b' }] });
  assert.deepStrictEqual(b7.kids.map(k => k.text),
    ['決定事項', S, '[10:01] 佐藤：b', '[10:00] 田中：a', '', E, 'ToDo', '・x']);
  // 終了の目印がない（消された）ときは、これまでどおり見出しスタイルで判断する
  const b8 = makeBody([[S, 'H2'], ['次', 'H2']]);
  runScript(b8, { heading: S, endMarker: E, entries: [{ time: '10:00', speaker: '田中', text: 'a' }] });
  assert.deepStrictEqual(b8.kids.map(k => k.text), [S, '[10:00] 田中：a', '次']);
  // 自動で選ぶ確認: 目印の間が空か
  const docs2 = { fresh: makeBody([[S, 'N'], ['', 'N'], [E, 'N'], ['ToDo', 'N'], ['・x', 'N']]), used: b7 };
  const r2 = runScript(null, { action: 'check', heading: S, endMarker: E, docIds: ['fresh', 'used'] }, docs2);
  assert.deepStrictEqual(r2.results.map(x => [x.docId, x.hasHeading, x.empty]), [['fresh', true, true], ['used', true, false]]);

  // Googleのサービスが入口で失敗しても、HTTP 500 にせず JSON で理由を返す
  const r3 = runScript(makeBody([[S, 'N']]), { heading: S, entries: [] }, null,
    { PropertiesService: { getScriptProperties: () => ({ getProperty: () => { throw new Error('Service unavailable'); } }) } });
  assert.deepStrictEqual(r3, { ok: false, error: 'Apps Scriptでエラー: Service unavailable' });
  const r4 = runScript(makeBody([[S, 'N']]), { heading: S, entries: [{ time: '10:00', speaker: '田中', text: 'a' }] }, null,
    { LockService: { getScriptLock: () => { throw new Error('lock'); } } });
  assert.strictEqual(r4.ok, false);
  // 届いた件数と拡張側の状況をログに残す
  runScript(makeBody([[S, 'N']]), { heading: S, entries: [{ time: '10:00', speaker: '田中', text: 'abc' }],
    docTitle: '定例', diag: { queued: 120, failureLog: [{ error: 'HTTP 500', ms: 31000 }] } });
  const logged = JSON.parse(runScript.logs[0]);
  assert.deepStrictEqual([logged.docId, logged.docTitle, logged.entries, logged.chars, logged.diag.queued, logged.diag.failureLog[0].ms],
    ['x', '定例', 1, 3, 120, 31000]);
  // ドキュメントを開くのに失敗しても、2回まで試し直す
  {
    const b = makeBody([[S, 'N']]);
    let calls;
    const flaky = (failTimes, message = 'Unexpected error while getting the method or property openById on object DocumentApp.') => {
      calls = 0;
      return { DocumentApp: { ParagraphHeading: H, ElementType: { PARAGRAPH: 'PARAGRAPH', LIST_ITEM: 'LIST_ITEM' },
        openById: () => {
          if (calls++ < failTimes) throw new Error(message);
          return { getBody: () => b, getName: () => 'd', saveAndClose() {} };
        } } };
    };
    assert.deepStrictEqual(runScript(b, { heading: S, lines: ['a'] }, null, flaky(2)), { ok: true });
    assert.ok(runScript.logs.includes(JSON.stringify({ docName: 'd' }))); // 開けたらドキュメント名もログに残す
    const r5 = runScript(b, { heading: S, lines: ['a'] }, null, flaky(3));
    assert.ok(r5.ok === false && /openById/.test(r5.error));
    // 権限が無いなど、試し直しても変わらない失敗は試し直さない
    const r6 = runScript(b, { heading: S, lines: ['a'] }, null, flaky(1, 'Document is missing'));
    assert.deepStrictEqual([r6.ok, calls], [false, 1]);
  }
  console.log('apps-script OK');
}

// --- common.js: 書き込み失敗のエラーを日本語にする ---
{
  const { explainError } = require('../extension/common.js');
  assert.match(explainError('Unexpected error while getting the method or property openById on object DocumentApp.'), /一時的に開けません/);
  assert.match(explainError('Apps Scriptでエラー: Unexpected error while getting the method or property openById'), /一時的に開けません/);
  assert.match(explainError('Document is missing (perhaps it was deleted, or you don\'t have read access?)'), /見つからないか.*編集権限/);
  assert.match(explainError('You do not have permission to call DocumentApp.openById. Required permissions: x'), /承認し直して/);
  assert.match(explainError('Service invoked too many times for one day: docs create.'), /1日の利用上限/);
  assert.match(explainError('Service invoked too many times in a short time: docs.'), /一時的に止められて/);
  assert.match(explainError('Failed to fetch'), /インターネット/);
  assert.match(explainError('合言葉が違います'), /^合言葉が違います。拡張の設定/);
  assert.match(explainError('議事録に「【Meet自動書き起こし：開始】」の行が見つかりません'), /入れ直してください$/);
  assert.match(explainError('Apps ScriptのURLか合言葉が未設定です'), /拡張の設定で/);
  assert.strictEqual(explainError('Apps Scriptの応答がありません（60秒）'), 'Apps Scriptの応答がありません（60秒）');
  // 拡張が作ったエラーの後ろに Google の文言が付いても、拡張のエラーとして言い換える
  assert.match(explainError('Apps Scriptの応答が不正です（HTTP 403、https://x）: このドキュメントにアクセスする権限がありません'), /アクセスできるユーザー/);
  assert.match(explainError('Apps Scriptの応答が不正です（HTTP 500、https://x）: Service error: Docs'), /アクセスできるユーザー/);
  assert.strictEqual(explainError('Something odd'), '原因の分からないエラーです（Something odd）');
  assert.strictEqual(explainError(undefined), '原因の分からないエラーです');
  console.log('explainError OK');
}

// --- common.js: 会議コードと、当日だけ有効な書き込み先 ---
{
  const c = require('../extension/common.js');
  assert.strictEqual(c.meetingCodeFromUrl('https://meet.google.com/abc-defg-hij'), 'abc-defg-hij');
  assert.strictEqual(c.meetingCodeFromUrl('https://meet.google.com/abc-defg-hij?authuser=1'), 'abc-defg-hij');
  assert.strictEqual(c.meetingCodeFromUrl('https://meet.google.com/'), '');
  assert.strictEqual(c.meetingCodeFromUrl('https://meet.google.com/landing'), '');
  assert.strictEqual(c.meetingCodeFromUrl('https://docs.google.com/abc-defg-hij'), '');
  assert.strictEqual(c.meetingCodeFromUrl(undefined), '');
  assert.strictEqual(c.meetingCodeFromUrl('https://meet.google.com/u/1/abc-defg-hij'), 'abc-defg-hij');
  assert.strictEqual(c.meetingCodeFromUrl('https://meet.google.com/?q=abc-defg-hij'), '');

  const day1 = new Date(2026, 9, 5, 10, 0);
  const day1late = new Date(2026, 9, 5, 23, 59);
  const day2 = new Date(2026, 9, 12, 10, 0);
  const url = 'https://docs.google.com/document/d/DOC1/edit';
  // 書き込み先は1つ。設定した当日だけ有効
  const t = c.newTarget({ docUrl: url }, day1);
  assert.strictEqual(c.activeTarget(t, day1late).docUrl, url);
  assert.strictEqual(c.activeTarget(t, day2), null); // 翌週の同じ定例には書かない
  assert.strictEqual(c.activeTarget(undefined, day1), null);
  // 止めた記録: その日だけ有効、書き込み先にはならない
  const st = c.newTarget({ stopped: true }, day1);
  assert.strictEqual(c.isStopped(st, day1late), true);
  assert.strictEqual(c.activeTarget(st, day1), null);
  assert.strictEqual(c.isStopped(st, day2), false);
  assert.strictEqual(c.extractDocId(url), 'DOC1');
  assert.strictEqual(c.extractDocId('https://example.com'), '');
  // 日本語どうしの間の空白（Meetの折り返しなど）は消し、英数字の単語の間は残す
  assert.strictEqual(c.tidyJapaneseSpaces('最初 あって、その後\n自動修正'), '最初あって、その後自動修正');
  assert.strictEqual(c.tidyJapaneseSpaces('Google Meet を 開いて'), 'Google Meet を開いて');
  // Googleアカウントのボタンの説明から自分の名前を取り出す
  assert.strictEqual(c.accountNameFromLabel('Google アカウント: 山田 太郎 (taro@example.com)'), '山田 太郎');
  assert.strictEqual(c.accountNameFromLabel('Google Account: Taro Yamada (taro@example.com)'), 'Taro Yamada');
  assert.strictEqual(c.accountNameFromLabel('Google アプリ'), '');
  assert.strictEqual(c.extractDocId('https://docs.google.com/document/u/1/d/DOC2/edit?tab=t.0'), 'DOC2');
  // 送る前に、同じ話者の字幕の続き（cont）だけを1件にまとめる
  const q = [
    { time: '10:00', speaker: '田中', text: 'これは', cont: false },
    { time: '10:00', speaker: '田中', text: '長い', cont: true },
    { time: '10:00', speaker: '田中', text: '発言', cont: true },
    { time: '10:01', speaker: '佐藤', text: 'はい', cont: false },
    { time: '10:00', speaker: '田中', text: 'です', cont: true }, // 間に別の人が入ったらまとめない
    { time: '10:02', speaker: '田中', text: '次の字幕', cont: false }, // 別の字幕（cont でない）はまとめない
  ];
  assert.deepStrictEqual(c.mergeEntries(q).map((e) => [e.speaker, e.text, e.cont]), [
    ['田中', 'これは長い発言', false], ['佐藤', 'はい', false], ['田中', 'です', true], ['田中', '次の字幕', false]]);
  assert.strictEqual(q[0].text, 'これは'); // 元の配列は変えない
  console.log('common OK');
}

// --- queue.js: 送る間隔を守り、失敗したら同じ番号・同じ中身で送り直す ---
{
  const { SendQueue } = require('../extension/queue.js');
  let n = 0;
  const q = new SendQueue({ intervalMs: 10000, retryMs: 5000, retryMaxMs: 60000, batchMax: 2, newId: () => `id${++n}` });
  const e = (text, cont = false, speaker = '田中') => ({ time: '10:00', speaker, text, cont });
  assert.strictEqual(q.next(0), null); // 送るものが無い

  // 話し続けた分の細切れは1件として数える
  q.push([e('これは'), e('長い', true), e('発言', true)]);
  q.push([e('です', true)]);
  assert.strictEqual(q.size, 1);
  const b1 = q.next(0);
  assert.deepStrictEqual([b1.id, b1.entries.map((x) => x.text)], ['id1', ['これは長い発言です']]);

  // 送信中に届いた分は、送り終えてもすぐには送らない（間隔を守る）
  q.push([e('続き', true)]);
  q.succeeded('id1', 1000);
  assert.strictEqual(q.size, 1);
  assert.strictEqual(q.next(10999), null);
  const b2 = q.next(11000);
  assert.deepStrictEqual([b2.id, b2.entries.map((x) => x.text)], ['id2', ['続き']]);

  // 失敗したら、待ってから同じ番号・同じ中身で送り直す。待っている間に届いた分は混ぜない
  assert.strictEqual(q.failed('id2', 12000), 5000);
  q.push([e('さらに', true), e('はい', false, '佐藤')]);
  assert.strictEqual(q.size, 3);
  assert.strictEqual(q.next(16999), null);
  assert.strictEqual(q.next(17000), b2);
  assert.strictEqual(q.failed('id2', 17000), 10000); // 失敗が続くたびに倍
  assert.strictEqual(q.failed('other', 17000), 0);   // 別の送信への応答は数えない
  for (let i = 0; i < 10; i++) q.failed('id2', 0);
  assert.strictEqual(q.failed('id2', 0), 60000);     // 頭打ち
  assert.strictEqual(q.failures, 13);

  // 成功したら、たまっていた分を次の間隔で送る。1回で送り切れないときだけ続けて送る
  q.succeeded('other', 20000); // 別の送信への応答では消さない
  assert.strictEqual(q.next(99999), b2);
  q.succeeded('id2', 20000);
  assert.strictEqual(q.failures, 0);
  assert.strictEqual(q.next(29999), null);
  q.push([e('a', false, '鈴木'), e('b', false, '高橋')]); // 待っている分が4件（1回に2件まで）
  const b3 = q.next(30000);
  assert.deepStrictEqual(b3.entries.map((x) => x.text), ['さらに', 'はい']);
  q.push([e('c', false, '伊藤')]);
  q.succeeded(b3.id, 31000); // 残り3件 > 2件 → 続けて送る
  const b4 = q.next(31000);
  assert.deepStrictEqual(b4.entries.map((x) => x.text), ['a', 'b']);
  q.succeeded(b4.id, 32000); // 残り1件 → 間隔を待つ
  assert.strictEqual(q.next(32000), null);

  // 書き込み先が無くなったら、送りかけの分も捨てる
  const b5 = q.next(50000);
  q.clear();
  q.succeeded(b5.id, 50000); // 捨てた後に応答が返っても何も起きない
  assert.strictEqual(q.size, 0);
  assert.strictEqual(q.next(99999), null);

  // ページを閉じるとき: 送りかけの分（同じ番号）と待っている分を、すべて送る単位に分けて出す
  q.push([e('x', false, '一'), e('y', false, '二'), e('z', false, '三')]);
  const b6 = q.next(99999);
  q.push([e('w', false, '四')]);
  const all = q.drain();
  assert.strictEqual(all[0], b6);
  assert.deepStrictEqual(all.map((b) => b.entries.map((x) => x.text)), [['x', 'y'], ['z', 'w']]);
  assert.notStrictEqual(all[1].id, b6.id);
  assert.strictEqual(q.size, 0);
  console.log('queue OK');
}

// --- Apps Script: 同じ番号（batchId）の2回目は書かない ---
{
  const store = {};
  const cache = { get: (k) => store[k] || null, put: (k, v, ttl) => { store[k] = v; cache.ttl = ttl; } };
  const extra = { CacheService: { getScriptCache: () => cache } };
  const body = makeBody([['文字起こし', 'H2'], ['', 'N'], ['次', 'H2']]);
  const req = { heading: '文字起こし', batchId: 'B1', entries: [{ time: '10:00', speaker: '田中', text: 'はい' }] };
  assert.deepStrictEqual(runScript(body, req, null, extra), { ok: true });
  assert.strictEqual(cache.ttl, 21600);
  assert.deepStrictEqual(runScript(body, req, null, extra), { ok: true, duplicate: true });
  assert.deepStrictEqual(body.kids.map(k => k.text), ['文字起こし', '[10:00] 田中：はい', '', '次']);
  // 別の番号は書く
  runScript(body, { ...req, batchId: 'B2' }, null, extra);
  assert.deepStrictEqual(body.kids.map(k => k.text), ['文字起こし', '[10:00] 田中：はいはい', '', '次']);
  // 書き込めなかったときは番号を覚えない（送り直しで書けるように）
  const r = runScript(makeBody([['a', 'H1']]), { ...req, batchId: 'B3' }, null, extra);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(store['done:B3'], undefined);
  // 番号の記録が読めない・書けないときも、書き込みは成功として返す
  const broken = { CacheService: { getScriptCache: () => { throw new Error('cache down'); } } };
  const body2 = makeBody([['文字起こし', 'H2'], ['', 'N']]);
  assert.deepStrictEqual(runScript(body2, req, null, broken), { ok: true });
  assert.strictEqual(body2.kids[1].text, '[10:00] 田中：はい');
  console.log('batchId OK');
}

// --- background.js: タブを閉じた・別ページに移ったら書き込み先を空に戻す ---
(async () => {
  const c = require('../extension/common.js');
  const store = { local: {}, session: {} };
  const area = (name) => ({
    async get(keys) {
      if (keys == null) return { ...store[name] };
      const out = {};
      for (const k of [].concat(keys)) if (k in store[name]) out[k] = store[name][k];
      return out;
    },
    async set(obj) { Object.assign(store[name], JSON.parse(JSON.stringify(obj))); },
    async remove(keys) { for (const k of [].concat(keys)) delete store[name][k]; },
  });
  const L = {};
  const ev = (k) => ({ addListener: (f) => { L[k] = f; } });
  let openTabs = [];
  let scriptReply = () => ({ ok: true });
  const fetched = [];
  const ctx = {
    chrome: { storage: { local: area('local'), session: area('session') },
      runtime: { onMessage: ev('msg') },
      tabs: { onUpdated: ev('upd'), onRemoved: ev('rem'), query: async () => openTabs } },
    AbortSignal,
    importScripts() { vm.runInContext(fs.readFileSync(__dirname + '/../extension/common.js', 'utf8'), ctx); },
    async fetch(_url, opts) {
      const req = JSON.parse(opts.body);
      fetched.push(req);
      return { status: 200, text: async () => JSON.stringify(scriptReply(req)) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/../extension/background.js', 'utf8'), ctx);
  const tick = () => new Promise((r) => setTimeout(r, 20));
  const setTarget = () => { store.local.target = c.newTarget({ docUrl: 'https://docs.google.com/document/d/D/edit' }); };

  // 1) 開いていた会議のタブ（hello で登録）を閉じる → 空に戻る
  setTarget();
  L.msg({ type: 'hello', code: 'aaa-bbbb-ccc' }, { tab: { id: 1 } }, () => {});
  await tick();
  await L.rem(1);
  assert.strictEqual(store.local.target, undefined);

  // 2) 会議のタブが2つあれば、両方閉じたときだけ空に戻る。会議でないタブを閉じても何もしない
  setTarget();
  await L.upd(2, { url: 'https://meet.google.com/aaa-bbbb-ccc' });
  await L.upd(3, { url: 'https://meet.google.com/aaa-bbbb-ccc?authuser=1' });
  await L.rem(2);
  await L.rem(99);
  assert.ok(store.local.target);
  await L.rem(3);
  assert.strictEqual(store.local.target, undefined);

  // 3) 別のページ（Meetのホーム）に移る → 空に戻る。同じ会議内のURL変化では消えない
  setTarget();
  await L.upd(4, { url: 'https://meet.google.com/aaa-bbbb-ccc' });
  await L.upd(4, { url: 'https://meet.google.com/aaa-bbbb-ccc?pli=1' });
  assert.ok(store.local.target);
  await L.upd(4, { url: 'https://meet.google.com/' });
  assert.strictEqual(store.local.target, undefined);

  // 4) 「書き込みを止める」の記録も、会議のタブを閉じたら消える（次の会議では自動で選ぶ）
  store.local.target = c.newTarget({ stopped: true });
  await L.upd(5, { url: 'https://meet.google.com/aaa-bbbb-ccc' });
  await L.rem(5);
  assert.strictEqual(store.local.target, undefined);

  // 5) 自動選択: 開始の行があって2行の間が空のドキュメントがちょうど1つのときだけ選ぶ
  const send = (m) => new Promise((r) => L.msg(m, {}, r));
  store.local = { scriptUrl: 'https://s', secret: 'pw' };
  openTabs = ['FRESH', 'USED', 'PLAN', 'FRESH'].map((id) => ({ url: `https://docs.google.com/document/u/1/d/${id}/edit` }));
  const docState = { FRESH: [true, true], USED: [true, false], PLAN: [false, false], FRESH2: [true, true] };
  scriptReply = (req) => ({ ok: true, results: req.docIds.map((id) =>
    ({ docId: id, title: `t-${id}`, hasHeading: docState[id][0], empty: docState[id][1] })) });
  let r = await send({ type: 'autoSelect' });
  assert.deepStrictEqual([r.selected, r.title], [true, 't-FRESH']);
  assert.deepStrictEqual(fetched.at(-1).docIds, ['FRESH', 'USED', 'PLAN']); // 同じドキュメントは1回だけ確認
  assert.deepStrictEqual(store.local.target,
    { docUrl: 'https://docs.google.com/document/d/FRESH/edit', title: 't-FRESH', auto: true, date: c.todayString() });
  // 設定済みなら確認もしない
  const n = fetched.length;
  r = await send({ type: 'autoSelect' });
  assert.strictEqual(r.selected, false);
  assert.strictEqual(fetched.length, n);
  delete store.local.target;
  // 候補が2つ → 選ばない
  openTabs.push({ url: 'https://docs.google.com/document/d/FRESH2/edit' });
  r = await send({ type: 'autoSelect' });
  assert.deepStrictEqual([r.selected, r.candidates], [false, 2]);
  // 候補0 → 選ばない
  openTabs = [{ url: 'https://docs.google.com/document/d/USED/edit' }];
  r = await send({ type: 'autoSelect' });
  assert.deepStrictEqual([r.selected, r.candidates], [false, 0]);
  // ポップアップで止めた → 選ばない
  openTabs = [{ url: 'https://docs.google.com/document/d/FRESH/edit' }];
  store.local.target = c.newTarget({ stopped: true });
  r = await send({ type: 'autoSelect' });
  assert.strictEqual(r.selected, false);
  assert.strictEqual(c.activeTarget(store.local.target), null);

  // 6) 発言は entries として Apps Script に送る
  scriptReply = () => ({ ok: true });
  store.local.target = c.newTarget({ docUrl: 'https://docs.google.com/document/d/FRESH/edit' });
  r = await send({ type: 'append', entries: [{ time: '10:00', speaker: '田中', text: 'a' }] });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(fetched.at(-1), { secret: 'pw', heading: c.START_MARKER, endMarker: c.END_MARKER, action: 'append', docId: 'FRESH', docTitle: '',
    entries: [{ time: '10:00', speaker: '田中', text: 'a' }] });

  // 送った時点の状況（diag）も一緒に送り、かかった時間を返す
  r = await send({ type: 'append', entries: [{ time: '10:00', speaker: '田中', text: 'b' }], diag: { queued: 3 } });
  assert.deepStrictEqual(fetched.at(-1).diag, { queued: 3 });
  assert.strictEqual(typeof r.ms, 'number');
  assert.strictEqual('batchId' in fetched.at(-1), false);
  // 送信の番号（batchId）を Apps Script へ渡す
  await send({ type: 'append', entries: [{ time: '10:00', speaker: '田中', text: 'c' }], batchId: 'B9' });
  assert.strictEqual(fetched.at(-1).batchId, 'B9');

  // ページを閉じるときの分は順に送る。失敗したら同じ番号で送り直し、書けるまで後ろの分は送らない
  // 送っている間に書き込み先の設定が空に戻っても（最後のMeetのタブを閉じたとき）、最初に読んだ書き込み先へ送り切る
  let fails = 1;
  const savedTarget = store.local.target;
  scriptReply = () => { delete store.local.target; return fails-- > 0 ? { ok: false, error: 'x' } : { ok: true }; };
  let from = fetched.length;
  r = await send({ type: 'appendAll', batches: [{ id: 'C1', entries: [{ text: '前半' }] }, { id: 'C2', entries: [{ text: '後半' }] }] });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(fetched.slice(from).map((f) => [f.batchId, f.docId]), [['C1', 'FRESH'], ['C1', 'FRESH'], ['C2', 'FRESH']]);
  store.local.target = savedTarget;
  scriptReply = () => ({ ok: false, error: 'x' });
  from = fetched.length;
  r = await send({ type: 'appendAll', batches: [{ id: 'D1', entries: [] }, { id: 'D2', entries: [] }] });
  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(fetched.slice(from).map((f) => f.batchId), ['D1', 'D1', 'D1']);
  scriptReply = () => ({ ok: true });

  // 7) テスト書き込みは、書き込み先の設定に関係なく指定したURLへ書く
  r = await send({ type: 'test', docUrl: 'https://docs.google.com/document/u/0/d/TESTDOC/edit' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fetched.at(-1).docId, 'TESTDOC');
  assert.ok(fetched.at(-1).lines[0].startsWith('[テスト]'));
  assert.strictEqual(fetched.at(-1).docTitle, '');
  console.log('background OK');
})().catch((e) => { console.error(e); process.exit(1); });
