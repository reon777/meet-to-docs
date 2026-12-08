// content.js・popup.js・background.js で共通に使う処理。

// 書き込む範囲の目印（固定）。議事録ドキュメントにこの2行を入れておくと、その間に追記する
const START_MARKER = '【Meet自動書き起こし：開始】';
const END_MARKER = '【Meet自動書き起こし：終了】';

// https://meet.google.com/abc-defg-hij → "abc-defg-hij"
// （/u/1/abc-defg-hij のように途中にパスが入る形にも対応する）
function meetingCodeFromUrl(url) {
  const m = String(url || '').match(/^https:\/\/meet\.google\.com\/(?:[^?#]*\/)?([a-z]{3}-[a-z]{4}-[a-z]{3})(?:[/?#]|$)/);
  return m ? m[1] : '';
}

function todayString(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

// target: 書き込み先（会議は常に1つという前提で、1つだけ持つ）。設定した当日だけ有効
//   { docUrl, title?, auto?, date } または { stopped: true, date }
//   auto: 開いているドキュメントから自動で選んだもの
//   stopped: ポップアップで「書き込みを止める」を押した（その日は自動で選び直さない）
function activeTarget(target, now = new Date()) {
  return target && target.docUrl && target.date === todayString(now) ? target : null;
}

function isStopped(target, now = new Date()) {
  return !!(target && target.stopped && target.date === todayString(now));
}

function newTarget(entry, now = new Date()) {
  return { ...entry, date: todayString(now) };
}

// 日本語の文字（かな・漢字・全角記号）どうしの間にある空白を消す。英数字の単語の間の空白は残す。
// Meetの日本語字幕は、画面での折り返しや区切りで空白が入るため
const JA = '\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef';
const JA_SPACE = new RegExp(`([${JA}])\\s+(?=[${JA}])`, 'g');
function tidyJapaneseSpaces(text) {
  return String(text).replace(/\s+/g, ' ').replace(JA_SPACE, '$1').trim();
}

// Googleのアカウントボタンの説明（aria-label）から表示名を取り出す
//   「Google アカウント: 山田 太郎 (taro@example.com)」→「山田 太郎」
function accountNameFromLabel(label) {
  const m = String(label || '').match(/Google\s*(?:アカウント|Account)\s*[:：]\s*(.+?)\s*[（(][^()（）]*@[^()（）]*[)）]/i);
  return m ? m[1].trim() : '';
}

// 送る前に、同じ話者の字幕の続き（cont）を直前の発言にまとめる。
// Apps Script でも続きは前の段落にそのままつなげるので、まとめても書き込まれる文は変わらない
function mergeEntries(entries) {
  const out = [];
  for (const e of entries) {
    const prev = out[out.length - 1];
    if (prev && e.cont && prev.speaker === e.speaker) prev.text += e.text;
    else out.push({ ...e });
  }
  return out;
}

function extractDocId(url) {
  const m = String(url || '').match(/\/document\/(?:u\/\d+\/)?d\/([\w-]+)/);
  return m ? m[1] : '';
}

if (typeof module !== 'undefined') {
  module.exports = { START_MARKER, END_MARKER, meetingCodeFromUrl, todayString, activeTarget, isStopped, newTarget, tidyJapaneseSpaces, accountNameFromLabel, mergeEntries, extractDocId };
}
