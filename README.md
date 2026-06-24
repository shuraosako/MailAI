# MailAI

GmailのAIメールアシスタント。受信メール一覧表示・要約、要点入力からの返信文生成、Gmail送信までを行うWebアプリ。

## セットアップ

1. 依存パッケージをインストール
   ```
   npm install
   ```

2. `.env` を確認・編集（既にOAuthクライアント情報は設定済み）
   - `GEMINI_API_KEY` に [Google AI Studio](https://aistudio.google.com/apikey) で発行した無料のGemini APIキーを設定してください（未設定だと要約・返信生成が動きません）

3. 起動
   ```
   npm start
   ```

4. ブラウザで `http://localhost:3000` を開き、「Gmailでログイン」から認証してください。

## 機能

- Gmail OAuth2ログイン
- 受信トレイ一覧表示
- メール選択 → AI要約（結論・要対応・期日）
- 要点入力 → AIが返信文を生成（署名は固定で自動付加）
- 生成した返信を編集し、そのままGmailで送信（スレッドに返信）

## 注意

- `.env` と `Auth/` 内のクライアントシークレットJSONはGitにコミットされません（`.gitignore` で除外済み）。
