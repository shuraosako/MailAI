const { google } = require('googleapis');

function getHeader(headers, name) {
  const h = headers.find((header) => header.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : '';
}

function decodeBase64Url(data) {
  return Buffer.from(data, 'base64').toString('utf-8');
}

function extractBody(payload) {
  if (!payload) return '';

  if (payload.body && payload.body.data && payload.mimeType === 'text/plain') {
    return decodeBase64Url(payload.body.data);
  }

  if (payload.parts) {
    const plainPart = payload.parts.find((p) => p.mimeType === 'text/plain' && p.body && p.body.data);
    if (plainPart) return decodeBase64Url(plainPart.body.data);

    const htmlPart = payload.parts.find((p) => p.mimeType === 'text/html' && p.body && p.body.data);
    if (htmlPart) return decodeBase64Url(htmlPart.body.data).replace(/<[^>]+>/g, ' ');

    for (const part of payload.parts) {
      const nested = extractBody(part);
      if (nested) return nested;
    }
  }

  if (payload.body && payload.body.data) {
    return decodeBase64Url(payload.body.data);
  }

  return '';
}

const FOLDER_QUERIES = {
  inbox: 'in:inbox',
  starred: 'is:starred',
  sent: 'in:sent',
  trash: 'in:trash',
};

async function listMessages(auth, { maxResults = 20, pageToken, q, folder = 'inbox' } = {}) {
  const gmail = google.gmail({ version: 'v1', auth });
  const baseQuery = FOLDER_QUERIES[folder] || FOLDER_QUERIES.inbox;
  const listRes = await gmail.users.messages.list({
    userId: 'me',
    maxResults,
    pageToken,
    q: q ? `${baseQuery} ${q}` : baseQuery,
  });

  const messages = listRes.data.messages || [];
  const detailed = await Promise.all(
    messages.map(async (m) => {
      const msgRes = await gmail.users.messages.get({
        userId: 'me',
        id: m.id,
        format: 'metadata',
        metadataHeaders: ['From', 'Subject', 'Date'],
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
    })
  );

  return { messages: detailed, nextPageToken: listRes.data.nextPageToken || null };
}

async function getMessage(auth, id) {
  const gmail = google.gmail({ version: 'v1', auth });
  const res = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
  const headers = res.data.payload.headers || [];

  return {
    id: res.data.id,
    threadId: res.data.threadId,
    from: getHeader(headers, 'From'),
    to: getHeader(headers, 'To'),
    subject: getHeader(headers, 'Subject') || '(件名なし)',
    date: getHeader(headers, 'Date'),
    messageId: getHeader(headers, 'Message-ID'),
    body: extractBody(res.data.payload),
    starred: (res.data.labelIds || []).includes('STARRED'),
  };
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

function buildRawMessage({ to, subject, body, inReplyTo, references }) {
  const headers = [
    `To: ${to}`,
    `Subject: ${subject}`,
    'Content-Type: text/plain; charset=utf-8',
    'MIME-Version: 1.0',
  ];
  if (inReplyTo) headers.push(`In-Reply-To: ${inReplyTo}`);
  if (references) headers.push(`References: ${references}`);

  const raw = `${headers.join('\r\n')}\r\n\r\n${body}`;
  return Buffer.from(raw)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function sendMessage(auth, { to, subject, body, threadId, inReplyTo, references }) {
  const gmail = google.gmail({ version: 'v1', auth });
  const raw = buildRawMessage({ to, subject, body, inReplyTo, references });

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

  const detailed = await Promise.all(
    drafts.map(async (d) => {
      const draftRes = await gmail.users.drafts.get({ userId: 'me', id: d.id, format: 'metadata' });
      const headers = draftRes.data.message.payload.headers || [];
      return {
        id: draftRes.data.id,
        messageId: draftRes.data.message.id,
        to: getHeader(headers, 'To'),
        subject: getHeader(headers, 'Subject') || '(件名なし)',
        date: getHeader(headers, 'Date'),
        snippet: draftRes.data.message.snippet,
      };
    })
  );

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
    subject: getHeader(headers, 'Subject') || '',
    body: extractBody(res.data.message.payload),
  };
}

async function saveDraft(auth, { draftId, to, subject, body }) {
  const gmail = google.gmail({ version: 'v1', auth });
  const raw = buildRawMessage({ to, subject, body });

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
  sendMessage,
  setStarred,
  listDrafts,
  getDraft,
  saveDraft,
  deleteDraft,
  sendDraft,
};
