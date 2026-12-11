// Meetの画面から字幕を読み取り、確定した発言をまとめてbackgroundへ送る。
// Meetの画面構成（クラス名）はよく変わるので、クラス名には頼らず
// 「字幕の領域」「アバター画像」「テキスト」の位置関係から読み取る。

(() => {
  const TICK_MS = 300;    // 字幕を読み取る間隔
  const STABLE_READS = 3;  // 今回と前の3回、計4回の読み取りで同じなら確定（0.3秒ごとなら読んでから0.9秒後）
  const SEND_INTERVAL_MS = 10000; // 確定した発言をまとめて送る間隔（今の字幕はMeetの画面で見られるので、書き込みは少し遅れてよい。送る回数を抑えるほうを優先する）
  const RETRY_MS = 5000;  // 書き込みに失敗したとき、次に試すまでの時間（失敗が続くたびに倍にする）
  const RETRY_MAX_MS = 60000;
  const FAILURE_LOG_MAX = 20; // 前回の成功から、Apps Script のログに送る失敗の件数
  const AUTO_SELECT_MS = 3000; // 書き込み先が未設定の間、2行のあるドキュメントを探す間隔（前の確認が終わるまで次は送らない）
  const CAPTION_TRY_MS = 2000; // 字幕を自動でオンにする操作の間隔
  const CAPTION_TRY_MAX = 5;   // 自動でオンにする操作の回数の上限（画面構成が変わって効かないときに押し続けないため）

  const tracker = new CaptionTracker({ stableReads: STABLE_READS });
  let settings = {};
  // 送信待ちの発言 { time, speaker, text, cont }。送る間隔と、失敗したときの送り直しもここで決める
  const queue = new SendQueue({
    intervalMs: SEND_INTERVAL_MS, retryMs: RETRY_MS, retryMaxMs: RETRY_MAX_MS, newId: () => crypto.randomUUID(),
  });
  let sending = false;
  let failureLog = [];   // 前回の成功からの失敗 { at, error, ms }（新しい順）。次に送るときに Apps Script のログへ残す
  let lastStatus = '';
  let autoSelecting = false;
  let lastAutoSelectAt = 0;
  let autoSelectNote = ''; // 自動で選べなかった理由（画面左下に出す）
  let captionsSeen = false; // この会議で一度でも字幕が出たか。出た後に手でオフにしたら、自動ではオンに戻さない
  let captionTries = 0;
  let lastCaptionTryAt = 0;

  const badge = createBadge();

  chrome.storage.local.get(null, (s) => { settings = s; });
  chrome.storage.onChanged.addListener((changes) => {
    for (const [k, v] of Object.entries(changes)) settings[k] = v.newValue;
  });

  // このタブがどの会議かを background に伝える（タブを閉じたときに書き込み先を空に戻すため・
  // ポップアップが開いている会議を見つけるため）。会議コードが変わるたびに伝え直す
  let helloCode = null;
  function sayHello(code) {
    if (code === helloCode) return;
    helloCode = code;
    if (alive()) chrome.runtime.sendMessage({ type: 'hello', code }).catch(() => {});
  }

  const timer = setInterval(tick, TICK_MS);

  // 拡張を再読み込みすると、開いていたタブのこのスクリプトは本体と連絡できなくなる（再試行しても直らない）
  function alive() {
    return !!(chrome.runtime && chrome.runtime.id);
  }
  function stopBecauseReloaded() {
    clearInterval(timer);
    setStatus('error', '拡張が更新されました。このタブを再読み込み（⌘+R）してください');
  }
  window.addEventListener('pagehide', () => {
    // 応答は待てないので、未送信の分をすべて送るだけ送る
    queue.push(tracker.flushAll().map(toEntry));
    if (!alive() || !activeTarget(settings.target)) return;
    for (const batch of queue.drain()) {
      chrome.runtime.sendMessage({ type: 'append', entries: batch.entries, batchId: batch.id }).catch(() => {});
    }
  });

  function tick() {
    if (!alive()) { stopBecauseReloaded(); return; }
    rememberSelfName();
    const code = meetingCodeFromUrl(location.href);
    sayHello(code);
    const target = code ? activeTarget(settings.target) : null; // Meetの会議の画面でだけ書き込む
    const region = findCaptionRegion();
    const lines = region ? tracker.update(readBlocks(region), Date.now()) : [];

    // 書き込み先が設定されていない会議では、読み取った発言を捨てる
    if (!target) {
      queue.clear();
      const note = autoSelectNote ? `：${autoSelectNote}` : '';
      setStatus('off', code ? `書き込み先が未設定（記録しません）${note}` : '会議に入ると使えます');
      if (code) maybeAutoSelect();
      return;
    }
    if (!region) {
      const trying = turnOnCaptions();
      setStatus('warn', trying ? '字幕をオンにしています…' : '字幕がオフです（CCボタンかキーボードの c でオン）');
      flush(); // 字幕をオフにする前に確定していた分も送る
      return;
    }
    captionsSeen = true;
    queue.push(lines.map(toEntry));
    if (!lastStatus.startsWith('error')) setStatus('ok', writingMessage(target));
    flush(); // 確定した発言は、送る間隔ごとにまとめて送る
    if (settings.debug && lines.length) console.log('[meet-to-docs]', lines);
  }

  async function flush() {
    if (sending || !activeTarget(settings.target)) return;
    const batch = queue.next(Date.now());
    if (!batch) return;
    sending = true;
    const diag = { queued: queue.size, sending: batch.entries.length, failures: queue.failures, failureLog };
    try {
      // batchId: 送り直しても二重に書かれないよう、Apps Script が同じ番号の2回目を捨てる
      const res = await chrome.runtime.sendMessage({ type: 'append', entries: batch.entries, batchId: batch.id, diag });
      if (res && res.ok) {
        queue.succeeded(batch.id, Date.now());
        failureLog = [];
        setStatus('ok', writingMessage(activeTarget(settings.target)));
      } else {
        failed(batch.id, (res && res.error) || '不明なエラー', res && res.ms);
      }
    } catch (e) {
      if (!alive()) stopBecauseReloaded();
      else failed(batch.id, e.message);
    } finally {
      sending = false;
    }
    if (alive()) flush(); // 1回で送り切れないほどたまっているときは続けて送る（そうでなければ、送る時刻まで何もしない）
  }

  function failed(batchId, error, ms) {
    failureLog = [{ at: new Date().toLocaleTimeString('ja-JP'), error, ms }, ...failureLog].slice(0, FAILURE_LOG_MAX);
    const wait = queue.failed(batchId, Date.now());
    setStatus('error', `書き込めません。${explainError(error)}（${Math.round(wait / 1000)}秒後に再試行。未送信 ${queue.size}件はタブを閉じると消えます）`);
  }

  // 画面右上のGoogleアカウントのボタンから自分の名前を読み取り、覚えておく
  // （通話中の画面には出ないことがあるので、参加前の画面などで読めたものを保存して使う）
  let lastSelfCheck = 0;
  function rememberSelfName() {
    if (Date.now() - lastSelfCheck < 5000) return; // 5秒に1回で十分
    lastSelfCheck = Date.now();
    for (const el of document.querySelectorAll('[aria-label*="Google"]')) {
      const name = accountNameFromLabel(el.getAttribute('aria-label'));
      if (name) {
        if (name !== settings.selfName) chrome.storage.local.set({ selfName: name });
        return;
      }
    }
  }

  function toEntry({ speaker, text, at, cont }) {
    const d = new Date(at);
    const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    let name = speaker || '不明';
    // 字幕では自分の発言が「あなた」になるので、ほかの参加者と同じく本名にする
    const self = settings.selfName || settings.myName; // myName は以前の版で手入力した名前
    if (self && /^(あなた|You)$/i.test(name)) name = self;
    return { time, speaker: name, text, cont };
  }

  function writingMessage(target) {
    const where = target && target.title ? `「${target.title}」に` : '';
    return `${where}書き込み中（未送信 ${queue.size}件）`;
  }

  async function maybeAutoSelect() {
    if (autoSelecting || Date.now() - lastAutoSelectAt < AUTO_SELECT_MS) return;
    autoSelecting = true;
    lastAutoSelectAt = Date.now();
    try {
      const res = await chrome.runtime.sendMessage({ type: 'autoSelect' });
      autoSelectNote = !res ? '' : !res.ok ? explainError(res.error) : res.selected ? '' : (res.reason || '');
      if (settings.debug) console.log('[meet-to-docs] autoSelect', res);
    } catch (e) {
      if (settings.debug) console.log('[meet-to-docs] autoSelect failed', e);
    } finally {
      autoSelecting = false;
    }
  }

  // ---- 字幕を自動でオンにする ----
  // 書き込み先が決まっていて字幕がオフのときだけ、CCボタンを押す（字幕は自分の画面にだけ出て、ほかの参加者には通知されない）。
  // ボタンが見つからない（画面が狭くて「その他のオプション」に隠れているなど）ときは、通話中に限りキーボードの c を1回だけ送る。
  // 操作したら true を返す
  function turnOnCaptions() {
    if (captionsSeen || captionTries >= CAPTION_TRY_MAX) return false;
    if (Date.now() - lastCaptionTryAt < CAPTION_TRY_MS) return true;
    const button = findCaptionButton();
    // 「字幕をオフにする」のボタンがあるなら字幕はもうオン（読み取れていないだけ）なので、c は送らない（送るとオフになる）
    const canPressKey = !button && captionTries === 0 && inCall() && !isTyping() &&
      !document.querySelector('[aria-label*="字幕をオフ"], [aria-label*="Turn off captions" i]');
    if (!button && !canPressKey) return false;
    lastCaptionTryAt = Date.now();
    captionTries++;
    if (button) button.click();
    else pressCaptionKey();
    return true;
  }

  // 「字幕をオンにする (c)」「Turn on captions (c)」のボタン。オンの間は「オフにする」に変わるので見つからない
  function findCaptionButton() {
    for (const el of document.querySelectorAll('button[aria-label], [role="button"][aria-label]')) {
      if (/字幕.*オンにする|turn on captions/i.test(el.getAttribute('aria-label'))) return el;
    }
    return null;
  }

  function inCall() {
    return !!document.querySelector('[aria-label*="通話から退出"], [aria-label*="Leave call"]');
  }

  function isTyping() {
    const el = document.activeElement;
    return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  }

  function pressCaptionKey() {
    for (const type of ['keydown', 'keyup']) {
      document.body.dispatchEvent(new KeyboardEvent(type, { key: 'c', code: 'KeyC', keyCode: 67, which: 67, bubbles: true }));
    }
  }

  // ---- 字幕の読み取り ----

  function findCaptionRegion() {
    if (settings.regionSelector) {
      const el = document.querySelector(settings.regionSelector);
      if (el) return el;
    }
    return document.querySelector(
      '[role="region"][aria-label*="字幕"], [role="region"][aria-label*="aption"]'
    );
  }

  // 字幕ブロック = アバター画像を1つだけ含む、いちばん外側の要素
  function readBlocks(region) {
    const result = [];
    for (const img of region.querySelectorAll('img')) {
      let block = img;
      while (block.parentElement && block.parentElement !== region &&
             block.parentElement.querySelectorAll('img').length === 1) {
        block = block.parentElement;
      }
      if (block === img) continue;
      const { speaker, text } = splitSpeaker(block);
      if (text) result.push({ key: block, speaker, text });
    }
    return result;
  }

  // ブロック内で最初に出てくるテキストを話者名、残りを発言とみなす
  function splitSpeaker(block) {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let speaker = '';
    let node;
    while ((node = walker.nextNode())) {
      const t = node.textContent.trim();
      if (t) { speaker = t; break; }
    }
    const all = tidyJapaneseSpaces(block.innerText);
    const text = all.startsWith(speaker) ? all.slice(speaker.length).trim() : all;
    return { speaker, text };
  }

  // ---- 画面右下の状態表示 ----

  function createBadge() {
    const el = document.createElement('div');
    el.style.cssText = [
      'position:fixed', 'left:12px', 'bottom:88px', 'z-index:2147483647',
      'padding:4px 10px', 'border-radius:12px', 'font:12px/1.6 sans-serif',
      'color:#fff', 'background:#5f6368', 'opacity:.9', 'pointer-events:none', 'max-width:min(560px, 70vw)',
    ].join(';');
    el.textContent = '議事録: 準備中';
    document.documentElement.appendChild(el);
    return el;
  }

  function setStatus(kind, message) {
    lastStatus = `${kind}:${message}`;
    const colors = { ok: '#188038', warn: '#b06000', error: '#c5221f', off: '#5f6368' };
    badge.style.background = colors[kind] || colors.off;
    badge.textContent = `議事録: ${message}`;
  }
})();
