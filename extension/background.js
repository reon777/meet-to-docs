// content.js から受け取った発言を、Apps Script 経由でドキュメントに書き込む。
// Meetのページから直接送るとCORSで弾かれるため、拡張のbackgroundから送る。

importScripts('common.js');

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'hello') {
    if (sender.tab) rememberTab(sender.tab.id, msg.code);
    return;
  }
  if (msg.type === 'append') {
    // diag: 送った時点の未送信の件数・直前の失敗など。Apps Script のログに残して、後から調べられるようにする
    const started = Date.now();
    const payload = { entries: msg.entries };
    if (msg.batchId) payload.batchId = msg.batchId; // 送信の番号（queue.js）
    if (msg.diag) payload.diag = msg.diag;
    reply(append(payload).then((res) => ({ ...res, ms: Date.now() - started })), sendResponse);
    return true; // 非同期で返す
  }
  if (msg.type === 'appendAll') {
    reply(appendAll(msg.batches), sendResponse);
    return true;
  }
  if (msg.type === 'test') {
    const line = `[テスト] 拡張からの書き込みテスト ${new Date().toLocaleString('ja-JP')}`;
    reply(append({ lines: [line] }, msg.docUrl), sendResponse);
    return true;
  }
  if (msg.type === 'autoSelect') {
    reply(autoSelect(), sendResponse);
    return true;
  }
});

function reply(promise, sendResponse) {
  promise.then(sendResponse, (e) => sendResponse({ ok: false, error: e.message }));
}

// payload: { entries: [{ time, speaker, text }] }（同じ話者が続けば前の段落につなげる）
//          または { lines: [...] }（そのまま1行ずつ書く。テスト用）
// docUrl を渡したときは書き込み先の設定を見ずにそこへ書く（テスト書き込み・ページを閉じるときの分）。
// docTitle はログでどのドキュメントか分かるように送る（開けなかったときは Apps Script 側で名前を取れない）
async function append(payload, docUrl, docTitle = '') {
  const s = await chrome.storage.local.get(['scriptUrl', 'secret', 'target']);
  if (!s.scriptUrl || !s.secret) return { ok: false, error: 'Apps ScriptのURLか合言葉が未設定です' };
  if (!docUrl) {
    const target = activeTarget(s.target);
    if (!target) return { ok: false, error: '書き込み先が未設定です' };
    docUrl = target.docUrl;
    docTitle = target.title || '';
  }
  const docId = extractDocId(docUrl);
  if (!docId) return { ok: false, error: '議事録ドキュメントのURLが正しくありません' };
  return callScript(s, { action: 'append', docId, docTitle, ...payload });
}

// Meetのページを閉じるときに残っていた分 batches: [{ id, entries }] を、順に送る。
// ページはもう無いので、ここで前の分の成功を待ってから次を送る（同時に送ると、書かれる順番が入れ替わることがある）。
// 失敗したら同じ番号で3回まで試し、それでも書けなければ、後ろの分は送らない
const CLOSE_TRIES = 3;
async function appendAll(batches) {
  // 書き込み先は最初に1回だけ読む（最後のMeetのタブが閉じると、送っている間に設定が空に戻るため）
  const target = activeTarget((await chrome.storage.local.get('target')).target);
  if (!target) return { ok: false, error: '書き込み先が未設定です' };
  for (const b of batches) {
    let res;
    for (let i = 0; i < CLOSE_TRIES; i++) {
      res = await append({ entries: b.entries, batchId: b.id }, target.docUrl, target.title || '')
        .catch((e) => ({ ok: false, error: e.message }));
      if (res.ok) break;
    }
    if (!res.ok) return res;
  }
  return { ok: true };
}

// 書き込み先が未設定のとき、開いているドキュメントのうち
// 「開始の行と完全一致する段落があり、2行の間がまだ空」のものがちょうど1つなら、それを書き込み先にする
async function autoSelect() {
  const s = await chrome.storage.local.get(['scriptUrl', 'secret', 'target']);
  if (activeTarget(s.target) || isStopped(s.target)) return { ok: true, selected: false };

  if (!s.scriptUrl || !s.secret) return { ok: false, error: 'Apps ScriptのURLか合言葉が未設定です' };

  const tabs = await chrome.tabs.query({ url: 'https://docs.google.com/document/*' });
  const docIds = [...new Set(tabs.map((t) => extractDocId(t.url)).filter(Boolean))];
  if (docIds.length === 0) return { ok: true, selected: false, reason: 'ドキュメントのタブが開いていません' };

  const res = await callScript(s, { action: 'check', docIds });
  if (!res.ok) return res;
  const candidates = res.results.filter((r) => r.hasHeading && r.empty);
  if (candidates.length !== 1) {
    return { ok: true, selected: false, candidates: candidates.length, reason: autoSelectReason(res.results, candidates) };
  }

  // 確認している間にポップアップで設定された場合は、そちらを優先する
  const { target } = await chrome.storage.local.get('target');
  if (activeTarget(target) || isStopped(target)) return { ok: true, selected: false };
  const c = candidates[0];
  const entry = { docUrl: `https://docs.google.com/document/d/${c.docId}/edit`, title: c.title, auto: true };
  await chrome.storage.local.set({ target: newTarget(entry) });
  return { ok: true, selected: true, title: c.title };
}

// 自動で選べなかった理由（Meetの画面左下に出す）
function autoSelectReason(results, candidates) {
  if (candidates.length > 1) return `目印のあるドキュメントが${candidates.length}つあります。拡張のアイコンから選んでください`;
  if (results.some((r) => r.hasHeading)) return '目印の間が空ではありません（前回の書き起こしが入っています）';
  return '開いているドキュメントに目印の2行が見つかりません';
}

// Apps Script の応答がこれより遅いときは打ち切って、失敗として再試行に回す
// （ふだんは1〜6秒。Apps Script が要求を受け取ったまま動かないことがあり、長く待つとその間ずっと書き込めない。
//   書き込みの順番待ちは最大10秒なので、それよりは長くする）
const FETCH_TIMEOUT_MS = 20000;

async function callScript(s, body) {
  let res, text;
  try {
    res = await fetch(s.scriptUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // プリフライトを避ける
      body: JSON.stringify({ secret: s.secret, heading: START_MARKER, endMarker: END_MARKER, ...body }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (e) {
    if (e.name === 'TimeoutError') return { ok: false, error: `Apps Scriptの応答がありません（${FETCH_TIMEOUT_MS / 1000}秒）` };
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch {
    // JSONでなくHTMLが返ったときは、ページのタイトルか本文の先頭を出して原因を分かるようにする
    const title = (text.match(/<title>([^<]*)<\/title>/i) || [])[1];
    const snippet = (title || text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).trim().slice(0, 80);
    return { ok: false, error: `Apps Scriptの応答が不正です（HTTP ${res.status}、${res.url.split('?')[0]}）: ${snippet}` };
  }
}

// ---- 会議が終わったら（Meetの会議のタブがなくなったら）書き込み先を空に戻す ----
// タブを閉じた・別のページに移ったことは、Meetのページの中ではなくここで受け取る
// （ページが消える瞬間の処理は途中で打ち切られることがあるため）。
// どのタブがどの会議かは、service worker が止まっても消えないよう storage.session に置く。

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.url) return;
  const tabs = await getTabMeetings();
  const prev = tabs[tabId];
  const code = meetingCodeFromUrl(changeInfo.url);
  if (prev === code) return;
  if (code) tabs[tabId] = code;
  else delete tabs[tabId];
  await chrome.storage.session.set({ tabMeetings: tabs });
  if (prev) await clearTargetIfNoMeeting(tabs);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const tabs = await getTabMeetings();
  const prev = tabs[tabId];
  if (!prev) return;
  delete tabs[tabId];
  await chrome.storage.session.set({ tabMeetings: tabs });
  await clearTargetIfNoMeeting(tabs);
});

async function rememberTab(tabId, code) {
  const tabs = await getTabMeetings();
  if (code) tabs[tabId] = code;
  else delete tabs[tabId];
  await chrome.storage.session.set({ tabMeetings: tabs });
}

async function getTabMeetings() {
  const { tabMeetings } = await chrome.storage.session.get('tabMeetings');
  return tabMeetings || {};
}

// Meetの会議のタブがまだ残っているなら、空に戻さない。
// 「書き込みを止める」の記録も消すので、次の会議では自動で選ぶ
async function clearTargetIfNoMeeting(tabs) {
  if (Object.keys(tabs).length > 0) return;
  await chrome.storage.local.remove('target');
}
