# このリポジトリで作業する AI への決まり

## PenArchive の暗号化に関わる変更は、必ず明示する

`tools/penarchive*.js`・`tools/penarchive.html` などで、次のどれかに当たる変更を入れるときは、
PR の本文の最初と、持ち主への報告の最初に、はっきり書くこと。黙って入れることは、どんな理由でもしない。

- 復号する処理を足す変更（新しい経路で `readText`・`readBytes`・`open` などを呼ぶものを含む）
- 復号した中身をページの外（GitHub・Gemini などの外部の API・ダウンロード以外の送信）へ出す変更
- 暗号化の対象を減らす変更（`penarchive-vault.js` の `plainPath`・`keepPlain`・`guardWrite` で平文を通す範囲を広げるものなど）

書くときは、どのファイルの、どのデータが、どこへ出るか（または平文になるか）を具体的に書く。

これまでに入れた、これに当たる変更（参考）:
- PR 64・65・66: 宣言の筆跡（復号したもの）を画像にして Gemini API に送る
- PR 67: 宣言の筆跡（復号したもの）を `commands/<取り込み>.json` に平文で書き出す
- PR 68: `corrections.json` を平文で置く

設計と、今平文で置いているものの一覧は `scripts/penarchive-vault/DESIGN.md` の「漏れる情報」にある。上の変更をしたら、その表も直す。
