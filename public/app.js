const state = {
  selectedId: null,
  selectedMessage: null,
  lastQuery: '',
  currentFolder: 'inbox',
  composeDraftId: null,
  activeEmail: null,
  replyAttachments: [],
  composeAttachments: [],
  bulkSelectedIds: new Set(),
  nextPageToken: null,
  labels: [],
  filters: { unread: false, attachment: false, starred: false, from: '', date: '' },
  threadAbort: null,
  summarizeAbort: null,
  replyGenAbort: null,
  composeGenAbort: null,
};

// 同種のリクエストが進行中なら中断してから新しいAbortControllerを発行する
function startAbortable(stateKey) {
  if (state[stateKey]) state[stateKey].abort();
  const controller = new AbortController();
  state[stateKey] = controller;
  return controller;
}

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

const SUMMARY_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // メール内容は更新されうるため要約キャッシュは24時間で失効させる
const SUMMARY_CACHE_MAX_ENTRIES = 500; // localStorageの肥大化を防ぐため古いものから間引く

function loadSummaryCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(summaryCacheKey())) || {};
    const now = Date.now();
    let expired = false;
    Object.keys(raw).forEach((id) => {
      if (!raw[id]._cachedAt || now - raw[id]._cachedAt > SUMMARY_CACHE_TTL_MS) {
        delete raw[id];
        expired = true;
      }
    });
    if (expired) localStorage.setItem(summaryCacheKey(), JSON.stringify(raw));
    return raw;
  } catch {
    return {};
  }
}

function saveSummaryToCache(id, summary) {
  const cache = loadSummaryCache();
  cache[id] = { ...summary, _cachedAt: Date.now() };
  const entries = Object.entries(cache);
  if (entries.length > SUMMARY_CACHE_MAX_ENTRIES) {
    entries.sort((a, b) => (a[1]._cachedAt || 0) - (b[1]._cachedAt || 0));
    entries.slice(0, entries.length - SUMMARY_CACHE_MAX_ENTRIES).forEach(([staleId]) => delete cache[staleId]);
  }
  localStorage.setItem(summaryCacheKey(), JSON.stringify(cache));
}

// #toastは単一のグローバル要素なので、後から表示されたトーストの非表示タイマーが
// 先のトーストを誤って隠してしまわないよう、世代カウンタで「自分が今表示中の内容か」を確認する
let toastGeneration = 0;

function showToast(text) {
  const toast = el('toast');
  const myGeneration = ++toastGeneration;
  toast.textContent = text;
  toast.classList.remove('hidden');
  setTimeout(() => {
    if (toastGeneration === myGeneration) toast.classList.add('hidden');
  }, 3000);
}

const UNDO_SEND_DELAY_MS = 6000;

function showUndoToast(message, onUndo) {
  const toast = el('toast');
  const myGeneration = ++toastGeneration;
  toast.innerHTML = '';
  const text = document.createElement('span');
  text.textContent = message;
  const btn = document.createElement('button');
  btn.textContent = '取り消す';
  btn.className = 'link-btn';
  btn.style.color = '#fff';
  btn.style.marginLeft = '10px';
  toast.append(text, btn);
  toast.classList.remove('hidden');
  let resolved = false;
  const hide = () => {
    if (resolved) return;
    resolved = true;
    if (toastGeneration === myGeneration) toast.classList.add('hidden');
  };
  btn.addEventListener('click', () => {
    onUndo();
    hide();
  });
  setTimeout(hide, UNDO_SEND_DELAY_MS + 500);
}

// 送信を即時実行せず、取り消し可能な猶予期間を設けてから実際に送信する（Gmailの送信取り消し相当）
function scheduleSend(sendFn, undoFn, onError) {
  let cancelled = false;
  const timeoutId = setTimeout(async () => {
    if (cancelled) return;
    try {
      await sendFn();
    } catch (err) {
      onError(err);
    }
  }, UNDO_SEND_DELAY_MS);
  showUndoToast('送信します…', () => {
    cancelled = true;
    clearTimeout(timeoutId);
    undoFn();
  });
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
    loadLabels();
  }
}

async function loadLabels() {
  try {
    const { labels } = await api('/api/labels');
    state.labels = labels;
    renderLabelNav(labels);
  } catch {
    // ラベル取得に失敗してもメール本体の表示には影響させない
  }
}

function renderLabelNav(labels) {
  const nav = el('label-nav');
  nav.innerHTML = '';
  labels.forEach((label) => {
    const div = document.createElement('div');
    div.className = 'folder-item';
    div.dataset.folder = `label:${label.id}`;
    div.setAttribute('role', 'button');
    div.setAttribute('tabindex', '0');
    div.innerHTML = `<span class="icon" aria-hidden="true">🏷</span> ${escapeHtml(label.name)}`;
    nav.appendChild(div);
  });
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
    <input type="checkbox" class="row-select" aria-label="${escapeHtml(m.subject)}を選択" title="選択" ${state.bulkSelectedIds.has(m.id) ? 'checked' : ''} />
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
    <button class="star-toggle ${m.starred ? 'active' : ''}" aria-label="${m.starred ? 'ピン留めを外す' : 'ピン留め'}" title="ピン留め">${m.starred ? '★' : '☆'}</button>
    ${m.unread ? '<div class="unread-dot"></div>' : ''}
  `;
  li.addEventListener('click', () => selectMessage(m.id, m.threadId, li));
  li.querySelector('.star-toggle').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleStar(m.id, !m.starred);
  });
  li.querySelector('.row-select').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleBulkSelect(m.id, e.target.checked);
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
  state.nextPageToken = null;
  el('load-more-btn').classList.add('hidden');
  try {
    const params = new URLSearchParams({ folder: state.currentFolder });
    if (query) params.set('q', query);
    const { messages, nextPageToken } = await api(`/api/messages?${params.toString()}`);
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

    state.nextPageToken = nextPageToken;
    el('load-more-btn').classList.toggle('hidden', !nextPageToken);
  } catch (err) {
    renderListError(list, err.message, () => loadMessages(query));
  }
}

function renderListError(list, message, retryFn) {
  list.innerHTML = '';
  const li = document.createElement('li');
  li.className = 'empty-list';
  li.innerHTML = `<p>${escapeHtml(message)}</p>`;
  const retryBtn = document.createElement('button');
  retryBtn.className = 'btn-secondary';
  retryBtn.textContent = '再試行';
  retryBtn.addEventListener('click', retryFn);
  li.appendChild(retryBtn);
  list.appendChild(li);
}

async function loadMoreMessages() {
  if (!state.nextPageToken) return;
  const list = el('message-list');
  const btn = el('load-more-btn');
  btn.disabled = true;
  btn.textContent = '読み込み中...';
  try {
    const params = new URLSearchParams({ folder: state.currentFolder, pageToken: state.nextPageToken });
    if (state.lastQuery) params.set('q', state.lastQuery);
    const { messages, nextPageToken } = await api(`/api/messages?${params.toString()}`);
    const summaryCache = loadSummaryCache();
    messages.forEach((m) => list.appendChild(buildMessageRow(m, summaryCache)));
    if (state.currentFolder === 'inbox' || state.currentFolder === 'starred') {
      backgroundSummarize(messages.slice(0, BACKGROUND_SUMMARIZE_LIMIT));
    }
    state.nextPageToken = nextPageToken;
    btn.classList.toggle('hidden', !nextPageToken);
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'もっと読み込む';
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
  el('load-more-btn').classList.add('hidden');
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
    renderListError(list, err.message, loadDrafts);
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

async function selectMessage(id, threadId, liEl) {
  document.querySelectorAll('#message-list li').forEach((li) => li.classList.remove('selected'));
  if (liEl) liEl.classList.add('selected');

  el('detail-empty').classList.add('hidden');
  el('detail-error').classList.add('hidden');
  el('detail-content').classList.remove('hidden');
  el('summary-box').classList.add('hidden');
  el('reply-expanded').classList.add('hidden');
  el('reply-action-row').classList.remove('hidden');
  el('reply-points').value = '';
  el('reply-body').value = '';
  el('label-menu').classList.add('hidden');
  state.replyAttachments = [];
  rerenderReplyAttachments();

  const controller = startAbortable('threadAbort');
  if (state.summarizeAbort) state.summarizeAbort.abort();

  try {
    const { messages } = await api(`/api/threads/${threadId}`, { signal: controller.signal });
    const latest = messages[messages.length - 1];
    state.selectedId = latest.id;
    state.selectedMessage = latest;
    el('detail-subject').textContent = latest.subject;
    renderThread(messages);
    el('star-btn').textContent = latest.starred ? '★' : '☆';
    el('star-btn').classList.toggle('active', latest.starred);
    markRowsAsRead(messages.map((m) => m.id));
    updateActionButtonsForFolder();

    const cached = loadSummaryCache()[latest.id];
    if (cached) {
      renderSummaryBox(cached);
    } else {
      summarize();
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
    el('detail-content').classList.add('hidden');
    el('detail-error-message').textContent = err.message;
    el('detail-error').classList.remove('hidden');
    el('detail-retry-btn').onclick = () => selectMessage(id, threadId, liEl);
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

function updateActionButtonsForFolder() {
  const inTrash = state.currentFolder === 'trash';
  el('archive-btn').classList.toggle('hidden', inTrash);
  el('trash-btn').classList.toggle('hidden', inTrash);
  el('restore-btn').classList.toggle('hidden', !inTrash);
  el('delete-forever-btn').classList.toggle('hidden', !inTrash);
}

function closeDetailAndRefreshList() {
  state.selectedId = null;
  state.selectedMessage = null;
  el('detail-empty').classList.remove('hidden');
  el('detail-error').classList.add('hidden');
  el('detail-content').classList.add('hidden');
  loadMessages(state.lastQuery);
}

function toggleBulkSelect(id, checked) {
  if (checked) state.bulkSelectedIds.add(id);
  else state.bulkSelectedIds.delete(id);
  updateBulkBar();
}

function clearBulkSelection() {
  state.bulkSelectedIds.clear();
  updateBulkBar();
  document.querySelectorAll('#message-list .row-select').forEach((cb) => {
    cb.checked = false;
  });
}

function updateBulkBar() {
  const count = state.bulkSelectedIds.size;
  el('bulk-action-bar').classList.toggle('hidden', count === 0);
  el('bulk-count').textContent = `${count}件選択中`;
  const inTrash = state.currentFolder === 'trash';
  el('bulk-archive-btn').classList.toggle('hidden', inTrash);
  el('bulk-trash-btn').classList.toggle('hidden', inTrash);
  el('bulk-restore-btn').classList.toggle('hidden', !inTrash);
  el('bulk-delete-btn').classList.toggle('hidden', !inTrash);
}

async function runBulkAction(buildPath, options = {}, concurrency = 5) {
  const ids = Array.from(state.bulkSelectedIds);
  let index = 0;
  let failed = 0;
  async function worker() {
    while (index < ids.length) {
      const id = ids[index++];
      try {
        await api(buildPath(id), options);
      } catch {
        failed += 1;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  clearBulkSelection();
  loadMessages(state.lastQuery);
  if (failed > 0) showToast(`${failed}件の操作に失敗しました`);
}

function bulkMarkRead() {
  runBulkAction((id) => `/api/messages/${id}/unread`, { method: 'POST', body: JSON.stringify({ unread: false }) });
}

function bulkMarkUnread() {
  runBulkAction((id) => `/api/messages/${id}/unread`, { method: 'POST', body: JSON.stringify({ unread: true }) });
}

function bulkArchive() {
  runBulkAction((id) => `/api/messages/${id}/archive`, { method: 'POST' });
}

function bulkTrash() {
  runBulkAction((id) => `/api/messages/${id}/trash`, { method: 'POST' });
}

function bulkRestore() {
  runBulkAction((id) => `/api/messages/${id}/untrash`, { method: 'POST' });
}

function bulkDeleteForever() {
  if (!window.confirm(`選択した${state.bulkSelectedIds.size}件を完全に削除します。元に戻せません。よろしいですか？`)) return;
  runBulkAction((id) => `/api/messages/${id}`, { method: 'DELETE' });
}

async function archiveSelectedMessage() {
  if (!state.selectedId) return;
  try {
    await api(`/api/messages/${state.selectedId}/archive`, { method: 'POST' });
    showToast('アーカイブしました');
    closeDetailAndRefreshList();
  } catch (err) {
    showToast(err.message);
  }
}

async function trashSelectedMessage() {
  if (!state.selectedId) return;
  try {
    await api(`/api/messages/${state.selectedId}/trash`, { method: 'POST' });
    showToast('ゴミ箱に移動しました');
    closeDetailAndRefreshList();
  } catch (err) {
    showToast(err.message);
  }
}

async function restoreSelectedMessage() {
  if (!state.selectedId) return;
  try {
    await api(`/api/messages/${state.selectedId}/untrash`, { method: 'POST' });
    showToast('復元しました');
    closeDetailAndRefreshList();
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteSelectedMessageForever() {
  if (!state.selectedId) return;
  if (!window.confirm('このメールを完全に削除します。元に戻せません。よろしいですか？')) return;
  try {
    await api(`/api/messages/${state.selectedId}`, { method: 'DELETE' });
    showToast('完全に削除しました');
    closeDetailAndRefreshList();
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
  const controller = startAbortable('summarizeAbort');
  el('summarize-btn').disabled = true;
  el('summarize-btn').textContent = '要約中...';
  el('summary-box').classList.add('hidden');
  try {
    const summary = await api(`/api/messages/${requestedId}/summarize`, { method: 'POST', signal: controller.signal });
    saveSummaryToCache(requestedId, summary);
    updateRowWithSummary(requestedId, summary);
    if (state.selectedId === requestedId) {
      renderSummaryBox(summary);
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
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
  const controller = startAbortable('replyGenAbort');
  el('reply-gen-status').classList.remove('hidden');
  try {
    const { draft, subject } = await api(`/api/messages/${requestedId}/draft-reply`, {
      method: 'POST',
      body: JSON.stringify({ points: requestedPoints }),
      signal: controller.signal,
    });
    if (state.selectedId === requestedId && el('reply-points').value.trim() === requestedPoints) {
      el('reply-subject').value = subject;
      el('reply-body').value = draft;
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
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

function renderAttachmentsInto(container, message) {
  const list = container.querySelector('.thread-attachments');
  list.innerHTML = '';
  const downloadable = (message.attachments || []).filter((att) => att.attachmentId);
  if (downloadable.length === 0) {
    list.classList.add('hidden');
    return;
  }
  list.classList.remove('hidden');
  downloadable.forEach((att) => {
    const a = document.createElement('a');
    a.className = 'attachment-chip';
    a.href = `/api/messages/${message.id}/attachments/${att.attachmentId}?filename=${encodeURIComponent(att.filename)}&mimeType=${encodeURIComponent(att.mimeType)}`;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = `📎 ${att.filename} (${formatBytes(att.size)})`;
    list.appendChild(a);
  });
}

function renderBodyInto(container, message) {
  const frame = container.querySelector('.thread-html-frame');
  const textEl = container.querySelector('.thread-body-text');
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

function toggleThreadItem(item, message) {
  const body = item.querySelector('.thread-item-body');
  const wasHidden = body.classList.contains('hidden');
  body.classList.toggle('hidden', !wasHidden);
  item.classList.toggle('expanded', wasHidden);
  item.querySelector('.thread-item-header').setAttribute('aria-expanded', String(wasHidden));
  if (wasHidden && !item.dataset.rendered) {
    renderBodyInto(body, message);
    renderAttachmentsInto(body, message);
    item.dataset.rendered = '1';
  }
}

function buildThreadItem(message, isLast) {
  const name = parseFromName(message.from);
  const { initial, color } = renderAvatar(name);
  const item = document.createElement('div');
  item.className = `thread-item${isLast ? ' expanded' : ''}`;
  item.dataset.id = message.id;
  item.innerHTML = `
    <div class="thread-item-header" role="button" tabindex="0" aria-expanded="${isLast}">
      <div class="avatar avatar-sm" style="background:${color}">${escapeHtml(initial)}</div>
      <div class="thread-item-meta">
        <span class="from">${escapeHtml(name)}</span>
        <span class="thread-snippet">${escapeHtml((message.body || '').slice(0, 100))}</span>
      </div>
      <span class="time">${escapeHtml(formatTime(message.date))}</span>
    </div>
    <div class="thread-item-body ${isLast ? '' : 'hidden'}">
      <div class="thread-body-text"></div>
      <iframe class="thread-html-frame hidden" sandbox="allow-same-origin allow-popups" title="メール本文(HTML)"></iframe>
      <div class="thread-attachments hidden"></div>
    </div>
  `;
  const header = item.querySelector('.thread-item-header');
  header.addEventListener('click', () => toggleThreadItem(item, message));
  header.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleThreadItem(item, message);
    }
  });
  if (isLast) {
    renderBodyInto(item.querySelector('.thread-item-body'), message);
    renderAttachmentsInto(item.querySelector('.thread-item-body'), message);
    item.dataset.rendered = '1';
  }
  return item;
}

function renderThread(messages) {
  const list = el('thread-list');
  list.innerHTML = '';
  messages.forEach((message, idx) => {
    list.appendChild(buildThreadItem(message, idx === messages.length - 1));
  });
  el('detail-thread-count').textContent = messages.length > 1 ? `${messages.length}件のメッセージ` : '';
}

function markRowsAsRead(ids) {
  ids.forEach((id) => {
    const li = document.querySelector(`#message-list li[data-id="${id}"]`);
    if (!li) return;
    li.classList.remove('unread');
    const dot = li.querySelector('.unread-dot');
    if (dot) dot.remove();
  });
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
  const messageId = state.selectedId;
  const attachments = state.replyAttachments;
  el('send-btn').disabled = true;
  el('send-btn').textContent = '送信中...';

  const resetBtn = () => {
    el('send-btn').disabled = false;
    el('send-btn').textContent = '送信';
  };

  scheduleSend(
    async () => {
      await api(`/api/messages/${messageId}/send`, {
        method: 'POST',
        body: JSON.stringify({ to, cc, bcc, subject, body, attachments }),
      });
      showToast('送信しました');
      closeReplyForm();
      resetBtn();
    },
    () => {
      showToast('送信を取り消しました');
      resetBtn();
    },
    (err) => {
      showToast(err.message);
      resetBtn();
    }
  );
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
  el('compose-autosave-status').textContent = '';
  el('compose-modal').classList.remove('hidden');
}

let composeAutosaveTimer;
let composeAutosaveInFlight = null; // 進行中の自動保存。送信/クローズ前にこれを待つことでdraftIdのレースを防ぐ

function scheduleComposeAutosave() {
  el('compose-autosave-status').textContent = '編集中…';
  clearTimeout(composeAutosaveTimer);
  composeAutosaveTimer = setTimeout(autosaveComposeDraft, 1500);
}

async function autosaveComposeDraft() {
  const to = el('compose-to').value.trim();
  const cc = el('compose-cc').value.trim();
  const bcc = el('compose-bcc').value.trim();
  const subject = el('compose-subject').value.trim();
  const body = el('compose-body-text').value.trim();
  if (!to && !subject && !body) return;
  el('compose-autosave-status').textContent = '保存中…';
  const task = (async () => {
    try {
      const result = await api('/api/drafts', {
        method: 'POST',
        body: JSON.stringify({ draftId: state.composeDraftId, to, cc, bcc, subject, body, attachments: state.composeAttachments }),
      });
      state.composeDraftId = result.id;
      el('compose-autosave-status').textContent = '保存済み';
    } catch {
      el('compose-autosave-status').textContent = '保存に失敗しました';
    }
  })();
  composeAutosaveInFlight = task;
  await task;
  if (composeAutosaveInFlight === task) composeAutosaveInFlight = null;
}

// 送信・クローズ前に呼び、タイマー待ちの自動保存をキャンセルしつつ進行中の自動保存リクエストの完了を待つ
async function flushComposeAutosave() {
  clearTimeout(composeAutosaveTimer);
  if (composeAutosaveInFlight) await composeAutosaveInFlight;
}

async function generateComposeLive() {
  const points = el('compose-points').value.trim();
  if (points.length < 2) {
    el('compose-gen-status').classList.add('hidden');
    return;
  }
  const requestedPoints = points;
  const requestedDraftId = state.composeDraftId;
  const controller = startAbortable('composeGenAbort');
  el('compose-gen-status').classList.remove('hidden');
  try {
    const { draft } = await api('/api/compose/draft', {
      method: 'POST',
      body: JSON.stringify({ points: requestedPoints }),
      signal: controller.signal,
    });
    if (state.composeDraftId === requestedDraftId && el('compose-points').value.trim() === requestedPoints) {
      el('compose-body-text').value = draft;
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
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
  await flushComposeAutosave();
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
  await flushComposeAutosave();
  const to = el('compose-to').value.trim();
  const cc = el('compose-cc').value.trim();
  const bcc = el('compose-bcc').value.trim();
  const subject = el('compose-subject').value.trim();
  const body = el('compose-body-text').value.trim();
  if (!to || !subject || !body) {
    showToast('宛先・件名・本文を確認してください');
    return;
  }
  const draftId = state.composeDraftId;
  const attachments = state.composeAttachments;
  el('compose-send-btn').disabled = true;
  el('compose-send-btn').textContent = '送信中...';

  const resetBtn = () => {
    el('compose-send-btn').disabled = false;
    el('compose-send-btn').textContent = '送信';
  };

  scheduleSend(
    async () => {
      if (draftId) {
        // 送信前に最新の入力内容（添付ファイル含む）で下書きを更新してから送信する
        await api('/api/drafts', {
          method: 'POST',
          body: JSON.stringify({ draftId, to, cc, bcc, subject, body, attachments }),
        });
        await api(`/api/drafts/${draftId}/send`, { method: 'POST' });
      } else {
        await api('/api/send', {
          method: 'POST',
          body: JSON.stringify({ to, cc, bcc, subject, body, attachments }),
        });
      }
      showToast('送信しました');
      el('compose-modal').classList.add('hidden');
      if (state.currentFolder === 'drafts') loadDrafts();
      if (state.currentFolder === 'sent') loadMessages('');
      resetBtn();
    },
    () => {
      showToast('送信を取り消しました');
      resetBtn();
    },
    (err) => {
      showToast(err.message);
      resetBtn();
    }
  );
}

async function deleteComposeDraft() {
  if (!state.composeDraftId) return;
  await flushComposeAutosave();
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
    el('detail-error').classList.add('hidden');
    el('detail-content').classList.add('hidden');
    if (state.currentFolder === 'drafts') loadDrafts();
    else loadMessages('');
    loadLabels();
  } catch (err) {
    showToast(err.message);
  }
});

el('refresh-btn').addEventListener('click', () => {
  if (state.currentFolder === 'drafts') loadDrafts();
  else loadMessages(combinedQuery());
});
el('summarize-btn').addEventListener('click', summarize);
el('star-btn').addEventListener('click', () => {
  if (!state.selectedId) return;
  const isActive = el('star-btn').classList.contains('active');
  toggleStar(state.selectedId, !isActive);
});
el('send-btn').addEventListener('click', sendReply);
el('unread-btn').addEventListener('click', setMessageUnread);
el('archive-btn').addEventListener('click', archiveSelectedMessage);
el('trash-btn').addEventListener('click', trashSelectedMessage);
el('restore-btn').addEventListener('click', restoreSelectedMessage);
el('delete-forever-btn').addEventListener('click', deleteSelectedMessageForever);
el('bulk-read-btn').addEventListener('click', bulkMarkRead);
el('bulk-unread-btn').addEventListener('click', bulkMarkUnread);
el('bulk-archive-btn').addEventListener('click', bulkArchive);
el('bulk-trash-btn').addEventListener('click', bulkTrash);
el('bulk-restore-btn').addEventListener('click', bulkRestore);
el('bulk-delete-btn').addEventListener('click', bulkDeleteForever);
el('bulk-clear-btn').addEventListener('click', clearBulkSelection);
el('load-more-btn').addEventListener('click', loadMoreMessages);

function renderLabelMenu() {
  const menu = el('label-menu');
  menu.innerHTML = '';
  if (state.labels.length === 0) {
    menu.innerHTML = '<div class="label-dropdown-empty">ラベルがありません</div>';
    return;
  }
  const current = (state.selectedMessage && state.selectedMessage.labelIds) || [];
  state.labels.forEach((label) => {
    const row = document.createElement('label');
    row.className = 'label-dropdown-item';
    const checked = current.includes(label.id);
    row.innerHTML = `<input type="checkbox" ${checked ? 'checked' : ''} /> ${escapeHtml(label.name)}`;
    row.querySelector('input').addEventListener('change', (e) => toggleMessageLabel(label.id, e.target.checked));
    menu.appendChild(row);
  });
}

async function toggleMessageLabel(labelId, add) {
  if (!state.selectedId) return;
  try {
    await api(`/api/messages/${state.selectedId}/labels/${labelId}`, { method: add ? 'POST' : 'DELETE' });
    if (state.selectedMessage) {
      const ids = state.selectedMessage.labelIds || [];
      state.selectedMessage.labelIds = add ? Array.from(new Set([...ids, labelId])) : ids.filter((id) => id !== labelId);
    }
  } catch (err) {
    showToast(err.message);
  }
}

el('label-menu-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = el('label-menu');
  const willShow = menu.classList.contains('hidden');
  if (willShow) renderLabelMenu();
  menu.classList.toggle('hidden', !willShow);
  el('label-menu-btn').setAttribute('aria-expanded', String(willShow));
});

document.addEventListener('click', (e) => {
  const menu = el('label-menu');
  if (!menu.classList.contains('hidden') && !menu.contains(e.target) && e.target !== el('label-menu-btn')) {
    menu.classList.add('hidden');
  }
});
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

['compose-to', 'compose-cc', 'compose-bcc', 'compose-subject', 'compose-body-text'].forEach((id) => {
  el(id).addEventListener('input', scheduleComposeAutosave);
});

el('compose-btn').addEventListener('click', () => openCompose(null));
el('compose-close-btn').addEventListener('click', handleComposeClose);
el('compose-send-btn').addEventListener('click', sendCompose);
el('compose-delete-btn').addEventListener('click', deleteComposeDraft);

// ラベルはログイン後に動的に追加されるため、フォルダ項目はイベント委譲でまとめて処理する
document.querySelector('.sidebar').addEventListener('click', (e) => {
  const item = e.target.closest('.folder-item');
  if (!item) return;
  document.querySelectorAll('.folder-item').forEach((i) => i.classList.remove('active'));
  item.classList.add('active');
  state.currentFolder = item.dataset.folder;
  state.bulkSelectedIds.clear();
  updateBulkBar();
  state.selectedId = null;
  el('search-input').value = '';
  state.filters = { unread: false, attachment: false, starred: false, from: '', date: '' };
  syncFilterInputsFromState();
  el('detail-empty').classList.remove('hidden');
  el('detail-error').classList.add('hidden');
  el('detail-content').classList.add('hidden');
  if (state.currentFolder === 'drafts') {
    loadDrafts();
  } else {
    loadMessages('');
  }
});

// role="button"のフォルダ/ラベル項目をEnter/Spaceでも操作できるようにする
document.querySelector('.sidebar').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const item = e.target.closest('.folder-item');
  if (!item) return;
  e.preventDefault();
  item.click();
});

function buildFilterQuery() {
  const parts = [];
  if (state.filters.unread) parts.push('is:unread');
  if (state.filters.attachment) parts.push('has:attachment');
  if (state.filters.starred) parts.push('is:starred');
  if (state.filters.from) parts.push(`from:${state.filters.from}`);
  if (state.filters.date) {
    const days = { '1d': 1, '7d': 7, '30d': 30 }[state.filters.date];
    const after = new Date(Date.now() - days * 86400000);
    parts.push(`after:${after.getFullYear()}/${after.getMonth() + 1}/${after.getDate()}`);
  }
  return parts.join(' ');
}

function combinedQuery() {
  return [buildFilterQuery(), el('search-input').value.trim()].filter(Boolean).join(' ');
}

function hasActiveFilters() {
  const f = state.filters;
  return f.unread || f.attachment || f.starred || !!f.from || !!f.date;
}

function syncFilterInputsFromState() {
  el('filter-unread').checked = state.filters.unread;
  el('filter-attachment').checked = state.filters.attachment;
  el('filter-starred').checked = state.filters.starred;
  el('filter-from').value = state.filters.from;
  el('filter-date').value = state.filters.date;
  el('filter-toggle-btn').classList.toggle('active', hasActiveFilters());
}

el('filter-toggle-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  el('filter-panel').classList.toggle('hidden');
});

document.addEventListener('click', (e) => {
  const panel = el('filter-panel');
  if (!panel.classList.contains('hidden') && !panel.contains(e.target) && e.target !== el('filter-toggle-btn')) {
    panel.classList.add('hidden');
  }
});

el('filter-apply-btn').addEventListener('click', () => {
  state.filters = {
    unread: el('filter-unread').checked,
    attachment: el('filter-attachment').checked,
    starred: el('filter-starred').checked,
    from: el('filter-from').value.trim(),
    date: el('filter-date').value,
  };
  el('filter-toggle-btn').classList.toggle('active', hasActiveFilters());
  el('filter-panel').classList.add('hidden');
  if (state.currentFolder !== 'drafts') loadMessages(combinedQuery());
});

el('filter-clear-btn').addEventListener('click', () => {
  state.filters = { unread: false, attachment: false, starred: false, from: '', date: '' };
  syncFilterInputsFromState();
  if (state.currentFolder !== 'drafts') loadMessages(combinedQuery());
});

let searchTimer;
el('search-input').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    if (state.currentFolder !== 'drafts') loadMessages(combinedQuery());
  }, 350);
});

function selectAdjacentRow(direction) {
  const rows = Array.from(document.querySelectorAll('#message-list li[data-id]'));
  if (rows.length === 0) return;
  const currentIndex = rows.findIndex((li) => li.classList.contains('selected'));
  const nextIndex =
    currentIndex === -1 ? (direction > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, currentIndex + direction));
  const row = rows[nextIndex];
  row.scrollIntoView({ block: 'nearest' });
  row.click();
}

document.addEventListener('keydown', (e) => {
  const target = e.target;
  const isTyping = ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable;

  if (e.key === 'Escape') {
    if (!el('compose-modal').classList.contains('hidden')) {
      handleComposeClose();
    } else if (!el('reply-expanded').classList.contains('hidden')) {
      closeReplyForm();
    } else if (!el('label-menu').classList.contains('hidden')) {
      el('label-menu').classList.add('hidden');
    }
    return;
  }

  if (isTyping) return;

  if (e.key === '/') {
    e.preventDefault();
    el('search-input').focus();
    return;
  }

  switch (e.key) {
    case 'j':
      if (state.currentFolder !== 'drafts') selectAdjacentRow(1);
      break;
    case 'k':
      if (state.currentFolder !== 'drafts') selectAdjacentRow(-1);
      break;
    case 'c':
      openCompose(null);
      break;
    case 'r':
      if (state.selectedId && !el('reply-action-row').classList.contains('hidden')) openReplyForm('reply');
      break;
    case 'a':
      if (state.selectedId && !el('reply-action-row').classList.contains('hidden')) openReplyForm('replyAll');
      break;
    case 'f':
      if (state.selectedId && !el('reply-action-row').classList.contains('hidden')) openReplyForm('forward');
      break;
    case 'e':
      if (state.selectedId && !el('archive-btn').classList.contains('hidden')) archiveSelectedMessage();
      break;
    case '#':
      if (state.selectedId) {
        if (!el('trash-btn').classList.contains('hidden')) trashSelectedMessage();
        else if (!el('delete-forever-btn').classList.contains('hidden')) deleteSelectedMessageForever();
      }
      break;
    case 'u':
      if (state.selectedId) setMessageUnread();
      break;
    case 's':
      if (state.selectedId) {
        toggleStar(state.selectedId, !el('star-btn').classList.contains('active'));
      }
      break;
    case '?':
      showToast('j/k:選択移動  r:返信  a:全員に返信  f:転送  e:アーカイブ  #:削除  u:未読  s:スター  c:新規作成  /:検索');
      break;
    default:
      break;
  }
});

const THEME_KEY = 'mailai_theme';

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem(THEME_KEY, theme);
  el('theme-toggle-btn').textContent = theme === 'dark' ? '☀️ ライトモード' : '🌙 ダークモード';
}

function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  const preferred = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  applyTheme(saved || preferred);
}

el('theme-toggle-btn').addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  applyTheme(current === 'dark' ? 'light' : 'dark');
});

initTheme();
checkAuth();
