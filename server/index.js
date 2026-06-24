require('dotenv').config();
const path = require('path');
const express = require('express');

const { registerAuthRoutes, requireAuth, getAuthorizedClient } = require('./auth');
const {
  listMessages,
  getMessage,
  sendMessage,
  setStarred,
  listDrafts,
  getDraft,
  saveDraft,
  deleteDraft,
  sendDraft,
} = require('./gmail');
const { summarizeEmail, generateReply, composeEmail } = require('./ai');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

registerAuthRoutes(app);

app.get('/api/messages', requireAuth, async (req, res) => {
  try {
    const auth = getAuthorizedClient();
    const { pageToken, q, folder } = req.query;
    const result = await listMessages(auth, { pageToken, q, folder });
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'メール一覧の取得に失敗しました' });
  }
});

app.get('/api/drafts', requireAuth, async (req, res) => {
  try {
    const auth = getAuthorizedClient();
    const result = await listDrafts(auth);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '下書きの取得に失敗しました' });
  }
});

app.get('/api/drafts/:id', requireAuth, async (req, res) => {
  try {
    const auth = getAuthorizedClient();
    const draft = await getDraft(auth, req.params.id);
    res.json(draft);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '下書きの取得に失敗しました' });
  }
});

app.post('/api/drafts', requireAuth, async (req, res) => {
  try {
    const { draftId, to, subject, body } = req.body;
    const result = await saveDraft(getAuthorizedClient(), { draftId, to, subject, body });
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '下書きの保存に失敗しました' });
  }
});

app.delete('/api/drafts/:id', requireAuth, async (req, res) => {
  try {
    await deleteDraft(getAuthorizedClient(), req.params.id);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '下書きの削除に失敗しました' });
  }
});

app.post('/api/drafts/:id/send', requireAuth, async (req, res) => {
  try {
    const result = await sendDraft(getAuthorizedClient(), req.params.id);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '送信に失敗しました' });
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
    console.error(err);
    res.status(500).json({ error: '本文の生成に失敗しました' });
  }
});

app.post('/api/send', requireAuth, async (req, res) => {
  try {
    const { to, subject, body } = req.body;
    if (!to || !subject || !body) {
      return res.status(400).json({ error: '宛先・件名・本文は必須です' });
    }
    const result = await sendMessage(getAuthorizedClient(), { to, subject, body });
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '送信に失敗しました' });
  }
});

app.get('/api/messages/:id', requireAuth, async (req, res) => {
  try {
    const auth = getAuthorizedClient();
    const message = await getMessage(auth, req.params.id);
    res.json(message);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'メールの取得に失敗しました' });
  }
});

app.post('/api/messages/:id/star', requireAuth, async (req, res) => {
  try {
    const { starred } = req.body;
    const auth = getAuthorizedClient();
    const result = await setStarred(auth, req.params.id, !!starred);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'ピン留めの更新に失敗しました' });
  }
});

app.post('/api/messages/:id/summarize', requireAuth, async (req, res) => {
  try {
    const auth = getAuthorizedClient();
    const message = await getMessage(auth, req.params.id);
    const summary = await summarizeEmail(message);
    res.json(summary);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '要約の生成に失敗しました' });
  }
});

app.post('/api/messages/:id/draft-reply', requireAuth, async (req, res) => {
  try {
    const { points } = req.body;
    if (!points) {
      return res.status(400).json({ error: '要点を入力してください' });
    }
    const auth = getAuthorizedClient();
    const message = await getMessage(auth, req.params.id);
    const draft = await generateReply({ points, originalEmail: message });
    res.json({ draft, subject: message.subject.startsWith('Re:') ? message.subject : `Re: ${message.subject}` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '返信案の生成に失敗しました' });
  }
});

app.post('/api/messages/:id/send', requireAuth, async (req, res) => {
  try {
    const { to, subject, body } = req.body;
    if (!to || !subject || !body) {
      return res.status(400).json({ error: '宛先・件名・本文は必須です' });
    }
    const auth = getAuthorizedClient();
    const original = await getMessage(auth, req.params.id);
    const result = await sendMessage(auth, {
      to,
      subject,
      body,
      threadId: original.threadId,
      inReplyTo: original.messageId,
      references: original.messageId,
    });
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '送信に失敗しました' });
  }
});

app.use(express.static(path.join(__dirname, '..', 'public')));

app.listen(PORT, () => {
  console.log(`MailAI server running at http://localhost:${PORT}`);
});
