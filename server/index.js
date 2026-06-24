require('dotenv').config();
const path = require('path');
const express = require('express');
const session = require('express-session');

const { registerAuthRoutes, requireAuth, getAuthorizedClient, handleApiError } = require('./auth');
const {
  listMessages,
  getMessage,
  sendMessage,
  setStarred,
  setUnread,
  getAttachment,
  sanitizeFilename,
  listDrafts,
  getDraft,
  saveDraft,
  deleteDraft,
  sendDraft,
} = require('./gmail');
const { summarizeEmail, generateReply, composeEmail } = require('./ai');

const REQUIRED_ENV_VARS = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI', 'GEMINI_API_KEY'];
const missingEnvVars = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);
if (missingEnvVars.length > 0) {
  console.error(`起動エラー: 必須の環境変数が設定されていません: ${missingEnvVars.join(', ')}`);
  console.error('.env.example を参考に .env を作成してください。');
  process.exit(1);
}
if (!process.env.SESSION_SECRET) {
  console.warn('警告: SESSION_SECRET が未設定です。開発用の一時的な値を使用します。本番環境では必ず設定してください。');
}

const app = express();
const PORT = process.env.PORT || 3000;

// 添付ファイルをbase64でJSONに含めて送るため、デフォルトの100kb制限を緩和する
// (クライアント側の添付合計上限はbase64化による約1.37倍の膨張を見込んでこれより小さく設定している)
app.use(express.json({ limit: '30mb' }));
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: '添付ファイルが大きすぎます' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'リクエストの形式が不正です' });
  }
  next(err);
});
app.use(
  session({
    secret: process.env.SESSION_SECRET || 'dev-only-insecure-secret',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 30 * 24 * 60 * 60 * 1000,
    },
  })
);

registerAuthRoutes(app);

app.get('/api/messages', requireAuth, async (req, res) => {
  try {
    const auth = getAuthorizedClient(req);
    const { pageToken, q, folder } = req.query;
    const result = await listMessages(auth, { pageToken, q, folder });
    res.json(result);
  } catch (err) {
    handleApiError(req, res, err, 'メール一覧の取得に失敗しました');
  }
});

app.get('/api/drafts', requireAuth, async (req, res) => {
  try {
    const auth = getAuthorizedClient(req);
    const result = await listDrafts(auth);
    res.json(result);
  } catch (err) {
    handleApiError(req, res, err, '下書きの取得に失敗しました');
  }
});

app.get('/api/drafts/:id', requireAuth, async (req, res) => {
  try {
    const auth = getAuthorizedClient(req);
    const draft = await getDraft(auth, req.params.id);
    res.json(draft);
  } catch (err) {
    handleApiError(req, res, err, '下書きの取得に失敗しました');
  }
});

app.post('/api/drafts', requireAuth, async (req, res) => {
  try {
    const { draftId, to, cc, bcc, subject, body, attachments } = req.body;
    const result = await saveDraft(getAuthorizedClient(req), { draftId, to, cc, bcc, subject, body, attachments });
    res.json(result);
  } catch (err) {
    handleApiError(req, res, err, '下書きの保存に失敗しました');
  }
});

app.delete('/api/drafts/:id', requireAuth, async (req, res) => {
  try {
    await deleteDraft(getAuthorizedClient(req), req.params.id);
    res.json({ ok: true });
  } catch (err) {
    handleApiError(req, res, err, '下書きの削除に失敗しました');
  }
});

app.post('/api/drafts/:id/send', requireAuth, async (req, res) => {
  try {
    const result = await sendDraft(getAuthorizedClient(req), req.params.id);
    res.json(result);
  } catch (err) {
    handleApiError(req, res, err, '送信に失敗しました');
  }
});

app.post('/api/compose/draft', requireAuth, async (req, res) => {
  try {
    const { points } = req.body;
    if (!points) {
      return res.status(400).json({ error: '要点を入力してください' });
    }
    const draft = await composeEmail({ points });
    res.json({ draft });
  } catch (err) {
    handleApiError(req, res, err, '本文の生成に失敗しました');
  }
});

app.post('/api/send', requireAuth, async (req, res) => {
  try {
    const { to, cc, bcc, subject, body, attachments } = req.body;
    if (!to || !subject || !body) {
      return res.status(400).json({ error: '宛先・件名・本文は必須です' });
    }
    const result = await sendMessage(getAuthorizedClient(req), { to, cc, bcc, subject, body, attachments });
    res.json(result);
  } catch (err) {
    handleApiError(req, res, err, '送信に失敗しました');
  }
});

app.get('/api/messages/:id', requireAuth, async (req, res) => {
  try {
    const auth = getAuthorizedClient(req);
    const message = await getMessage(auth, req.params.id);
    res.json(message);
  } catch (err) {
    handleApiError(req, res, err, 'メールの取得に失敗しました');
  }
});

app.post('/api/messages/:id/star', requireAuth, async (req, res) => {
  try {
    const { starred } = req.body;
    const auth = getAuthorizedClient(req);
    const result = await setStarred(auth, req.params.id, !!starred);
    res.json(result);
  } catch (err) {
    handleApiError(req, res, err, 'ピン留めの更新に失敗しました');
  }
});

app.post('/api/messages/:id/unread', requireAuth, async (req, res) => {
  try {
    const { unread } = req.body;
    const auth = getAuthorizedClient(req);
    const result = await setUnread(auth, req.params.id, !!unread);
    res.json(result);
  } catch (err) {
    handleApiError(req, res, err, '既読/未読の更新に失敗しました');
  }
});

app.post('/api/messages/:id/summarize', requireAuth, async (req, res) => {
  try {
    const auth = getAuthorizedClient(req);
    const message = await getMessage(auth, req.params.id);
    const summary = await summarizeEmail(message);
    res.json(summary);
  } catch (err) {
    handleApiError(req, res, err, '要約の生成に失敗しました');
  }
});

app.post('/api/messages/:id/draft-reply', requireAuth, async (req, res) => {
  try {
    const { points } = req.body;
    if (!points) {
      return res.status(400).json({ error: '要点を入力してください' });
    }
    const auth = getAuthorizedClient(req);
    const message = await getMessage(auth, req.params.id);
    const draft = await generateReply({ points, originalEmail: message });
    res.json({ draft, subject: message.subject.startsWith('Re:') ? message.subject : `Re: ${message.subject}` });
  } catch (err) {
    handleApiError(req, res, err, '返信案の生成に失敗しました');
  }
});

app.post('/api/messages/:id/send', requireAuth, async (req, res) => {
  try {
    const { to, cc, bcc, subject, body, attachments } = req.body;
    if (!to || !subject || !body) {
      return res.status(400).json({ error: '宛先・件名・本文は必須です' });
    }
    const auth = getAuthorizedClient(req);
    const original = await getMessage(auth, req.params.id);
    const result = await sendMessage(auth, {
      to,
      cc,
      bcc,
      subject,
      body,
      attachments,
      threadId: original.threadId,
      inReplyTo: original.messageId,
      references: original.messageId,
    });
    res.json(result);
  } catch (err) {
    handleApiError(req, res, err, '送信に失敗しました');
  }
});

app.get('/api/messages/:id/attachments/:attachmentId', requireAuth, async (req, res) => {
  try {
    const auth = getAuthorizedClient(req);
    const buffer = await getAttachment(auth, req.params.id, req.params.attachmentId);
    const filename = sanitizeFilename(req.query.filename);
    const mimeType = /^[\w.+-]+\/[\w.+-]+$/.test(req.query.mimeType || '')
      ? req.query.mimeType
      : 'application/octet-stream';
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    res.send(buffer);
  } catch (err) {
    handleApiError(req, res, err, '添付ファイルの取得に失敗しました');
  }
});

app.use(express.static(path.join(__dirname, '..', 'public')));

app.listen(PORT, () => {
  console.log(`MailAI server running at http://localhost:${PORT}`);
});
