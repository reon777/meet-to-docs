// 字幕ブロックの変化を追い、確定した発言を少しずつ取り出す。DOMに依存しないので、Nodeでもテストできる。
//
// Meetの字幕は話している間に書き換わり続けるうえ、長く話し続けると古い行を消していく。
// そこで字幕ブロックごとに、
//   1. 見えている字幕を、それまでに見えていた全文（full）につなげて「話し始めからの全文」を推定し、
//   2. full のうち、直近 stableReads+1 回の読み取りでずっと同じだった先頭部分を確定として、まだ送っていない分だけ取り出す。
//      （時間ではなく回数で数えるので、タイマーのずれや遅れの影響を受けない）
// 話し続けていても、変わらなくなった前半から順に確定するので、古い行が消される前に送れる。

class CaptionTracker {
  // stableReads: 今回のほかに、何回前の読み取りまで同じなら確定するか（3なら、今回と前の3回の計4回）
  constructor({ stableReads = 3 } = {}) {
    this.stableReads = stableReads;
    this.blocks = new Map(); // key -> { speaker, full, sent, history: [full, ...], startedAt }
  }

  // snapshot: [{ key, speaker, text }]（keyは字幕ブロックごとに固有のもの。DOMではElement）
  // 戻り値: 確定した発言 [{ speaker, text, at, cont }]
  //   cont: 同じ字幕ブロックの続き（前に送った文字にそのままつながる。区切りの空白を足さない）
  update(snapshot, now) {
    const out = [];
    const seen = new Set();

    for (const { key, speaker, text } of snapshot) {
      seen.add(key);
      let b = this.blocks.get(key);
      if (!b) {
        b = { speaker, full: '', sent: '', history: [], startedAt: now };
        this.blocks.set(key, b);
      }
      if (speaker) b.speaker = speaker;

      b.full = extendFull(b.full, text);
      b.history.push(b.full); // 変わっていなくても、読んだ回ごとに記録する
      if (b.history.length > this.stableReads + 1) b.history.shift();
      this._commitStable(b, out);
    }

    // 画面から消えたブロックは、残りをすべて確定させる
    for (const [key, b] of this.blocks) {
      if (!seen.has(key)) {
        this._emit(b, b.full, out);
        this.blocks.delete(key);
      }
    }
    return out;
  }

  // 会議を抜けるときなどに、未確定の分をすべて出す
  flushAll() {
    const out = [];
    for (const b of this.blocks.values()) this._emit(b, b.full, out);
    return out;
  }

  // 直近 stableReads+1 回の読み取りで、ずっと同じだった先頭部分を確定させる
  _commitStable(b, out) {
    const h = b.history;
    if (h.length < this.stableReads + 1) return; // まだ読んだ回数が足りない
    let stable = h[0];
    for (let j = 1; j < h.length; j++) stable = stable.slice(0, commonPrefixLength(stable, h[j]));
    this._emit(b, stable, out);
  }

  // text のうち、まだ送っていない分を出す
  _emit(b, text, out) {
    // 送った分より伸びていなければ出さない（Meetが送った部分を書き直しただけの場合など）
    if (text.length <= b.sent.length) return;
    let delta = text.slice(commonPrefixLength(b.sent, text));
    const cont = b.sent !== '';
    b.sent = text;
    if (!cont) delta = delta.trimStart();
    if (delta.trim()) out.push({ speaker: b.speaker, text: delta, at: b.startedAt, cont });
  }
}

// それまでの全文 prev に、今見えている字幕 view をつなげた全文を返す。
// view は prev の末尾部分と重なっている（話が伸びれば prev 全体、Meetが古い行を消していれば prev の後半）。
// 重なりがいちばん大きくなる位置を探してつなげる。末尾の数文字はMeetが書き直すことがあるので、少しの食い違いは許す。
const TAIL_TOLERANCE = 10;
function extendFull(prev, view) {
  if (!prev) return view;
  // 重なりは view の長さ＋許す食い違い分より長くなれないので、その範囲だけ探す
  for (let a = Math.max(0, prev.length - view.length - TAIL_TOLERANCE); a < prev.length; a++) {
    const rest = prev.length - a;
    const need = Math.max(Math.min(4, rest, view.length), rest - TAIL_TOLERANCE);
    if (need > 0 && commonPrefixLength(prev, view, a) >= need) return prev.slice(0, a) + view;
  }
  // 重ならないが先頭が同じ（先頭近くが大きく書き換わった）
  if (commonPrefixLength(prev, view) > 0) return view;
  // どこにもつながらない（間が抜けた）→ 後ろに足す
  return prev + view;
}

// a の from 文字目以降と b の、先頭から一致する文字数
function commonPrefixLength(a, b, from = 0) {
  let i = 0;
  while (from + i < a.length && i < b.length && a[from + i] === b[i]) i++;
  return i;
}

if (typeof module !== 'undefined') module.exports = { CaptionTracker, extendFull };
