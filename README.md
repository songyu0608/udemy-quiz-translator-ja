# Udemy Quiz Translator (JA)

> Read English Udemy quizzes in Japanese without replacing the original text.

Udemy の英語クイズ・模擬試験の問題と選択肢に、日本語訳を添える Chrome 拡張機能です。原文を残し、画面幅に応じて横または直下に訳を表示します。採点後の結果・解説も認識できる場合は対象にします。

## 実装のポイント

技術用語を辞書で保護して訳文に復元し、復元できない場合は通常の翻訳に切り替えます。問題移動後に古い翻訳結果が届いても、新しい問題を上書きしないようにしています。外部の翻訳 API キーは不要です。

## インストール

デスクトップ版 Chrome 138 以降のうち、[Translator API](https://developer.chrome.com/docs/ai/translator-api) が使える環境が必要です。初回は翻訳モデルの取得にインターネット接続が必要な場合があります。

1. **Code → Download ZIP** で取得・展開します。
2. `chrome://extensions` でデベロッパー モードを有効にします。
3. パッケージ化されていない拡張機能の読み込みから、`manifest.json` のあるフォルダーを選び、Udemy タブを再読み込みします。

英語のクイズを開くと翻訳が始まります。初回はページをクリックし、モデルの準備を待ってください。

## テストと制限

- 自動テストには Node.js 24 以降とデスクトップ版 Chrome を使用します。`npm ci --ignore-scripts` の後に `npm test` を実行してください。ブラウザーのテストは合成 DOM と模擬翻訳器を使い、オフラインで実行します。
- 辞書だけを確認する場合は `node --test tests/dictionary.test.js` を実行してください。Chromium の指定方法は [テスト手順](docs/testing/10-strategy.md)、表示の確認項目は [テストシナリオ](docs/testing/scenarios/quiz/10-inline-translation.md) にあります。
- 日本語は翻訳の出力言語です。問題番号は英語 `Question 1:` と韓国語 `질문 1:` の形式に対応し、日本語 UI の番号形式や iframe 内の問題は未対応です。
- 動画字幕は対象外です。同じページで他のクイズ翻訳拡張を併用しないでください。

## 関連ツール

- [Dual Subtitles](https://github.com/songyu0608/udemy-dual-subtitles)：英語字幕と韓国語訳を同時に表示
- [Live Japanese Captions](https://github.com/songyu0608/udemy-live-jp-captions)：英語字幕を日本語に切り替え
