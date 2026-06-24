const state = {
  selectedId: null,
  selectedMessage: null,
  lastQuery: '',
  currentFolder: 'inbox',
  composeDraftId: null,
  activeEmail: null,
  replyAttachments: [],
  composeAttachments: [],
};

// base64化で生バイトの約1.37倍に増えるため、サーバーのJSONボディ上限(30MB)を超えないよう生バイトの上限は控えめに取る
const MAX_ATTACHMENTS_BYTES = 18 * 1024 * 1024;

const el = (id) => document.getElementById(id);

const AVATAR_COLORS = ['#4f6df5', '#e5604d', '#1f9d55', '#d68a1e', '#9456d1', '#1f9d9d', '#d14f8c'];
const SUMMARY_CACHE_PREFIX = 'mailai_summaries_v2:';
const BACKGROUND_SUMMARIZE_LIMIT = 5; // dev: cap auto-summarize to avoid burning through the free Gemini quota

// アカウントごとに要約キャッシュを分離する（異なるGmailアカウントを切り替えても結果が混ざらないように）
function summaryCacheKey() {
  return `${SUMMARY_CACHE_PREFIX}${state.activeEmail || 'default'}`;
}

function loadSummaryCache() {
  try {
    return JSON.parse(localStorage.getItem(summaryCacheKey())) || {};
  } catch {
    return {};
  }
}

function saveSummaryToCache(id, summary) {
  const cache = loadSummaryCache();
  cache[id] = summary;
  localStorage.setItem(summaryCacheKey(), JSON.stringify(cache));
}

function showToast(text) {
  const toast = el('toast');
  toast.textContent = text;
  toast.classList.remove('hidden');
  setTimeout(() => toast.classList.add('hidden'), 3000);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && data.code === 'REAUTH_REQUIRED') {
      showToast('再ログインが必要です');
      checkAuth();
    }
    throw new Error(data.error || 'リクエストに失敗しました');
  }
  return data;
}

function renderAccountSwitcher(accounts, activeEmail) {
  const select = el('account-select');
  select.innerHTML = (accounts || [])
    .map((a) => `<option value="${escapeHtml(a)}" ${a === activeEmail ? 'selected' : ''}>${escapeHtml(a)}</option>`)
    .join('');
}

async function checkAuth() {
  const { authenticated, email, accounts } = await api('/auth/status');
  el('login-screen').classList.toggle('hidden', authenticated);
  el('app').classList.toggle('hidden', !authenticated);
  if (authenticated) {
    state.activeEmail = email;
    renderAccountSwitcher(accounts, email);
    loadMessages();
  }
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function parseFromName(from) {
  const match = String(from || '').match(/^"?([^"<]*)"?\s*<?/);
  const name = match && match[1].trim() ? match[1].trim() : extractEmailAddress(from);
  return name;
}

function avatarColorFor(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

function renderAvatar(name) {
  const initial = (name || '?').trim().charAt(0).toUpperCase() || '?';
  return { initial, color: avatarColorFor(name) };
}

function formatTime(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString('ja-JP', { month: 'short', day: 'numeric' });
}

function renderSkeleton() {
  const list = el('message-list');
  list.innerHTML = '';
  for (let i = 0; i < 6; i++) {
    const li = document.createElement('li');
    li.className = 'skeleton-item';
    li.innerHTML = `
      <div class="skeleton-circle"></div>
      <div class="skeleton-lines">
        <div class="skeleton-line w-40"></div>
        <div class="skeleton-line w-90"></div>
        <div class="skeleton-line w-60"></div>
      </div>
    `;
    list.appendChild(li);
  }
}

function isImportant(summary) {
  return !!(summary && summary.action && summary.action !== '特になし');
}

function buildMessageRow(m, summaryCache) {
  const name = parseFromName(m.from);
  const { initial, color } = renderAvatar(name);
  const cached = summaryCache[m.id];
  const snippetHtml = cached
    ? `<div class="snippet ai-summary" title="${escapeHtml(cached.conclusion)}">${escapeHtml(cached.gist || cached.conclusion)}</div>`
    : `<div class="snippet">${escapeHtml(m.snippet)}</div>`;
  const badgeHtml = isImportant(cached) ? '<span class="badge-important">要対応</span>' : '';

  const li = document.createElement('li');
  li.className = m.unread ? 'unread' : '';
  li.dataset.id = m.id;
  li.innerHTML = `
    <div class="avatar" style="background:${color}">${escapeHtml(initial)}</div>
    <div class="msg-body">
      <div class="msg-top-row">
        <span class="from">${escapeHtml(name)}</span>
        ${badgeHtml}
        <span class="time">${escapeHtml(formatTime(m.date))}</span>
      </div>
      <div class="subject">${escapeHtml(m.subject)}</div>
      ${snippetHtml}
    </div>
    <button class="star-toggle ${m.starred ? 'active' : ''}" title="ピン留め">${m.starred ? '★' : '☆'}</button>
    ${m.unread ? '<div class="unread-dot"></div>' : ''}
  `;
  li.addEventListener('click', () => selectMessage(m.id, li));
  li.querySelector('.star-toggle').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleStar(m.id, !m.starred);
  });
  return li;
}

function updateRowWithSummary(id, summary) {
  const li = document.querySelector(`#message-list li[data-id="${id}"]`);
  if (!li) return;
  const snippetEl = li.querySelector('.snippet');
  if (snippetEl) {
    snippetEl.textContent = summary.gist || summary.conclusion;
    snippetEl.classList.add('ai-summary');
    snippetEl.title = summary.conclusion;
  }
  if (isImportant(summary) && !li.querySelector('.badge-important')) {
    const topRow = li.querySelector('.msg-top-row');
    const badge = document.createElement('span');
    badge.className = 'badge-important';
    badge.textContent = '要対応';
    const fromEl = topRow.querySelector('.from');
    fromEl.insertAdjacentElement('afterend', badge);
  }
}

async function backgroundSummarize(messages) {
  const cache = loadSummaryCache();
  const targets = messages.filter((m) => !cache[m.id]);
  let index = 0;
  const concurrency = 2;

  async function worker() {
    while (index < targets.length) {
      const m = targets[index++];
      try {
        const summary = await api(`/api/messages/${m.id}/summarize`, { method: 'POST' });
        saveSummaryToCache(m.id, summary);
        updateRowWithSummary(m.id, summary);
      } catch {
        // skip messages that fail to summarize in the background pass
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, worker));
}

async function loadMessages(query) {
  renderSkeleton();
  const list = el('message-list');
  state.lastQuery = query || '';
  try {
    const params = new URLSearchParams({ folder: state.currentFolder });
    if (query) params.set('q', query);
    const { messages } = await api(`/api/messages?${params.toString()}`);
    list.innerHTML = '';
    if (messages.length === 0) {
      list.innerHTML = '<li class="empty-list">メールが見つかりません</li>';
      return;
    }
    const summaryCache = loadSummaryCache();

    if (state.currentFolder === 'inbox') {
      const pinned = messages.filter((m) => m.starred);
      const rest = messages.filter((m) => !m.starred);
      if (pinned.length > 0) {
        const label = document.createElement('li');
        label.className = 'list-section-label';
        label.textContent = '📌 ピン留め';
        list.appendChild(label);
        pinned.forEach((m) => list.appendChild(buildMessageRow(m, summaryCache)));
      }
      rest.forEach((m) => list.appendChild(buildMessageRow(m, summaryCache)));
    } else {
      messages.forEach((m) => list.appendChild(buildMessageRow(m, summaryCache)));
    }

    if (state.currentFolder === 'inbox' || state.currentFolder === 'starred') {
      backgroundSummarize(messages.slice(0, BACKGROUND_SUMMARIZE_LIMIT));
    }
  } catch (err) {
    list.innerHTML = `<li class="empty-list">${escapeHtml(err.message)}</li>`;
  }
}

function buildDraftRow(d) {
  const li = document.createElement('li');
  li.dataset.id = d.id;
  li.innerHTML = `
    <div class="avatar" style="background:#9aa0ad">✎</div>
    <div class="msg-body">
      <div class="msg-top-row">
        <span class="from">${escapeHtml(d.to || '(宛先未設定)')}</span>
        <span class="time">${escapeHtml(formatTime(d.date))}</span>
      </div>
      <div class="subject">${escapeHtml(d.subject)}</div>
      <div class="snippet">${escapeHtml(d.snippet)}</div>
    </div>
  `;
  li.addEventListener('click', () => openComposeFromDraft(d.id));
  return li;
}

async function loadDrafts() {
  renderSkeleton();
  const list = el('message-list');
  try {
    const { drafts } = await api('/api/drafts');
    list.innerHTML = '';
    if (drafts.length === 0) {
      list.innerHTML = '<li class="empty-list">下書きはありません</li>';
      return;
    }
    drafts.forEach((d) => list.appendChild(buildDraftRow(d)));
  } catch (err) {
    list.innerHTML = `<li class="empty-list">${escapeHtml(err.message)}</li>`;
  }
}

async function toggleStar(id, starred) {
  try {
    await api(`/api/messages/${id}/star`, {
      method: 'POST',
      body: JSON.stringify({ starred }),
    });
    if (state.selectedId === id) {
      el('star-btn').textContent = starred ? '★' : '☆';
      el('star-btn').classList.toggle('active', starred);
    }
    loadMessages(state.lastQuery);
  } catch (err) {
    showToast(err.message);
  }
}

async function selectMessage(id, liEl) {
  document.querySelectorAll('#message-list li').forEach((li) => li.classList.remove('selected'));
  if (liEl) liEl.classList.add('selected');

  state.selectedId = id;
  el('detail-empty').classList.add('hidden');
  el('detail-content').classList.remove('hidden');
  el('summary-box').classList.add('hidden');
  el('reply-expanded').classList.add('hidden');
  el('reply-action-row').classList.remove('hidden');
  el('reply-points').value = '';
  el('reply-body').value = '';
  state.replyAttachments = [];
  rerenderReplyAttachments();

  try {
    const message = await api(`/api/messages/${id}`);
    state.selectedMessage = message;
    const name = parseFromName(message.from);
    const { initial, color } = renderAvatar(name);
    el('detail-subject').textContent = message.subject;
    el('detail-avatar').textContent = initial;
    el('detail-avatar').style.background = color;
    el('detail-from').textContent = message.from;
    el('detail-date').textContent = message.date;
    renderMessageBody(message);
    renderDetailAttachments(message);
    el('star-btn').textContent = message.starred ? '★' : '☆';
    el('star-btn').classList.toggle('active', message.starred);
    markRowAsRead(id);

    const cached = loadSummaryCache()[id];
    if (cached) {
      renderSummaryBox(cached);
    } else {
      summarize();
    }
  } catch (err) {
    showToast(err.message);
  }
}

async function setMessageUnread() {
  if (!state.selectedId) return;
  try {
    await api(`/api/messages/${state.selectedId}/unread`, {
      method: 'POST',
      body: JSON.stringify({ unread: true }),
    });
    showToast('未読にしました');
    loadMessages(state.lastQuery);
  } catch (err) {
    showToast(err.message);
  }
}

function renderSummaryBox(summary) {
  el('summary-conclusion').textContent = summary.conclusion;
  el('summary-action').textContent = summary.action;
  el('summary-deadline').textContent = summary.deadline;
  el('summary-box').classList.remove('hidden');
}

async function summarize() {
  if (!state.selectedId) return;
  const requestedId = state.selectedId;
  el('summarize-btn').disabled = true;
  el('summarize-btn').textContent = '要約中...';
  el('summary-box').classList.add('hidden');
  try {
    const summary = await api(`/api/messages/${requestedId}/summarize`, { method: 'POST' });
    saveSummaryToCache(requestedId, summary);
    updateRowWithSummary(requestedId, summary);
    if (state.selectedId === requestedId) {
      renderSummaryBox(summary);
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    el('summarize-btn').disabled = false;
    el('summarize-btn').textContent = '🔄 再要約';
  }
}

async function generateReplyLive() {
  if (!state.selectedId) return;
  const points = el('reply-points').value.trim();
  if (points.length < 2) {
    el('reply-gen-status').classList.add('hidden');
    return;
  }
  const requestedId = state.selectedId;
  const requestedPoints = points;
  el('reply-gen-status').classList.remove('hidden');
  try {
    const { draft, subject } = await api(`/api/messages/${requestedId}/draft-reply`, {
      method: 'POST',
      body: JSON.stringify({ points: requestedPoints }),
    });
    if (state.selectedId === requestedId && el('reply-points').value.trim() === requestedPoints) {
      el('reply-subject').value = subject;
      el('reply-body').value = draft;
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    el('reply-gen-status').classList.add('hidden');
  }
}

function extractEmailAddress(from) {
  const match = String(from || '').match(/<(.+)>/);
  return match ? match[1] : from;
}

function parseAddressList(value) {
  return String(value || '')
    .split(',')
    .map((part) => extractEmailAddress(part.trim()))
    .map((addr) => addr.trim())
    .filter(Boolean);
}

function formatBytes(bytes) {
  if (!bytes) return '0KB';
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(0)}KB`;
  return `${(kb / 1024).toFixed(1)}MB`;
}

function readFileAsAttachment(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const base64 = String(reader.result).split(',')[1] || '';
      resolve({ filename: file.name, mimeType: file.type || 'application/octet-stream', content: base64, size: file.size });
    };
    reader.onerror = () => reject(new Error('ファイルの読み込みに失敗しました'));
    reader.readAsDataURL(file);
  });
}

function renderAttachmentChips(listEl, attachments, onRemove) {
  listEl.innerHTML = '';
  attachments.forEach((att, idx) => {
    const chip = document.createElement('span');
    chip.className = 'attachment-chip';
    chip.innerHTML = `📎 ${escapeHtml(att.filename)} (${formatBytes(att.size)}) <span class="remove-chip" role="button" title="削除">✕</span>`;
    chip.querySelector('.remove-chip').addEventListener('click', () => onRemove(idx));
    listEl.appendChild(chip);
  });
}

async function addAttachmentsFromInput(inputEl, attachmentsArray, rerender) {
  const files = Array.from(inputEl.files || []);
  const currentTotal = attachmentsArray.reduce((sum, a) => sum + (a.size || 0), 0);
  const newTotal = files.reduce((sum, f) => sum + f.size, 0);
  if (currentTotal + newTotal > MAX_ATTACHMENTS_BYTES) {
    showToast('添付ファイルの合計サイズが大きすぎます（上限20MB）');
    inputEl.value = '';
    return;
  }
  for (const file of files) {
    try {
      attachmentsArray.push(await readFileAsAttachment(file));
    } catch (err) {
      showToast(err.message);
    }
  }
  inputEl.value = '';
  rerender();
}

function rerenderReplyAttachments() {
  renderAttachmentChips(el('reply-attachment-list'), state.replyAttachments, (idx) => {
    state.replyAttachments.splice(idx, 1);
    rerenderReplyAttachments();
  });
}

function rerenderComposeAttachments() {
  renderAttachmentChips(el('compose-attachment-list'), state.composeAttachments, (idx) => {
    state.composeAttachments.splice(idx, 1);
    rerenderComposeAttachments();
  });
}

function renderDetailAttachments(message) {
  const container = el('detail-attachments');
  container.innerHTML = '';
  const downloadable = (message.attachments || []).filter((att) => att.attachmentId);
  if (downloadable.length === 0) {
    container.classList.add('hidden');
    return;
  }
  container.classList.remove('hidden');
  downloadable.forEach((att) => {
    const a = document.createElement('a');
    a.className = 'attachment-chip';
    a.href = `/api/messages/${message.id}/attachments/${att.attachmentId}?filename=${encodeURIComponent(att.filename)}&mimeType=${encodeURIComponent(att.mimeType)}`;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = `📎 ${att.filename} (${formatBytes(att.size)})`;
    container.appendChild(a);
  });
}

function renderMessageBody(message) {
  const frame = el('detail-html-frame');
  const textEl = el('detail-body');
  if (message.html) {
    textEl.classList.add('hidden');
    frame.classList.remove('hidden');
    frame.onload = () => {
      try {
        frame.style.height = `${frame.contentWindow.document.documentElement.scrollHeight}px`;
      } catch {
        // sandboxedで読めない場合は既定の高さのまま
      }
    };
    frame.srcdoc = message.html;
  } else {
    frame.classList.add('hidden');
    frame.srcdoc = '';
    textEl.classList.remove('hidden');
    textEl.textContent = message.body;
  }
}

function markRowAsRead(id) {
  const li = document.querySelector(`#message-list li[data-id="${id}"]`);
  if (!li) return;
  li.classList.remove('unread');
  const dot = li.querySelector('.unread-dot');
  if (dot) dot.remove();
}

function openReplyForm(mode) {
  el('reply-action-row').classList.add('hidden');
  el('reply-expanded').classList.remove('hidden');
  state.replyAttachments = [];
  rerenderReplyAttachments();
  el('reply-cc-row').classList.add('hidden');
  el('reply-bcc-row').classList.add('hidden');
  el('reply-cc').value = '';
  el('reply-bcc').value = '';
  el('reply-points').value = '';
  el('reply-body').value = '';

  const msg = state.selectedMessage;
  if (!msg) return;

  if (mode === 'forward') {
    el('reply-title').textContent = '転送';
    el('reply-to').value = '';
    el('reply-subject').value = msg.subject.startsWith('Fwd:') ? msg.subject : `Fwd: ${msg.subject}`;
    el('reply-body').value = `\n\n---------- 転送メッセージ ----------\n差出人: ${msg.from}\n日時: ${msg.date}\n件名: ${msg.subject}\n宛先: ${msg.to}\n\n${msg.body}`;
  } else {
    el('reply-title').textContent = mode === 'replyAll' ? '全員に返信' : '返信を作成';
    el('reply-to').value = extractEmailAddress(msg.from);
    el('reply-subject').value = msg.subject.startsWith('Re:') ? msg.subject : `Re: ${msg.subject}`;
    if (mode === 'replyAll') {
      const senderEmail = extractEmailAddress(msg.from).toLowerCase();
      const selfEmail = (state.activeEmail || '').toLowerCase();
      const others = Array.from(
        new Set([...parseAddressList(msg.to), ...parseAddressList(msg.cc)].map((a) => a.toLowerCase()))
      ).filter((a) => a && a !== senderEmail && a !== selfEmail);
      if (others.length > 0) {
        el('reply-cc').value = others.join(', ');
        el('reply-cc-row').classList.remove('hidden');
      }
    }
  }
  el('reply-points').focus();
}

function closeReplyForm() {
  el('reply-expanded').classList.add('hidden');
  el('reply-action-row').classList.remove('hidden');
  el('reply-points').value = '';
  el('reply-body').value = '';
  state.replyAttachments = [];
  rerenderReplyAttachments();
}

async function sendReply() {
  if (!state.selectedId) return;
  const to = el('reply-to').value.trim();
  const cc = el('reply-cc').value.trim();
  const bcc = el('reply-bcc').value.trim();
  const subject = el('reply-subject').value.trim();
  const body = el('reply-body').value.trim();
  if (!to || !subject || !body) {
    showToast('宛先・件名・本文を確認してください');
    return;
  }
  el('send-btn').disabled = true;
  el('send-btn').textContent = '送信中...';
  try {
    await api(`/api/messages/${state.selectedId}/send`, {
      method: 'POST',
      body: JSON.stringify({ to, cc, bcc, subject, body, attachments: state.replyAttachments }),
    });
    showToast('送信しました');
    closeReplyForm();
  } catch (err) {
    showToast(err.message);
  } finally {
    el('send-btn').disabled = false;
    el('send-btn').textContent = '送信';
  }
}

function openCompose(draft) {
  state.composeDraftId = draft ? draft.id : null;
  state.composeAttachments = [];
  rerenderComposeAttachments();
  el('compose-title').textContent = draft ? '下書きを編集' : '新規作成';
  el('compose-to').value = draft ? draft.to : '';
  el('compose-cc').value = (draft && draft.cc) || '';
  el('compose-bcc').value = (draft && draft.bcc) || '';
  el('compose-cc-row').classList.toggle('hidden', !(draft && draft.cc));
  el('compose-bcc-row').classList.toggle('hidden', !(draft && draft.bcc));
  el('compose-subject').value = draft ? draft.subject : '';
  el('compose-points').value = '';
  el('compose-body-text').value = draft ? draft.body : '';
  el('compose-delete-btn').classList.toggle('hidden', !draft);
  el('compose-modal').classList.remove('hidden');
}

async function generateComposeLive() {
  const points = el('compose-points').value.trim();
  if (points.length < 2) {
    el('compose-gen-status').classList.add('hidden');
    return;
  }
  const requestedPoints = points;
  const requestedDraftId = state.composeDraftId;
  el('compose-gen-status').classList.remove('hidden');
  try {
    const { draft } = await api('/api/compose/draft', {
      method: 'POST',
      body: JSON.stringify({ points: requestedPoints }),
    });
    if (state.composeDraftId === requestedDraftId && el('compose-points').value.trim() === requestedPoints) {
      el('compose-body-text').value = draft;
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    el('compose-gen-status').classList.add('hidden');
  }
}

async function openComposeFromDraft(id) {
  try {
    const draft = await api(`/api/drafts/${id}`);
    openCompose(draft);
  } catch (err) {
    showToast(err.message);
  }
}

async function handleComposeClose() {
  const to = el('compose-to').value.trim();
  const cc = el('compose-cc').value.trim();
  const bcc = el('compose-bcc').value.trim();
  const subject = el('compose-subject').value.trim();
  const body = el('compose-body-text').value.trim();
  if (to || subject || body) {
    try {
      await api('/api/drafts', {
        method: 'POST',
        body: JSON.stringify({ draftId: state.composeDraftId, to, cc, bcc, subject, body, attachments: state.composeAttachments }),
      });
      showToast('下書きを保存しました');
    } catch (err) {
      showToast(err.message);
    }
  }
  el('compose-modal').classList.add('hidden');
  if (state.currentFolder === 'drafts') loadDrafts();
}

async function sendCompose() {
  const to = el('compose-to').value.trim();
  const cc = el('compose-cc').value.trim();
  const bcc = el('compose-bcc').value.trim();
  const subject = el('compose-subject').value.trim();
  const body = el('compose-body-text').value.trim();
  if (!to || !subject || !body) {
    showToast('宛先・件名・本文を確認してください');
    return;
  }
  el('compose-send-btn').disabled = true;
  el('compose-send-btn').textContent = '送信中...';
  try {
    if (state.composeDraftId) {
      // 送信前に最新の入力内容（添付ファイル含む）で下書きを更新してから送信する
      await api('/api/drafts', {
        method: 'POST',
        body: JSON.stringify({ draftId: state.composeDraftId, to, cc, bcc, subject, body, attachments: state.composeAttachments }),
      });
      await api(`/api/drafts/${state.composeDraftId}/send`, { method: 'POST' });
    } else {
      await api('/api/send', {
        method: 'POST',
        body: JSON.stringify({ to, cc, bcc, subject, body, attachments: state.composeAttachments }),
      });
    }
    showToast('送信しました');
    el('compose-modal').classList.add('hidden');
    if (state.currentFolder === 'drafts') loadDrafts();
    if (state.currentFolder === 'sent') loadMessages('');
  } catch (err) {
    showToast(err.message);
  } finally {
    el('compose-send-btn').disabled = false;
    el('compose-send-btn').textContent = '送信';
  }
}

async function deleteComposeDraft() {
  if (!state.composeDraftId) return;
  try {
    await api(`/api/drafts/${state.composeDraftId}`, { method: 'DELETE' });
    showToast('下書きを削除しました');
    el('compose-modal').classList.add('hidden');
    if (state.currentFolder === 'drafts') loadDrafts();
  } catch (err) {
    showToast(err.message);
  }
}

el('login-btn').addEventListener('click', () => {
  window.location.href = '/auth/login';
});

el('logout-btn').addEventListener('click', async () => {
  await api('/auth/logout', { method: 'POST' });
  window.location.reload();
});

el('add-account-btn').addEventListener('click', () => {
  window.location.href = '/auth/login';
});

el('account-select').addEventListener('change', async (e) => {
  try {
    await api('/auth/switch', { method: 'POST', body: JSON.stringify({ email: e.target.value }) });
    state.activeEmail = e.target.value;
    state.selectedId = null;
    el('detail-empty').classList.remove('hidden');
    el('detail-content').classList.add('hidden');
    if (state.currentFolder === 'drafts') loadDrafts();
    else loadMessages('');
  } catch (err) {
    showToast(err.message);
  }
});

el('refresh-btn').addEventListener('click', () => {
  if (state.currentFolder === 'drafts') loadDrafts();
  else loadMessages(el('search-input').value.trim());
});
el('summarize-btn').addEventListener('click', summarize);
el('star-btn').addEventListener('click', () => {
  if (!state.selectedId) return;
  const isActive = el('star-btn').classList.contains('active');
  toggleStar(state.selectedId, !isActive);
});
el('send-btn').addEventListener('click', sendReply);
el('unread-btn').addEventListener('click', setMessageUnread);
el('reply-cancel-btn').addEventListener('click', closeReplyForm);

document.querySelectorAll('#reply-action-row button').forEach((btn) => {
  btn.addEventListener('click', () => openReplyForm(btn.dataset.replyMode));
});

el('reply-cc-toggle').addEventListener('click', () => {
  el('reply-cc-row').classList.remove('hidden');
  el('reply-bcc-row').classList.remove('hidden');
});

el('compose-cc-toggle').addEventListener('click', () => {
  el('compose-cc-row').classList.remove('hidden');
  el('compose-bcc-row').classList.remove('hidden');
});

el('reply-file-input').addEventListener('change', () => {
  addAttachmentsFromInput(el('reply-file-input'), state.replyAttachments, rerenderReplyAttachments);
});

el('compose-file-input').addEventListener('change', () => {
  addAttachmentsFromInput(el('compose-file-input'), state.composeAttachments, rerenderComposeAttachments);
});

let replyGenTimer;
el('reply-points').addEventListener('input', () => {
  clearTimeout(replyGenTimer);
  replyGenTimer = setTimeout(generateReplyLive, 700);
});

let composeGenTimer;
el('compose-points').addEventListener('input', () => {
  clearTimeout(composeGenTimer);
  composeGenTimer = setTimeout(generateComposeLive, 700);
});

el('compose-btn').addEventListener('click', () => openCompose(null));
el('compose-close-btn').addEventListener('click', handleComposeClose);
el('compose-send-btn').addEventListener('click', sendCompose);
el('compose-delete-btn').addEventListener('click', deleteComposeDraft);

document.querySelectorAll('.folder-item').forEach((item) => {
  item.addEventListener('click', () => {
    document.querySelectorAll('.folder-item').forEach((i) => i.classList.remove('active'));
    item.classList.add('active');
    state.currentFolder = item.dataset.folder;
    state.selectedId = null;
    el('search-input').value = '';
    el('detail-empty').classList.remove('hidden');
    el('detail-content').classList.add('hidden');
    if (state.currentFolder === 'drafts') {
      loadDrafts();
    } else {
      loadMessages('');
    }
  });
});

let searchTimer;
el('search-input').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const value = e.target.value.trim();
  searchTimer = setTimeout(() => {
    if (state.currentFolder !== 'drafts') loadMessages(value);
  }, 350);
});

checkAuth();
