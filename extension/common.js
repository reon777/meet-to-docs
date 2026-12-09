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

// 書き込みに失敗したときのエラー（Googleの英語の文言など）を、利用者が読んで次に何をすればいいか分かる日本語にする。
// 元の文言は Apps Script のログに残すので、ここでは言い換えるだけ。
// 上から順に見て、最初に当たったもので決める。拡張が自分で作る日本語のエラーは、後ろに Google の文言が付くことがあるので先頭一致で先に見る
const ERROR_RULES = [
  [/^Apps ScriptのURLか合言葉が未設定/, '拡張の設定で、Apps ScriptのURLと合言葉を入れてください'],
  [/^書き込み先が未設定/, '拡張のアイコンを押し、議事録ドキュメントを選んでください'],
  [/^議事録ドキュメントのURLが正しくありません/, '議事録ドキュメントのURLが正しくありません。拡張のアイコンから選び直してください'],
  [/^Apps Scriptの応答がありません/, (raw) => raw],
  [/^Apps Scriptの応答が不正です/, 'Apps Scriptから予期しない応答がありました。デプロイの「アクセスできるユーザー」が「全員」か確かめてください'],
  [/^合言葉が違います/, '合言葉が違います。拡張の設定の合言葉を直してください'],
  [/^議事録に「.*」の行が見つかりません/, (raw) => `${raw}。ドキュメントにこの行を入れ直してください`],
  [/^混み合っています/, '書き込みが混み合っています'],
  [/permission to call/i, 'Apps Scriptの承認が足りません。Apps Scriptの編集画面で一度実行し、承認し直してください'],
  [/Document is missing|do not have permission|don't have permission|Access denied|アクセス権|権限/i,
    'ドキュメントが見つからないか、Apps Scriptを作った人に編集権限がありません'],
  [/for one day/i, 'Googleの1日の利用上限に達しました'],
  [/too many times|Rate Limit/i, 'Googleへの書き込みが多すぎて、一時的に止められています'],
  [/openById|Unexpected error|Service error|サーバー エラー/i, 'Googleがドキュメントを一時的に開けません'],
  [/Failed to fetch|NetworkError/i, 'インターネットにつながっていません'],
];
function explainError(raw) {
  const text = String(raw || '').trim();
  if (!text) return '原因の分からないエラーです';
  for (const [re, message] of ERROR_RULES) {
    if (re.test(text)) return typeof message === 'function' ? message(text) : message;
  }
  return `原因の分からないエラーです（${text}）`;
}

if (typeof module !== 'undefined') {
  module.exports = { START_MARKER, END_MARKER, meetingCodeFromUrl, todayString, activeTarget, isStopped, newTarget, tidyJapaneseSpaces, accountNameFromLabel, mergeEntries, extractDocId, explainError };
}
