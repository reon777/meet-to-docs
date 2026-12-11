// Chrome拡張から送られてきた行を、指定したドキュメントの指定した見出しの下に追記する。
// ウェブアプリとして「次のユーザーとして実行: 自分」「アクセス: 全員」でデプロイする。
// スクリプトプロパティ SECRET に合言葉を設定しておくこと（拡張側と同じ値）。
//
// action（省略時は append）
// 書き込む範囲は heading（開始の目印）の下から、
//   endMarker（終了の目印）があればその手前まで、なければ次の同じかより上位の見出しスタイルの手前まで。
//
//   append: entries（発言 { time, speaker, text }）を範囲の先頭（開始の目印のすぐ下）に入れる。新しい発言ほど上に来る。
//           いちばん上の段落が同じ話者なら改行せず、その段落の後ろにつなげる。
//           batchId（送信の番号）があれば、同じ番号の2回目は書かずに成功を返す
//           （拡張は応答が遅いと打ち切って送り直すので、実は書き込めていた分が二重になるのを防ぐ）。
//           lines（文字列）を渡した場合は、そのまま1行ずつ先頭に入れる（テスト用）
//   check : docIds のそれぞれについて、heading と完全一致する段落があるか・範囲が空かを返す
//           （拡張が書き込み先を自動で選ぶために使う）

// ログは編集画面の「実行数」で各実行を開くと見られる。
// 途中でどんなエラーが起きても JSON で返す（HTTP 500 のエラーページにしない）。
function doPost(e) {
  try {
    return json_(handle_(e));
  } catch (err) {
    console.error('doPost で失敗', err && err.stack || err);
    return json_({ ok: false, error: `Apps Scriptでエラー: ${String(err && err.message || err)}` });
  }
}

function handle_(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return { ok: false, error: 'リクエストが読めません' };
  }
  const secret = PropertiesService.getScriptProperties().getProperty('SECRET');
  if (!secret || req.secret !== secret) return { ok: false, error: '合言葉が違います' };
  if (!req.heading) return { ok: false, error: 'heading が必要です' };
  const heading = String(req.heading).trim();
  const endMarker = String(req.endMarker || '').trim();

  if (req.action === 'check') return check_(req.docIds, heading, endMarker);

  // 書き込み先・届いた件数・拡張側の状況（送った時点の未送信の件数・前回の成功からの失敗の記録）を残す
  const entries = Array.isArray(req.entries) ? req.entries : [];
  const chars = entries.reduce((n, x) => n + String(x.text || '').length, 0);
  console.log(JSON.stringify({ docId: req.docId, docTitle: req.docTitle || '', entries: entries.length, chars, diag: req.diag || null }));
  const started = Date.now();
  const res = append_(req.docId, heading, endMarker, req.entries, req.lines, req.batchId);
  console.log(JSON.stringify({ ok: res.ok, error: res.error, ms: Date.now() - started }));
  return res;
}

// 書き込んだ送信の番号を覚えておく時間（秒）。CacheService の上限の6時間
const DONE_TTL_SEC_ = 21600;

function append_(docId, heading, endMarker, entries, lines, batchId) {
  if (!docId || !(Array.isArray(entries) || Array.isArray(lines))) {
    return { ok: false, error: 'docId と entries（または lines）が必要です' };
  }

  const lock = LockService.getScriptLock();
  // 拡張は20秒で応答を待つのをやめるので、それより前に返す
  if (!lock.tryLock(10000)) return { ok: false, error: '混み合っています' };
  try {
    // 番号はロックの中で確かめる（打ち切られた送信と送り直しが同時に来ても、先のほうが終わってから見る）
    const doneKey = batchId ? `done:${String(batchId).slice(0, 100)}` : '';
    if (doneKey && isDone_(doneKey)) {
      console.log(JSON.stringify({ duplicate: batchId }));
      return { ok: true, duplicate: true };
    }
    const doc = openDoc_(docId);
    console.log(JSON.stringify({ docName: doc.getName() }));
    const body = doc.getBody();
    const pos = findInsertIndex_(body, heading, endMarker);
    if (!pos) return { ok: false, error: `議事録に「${heading}」の行が見つかりません` };
    // 新しい発言ほど上に来るよう、いつも開始の目印のすぐ下に入れる
    const top = pos.start + 1;
    let hasTop = pos.index > top; // 範囲の中に、空行の区切り以外の段落がすでにあるか

    const insert = (text) => {
      const p = top >= body.getNumChildren()
        ? body.appendParagraph(text)
        : body.insertParagraph(top, text);
      p.setHeading(DocumentApp.ParagraphHeading.NORMAL);
      hasTop = true;
    };

    for (const line of lines || []) insert(String(line));

    for (const e of entries || []) {
      const speaker = String(e.speaker || '不明');
      const raw = String(e.text || '');
      if (!raw.trim()) continue;
      // いちばん上の段落（いちばん新しい発言）が同じ話者なら、そこにつなげる。
      // cont（同じ字幕の続き）は文の途中で分かれているので、空白を足さずにそのままつなげる
      const prev = hasTop ? body.getChild(top) : null;
      if (prev && prev.getType() === DocumentApp.ElementType.PARAGRAPH &&
          speakerOf_(prev.asParagraph().getText()) === speaker) {
        const prevText = prev.asParagraph().getText();
        prev.asParagraph().appendText(e.cont ? raw : joiner_(prevText, raw.trim()) + raw.trim());
      } else {
        insert(`[${e.time}] ${speaker}：${raw.trim()}`);
      }
    }
    doc.saveAndClose();
    if (doneKey) markDone_(doneKey);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

// 番号の記録（キャッシュ）が読めない・書けないときは、書き込みを止めない
// （二重に書かれるおそれは残るが、書けないよりよい）
function isDone_(key) {
  try {
    return !!CacheService.getScriptCache().get(key);
  } catch (err) {
    console.log(JSON.stringify({ cacheGetFailed: String(err.message || err) }));
    return false;
  }
}

function markDone_(key) {
  try {
    CacheService.getScriptCache().put(key, '1', DONE_TTL_SEC_);
  } catch (err) {
    console.log(JSON.stringify({ cachePutFailed: String(err.message || err) }));
  }
}

// DocumentApp.openById は、同じドキュメントでも Google 側の都合でたまに失敗する
// （「Unexpected error while getting the method or property openById」）。そのときだけ少し待って2回まで試し直す
// （権限が無いなど、試し直しても変わらない失敗ではロックを持ったまま待たない）
function openDoc_(docId) {
  for (let i = 0; ; i++) {
    try {
      return DocumentApp.openById(docId);
    } catch (err) {
      if (i >= 2 || !/Unexpected error|Service error|サーバー エラー/i.test(String(err.message || err))) throw err;
      console.log(JSON.stringify({ retryOpen: i + 1, error: String(err.message || err) }));
      Utilities.sleep(1000 * (i + 1));
    }
  }
}

// 「[10:03] 田中：…」の形の段落なら話者名を返す
function speakerOf_(text) {
  const m = String(text).match(/^\[\d{1,2}:\d{2}\] (.+?)：/);
  return m ? m[1] : null;
}

// 前の文が句読点で終わっている、または日本語どうしならそのまま、そうでなければ（英数字の単語どうしなど）空白を挟んでつなげる
const JA_CHAR_ = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;
function joiner_(prevText, nextText) {
  if (/[。．.！？!?、,]$/.test(prevText)) return '';
  if (JA_CHAR_.test(prevText.slice(-1)) && JA_CHAR_.test(String(nextText).charAt(0))) return '';
  return ' ';
}

function check_(docIds, heading, endMarker) {
  if (!Array.isArray(docIds)) return { ok: false, error: 'docIds が必要です' };
  const results = docIds.slice(0, 20).map((docId) => {
    try {
      const doc = DocumentApp.openById(docId);
      const body = doc.getBody();
      const section = findSection_(body, heading, true, endMarker); // 自動で選ぶときは完全一致だけ
      return {
        docId,
        title: doc.getName(),
        hasHeading: !!section,
        empty: !!section && isSectionEmpty_(body, section),
      };
    } catch (err) {
      return { docId, error: String(err.message || err) }; // 開けないドキュメントは候補にしない
    }
  });
  return { ok: true, results };
}

// 書き込む位置 index（次の同じかより上位の見出しの手前）と、見出しの位置 start を返す。
// 節の最後が空行なら、その空行の手前に入れて区切りの空行を残す。見つからなければ null。
function findInsertIndex_(body, heading, endMarker) {
  const section = findSection_(body, heading, false, endMarker);
  if (!section) return null;
  const { start, end } = section;

  const last = body.getChild(end - 1);
  if (end - 1 > start &&
      last.getType() === DocumentApp.ElementType.PARAGRAPH &&
      last.asParagraph().getText().trim() === '') {
    return { start, index: end - 1 };
  }
  return { start, index: end };
}

// 開始の目印の段落の位置 start と、範囲の終わり end（終了の目印の位置、または次の見出しの位置）を返す。
// 見つからなければ null。exactOnly でなければ、完全一致がないときに部分一致で探す。
function findSection_(body, heading, exactOnly, endMarker) {
  const n = body.getNumChildren();
  let start = -1;
  let level = null;

  for (const exact of exactOnly ? [true] : [true, false]) {
    for (let i = 0; i < n; i++) {
      const el = body.getChild(i);
      if (el.getType() !== DocumentApp.ElementType.PARAGRAPH) continue;
      const text = el.asParagraph().getText().trim();
      if (exact ? text === heading : text.indexOf(heading) >= 0) {
        start = i;
        level = headingLevel_(el.asParagraph().getHeading());
        break;
      }
    }
    if (start >= 0) break;
  }
  if (start < 0) return null;

  // 終了の目印があれば、そこまでを範囲にする
  if (endMarker) {
    for (let i = start + 1; i < n; i++) {
      const el = body.getChild(i);
      if (el.getType() === DocumentApp.ElementType.PARAGRAPH &&
          el.asParagraph().getText().trim() === endMarker) {
        return { start, end: i };
      }
    }
  }

  // 終了の目印がなければ、次の同じかより上位の見出しスタイルの手前まで
  let end = n;
  for (let i = start + 1; i < n; i++) {
    const el = body.getChild(i);
    if (el.getType() !== DocumentApp.ElementType.PARAGRAPH) continue;
    const lv = headingLevel_(el.asParagraph().getHeading());
    // 見出しのスタイルでない太字などが目印のときは、次の見出しがどれでも節の終わりにする
    if (lv !== null && (level === null || lv <= level)) { end = i; break; }
  }
  return { start, end };
}

// 節の中が空行だけ（または何もない）か。表などが入っていれば空ではない
function isSectionEmpty_(body, section) {
  const T = DocumentApp.ElementType;
  for (let i = section.start + 1; i < section.end; i++) {
    const el = body.getChild(i);
    const type = el.getType();
    if (type === T.PARAGRAPH && el.asParagraph().getText().trim() === '') continue;
    if (type === T.LIST_ITEM && el.asListItem().getText().trim() === '') continue;
    return false;
  }
  return true;
}

function headingLevel_(h) {
  const H = DocumentApp.ParagraphHeading;
  switch (h) {
    case H.TITLE: case H.SUBTITLE: return 0;
    case H.HEADING1: return 1;
    case H.HEADING2: return 2;
    case H.HEADING3: return 3;
    case H.HEADING4: return 4;
    case H.HEADING5: return 5;
    case H.HEADING6: return 6;
    default: return null; // 通常の段落
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
