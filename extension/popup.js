// 開いているGoogleドキュメントを並べ、クリックしたものを書き込み先にする（会議は常に1つという前提）。

const SETTINGS = ['scriptUrl', 'secret'];
const msg = document.getElementById('msg');
const docList = document.getElementById('docList');
const empty = document.getElementById('empty');
const stopButton = document.getElementById('stop');
const statusLine = document.getElementById('status');

init();

async function init() {
  chrome.storage.local.remove(['pending', 'bindings']); // 以前の版の設定の残りを消す
  const s = await chrome.storage.local.get(SETTINGS);
  for (const id of SETTINGS) document.getElementById(id).value = s[id] || '';
  if (!s.scriptUrl || !s.secret) document.querySelector('details').open = true; // 未設定のときだけ開いておく
  await render();
  // Chrome がポップアップを開いたときに最初のボタンへ付けるフォーカスの枠が「選択中」に見えるので外す
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
}

// 開いているドキュメントを並べ、今の書き込み先に印を付ける
async function render() {
  const { target } = await chrome.storage.local.get('target');
  const current = activeTarget(target);
  const currentId = current ? extractDocId(current.docUrl) : '';
  const docs = await openDocs();

  docList.textContent = '';
  for (const d of docs) {
    const button = document.createElement('button');
    button.className = 'doc' + (d.docId === currentId ? ' selected' : '');
    button.textContent = d.title;
    button.title = d.title;
    button.addEventListener('click', () => select(d));
    docList.appendChild(button);
  }
  stopButton.hidden = !current;
  showStatus(current, target);
  if (docs.length === 0) showEmpty('議事録のGoogleドキュメントをタブで開いてください');
  else empty.hidden = true;
}

async function openDocs() {
  const tabs = await chrome.tabs.query({ url: 'https://docs.google.com/document/*' });
  const seen = new Set();
  const docs = [];
  for (const tab of tabs) {
    const docId = extractDocId(tab.url);
    if (!docId || seen.has(docId)) continue;
    seen.add(docId);
    const docUrl = `https://docs.google.com/document/d/${docId}/edit`;
    docs.push({ docId, docUrl, title: (tab.title || docUrl).replace(/ - Google (ドキュメント|Docs)$/, '') });
  }
  return docs;
}

async function select(d) {
  await chrome.storage.local.set({ target: newTarget({ docUrl: d.docUrl, title: d.title }) });
  msg.textContent = `「${d.title}」に書き込みます`;
  render();
}

// 止めたら、その日は自動でも選び直さない
stopButton.addEventListener('click', async () => {
  await chrome.storage.local.set({ target: newTarget({ stopped: true }) });
  msg.textContent = '書き込みを止めました';
  render();
});

// 今の書き込み先を一番上に1行で出す（クリックした時点で決まり、確定のボタンはない）
function showStatus(current, target) {
  if (current) {
    statusLine.className = 'on';
    statusLine.textContent = `書き込み先：「${current.title || current.docUrl}」${current.auto ? '（自動で選択）' : ''}`;
  } else {
    statusLine.className = 'off';
    statusLine.textContent = isStopped(target)
      ? '書き込みを止めています（再開するには下から選ぶ）'
      : '書き込み先：未設定 — 下のドキュメントをクリックすると決まります';
  }
}

function showEmpty(text) {
  empty.textContent = text;
  empty.hidden = false;
}

// 議事録に入れる2行（間に空行を1つ挟む）を表示し、右上のアイコンでコピーできるようにする
const markerText = `${START_MARKER}\n\n${END_MARKER}`;
document.getElementById('markers').textContent = markerText;
document.getElementById('copyMarkers').addEventListener('click', async () => {
  await navigator.clipboard.writeText(markerText);
  // コピーしたらアイコンを少しの間チェックに変える
  document.getElementById('copyIcon').hidden = true;
  document.getElementById('doneIcon').hidden = false;
  setTimeout(() => {
    document.getElementById('copyIcon').hidden = false;
    document.getElementById('doneIcon').hidden = true;
  }, 1500);
});

for (const id of SETTINGS) {
  document.getElementById(id).addEventListener('change', (e) => {
    chrome.storage.local.set({ [id]: e.target.value.trim() });
  });
}

// 今の書き込み先（なければ開いている最初のドキュメント）にテスト行を書く
document.getElementById('test').addEventListener('click', async () => {
  const values = {};
  for (const id of SETTINGS) values[id] = document.getElementById(id).value.trim();
  await chrome.storage.local.set(values);
  const { target } = await chrome.storage.local.get('target');
  const current = activeTarget(target);
  const docUrl = current ? current.docUrl : ((await openDocs())[0] || {}).docUrl;
  if (!docUrl) { msg.textContent = '議事録のGoogleドキュメントをタブで開いてください'; return; }
  msg.textContent = '送信中…';
  const res = await chrome.runtime.sendMessage({ type: 'test', docUrl });
  msg.textContent = res && res.ok ? 'テスト行を書き込みました' : `失敗: ${explainError(res && res.error)}`;
});
