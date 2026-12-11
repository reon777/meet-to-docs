// 送信待ちの発言を持ち、いつ・何を送るかを決める。DOMに依存しないので、Nodeでもテストできる。
//
// Apps Script は、要求を受け取ったまま応答しないことがある。応答を待つのを打ち切って送り直すと、
// 実は書き込まれていた分が二重になるので、1回の送信ごとに番号を付け、送り直すときは同じ番号・同じ中身で送る
// （Apps Script は同じ番号の2回目を書かない）。

// content script では common.js の mergeEntries がそのまま見えるので、同じ名前では宣言し直せない
const mergeForQueue = typeof module !== 'undefined' ? require('./common.js').mergeEntries : mergeEntries;

class SendQueue {
  // intervalMs: 送信の間隔。話し続けていても、これより短い間隔では送らない
  // retryMs: 失敗したとき、次に試すまでの時間（失敗が続くたびに倍にし、retryMaxMs で頭打ち）
  // batchMax: 1回に送る発言の件数の上限
  // newId: 送信の番号を作る関数
  constructor({ intervalMs, retryMs, retryMaxMs, batchMax = 50, newId }) {
    this.intervalMs = intervalMs;
    this.retryMs = retryMs;
    this.retryMaxMs = retryMaxMs;
    this.batchMax = batchMax;
    this.newId = newId;
    this.waiting = [];   // まだ送っていない発言（話し続けた分の細切れは1件にまとめてある）
    this.pending = null; // 送りかけの分 { id, entries }。成功するまで同じものを送る
    this.nextAt = 0;     // この時刻までは送らない
    this.failures = 0;   // 続けて失敗した回数
  }

  push(entries) {
    if (entries.length) this.waiting = mergeForQueue(this.waiting.concat(entries));
  }

  // 書き込み先が無い会議では、読み取った発言を捨てる
  clear() {
    this.waiting = [];
    this.pending = null;
  }

  // 未送信の件数
  get size() {
    return (this.pending ? this.pending.entries.length : 0) + this.waiting.length;
  }

  // 今送るもの { id, entries } を返す。送る時刻でない・送るものが無いときは null
  next(now) {
    if (now < this.nextAt) return null;
    if (!this.pending) {
      if (this.waiting.length === 0) return null;
      this.pending = { id: this.newId(), entries: this.waiting.slice(0, this.batchMax) };
      this.waiting = this.waiting.slice(this.batchMax);
    }
    return this.pending;
  }

  // ページを閉じるとき用。未送信の分をすべて、送る単位に分けて返し、空にする
  // （送りかけの分は同じ番号のまま返すので、送信中のものと重なっても二重には書かれない）
  drain() {
    const batches = this.pending ? [this.pending] : [];
    for (let i = 0; i < this.waiting.length; i += this.batchMax) {
      batches.push({ id: this.newId(), entries: this.waiting.slice(i, i + this.batchMax) });
    }
    this.clear();
    return batches;
  }

  // id: 応答が返った送信の番号。送りかけの分と違う（途中で clear された）ときは何もしない
  succeeded(id, now) {
    if (!this.pending || this.pending.id !== id) return;
    this.pending = null;
    this.failures = 0;
    // 1回で送り切れないほどたまっているときだけ、間隔を待たずに続けて送る
    this.nextAt = this.waiting.length > this.batchMax ? 0 : now + this.intervalMs;
  }

  // 次に試すまでの時間（ミリ秒）を返す。送りかけの分と違う番号のときは何もせず 0
  failed(id, now) {
    if (!this.pending || this.pending.id !== id) return 0;
    this.failures++;
    const wait = Math.min(this.retryMs * 2 ** (this.failures - 1), this.retryMaxMs);
    this.nextAt = now + wait;
    return wait;
  }
}

if (typeof module !== 'undefined') module.exports = { SendQueue };
