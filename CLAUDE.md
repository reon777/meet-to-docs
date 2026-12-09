# meet-to-docs

Google Meetの字幕を議事録Googleドキュメントにリアルタイムで書き込むChrome拡張（extension/）と、書き込み係のApps Script（apps-script/Code.gs）。使い方は README.md と docs/。

## 変更したときの案内
- `apps-script/Code.gs` を変えたら、反映手順に **Apps Scriptの編集画面URL** を毎回書く。URL は `CLAUDE.local.md`（Git に入れない）にある。
  手順: Code.gs を貼り直して保存 → 「デプロイ → デプロイを管理 → 鉛筆アイコン → バージョン: 新しいバージョン」（URLは変わらない）。
  拡張に入れる「ウェブアプリのURL（.../exec）」とは別物。
- `extension/` を変えたら `manifest.json` の version を上げ、`chrome://extensions` での再読み込みとMeetタブの再読み込みを案内する（manifest は再読み込みしないと反映されない）。

## テスト
`node test/run.js`
