const { google } = require('googleapis');
const sanitizeHtml = require('sanitize-html');

function getHeader(headers, name) {
  const h = headers.find((header) => header.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : '';
}

function decodeBase64Url(data) {
  return Buffer.from(data, 'base64').toString('utf-8');
}

function base64UrlToBuffer(data) {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function stripHtmlTags(html) {
  return html.replace(/<[^>]+>/g, ' ');
}

// メール本文(text/html両方)と添付ファイルのメタ情報を1回の再帰走査で収集する
function collectParts(payload, ctx) {
  if (!payload) return;

  if (payload.filename && payload.body && (payload.body.attachmentId || payload.body.data)) {
    ctx.attachments.push({
      attachmentId: payload.body.attachmentId || null,
      filename: payload.filename,
      mimeType: payload.mimeType || 'application/octet-stream',
      size: payload.body.size || 0,
    });
  } else if (payload.mimeType === 'text/plain' && payload.body && payload.body.data && !ctx.text) {
    ctx.text = decodeBase64Url(payload.body.data);
  } else if (payload.mimeType === 'text/html' && payload.body && payload.body.data && !ctx.html) {
    ctx.html = decodeBase64Url(payload.body.data);
  }

  if (payload.parts) {
    payload.parts.forEach((part) => collectParts(part, ctx));
  }
}

// 受信したHTMLメールはそのまま表示せず、スクリプト・外部リンク先イベント等を除去してから渡す
function sanitizeEmailHtml(html) {
  return sanitizeHtml(html, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat(['img', 'font', 'center', 'span']),
    allowedAttributes: {
      '*': ['style', 'class', 'align', 'width', 'height'],
      a: ['href', 'name', 'target', 'rel'],
      img: ['src', 'alt', 'width', 'height'],
    },
    allowedSchemes: ['http', 'https', 'mailto', 'cid'],
    transformTags: {
      a: sanitizeHtml.simpleTransform('a', { target: '_blank', rel: 'noopener noreferrer' }),
    },
  });
}

function extractBodyAndAttachments(payload) {
  const ctx = { text: '', html: '', attachments: [] };
  collectParts(payload, ctx);
  if (!ctx.text && ctx.html) {
    ctx.text = stripHtmlTags(ctx.html);
  }
  if (ctx.html) {
    ctx.html = sanitizeEmailHtml(ctx.html);
  }
  return ctx;
}

const FOLDER_QUERIES = {
  inbox: 'in:inbox',
  starred: 'is:starred',
  sent: 'in:sent',
  trash: 'in:trash',
};

// Gmail APIへの同時リクエスト数を制限しつつ並列実行する（一覧件数が増えても一度に叩きすぎない）
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const current = index++;
      results[current] = await fn(items[current], current);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function listMessages(auth, { maxResults = 20, pageToken, q, folder = 'inbox' } = {}) {
  const gmail = google.gmail({ version: 'v1', auth });
  const listParams = { userId: 'me', maxResults, pageToken };

  // "label:<id>"形式のfolderはGmailのカスタムラベルを示す。labelIdsで直接絞り込む
  if (folder.startsWith('label:')) {
    listParams.labelIds = [folder.slice('label:'.length)];
    if (q) listParams.q = q;
  } else {
    const baseQuery = FOLDER_QUERIES[folder] || FOLDER_QUERIES.inbox;
    listParams.q = q ? `${baseQuery} ${q}` : baseQuery;
  }

  const listRes = await gmail.users.messages.list(listParams);

  const messages = listRes.data.messages || [];
  const detailed = await mapWithConcurrency(messages, 10, async (m) => {
      const msgRes = await gmail.users.messages.get({
        userId: 'me',
        id: m.id,
        format: 'metadata',
        metadataHeaders: ['From', 'Subject', 'Date'],
        // 必要なフィールドのみ取得してペイロードサイズとレイテンシを削減する
        fields: 'id,threadId,snippet,labelIds,payload/headers',
      });
      const headers = msgRes.data.payload.headers || [];
      return {
        id: msgRes.data.id,
        threadId: msgRes.data.threadId,
        from: getHeader(headers, 'From'),
        subject: getHeader(headers, 'Subject') || '(件名なし)',
        date: getHeader(headers, 'Date'),
        snippet: msgRes.data.snippet,
        unread: (msgRes.data.labelIds || []).includes('UNREAD'),
        starred: (msgRes.data.labelIds || []).includes('STARRED'),
      };
  });

  return { messages: detailed, nextPageToken: listRes.data.nextPageToken || null };
}

function toMessageDto(raw, { unread = false } = {}) {
  const headers = raw.payload.headers || [];
  const { text, html, attachments } = extractBodyAndAttachments(raw.payload);
  return {
    id: raw.id,
    threadId: raw.threadId,
    from: getHeader(headers, 'From'),
    to: getHeader(headers, 'To'),
    cc: getHeader(headers, 'Cc'),
    subject: getHeader(headers, 'Subject') || '(件名なし)',
    date: getHeader(headers, 'Date'),
    messageId: getHeader(headers, 'Message-ID'),
    body: text,
    html: html || null,
    attachments,
    starred: (raw.labelIds || []).includes('STARRED'),
    labelIds: raw.labelIds || [],
    unread,
  };
}

async function getMessage(auth, id) {
  const gmail = google.gmail({ version: 'v1', auth });
  const res = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
  const wasUnread = (res.data.labelIds || []).includes('UNREAD');

  if (wasUnread) {
    await gmail.users.messages.modify({
      userId: 'me',
      id,
      requestBody: { removeLabelIds: ['UNREAD'] },
    });
  }

  return toMessageDto(res.data, { unread: false });
}

// スレッド内の全メッセージを取得し、未読のものはまとめて既読化する（Gmailの会話ビューと同様の挙動）
async function getThread(auth, threadId) {
  const gmail = google.gmail({ version: 'v1', auth });
  const res = await gmail.users.threads.get({ userId: 'me', id: threadId, format: 'full' });
  const rawMessages = res.data.messages || [];
  const unreadOnes = rawMessages.filter((m) => (m.labelIds || []).includes('UNREAD'));

  await mapWithConcurrency(unreadOnes, 5, (m) =>
    gmail.users.messages.modify({
      userId: 'me',
      id: m.id,
      requestBody: { removeLabelIds: ['UNREAD'] },
    })
  );

  return rawMessages.map((m) => toMessageDto(m, { unread: false }));
}

async function getAttachment(auth, messageId, attachmentId) {
  const gmail = google.gmail({ version: 'v1', auth });
  const res = await gmail.users.messages.attachments.get({ userId: 'me', messageId, id: attachmentId });
  return base64UrlToBuffer(res.data.data);
}

async function setUnread(auth, id, unread) {
  const gmail = google.gmail({ version: 'v1', auth });
  const res = await gmail.users.messages.modify({
    userId: 'me',
    id,
    requestBody: unread
      ? { addLabelIds: ['UNREAD'] }
      : { removeLabelIds: ['UNREAD'] },
  });
  return { unread: (res.data.labelIds || []).includes('UNREAD') };
}

// ユーザーが作成したカスタムラベルのみ返す（システムラベルはフォルダ機能で別途扱う）
async function listLabels(auth) {
  const gmail = google.gmail({ version: 'v1', auth });
  const res = await gmail.users.labels.list({ userId: 'me' });
  return (res.data.labels || [])
    .filter((l) => l.type === 'user')
    .map((l) => ({ id: l.id, name: l.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function addLabel(auth, id, labelId) {
  const gmail = google.gmail({ version: 'v1', auth });
  await gmail.users.messages.modify({ userId: 'me', id, requestBody: { addLabelIds: [labelId] } });
}

async function removeLabel(auth, id, labelId) {
  const gmail = google.gmail({ version: 'v1', auth });
  await gmail.users.messages.modify({ userId: 'me', id, requestBody: { removeLabelIds: [labelId] } });
}

async function setStarred(auth, id, starred) {
  const gmail = google.gmail({ version: 'v1', auth });
  const res = await gmail.users.messages.modify({
    userId: 'me',
    id,
    requestBody: starred
      ? { addLabelIds: ['STARRED'] }
      : { removeLabelIds: ['STARRED'] },
  });
  return { starred: (res.data.labelIds || []).includes('STARRED') };
}

async function archiveMessage(auth, id) {
  const gmail = google.gmail({ version: 'v1', auth });
  await gmail.users.messages.modify({ userId: 'me', id, requestBody: { removeLabelIds: ['INBOX'] } });
}

async function trashMessage(auth, id) {
  const gmail = google.gmail({ version: 'v1', auth });
  await gmail.users.messages.trash({ userId: 'me', id });
}

async function untrashMessage(auth, id) {
  const gmail = google.gmail({ version: 'v1', auth });
  await gmail.users.messages.untrash({ userId: 'me', id });
}

async function deleteMessagePermanently(auth, id) {
  const gmail = google.gmail({ version: 'v1', auth });
  await gmail.users.messages.delete({ userId: 'me', id });
}

// Header injection (CRLF) ガード: ヘッダー値に改行を含めると追加ヘッダーを注入できてしまうため除去する
function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function encodeMimeHeader(value) {
  const safe = sanitizeHeaderValue(value);
  if (!safe || /^[\x00-\x7F]*$/.test(safe)) return safe;
  return `=?UTF-8?B?${Buffer.from(safe, 'utf-8').toString('base64')}?=`;
}

// "表示名 <email>" を含むカンマ区切りのアドレスリストのうち、表示名部分だけをMIMEエンコードする
function encodeAddressList(value) {
  const safe = sanitizeHeaderValue(value);
  if (!safe) return safe;
  return safe
    .split(',')
    .map((addr) => addr.trim())
    .filter(Boolean)
    .map((addr) => {
      const match = addr.match(/^"?([^"<]*)"?\s*(<[^>]+>)$/);
      if (!match) return addr;
      const namePart = match[1].trim();
      const emailPart = match[2];
      return namePart ? `${encodeMimeHeader(namePart)} ${emailPart}` : emailPart;
    })
    .join(', ');
}

function sanitizeFilename(filename) {
  return String(filename || 'attachment').replace(/[\r\n"]+/g, '_');
}

function chunkBase64(base64) {
  return base64.match(/.{1,76}/g)?.join('\r\n') || base64;
}

function buildRawMessage({ to, cc, bcc, subject, body, inReplyTo, references, attachments = [] }) {
  const headers = [
    `To: ${encodeAddressList(to)}`,
    `Subject: ${encodeMimeHeader(subject)}`,
    'MIME-Version: 1.0',
  ];
  if (cc) headers.push(`Cc: ${encodeAddressList(cc)}`);
  if (bcc) headers.push(`Bcc: ${encodeAddressList(bcc)}`);
  if (inReplyTo) headers.push(`In-Reply-To: ${sanitizeHeaderValue(inReplyTo)}`);
  if (references) headers.push(`References: ${sanitizeHeaderValue(references)}`);

  if (!attachments || attachments.length === 0) {
    headers.push('Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit');
    const raw = `${headers.join('\r\n')}\r\n\r\n${body}`;
    return Buffer.from(raw, 'utf-8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  const boundary = `mailai_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);

  const bodyPart = [
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    body,
  ].join('\r\n');

  const attachmentParts = attachments.map((att) => {
    const filename = sanitizeFilename(att.filename);
    const mimeType = att.mimeType || 'application/octet-stream';
    return [
      `--${boundary}`,
      `Content-Type: ${mimeType}; name="${filename}"`,
      `Content-Disposition: attachment; filename="${filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      chunkBase64(att.content),
    ].join('\r\n');
  });

  const raw = `${headers.join('\r\n')}\r\n\r\n${[bodyPart, ...attachmentParts].join('\r\n\r\n')}\r\n\r\n--${boundary}--`;
  return Buffer.from(raw, 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function sendMessage(auth, { to, cc, bcc, subject, body, threadId, inReplyTo, references, attachments }) {
  const gmail = google.gmail({ version: 'v1', auth });
  const raw = buildRawMessage({ to, cc, bcc, subject, body, inReplyTo, references, attachments });

  const res = await gmail.users.messages.send({
    userId: 'me',
    requestBody: {
      raw,
      threadId: threadId || undefined,
    },
  });

  return res.data;
}

async function listDrafts(auth) {
  const gmail = google.gmail({ version: 'v1', auth });
  const listRes = await gmail.users.drafts.list({ userId: 'me', maxResults: 50 });
  const drafts = listRes.data.drafts || [];

  const detailed = await mapWithConcurrency(drafts, 10, async (d) => {
    const draftRes = await gmail.users.drafts.get({ userId: 'me', id: d.id, format: 'metadata' });
    const headers = draftRes.data.message.payload.headers || [];
    return {
      id: draftRes.data.id,
      messageId: draftRes.data.message.id,
      to: getHeader(headers, 'To'),
      cc: getHeader(headers, 'Cc'),
      subject: getHeader(headers, 'Subject') || '(件名なし)',
      date: getHeader(headers, 'Date'),
      snippet: draftRes.data.message.snippet,
    };
  });

  return { drafts: detailed };
}

async function getDraft(auth, id) {
  const gmail = google.gmail({ version: 'v1', auth });
  const res = await gmail.users.drafts.get({ userId: 'me', id, format: 'full' });
  const headers = res.data.message.payload.headers || [];

  return {
    id: res.data.id,
    messageId: res.data.message.id,
    to: getHeader(headers, 'To'),
    cc: getHeader(headers, 'Cc'),
    bcc: getHeader(headers, 'Bcc'),
    subject: getHeader(headers, 'Subject') || '',
    body: extractBodyAndAttachments(res.data.message.payload).text,
  };
}

async function saveDraft(auth, { draftId, to, cc, bcc, subject, body, attachments }) {
  const gmail = google.gmail({ version: 'v1', auth });
  const raw = buildRawMessage({ to, cc, bcc, subject, body, attachments });

  if (draftId) {
    const res = await gmail.users.drafts.update({
      userId: 'me',
      id: draftId,
      requestBody: { message: { raw } },
    });
    return { id: res.data.id };
  }

  const res = await gmail.users.drafts.create({
    userId: 'me',
    requestBody: { message: { raw } },
  });
  return { id: res.data.id };
}

async function deleteDraft(auth, id) {
  const gmail = google.gmail({ version: 'v1', auth });
  await gmail.users.drafts.delete({ userId: 'me', id });
}

async function sendDraft(auth, id) {
  const gmail = google.gmail({ version: 'v1', auth });
  const res = await gmail.users.drafts.send({ userId: 'me', requestBody: { id } });
  return res.data;
}

module.exports = {
  listMessages,
  getMessage,
  getThread,
  sendMessage,
  setStarred,
  setUnread,
  archiveMessage,
  trashMessage,
  untrashMessage,
  deleteMessagePermanently,
  listLabels,
  addLabel,
  removeLabel,
  getAttachment,
  sanitizeFilename,
  listDrafts,
  getDraft,
  saveDraft,
  deleteDraft,
  sendDraft,
  // 以下はテスト用に公開している内部ヘルパー（外部モジュールからの直接利用は想定していない）
  sanitizeHeaderValue,
  encodeMimeHeader,
  encodeAddressList,
  chunkBase64,
  buildRawMessage,
  extractBodyAndAttachments,
  mapWithConcurrency,
};
