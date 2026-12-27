/* WhatsApp CRM — single-page app (vanilla JS, hash routing, SSE live updates) */
(() => {
  'use strict';

  const $app = document.getElementById('app');
  // Image load errors don't bubble, so listen in the capture phase.
  document.addEventListener('error', (e) => {
    if (e.target.classList?.contains('bubble-img')) e.target.classList.add('broken');
  }, true);

  let state = {
    token: localStorage.getItem('token') || null,
    user: JSON.parse(localStorage.getItem('user') || 'null'),
    route: 'inbox',
    // inbox state
    convFilter: 'all',
    activeConvId: null,
    conversations: [],
    messages: [],
    activeConv: null,
    simOpen: false,
    simPhone: localStorage.getItem('simPhone') || '15550001111',
    simName: localStorage.getItem('simName') || 'Jane Customer',
  };
  let es = null;

  // ---------- helpers ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  async function api(path, opts = {}) {
    let res;
    try {
      res = await fetch('/api' + path, {
        ...opts,
        headers: {
          'Content-Type': 'application/json',
          ...(state.token ? { Authorization: 'Bearer ' + state.token } : {}),
          ...(opts.headers || {}),
        },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
    } catch {
      throw new Error('Cannot reach the server. Make sure it is running (npm start) and that you opened the app via http://localhost:3000 — not as a local file or through a static file server.');
    }
    if (res.status === 401 && state.token) { logout(); throw new Error('Session expired'); }
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(json?.error
        || `Request failed (HTTP ${res.status}). The API did not respond as expected — make sure you are accessing the app through the Node server (npm start, http://localhost:3000), not a static file server, and check the terminal running the server for errors.`);
    }
    return json ?? {};
  }

  function toast(msg, isError = false) {
    let wrap = document.querySelector('.toast-wrap');
    if (!wrap) { wrap = document.createElement('div'); wrap.className = 'toast-wrap'; document.body.appendChild(wrap); }
    const el = document.createElement('div');
    el.className = 'toast' + (isError ? ' error' : '');
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  function fmtTime(iso) {
    if (!iso) return '';
    const d = new Date(iso.replace(' ', 'T') + (iso.includes('Z') ? '' : 'Z'));
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    return sameDay
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  const initials = (name) => (name || '?').split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();

  function ticks(status) {
    if (status === 'read') return '<span class="ticks read">✓✓</span>';
    if (status === 'delivered') return '<span class="ticks">✓✓</span>';
    if (status === 'sent') return '<span class="ticks">✓</span>';
    if (status === 'failed') return '<span style="color:var(--danger)">✗</span>';
    return '';
  }

  function modal(html) {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `<div class="modal">${html}</div>`;
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) backdrop.remove(); });
    document.body.appendChild(backdrop);
    return backdrop;
  }

  function logout() {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    state.token = null; state.user = null;
    if (es) { es.close(); es = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    render();
  }

  // ---------- Live updates: SSE with polling fallback ----------
  // Serverless hosts (e.g. Vercel) can't hold SSE connections open, so if the
  // stream drops repeatedly we fall back to polling.
  let pollTimer = null;
  let sseFailures = 0;
  let streamRetry = null;
  // Keep SLA countdowns ticking in place without re-rendering anything.
  setInterval(() => { if (state.token) tickSla(); }, 15000);

  function userIsTyping() {
    const el = document.activeElement;
    return el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') && el.value;
  }

  async function refreshCurrentView() {
    if (state.route === 'inbox') {
      // Granular DOM patching — never rebuilds the composer/action bar unless
      // their data changed, so typing and the action bar stay stable.
      await updateInbox().catch(() => {});
    } else if (['broadcasts', 'contacts', 'analytics'].includes(state.route)) {
      if (!userIsTyping()) renderRoute();
    }
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(() => refreshCurrentView().catch(() => {}), 4000);
  }

  async function connectEvents() {
    // On serverless hosts SSE connections look healthy but never receive
    // events emitted by other instances — poll instead.
    try {
      const cfg = await api('/config');
      if (cfg.serverless) { startPolling(); return; }
    } catch { /* fall through to SSE */ }
    await openStream();
  }

  // Each connection needs a fresh one-minute ticket, so reconnect by hand
  // rather than letting EventSource retry the old URL.
  async function openStream() {
    clearTimeout(streamRetry);
    if (es) { es.close(); es = null; }
    if (!state.token) return;
    const retry = () => {
      if (es) { es.close(); es = null; }
      if (!state.token) return;
      if (++sseFailures >= 3) return startPolling();
      streamRetry = setTimeout(openStream, 2000);
    };
    let ticket;
    try { ({ ticket } = await api('/events/ticket', { method: 'POST' })); } catch { return retry(); }
    es = new EventSource('/api/events?ticket=' + encodeURIComponent(ticket));
    es.onopen = () => { sseFailures = 0; };
    es.onerror = retry;
    const refreshInbox = async () => {
      if (state.route !== 'inbox') return;
      await updateInbox().catch(() => {});
    };
    es.addEventListener('message_created', refreshInbox);
    es.addEventListener('conversation_updated', refreshInbox);
    es.addEventListener('message_status', refreshInbox);
    es.addEventListener('broadcast_progress', () => { if (state.route === 'broadcasts') renderRoute(); });
    es.addEventListener('contact_created', () => { if (state.route === 'contacts') renderRoute(); });
  }

  // ---------- Login page ----------
  function renderLogin() {
    $app.innerHTML = `
      <div class="login-wrap">
        <div class="login-card">
          <h1>💬 WhatsApp CRM</h1>
          <div class="sub">Team inbox · Broadcasts · AI agents</div>
          <div id="login-error"></div>
          <form id="login-form">
            <label class="field">Email <input class="input" name="email" type="email" required autocomplete="username" /></label>
            <label class="field">Password <input class="input" name="password" type="password" required autocomplete="current-password" /></label>
            <button class="btn" style="width:100%" type="submit">Sign in</button>
          </form>
          <div class="login-hint">
            <b>Demo accounts</b><br/>
            Admin — admin@example.com / admin123<br/>
            Agent — ava@example.com / agent123<br/>
            Agent — ben@example.com / agent123
          </div>
        </div>
      </div>`;
    document.getElementById('login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        const out = await api('/auth/login', { method: 'POST', body: { email: fd.get('email'), password: fd.get('password') } });
        state.token = out.token; state.user = out.user;
        localStorage.setItem('token', out.token);
        localStorage.setItem('user', JSON.stringify(out.user));
        render();
      } catch (err) {
        document.getElementById('login-error').innerHTML = `<div class="error-box">${esc(err.message)}</div>`;
      }
    });
  }

  // ---------- Shell ----------
  const NAV = [
    ['inbox', '💬', 'Inbox'],
    ['contacts', '👥', 'Contacts'],
    ['broadcasts', '📣', 'Broadcasts'],
    ['templates', '📄', 'Templates'],
    ['ai', '🤖', 'AI Agents'],
    ['training', '🧠', 'Training'],
    ['team', '🧑‍💼', 'Team'],
    ['analytics', '📊', 'Analytics'],
    ['settings', '⚙️', 'Settings'],
  ];

  const STATUS_HINT = {
    online: 'Receiving new chats',
    away: "Away — you won't get new chats, but can still assign",
    offline: "Offline — no new chats and you can't assign",
  };
  const STATUS_CONFIRM = {
    online: 'Go Online? You will start receiving new chat assignments (round-robin).',
    away: "Set yourself Away? You won't be assigned new chats, but you can still reply and assign conversations.",
    offline: "Go Offline? You won't be assigned new chats and you won't be able to assign conversations.",
  };

  // Secondary confirmation before every status change.
  function confirmStatusChange(next) {
    const m = modal(`
      <h3>Change status to ${next.charAt(0).toUpperCase() + next.slice(1)}?</h3>
      <p class="muted" style="margin-bottom:4px">${esc(STATUS_CONFIRM[next] || '')}</p>
      <div class="actions">
        <button class="btn secondary" id="sc-cancel">Cancel</button>
        <button class="btn" id="sc-confirm">Confirm</button>
      </div>`);
    m.querySelector('#sc-cancel').addEventListener('click', () => m.remove());
    m.querySelector('#sc-confirm').addEventListener('click', async () => {
      try {
        const out = await api('/me/status', { method: 'PATCH', body: { status: next } });
        state.user.status = out.status;
        state.user.available = out.available;
        localStorage.setItem('user', JSON.stringify(state.user));
        m.remove();
        toast(`You are now ${next}`);
        renderShell(); renderRoute();
      } catch (err) { toast(err.message, true); }
    });
  }

  function renderShell() {
    if (!state.user.status) state.user.status = state.user.available === 0 ? 'offline' : 'online';
    const isAdmin = state.user.role === 'admin';
    const nav = NAV.filter(([r]) => isAdmin || !['team', 'settings', 'training'].includes(r));
    $app.innerHTML = `
      <div class="shell">
        <aside class="sidebar">
          <div class="brand">💬 WhatsApp CRM</div>
          <nav>
            ${nav.map(([r, icon, label]) => `<a href="#${r}" data-route="${r}" class="${state.route === r ? 'active' : ''}">${icon} ${label}</a>`).join('')}
          </nav>
          <div class="me">
            <div class="name">${esc(state.user.name)}</div>
            <div class="muted">${esc(state.user.role)}</div>
            <div class="status-pills">
              ${[['online', 'Online', 'on'], ['away', 'Away', 'away'], ['offline', 'Offline', 'off']].map(([s, label, dot]) =>
                `<button class="status-pill ${state.user.status === s ? 'active ' + dot : ''}" data-status="${s}"><span class="status-dot ${dot}"></span>${label}</button>`).join('')}
            </div>
            <div class="row" style="margin-top:8px">
              <span class="muted" style="font-size:12px">${STATUS_HINT[state.user.status] || ''}</span>
              <button class="link-btn" id="logout-btn">Sign out</button>
            </div>
          </div>
        </aside>
        <div class="main" id="main"></div>
      </div>
      <button class="sim-fab" id="sim-fab">📱 Simulate customer</button>
      <div id="sim-panel-slot"></div>`;
    document.getElementById('logout-btn').addEventListener('click', logout);
    $app.querySelectorAll('[data-status]').forEach((b) => b.addEventListener('click', () => {
      const next = b.dataset.status;
      if (next === state.user.status) return;
      confirmStatusChange(next);
    }));
    document.getElementById('sim-fab').addEventListener('click', () => { state.simOpen = !state.simOpen; renderSim(); });
    renderSim();
  }

  // ---------- Simulator (sandbox demo tool) ----------
  function renderSim() {
    const slot = document.getElementById('sim-panel-slot');
    if (!slot) return;
    if (!state.simOpen) { slot.innerHTML = ''; return; }
    slot.innerHTML = `
      <div class="sim-panel">
        <h4>📱 Customer simulator</h4>
        <div class="sub">Sends an inbound WhatsApp message through the sandbox webhook — watch it hit the inbox, round-robin and AI auto-reply.</div>
        <label class="field">Phone <input class="input" id="sim-phone" value="${esc(state.simPhone)}" /></label>
        <label class="field">Name <input class="input" id="sim-name" value="${esc(state.simName)}" /></label>
        <label class="field">Message <textarea class="input" id="sim-text" rows="2" placeholder="Type, or paste an image…"></textarea></label>
        <div id="sim-chip"></div>
        <div class="form-row" style="margin-bottom:10px">
          <button class="btn small secondary" id="sim-attach" type="button">🖼 Attach image</button>
          <button class="btn small secondary" id="sim-voice" type="button">🎤 Send voice note</button>
        </div>
        <input type="file" id="sim-file" accept="image/png,image/jpeg,image/webp,image/gif" hidden />
        <button class="btn" style="width:100%" id="sim-send">Send as customer</button>
      </div>`;

    let simAttachment = null; // { file, previewUrl }
    const renderSimChip = () => {
      const chip = document.getElementById('sim-chip');
      if (!simAttachment) { chip.innerHTML = ''; return; }
      chip.innerHTML = `<div class="attach-chip"><img src="${simAttachment.previewUrl}" alt="" />
        <span class="attach-name">${esc(simAttachment.file.name || 'Pasted image')}</span>
        <button class="attach-x" id="sim-chip-x">✕</button></div>`;
      document.getElementById('sim-chip-x').addEventListener('click', () => { simAttachment = null; renderSimChip(); });
    };
    const setSimAttachment = (file) => {
      if (!file) return;
      simAttachment = { file, previewUrl: URL.createObjectURL(file) };
      renderSimChip();
    };
    document.getElementById('sim-attach').addEventListener('click', () => document.getElementById('sim-file').click());
    document.getElementById('sim-file').addEventListener('change', (e) => { setSimAttachment(e.target.files?.[0]); e.target.value = ''; });
    document.getElementById('sim-text').addEventListener('paste', (e) => {
      const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
      if (item) { e.preventDefault(); setSimAttachment(item.getAsFile()); }
    });

    const simSend = async (extra = {}) => {
      const phone = document.getElementById('sim-phone').value.trim();
      const name = document.getElementById('sim-name').value.trim();
      const text = document.getElementById('sim-text').value.trim();
      if (!phone) return toast('Phone is required', true);
      state.simPhone = phone; state.simName = name;
      localStorage.setItem('simPhone', phone); localStorage.setItem('simName', name);
      const body = { phone, name, text, ...extra };
      try {
        if (simAttachment && !extra.media_url) {
          const up = await uploadFile(simAttachment.file);
          body.media_url = up.url;
          body.media_type = up.kind;
        }
        if (!body.text && !body.media_url) return toast('Type a message or attach an image', true);
        await api('/simulator/inbound', { method: 'POST', body });
        document.getElementById('sim-text').value = '';
        simAttachment = null; renderSimChip();
        toast('Inbound message simulated');
      } catch (err) { toast(err.message, true); }
    };
    document.getElementById('sim-send').addEventListener('click', () => simSend());
    document.getElementById('sim-voice').addEventListener('click', () => simSend({ media_url: '/demo-voice.wav', media_type: 'audio' }));
  }

  // ---------- Inbox ----------
  async function loadConversations() {
    const q = state.convFilter === 'all' ? '' : `?filter=${state.convFilter}`;
    state.conversations = await api('/conversations' + q);
  }

  async function loadMessages(convId, markRead = true) {
    // Fetch the conversation detail and its messages together — two round-trips
    // in parallel instead of one after the other, so opening a thread is
    // roughly twice as fast on high-latency (Postgres/serverless) backends.
    const [conv, messages] = await Promise.all([
      api('/conversations/' + convId),
      api(`/conversations/${convId}/messages`),
    ]);
    state.activeConv = conv;
    state.messages = messages;
  }

  function statusBadge(s) {
    return { open: '<span class="badge green">open</span>', pending: '<span class="badge amber">pending</span>', resolved: '<span class="badge gray">resolved</span>' }[s] || '';
  }

  // Channel indicator: WhatsApp is the default so it stays unmarked; other
  // channels get a small prefix icon.
  function channelIcon(channel) {
    if (channel === 'webchat') return '<span class="ch-icon" title="Web chat">💬</span> ';
    return '';
  }

  // SLA badge shows a live "due in Xm" / "overdue Xm" countdown. The data
  // attribute holds the deadline; tickSla() below updates label + color in
  // place on a timer, so nothing has to re-render to keep the clock moving.
  function slaBadgeHtml(sla) {
    if (!sla?.active || !sla.dueAt) return '';
    return `<span class="badge sla-badge" data-sla-due="${sla.dueAt}"></span>`;
  }

  function slaLabel(dueAt) {
    const mins = Math.round((new Date(dueAt).getTime() - Date.now()) / 60000);
    const breached = mins < 0;
    const abs = Math.abs(mins);
    const t = abs >= 60 ? `${Math.floor(abs / 60)}h ${abs % 60}m` : `${abs}m`;
    return { breached, text: breached ? `⏰ Overdue ${t}` : `⏳ SLA ${t}` };
  }

  function tickSla() {
    document.querySelectorAll('[data-sla-due]').forEach((el) => {
      const { breached, text } = slaLabel(el.dataset.slaDue);
      el.textContent = text;
      el.classList.toggle('breached', breached);
      el.classList.toggle('pending', !breached);
    });
  }

  // Rating badge: filled/empty stars up to the score, colored by satisfaction.
  function csatBadgeHtml(conv) {
    if (conv.csat_score == null) {
      return conv.awaiting_csat ? '<span class="badge gray">⭐ survey sent</span>' : '';
    }
    const scale = conv.csat_scale || 5;
    const cls = conv.csat_score >= scale - 1 ? 'green' : conv.csat_score >= Math.ceil(scale / 2) ? 'amber' : 'red';
    return `<span class="badge ${cls}">⭐ ${conv.csat_score}/${scale}</span>`;
  }

  function convListHtml() {
    return state.conversations.map((c) => `
      <button class="conv-item ${c.id === state.activeConvId ? 'active' : ''}" data-conv="${c.id}">
        <div class="top">
          <span class="who">${channelIcon(c.contact_channel)}${esc(c.contact_name || (c.contact_channel === 'webchat' ? 'Web visitor' : '+' + c.wa_id))}</span>
          <span class="when">${fmtTime(c.last_message_at)}</span>
        </div>
        <div class="preview">${esc(c.last_message_preview || '')}</div>
        <div class="meta">
          ${statusBadge(c.status)}
          ${slaBadgeHtml(c.sla)}
          ${csatBadgeHtml(c)}
          ${c.required_skill ? `<span class="badge amber">🏷 ${esc(c.required_skill)}</span>` : ''}
          ${c.ai_enabled ? `<span class="badge purple">🤖 ${esc(c.ai_agent_name || 'AI')}</span>` : ''}
          ${c.assigned_name ? `<span class="badge blue">${esc(c.assigned_name)}</span>` : (!c.ai_enabled ? '<span class="badge gray">unassigned</span>' : '')}
          ${c.unread_count ? `<span class="unread-dot">${c.unread_count}</span>` : ''}
        </div>
      </button>`).join('') || '<div style="padding:20px" class="muted">No conversations yet. Use the simulator to create one!</div>';
  }

  function wireConvList($main) {
    $main.querySelectorAll('[data-conv]').forEach((b) => b.addEventListener('click', () => {
      selectConversation(Number(b.dataset.conv));
    }));
  }

  // Snapshots of what's on screen so background refreshes only touch the DOM
  // when data actually changed (prevents flicker and scroll jumps).
  function metaSnapshotOf(conv) {
    return conv ? JSON.stringify([
      conv.status, conv.assigned_user_id, conv.ai_enabled, conv.ai_agent_id, conv.required_skill,
      conv.session?.withinWindow, conv.session?.reason,
      // dueAt is stable across polls (awaiting_since + target), so it only
      // changes when the clock starts/stops — the live countdown is handled
      // by tickSla, not by re-rendering.
      conv.sla?.active, conv.sla?.dueAt,
      conv.csat_score, conv.awaiting_csat,
    ]) : '';
  }

  function takeSnapshots() {
    state._convJson = JSON.stringify(state.conversations);
    state._msgJson = JSON.stringify(state.messages);
    state._metaJson = metaSnapshotOf(state.activeConv);
  }

  // Team list, templates and canned replies rarely change but are needed to
  // render the inbox synchronously. Fetch them once, then refresh in the
  // background — so clicking a conversation or switching filters doesn't block
  // on three extra round-trips every time (a big win on Postgres/serverless).
  async function ensureInboxRefData() {
    const first = !state.users || !state.templates || !state.canned;
    const load = async () => {
      const [users, templates, canned] = await Promise.all([
        api('/users').catch(() => state.users || []),
        api('/templates').catch(() => state.templates || []),
        api('/canned-replies').catch(() => state.canned || []),
      ]);
      state.users = users; state.templates = templates; state.canned = canned;
    };
    if (first) await load();          // block only when we have nothing to show
    else load().catch(() => {});      // otherwise refresh without blocking
  }

  async function renderInbox($main) {
    await ensureInboxRefData();
    await loadConversations();
    if (state.activeConvId && !state.activeConv) await loadMessages(state.activeConvId).catch(() => { state.activeConvId = null; });
    takeSnapshots();

    const filters = [['all', 'All'], ['mine', 'Mine'], ['unassigned', 'Unassigned'], ['ai', '🤖 AI'], ['mentions', '@ Me'], ['webchat', '💬 Web']];
    $main.innerHTML = `
      <div class="inbox">
        <div class="conv-list">
          <div class="filters">
            ${filters.map(([f, l]) => `<button class="chip ${state.convFilter === f ? 'active' : ''}" data-filter="${f}">${l}</button>`).join('')}
          </div>
          <div class="conv-scroll">${convListHtml()}</div>
        </div>
        <div class="thread-region">${threadAndPanelHtml()}</div>
      </div>`;

    $main.querySelectorAll('[data-filter]').forEach((b) => b.addEventListener('click', async () => {
      state.convFilter = b.dataset.filter; await loadConversations(); renderRoute();
    }));
    wireConvList($main);
    wireThreadPane($main);
    const scroll = $main.querySelector('.thread-msgs');
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
    tickSla();
    if (state.infoOpen) loadExternalData();
  }

  // Markup for the thread column + contact panel (everything to the right of
  // the conversation list). Factored out so it can be re-rendered on its own
  // when switching threads, without rebuilding the whole inbox.
  function threadAndPanelHtml() {
    const thread = state.activeConv ? `
      <div class="thread">
        ${threadHeaderHtml()}
        <div class="thread-msgs">${messagesHtml()}</div>
        ${composerHtml()}
      </div>`
      : state._threadLoading ? `
      <div class="thread"><div class="empty-thread">
        <div class="big">💬</div>
        <div class="thread-spinner"></div>
        <div class="muted">Loading conversation…</div>
      </div></div>`
      : `
      <div class="thread"><div class="empty-thread">
        <div class="big">💬</div>
        <div><b>Select a conversation</b></div>
        <div>or click “📱 Simulate customer” to receive a test message</div>
      </div></div>`;
    const panel = state.activeConv && state.infoOpen ? renderContactPanel() : '';
    return thread + panel;
  }

  function wireThreadPane($main) {
    if (state.activeConv) { wireThreadHeader($main); wireComposer($main); }
  }

  // Re-render only the thread region (thread + contact panel) in place.
  function renderThreadPane($main) {
    const region = $main.querySelector('.thread-region');
    if (!region) return;
    region.innerHTML = threadAndPanelHtml();
    wireThreadPane($main);
    takeSnapshots();
    const scroll = region.querySelector('.thread-msgs');
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
    tickSla();
    if (state.activeConv && state.infoOpen) loadExternalData();
  }

  // Open a conversation with instant feedback: highlight it and show a loading
  // state immediately, then swap in the messages once they arrive — no full
  // inbox rebuild and no refetch of the conversation list.
  async function selectConversation(convId) {
    if (state.activeConvId === convId && state.activeConv) return;
    const $main = document.getElementById('main');
    if (!$main) return;
    state.activeConvId = convId;
    composerMode = 'reply';
    state.activeConv = null;
    state.messages = [];
    state._threadLoading = true;
    // Highlight the selected row without rebuilding the list.
    $main.querySelectorAll('.conv-item').forEach((el) => el.classList.toggle('active', Number(el.dataset.conv) === convId));
    renderThreadPane($main);
    try {
      await loadMessages(convId);
    } catch {
      state.activeConvId = null; state._threadLoading = false;
      renderThreadPane($main);
      return;
    }
    state._threadLoading = false;
    if (state.activeConvId !== convId) return; // user already clicked elsewhere
    renderThreadPane($main);
  }

  // Background refresh for the inbox: updates only the regions whose data
  // changed — never rebuilds the composer or action bar unnecessarily, and
  // preserves the reading position unless the user was already at the bottom.
  async function updateInbox() {
    const $main = document.getElementById('main');
    if (!$main || state.route !== 'inbox') return;
    await loadConversations();
    const convJson = JSON.stringify(state.conversations);
    const listEl = $main.querySelector('.conv-scroll');
    if (listEl && convJson !== state._convJson) {
      state._convJson = convJson;
      listEl.innerHTML = convListHtml();
      wireConvList($main);
    }
    if (!state.activeConvId || !$main.querySelector('.thread-msgs')) return;
    try { await loadMessages(state.activeConvId); } catch { return; }
    const msgJson = JSON.stringify(state.messages);
    const metaJson = metaSnapshotOf(state.activeConv);
    const msgsEl = $main.querySelector('.thread-msgs');
    if (msgsEl && msgJson !== state._msgJson) {
      state._msgJson = msgJson;
      const nearBottom = msgsEl.scrollHeight - msgsEl.scrollTop - msgsEl.clientHeight < 100;
      const prevTop = msgsEl.scrollTop;
      msgsEl.innerHTML = messagesHtml();
      msgsEl.scrollTop = nearBottom ? msgsEl.scrollHeight : prevTop;
    }
    // Only rebuild the action bar when its data actually changed, and never
    // while the user is interacting with the assignment dropdown.
    const activeId = document.activeElement?.id;
    if (metaJson !== state._metaJson && activeId !== 'assign-select') {
      state._metaJson = metaJson;
      const header = $main.querySelector('.thread-header');
      if (header) {
        header.outerHTML = threadHeaderHtml();
        wireThreadHeader($main);
      }
      const panel = $main.querySelector('.contact-panel');
      if (panel) { panel.outerHTML = renderContactPanel(); if (state.infoOpen) loadExternalData(); }
      // Skip while the agent is actively composing, so a session-window flip
      // never wipes an in-progress draft or attachment.
      const composerWrap = $main.querySelector('.composer-wrap');
      if (composerWrap && activeId !== 'composer-input' && !composerAttachment) {
        composerWrap.outerHTML = composerHtml();
        wireComposer($main);
      }
    }
    tickSla();
  }

  // The action bar is built synchronously from the cached team list so it
  // renders complete in one paint (no async fill-in flicker).
  function threadHeaderHtml() {
    const c = state.activeConv;
    const users = (state.users || []).filter((u) => u.is_active);
    return `
        <div class="thread-header">
          <span class="avatar">${initials(c.contact_name)}</span>
          <div class="info">
            <div class="name">${channelIcon(c.contact_channel)}${esc(c.contact_name || (c.contact_channel === 'webchat' ? 'Web visitor' : 'Unknown'))}</div>
            <div class="phone">${c.contact_channel === 'webchat' ? '💬 Web chat' : '+' + esc(c.wa_id)} ${c.contact_tags.map((t) => `<span class="badge gray">${esc(t)}</span>`).join(' ')}</div>
          </div>
          <div class="actions">
            ${statusBadge(c.status)}
            ${slaBadgeHtml(c.sla)}
            ${csatBadgeHtml(c)}
            ${c.required_skill ? `<span class="badge amber">🏷 ${esc(c.required_skill)}</span>` : ''}
            ${c.ai_enabled ? `<span class="badge purple">🤖 ${esc(c.ai_agent_name)}</span>` : ''}
            <select class="input" id="assign-select" style="width:auto;padding:5px 8px" ${state.user.status === 'offline' ? 'disabled title="You are offline — go online or away to assign conversations"' : ''}>
              <option value="">Unassigned</option>
              ${users.map((u) => `<option value="${u.id}" ${u.id === c.assigned_user_id ? 'selected' : ''}>${esc(u.name)}${u.status && u.status !== 'online' ? ' (' + u.status + ')' : ''}</option>`).join('')}
            </select>
            ${state.user.status === 'offline' ? '<span class="badge gray" title="Go online to assign">🔴 offline</span>' : ''}
            <button class="btn small secondary" id="ai-toggle">${c.ai_enabled ? 'Disable AI' : 'Enable AI'}</button>
            ${c.status !== 'resolved'
              ? '<button class="btn small" id="resolve-btn">✓ Resolve</button>'
              : '<button class="btn small secondary" id="reopen-btn">Reopen</button>'}
            <button class="icon-btn" id="info-toggle" title="Contact info & history">ℹ️</button>
          </div>
        </div>
        ${sessionBannerHtml(c.session)}`;
  }

  // WhatsApp only allows free-form replies within 24h of the customer's last
  // message. Warn as it approaches, and block (via the composer swap below)
  // once it's closed — this mirrors a real WhatsApp Business rule, so it
  // applies in sandbox too.
  function sessionBannerHtml(session) {
    if (!session) return '';
    if (!session.withinWindow) {
      const text = session.reason === 'no_session'
        ? "This customer hasn't messaged you yet — WhatsApp requires an approved template to reach them."
        : "This customer's 24-hour reply window has closed — send an approved template to reopen the conversation.";
      return `<div class="session-banner closed">🔒 ${text}</div>`;
    }
    if (session.hoursRemaining < 2) {
      const mins = Math.round(session.hoursRemaining * 60);
      return `<div class="session-banner warn">⏳ Reply window closes in ~${mins} min — after that you'll need a template to reach this customer.</div>`;
    }
    return '';
  }

  function messagesHtml() {
    return (() => {
            let prevKey = null;
            return state.messages.map((m) => {
              if (m.type === 'note') {
                prevKey = 'note';
                const body = esc(m.body).replace(/@([\w.]+)/g, '<b>@$1</b>');
                return `<div class="note-card"><div class="nc-head">🔒 Internal note${m.sender_name ? ' · ' + esc(m.sender_name) : ''}</div><div>${body}</div></div>`;
              }
              if (m.sender_type === 'system' && m.type !== 'auto_reply' && m.type !== 'csat') {
                prevKey = 'sys';
                if (m.body.startsWith('📋')) {
                  return `<div class="handoff-card"><div class="hc-title">📋 Handoff summary</div>${esc(m.body.replace(/^📋 Handoff summary — /, ''))}</div>`;
                }
                return `<div class="sysnote">${esc(m.body)}</div>`;
              }
              const groupKey = m.direction + ':' + (m.sender_user_id || m.ai_agent_id || m.sender_type);
              const first = groupKey !== prevKey;
              prevKey = groupKey;
              const senderLabel = !first ? '' :
                m.type === 'auto_reply' ? '<div class="sender away">🕒 Auto-reply</div>'
                : m.type === 'csat' ? '<div class="sender away">⭐ Survey</div>'
                : m.sender_type === 'ai' ? `<div class="sender ai">🤖 ${esc(m.ai_agent_name || 'AI Agent')}</div>`
                : m.sender_type === 'broadcast' ? '<div class="sender broadcast">📣 Broadcast</div>'
                : m.sender_type === 'agent' && m.sender_name ? `<div class="sender">${esc(m.sender_name)}</div>` : '';
              let msgButtons = [];
              try { msgButtons = JSON.parse(m.buttons || '[]'); } catch { /* ignore */ }
              const stamp = `<span class="stamp">${fmtTime(m.created_at)}${m.direction === 'out' ? ' ' + ticks(m.status) : ''}</span>`;
              const isAudio = m.type === 'audio';
              const media = !m.media_url ? '' : isAudio
                ? `<div class="bubble-audio-row">🎤<audio class="bubble-audio" controls preload="metadata" src="${esc(m.media_url)}"></audio></div>`
                : `<img class="bubble-img" src="${esc(m.media_url)}" alt="" loading="lazy" />`;
              return `<div class="bubble ${m.direction}${first ? ' first' : ''}${media && !isAudio ? ' has-img' : ''}">
                ${senderLabel}
                ${media}
                <div class="msg-text">${esc(m.body)}${stamp}</div>
                ${msgButtons.length ? `<div class="bubble-btns">${msgButtons.map((b) => b.type === 'URL'
                  ? `<a class="bubble-btn" href="${esc(b.url)}" target="_blank" rel="noopener">🔗 ${esc(b.text)}</a>`
                  : `<span class="bubble-btn">↩ ${esc(b.text)}</span>`).join('')}</div>` : ''}
              </div>`;
            }).join('');
          })();
  }

  function composerHtml() {
    const session = state.activeConv?.session;
    if (session && !session.withinWindow) return templateComposerHtml();
    return `
        <div class="composer-wrap">
          <div class="composer-tabs">
            <button class="ctab active" id="tab-reply" data-mode="reply">Reply</button>
            <button class="ctab" id="tab-note" data-mode="note">🔒 Note</button>
          </div>
          <div id="snippet-menu" class="snippet-menu" hidden></div>
          <div id="mention-menu" class="snippet-menu" hidden></div>
          <div id="attach-preview"></div>
          <div class="composer">
            <button class="icon-btn" id="attach-btn" title="Attach an image or audio file (or paste a screenshot)">📎</button>
            <input type="file" id="attach-input" accept="image/png,image/jpeg,image/webp,image/gif,audio/*" hidden />
            <textarea id="composer-input" rows="1" placeholder="Type a reply, / for a snippet, or paste a screenshot… (Enter to send)"></textarea>
            <button class="btn send-btn" id="send-btn" title="Send">➤</button>
          </div>
        </div>`;
  }

  // Fallback composer shown once the 24h session window has closed: only an
  // approved template can reach the customer, so swap the free-text box for
  // a template picker instead of letting the agent hit a send failure.
  function templateComposerHtml() {
    const templates = state.templates || [];
    if (!templates.length) {
      return `<div class="composer-wrap"><div class="session-composer-blocked">No templates available — create one on the Templates page to reach this customer.</div></div>`;
    }
    return `
        <div class="composer-wrap">
          <div class="template-composer">
            <select class="input" id="tc-template" style="width:auto;min-width:200px">
              ${templates.map((t) => `<option value="${t.id}">${esc(t.name)} (${esc(t.language)})</option>`).join('')}
            </select>
            <div id="tc-vars" class="tc-vars"></div>
            <button class="btn small" id="tc-send">Send template</button>
          </div>
        </div>`;
  }

  let composerAttachment = null; // { file, kind, previewUrl }
  let composerMode = 'reply';    // 'reply' | 'note'

  async function uploadFile(file) {
    const res = await fetch('/api/uploads', {
      method: 'POST',
      headers: { 'Content-Type': file.type, Authorization: 'Bearer ' + state.token },
      body: file,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || 'Upload failed');
    return json; // { url, kind }
  }

  function renderAttachPreview() {
    const slot = document.getElementById('attach-preview');
    if (!slot) return;
    if (!composerAttachment) { slot.innerHTML = ''; return; }
    const { kind, previewUrl, file } = composerAttachment;
    slot.innerHTML = `
      <div class="attach-chip">
        ${kind === 'image' ? `<img src="${previewUrl}" alt="" />` : '<span class="attach-icon">🎤</span>'}
        <span class="attach-name">${esc(file.name || (kind === 'image' ? 'Pasted image' : 'Audio'))}</span>
        <button class="attach-x" id="attach-remove" title="Remove">✕</button>
      </div>`;
    document.getElementById('attach-remove').addEventListener('click', () => {
      if (composerAttachment?.previewUrl) URL.revokeObjectURL(composerAttachment.previewUrl);
      composerAttachment = null;
      renderAttachPreview();
    });
  }

  function setComposerAttachment(file) {
    if (!file) return;
    const kind = file.type.startsWith('audio/') ? 'audio' : 'image';
    if (composerAttachment?.previewUrl) URL.revokeObjectURL(composerAttachment.previewUrl);
    composerAttachment = { file, kind, previewUrl: kind === 'image' ? URL.createObjectURL(file) : null };
    renderAttachPreview();
    document.getElementById('composer-input')?.focus();
  }

  // Right-hand panel: who the customer is and the shape of the relationship,
  // so an agent taking over a chat has context at a glance.
  // Live customer-data webhook results, loaded lazily so opening the panel is
  // instant and a slow/absent backend never blocks the UI.
  async function loadExternalData() {
    const el = document.getElementById('cp-external');
    if (!el || el.dataset.loaded === el.dataset.conv) return;
    el.dataset.loaded = el.dataset.conv;
    let out;
    try { out = await api(`/conversations/${el.dataset.conv}/external-data`); } catch { return; }
    if (!out.configured) return;
    const d = out.data || {};
    let rows;
    if (d._error) {
      rows = `<div class="muted" style="font-size:12px">${esc(d._error)} <button class="link-btn" id="cp-ext-retry">retry</button></div>`;
    } else {
      const parts = [];
      if (d.summary) parts.push(`<div class="cp-summary" style="margin-bottom:6px">${esc(d.summary)}</div>`);
      for (const [k, v] of Object.entries(d)) {
        if (k === 'summary' || k.startsWith('_') || v == null) continue;
        if (Array.isArray(v)) {
          parts.push(`<div class="cp-row"><span>${esc(k)}</span><span>${v.length} item(s)</span></div>`);
          v.slice(0, 5).forEach((it) => parts.push(`<div class="muted" style="font-size:12px;padding-left:6px">• ${esc(typeof it === 'object' ? Object.values(it).join(' · ') : it)}</div>`));
        } else if (typeof v !== 'object') {
          parts.push(`<div class="cp-row"><span>${esc(k)}</span><span>${esc(String(v))}</span></div>`);
        }
      }
      rows = parts.join('') || '<div class="muted" style="font-size:12px">No data returned</div>';
    }
    el.innerHTML = `<div class="cp-label">Live account data</div>${rows}`;
    el.hidden = false;
    const retry = document.getElementById('cp-ext-retry');
    if (retry) retry.addEventListener('click', async () => {
      el.dataset.loaded = ''; el.hidden = true;
      try { await api(`/conversations/${el.dataset.conv}/external-data?refresh=1`); } catch { /* ignore */ }
      loadExternalData();
    });
  }

  function renderContactPanel() {
    const c = state.activeConv;
    const msgs = state.messages.filter((m) => m.sender_type !== 'system');
    const inbound = msgs.filter((m) => m.direction === 'in');
    const aiMsgs = msgs.filter((m) => m.sender_type === 'ai');
    const media = msgs.filter((m) => m.media_url);
    const firstMsg = msgs[0];
    const summaries = state.messages.filter((m) => m.sender_type === 'system' && m.body.startsWith('📋'));
    const lastSummary = summaries[summaries.length - 1];
    return `
      <aside class="contact-panel">
        <div style="text-align:center;padding:14px 0 10px">
          <span class="avatar" style="width:64px;height:64px;font-size:22px">${initials(c.contact_name)}</span>
          <div style="font-weight:700;font-size:16px;margin-top:8px">${esc(c.contact_name || 'Unknown')}</div>
          <div class="muted mono">+${esc(c.wa_id)}</div>
          <div style="margin-top:6px">${c.contact_tags.map((t) => `<span class="badge green">${esc(t)}</span>`).join(' ')}</div>
        </div>
        ${(() => {
          const fields = c.fields || [];
          const attrs = c.contact_attributes || {};
          const rows = fields.filter((f) => attrs[f.key]).map((f) => `<div class="cp-row"><span>${esc(f.label)}</span><span>${f.type === 'url' && /^https?:\/\//i.test(attrs[f.key]) ? `<a href="${esc(attrs[f.key])}" target="_blank" rel="noopener">link</a>` : esc(attrs[f.key])}</span></div>`);
          return rows.length ? `<div class="cp-section"><div class="cp-label">Account details</div>${rows.join('')}</div>` : '';
        })()}
        <div class="cp-section" id="cp-external" data-conv="${c.id}" hidden></div>
        ${lastSummary ? `<div class="cp-section"><div class="cp-label">Latest handoff summary</div>
          <div class="cp-summary">${esc(lastSummary.body.replace(/^📋 Handoff summary — /, ''))}</div></div>` : ''}
        <div class="cp-section">
          <div class="cp-label">Conversation</div>
          <div class="cp-row"><span>Status</span><span>${statusBadge(c.status)}</span></div>
          ${c.required_skill ? `<div class="cp-row"><span>Topic</span><span class="badge amber">🏷 ${esc(c.required_skill)}</span></div>` : ''}
          <div class="cp-row"><span>Assigned to</span><span>${esc(c.assigned_name || '—')}</span></div>
          ${c.ai_enabled ? `<div class="cp-row"><span>AI agent</span><span class="badge purple">🤖 ${esc(c.ai_agent_name)}</span></div>` : ''}
          <div class="cp-row"><span>First message</span><span>${firstMsg ? fmtTime(firstMsg.created_at) : '—'}</span></div>
          ${c.csat_score != null ? `<div class="cp-row"><span>Satisfaction</span><span>${csatBadgeHtml(c)}</span></div>
            ${c.csat_comment ? `<div class="cp-summary" style="margin-top:6px">“${esc(c.csat_comment)}”</div>` : ''}` : ''}
        </div>
        <div class="cp-section">
          <div class="cp-label">History (all in this thread)</div>
          <div class="cp-row"><span>Total messages</span><span><b>${msgs.length}</b></span></div>
          <div class="cp-row"><span>From customer</span><span>${inbound.length}</span></div>
          <div class="cp-row"><span>AI replies</span><span>${aiMsgs.length}</span></div>
          <div class="cp-row"><span>Media shared</span><span>${media.length}</span></div>
        </div>
        <div class="cp-section muted" style="font-size:12px">
          Scroll the thread to read the full past conversation — everything the customer, AI, and team exchanged is kept here.
        </div>
      </aside>`;
  }

  // Wire only the action bar (header). Kept separate so background refreshes
  // can rebuild the header without touching the composer, and vice versa.
  function wireThreadHeader($main) {
    const c = state.activeConv;
    const byId = (id) => $main.querySelector('#' + id);

    const sel = byId('assign-select');
    if (sel) sel.addEventListener('change', async () => {
      await api(`/conversations/${c.id}`, { method: 'PATCH', body: { assigned_user_id: sel.value ? Number(sel.value) : null } });
      await loadMessages(c.id); await loadConversations(); renderRoute();
    });

    const aiToggle = byId('ai-toggle');
    if (aiToggle) aiToggle.addEventListener('click', async () => {
      if (c.ai_enabled) {
        await api(`/conversations/${c.id}`, { method: 'PATCH', body: { ai_enabled: false } });
      } else {
        const agents = (await api('/ai-agents')).filter((a) => a.is_active);
        if (!agents.length) return toast('No active AI agents. Create one in the AI Agents page.', true);
        await api(`/conversations/${c.id}`, { method: 'PATCH', body: { ai_enabled: true, ai_agent_id: agents[0].id } });
      }
      await loadMessages(c.id); await loadConversations(); renderRoute();
    });

    const resolveBtn = byId('resolve-btn');
    if (resolveBtn) resolveBtn.addEventListener('click', async () => {
      await api(`/conversations/${c.id}`, { method: 'PATCH', body: { status: 'resolved' } });
      await loadMessages(c.id); await loadConversations(); renderRoute();
    });
    const reopenBtn = byId('reopen-btn');
    if (reopenBtn) reopenBtn.addEventListener('click', async () => {
      await api(`/conversations/${c.id}`, { method: 'PATCH', body: { status: 'open' } });
      await loadMessages(c.id); await loadConversations(); renderRoute();
    });

    const infoToggle = byId('info-toggle');
    if (infoToggle) infoToggle.addEventListener('click', () => {
      state.infoOpen = !state.infoOpen;
      renderRoute();
    });
  }

  function wireComposer($main) {
    const c = state.activeConv;

    // Session window closed: only the template-send mini-form is present.
    if ($main.querySelector('#tc-send')) {
      const select = $main.querySelector('#tc-template');
      const varsWrap = $main.querySelector('#tc-vars');
      const refreshVars = () => {
        const t = (state.templates || []).find((x) => x.id === Number(select.value));
        if (!t) { varsWrap.innerHTML = ''; return; }
        const nVars = Math.max(0, ...[...t.body.matchAll(/\{\{(\d+)\}\}/g)].map((x) => Number(x[1])), 0);
        varsWrap.innerHTML = Array.from({ length: nVars }, (_, i) =>
          `<input class="input tc-var" placeholder="{{${i + 1}}}" />`).join('');
      };
      select.addEventListener('change', refreshVars);
      refreshVars();
      $main.querySelector('#tc-send').addEventListener('click', async () => {
        const btn = $main.querySelector('#tc-send');
        btn.disabled = true;
        try {
          const variables = [...$main.querySelectorAll('.tc-var')].map((i) => i.value);
          await api(`/conversations/${c.id}/send-template`, { method: 'POST', body: { template_id: Number(select.value), variables } });
          toast('Template sent');
          await loadMessages(c.id); await loadConversations(); renderRoute();
        } catch (err) { toast(err.message, true); }
        finally { btn.disabled = false; }
      });
      return;
    }

    const composerInput = document.getElementById('composer-input');
    const send = async () => {
      const input = document.getElementById('composer-input');
      const text = input.value.trim();
      if (composerMode === 'note') {
        if (!text) return;
        try {
          await api(`/conversations/${c.id}/notes`, { method: 'POST', body: { text } });
          input.value = '';
          await loadMessages(c.id); renderRoute();
        } catch (err) { toast(err.message, true); }
        return;
      }
      if (!text && !composerAttachment) return;
      const sendBtn = document.getElementById('send-btn');
      sendBtn.disabled = true;
      try {
        const body = { text };
        if (composerAttachment) {
          const up = await uploadFile(composerAttachment.file);
          body.media_url = up.url;
          body.media_type = up.kind;
        }
        await api(`/conversations/${c.id}/messages`, { method: 'POST', body });
        input.value = '';
        if (composerAttachment?.previewUrl) URL.revokeObjectURL(composerAttachment.previewUrl);
        composerAttachment = null;
        await loadMessages(c.id); await loadConversations(); renderRoute();
      } catch (err) {
        // A session-window flip (customer went quiet for 24h mid-type) is
        // reported clearly by the server — refresh so the template fallback appears.
        toast(err.message, true);
        if (err.message.includes('template')) { await loadMessages(c.id); renderRoute(); }
      }
      finally { const b = document.getElementById('send-btn'); if (b) b.disabled = false; }
    };
    document.getElementById('send-btn').addEventListener('click', send);

    // Reply / Note mode toggle.
    const setMode = (mode) => {
      composerMode = mode;
      $main.querySelector('#tab-reply').classList.toggle('active', mode === 'reply');
      $main.querySelector('#tab-note').classList.toggle('active', mode === 'note');
      $main.querySelector('.composer-wrap').classList.toggle('note-mode', mode === 'note');
      composerInput.placeholder = mode === 'note'
        ? 'Add an internal note (team only). Type @ to tag a teammate…'
        : 'Type a reply, / for a snippet, or paste a screenshot… (Enter to send)';
      if (mode !== 'note' && mentionMenu) closeMentions();
    };
    $main.querySelector('#tab-reply').addEventListener('click', () => setMode('reply'));
    $main.querySelector('#tab-note').addEventListener('click', () => setMode('note'));

    // "/" canned-reply picker.
    const menu = $main.querySelector('#snippet-menu');
    let snippetIdx = 0;
    const closeSnippets = () => { menu.hidden = true; menu.innerHTML = ''; };
    const insertSnippet = (snip) => {
      composerInput.value = (snip.body || '').replaceAll('{{name}}', c.contact_name || 'there');
      closeSnippets();
      composerInput.focus();
    };
    const refreshSnippets = () => {
      const val = composerInput.value;
      if (composerMode !== 'reply' || !val.startsWith('/')) return closeSnippets();
      const q = val.slice(1).toLowerCase();
      const matches = (state.canned || []).filter((s) => s.shortcut.includes(q) || (s.title || '').toLowerCase().includes(q)).slice(0, 6);
      if (!matches.length) return closeSnippets();
      snippetIdx = Math.min(snippetIdx, matches.length - 1);
      menu.innerHTML = matches.map((s, i) => `<div class="snippet-item ${i === snippetIdx ? 'sel' : ''}" data-snip="${s.id}">
        <b>/${esc(s.shortcut)}</b> ${esc(s.title || '')}<div class="snippet-body">${esc((s.body || '').slice(0, 80))}</div></div>`).join('');
      menu.hidden = false;
      menu._matches = matches;
      menu.querySelectorAll('[data-snip]').forEach((el) => el.addEventListener('mousedown', (e) => {
        e.preventDefault();
        insertSnippet(matches.find((s) => s.id === Number(el.dataset.snip)));
      }));
    };

    // "@" mention picker — active in Note mode; suggests teammates to tag.
    const mentionMenu = $main.querySelector('#mention-menu');
    let mentionIdx = 0;
    const STATUS_DOT = { online: 'on', away: 'away', offline: 'off' };
    const closeMentions = () => { mentionMenu.hidden = true; mentionMenu.innerHTML = ''; mentionMenu._matches = null; };
    // Find the "@token" the caret is sitting in (start-of-line or after whitespace,
    // no whitespace between the @ and the caret). Returns { query, start } or null.
    const activeMention = () => {
      const pos = composerInput.selectionStart ?? composerInput.value.length;
      const before = composerInput.value.slice(0, pos);
      const m = before.match(/(?:^|\s)@([\w.]*)$/);
      if (!m) return null;
      return { query: m[1].toLowerCase(), start: pos - m[1].length - 1 };
    };
    const insertMention = (user) => {
      const info = activeMention();
      if (!info) return closeMentions();
      const first = user.name.split(/\s+/)[0];
      const val = composerInput.value;
      const after = val.slice(composerInput.selectionStart ?? val.length);
      const before = val.slice(0, info.start);
      composerInput.value = `${before}@${first} ${after}`;
      const caret = before.length + first.length + 2;
      composerInput.setSelectionRange(caret, caret);
      closeMentions();
      composerInput.focus();
    };
    const refreshMentions = () => {
      if (composerMode !== 'note') return closeMentions();
      const info = activeMention();
      if (!info) return closeMentions();
      const q = info.query;
      const matches = (state.users || [])
        .filter((u) => u.is_active && u.id !== state.user.id)
        .filter((u) => !q || u.name.toLowerCase().includes(q) || (u.email || '').toLowerCase().startsWith(q))
        .slice(0, 6);
      if (!matches.length) return closeMentions();
      mentionIdx = Math.min(mentionIdx, matches.length - 1);
      mentionMenu.innerHTML = matches.map((u, i) => `<div class="snippet-item ${i === mentionIdx ? 'sel' : ''}" data-uid="${u.id}">
        <span class="status-dot ${STATUS_DOT[u.status] || 'off'}"></span> <b>${esc(u.name)}</b>
        <span class="muted" style="font-size:12px">${esc(u.role || '')}${u.status && u.status !== 'online' ? ' · ' + esc(u.status) : ''}</span></div>`).join('');
      mentionMenu.hidden = false;
      mentionMenu._matches = matches;
      mentionMenu.querySelectorAll('[data-uid]').forEach((el) => el.addEventListener('mousedown', (e) => {
        e.preventDefault();
        insertMention(matches.find((u) => u.id === Number(el.dataset.uid)));
      }));
    };

    composerInput.addEventListener('input', () => { snippetIdx = 0; mentionIdx = 0; refreshSnippets(); refreshMentions(); });
    composerInput.addEventListener('keyup', (e) => {
      // Caret moves (arrows/click) don't fire "input", so re-check the mention token.
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) refreshMentions();
    });
    composerInput.addEventListener('click', refreshMentions);
    composerInput.addEventListener('keydown', (e) => {
      if (!mentionMenu.hidden && mentionMenu._matches?.length) {
        if (e.key === 'ArrowDown') { e.preventDefault(); mentionIdx = (mentionIdx + 1) % mentionMenu._matches.length; refreshMentions(); return; }
        if (e.key === 'ArrowUp') { e.preventDefault(); mentionIdx = (mentionIdx - 1 + mentionMenu._matches.length) % mentionMenu._matches.length; refreshMentions(); return; }
        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); insertMention(mentionMenu._matches[mentionIdx]); return; }
        if (e.key === 'Escape') { closeMentions(); return; }
      }
      if (!menu.hidden && menu._matches?.length) {
        if (e.key === 'ArrowDown') { e.preventDefault(); snippetIdx = (snippetIdx + 1) % menu._matches.length; refreshSnippets(); return; }
        if (e.key === 'ArrowUp') { e.preventDefault(); snippetIdx = (snippetIdx - 1 + menu._matches.length) % menu._matches.length; refreshSnippets(); return; }
        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); insertSnippet(menu._matches[snippetIdx]); return; }
        if (e.key === 'Escape') { closeSnippets(); return; }
      }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
    });
    composerInput.addEventListener('blur', () => setTimeout(() => { closeSnippets(); closeMentions(); }, 150));

    // Paste a screenshot / image straight into the reply box.
    composerInput.addEventListener('paste', (e) => {
      const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
      if (item) { e.preventDefault(); setComposerAttachment(item.getAsFile()); }
    });
    document.getElementById('attach-btn').addEventListener('click', () => document.getElementById('attach-input').click());
    document.getElementById('attach-input').addEventListener('change', (e) => {
      if (e.target.files?.[0]) setComposerAttachment(e.target.files[0]);
      e.target.value = '';
    });
    renderAttachPreview();
    setMode(composerMode);
    composerInput.focus();
  }

  function showImportResult(r) {
    const errorsHtml = r.errors?.length
      ? `<div class="cp-label" style="margin-top:14px">Skipped rows</div>
         <div style="max-height:180px;overflow:auto;font-size:12.5px" class="muted">
           ${r.errors.map((e) => `<div>Row ${e.row}: ${esc(e.reason)}</div>`).join('')}
           ${r.skipped > r.errors.length ? `<div>…and ${r.skipped - r.errors.length} more</div>` : ''}
         </div>` : '';
    const m = modal(`
      <h3>Import complete</h3>
      <div class="stat-grid" style="grid-template-columns:repeat(3,1fr);margin-bottom:8px">
        <div class="stat"><div class="num">${r.imported}</div><div class="lbl">New</div></div>
        <div class="stat"><div class="num">${r.updated}</div><div class="lbl">Updated</div></div>
        <div class="stat"><div class="num">${r.skipped}</div><div class="lbl">Skipped</div></div>
      </div>
      <div class="muted">Processed ${r.total} row(s) from your file.</div>
      ${errorsHtml}
      <div class="actions"><button class="btn" id="imp-ok">Done</button></div>`);
    m.querySelector('#imp-ok').addEventListener('click', () => m.remove());
  }

  // ---------- Contacts ----------
  async function renderContacts($main) {
    const [contacts, fields] = await Promise.all([api('/contacts'), api('/contact-fields')]);
    $main.innerHTML = `<div class="page">
      <div class="page-header">
        <div><h2>Contacts</h2><div class="sub">${contacts.length} contacts · tag them to build broadcast audiences</div></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn ghost" id="dl-template">⬇ Template</button>
          <button class="btn ghost" id="import-contacts">⬆ Import CSV / Excel</button>
          <input type="file" id="import-file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden />
          <button class="btn" id="add-contact">+ Add contact</button>
        </div>
      </div>
      <div class="card">
        <table class="table">
          <thead><tr><th>Name</th><th>Phone</th><th>Tags</th><th>Last activity</th><th></th></tr></thead>
          <tbody>
            ${contacts.map((c) => `<tr>
              <td><b>${esc(c.name || '—')}</b>${c.opted_out ? ' <span class="badge red">opted out</span>' : ''}</td>
              <td class="mono">+${esc(c.wa_id)}</td>
              <td>${c.tags.map((t) => `<span class="badge green">${esc(t)}</span>`).join(' ') || '<span class="muted">—</span>'}</td>
              <td class="muted">${fmtTime(c.last_message_at) || 'never'}</td>
              <td style="text-align:right">
                <button class="btn small secondary" data-edit="${c.id}">Edit</button>
                <button class="btn small ghost" data-chat="${c.id}">Chat</button>
              </td>
            </tr>`).join('') || '<tr><td colspan="5" class="muted">No contacts yet</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>`;

    const openEditor = (contact) => {
      const m = modal(`
        <h3>${contact ? 'Edit contact' : 'Add contact'}</h3>
        <label class="field">Name <input class="input" id="ct-name" value="${esc(contact?.name || '')}" /></label>
        <label class="field">Phone (digits, with country code) <input class="input" id="ct-phone" value="${esc(contact?.wa_id || '')}" ${contact ? 'disabled' : ''} /></label>
        <label class="field">Tags (comma separated) <input class="input" id="ct-tags" value="${esc((contact?.tags || []).join(', '))}" placeholder="vip, newsletter" /></label>
        ${fields.length ? `<div class="cp-label" style="margin:10px 0 6px">Custom fields</div>${fields.map((f) => {
          const val = (contact?.attributes || {})[f.key] || '';
          const itype = f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : f.type === 'url' ? 'url' : 'text';
          return `<label class="field">${esc(f.label)} <input class="input ct-attr" data-key="${esc(f.key)}" type="${itype}" value="${esc(val)}" /></label>`;
        }).join('')}` : ''}
        ${contact ? `<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="ct-optout" ${contact.opted_out ? 'checked' : ''}/> Opted out of broadcasts</label>` : ''}
        <div class="actions"><button class="btn secondary" id="ct-cancel">Cancel</button><button class="btn" id="ct-save">Save</button></div>`);
      m.querySelector('#ct-cancel').addEventListener('click', () => m.remove());
      m.querySelector('#ct-save').addEventListener('click', async () => {
        const attributes = {};
        m.querySelectorAll('.ct-attr').forEach((i) => { attributes[i.dataset.key] = i.value.trim(); });
        const body = {
          name: m.querySelector('#ct-name').value.trim(),
          tags: m.querySelector('#ct-tags').value.split(',').map((t) => t.trim()).filter(Boolean),
          attributes,
        };
        try {
          if (contact) {
            body.opted_out = m.querySelector('#ct-optout').checked;
            await api('/contacts/' + contact.id, { method: 'PATCH', body });
          } else {
            body.wa_id = m.querySelector('#ct-phone').value.trim();
            await api('/contacts', { method: 'POST', body });
          }
          m.remove(); renderRoute();
        } catch (err) { toast(err.message, true); }
      });
    };

    document.getElementById('add-contact').addEventListener('click', () => openEditor(null));

    // Download a CSV template (opens in Excel/Sheets) — built client-side so
    // it works with the auth'd session and needs no server round-trip.
    document.getElementById('dl-template').addEventListener('click', () => {
      const csv = [
        'name,phone,tags',
        'John Doe,15551234567,vip;newsletter',
        'Jane Smith,447700900123,',
      ].join('\r\n') + '\r\n';
      const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'contacts-template.csv';
      a.click();
      URL.revokeObjectURL(a.href);
    });

    const importFile = document.getElementById('import-file');
    document.getElementById('import-contacts').addEventListener('click', () => importFile.click());
    importFile.addEventListener('change', async () => {
      const file = importFile.files?.[0];
      importFile.value = '';
      if (!file) return;
      const btn = document.getElementById('import-contacts');
      btn.disabled = true; btn.textContent = 'Importing…';
      try {
        const res = await fetch('/api/contacts/import', {
          method: 'POST',
          headers: { 'Content-Type': file.type || 'application/octet-stream', Authorization: 'Bearer ' + state.token },
          body: file,
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(out.error || 'Import failed');
        showImportResult(out);
        renderRoute();
      } catch (err) { toast(err.message, true); }
      finally { const b = document.getElementById('import-contacts'); if (b) { b.disabled = false; b.textContent = '⬆ Import CSV / Excel'; } }
    });

    $main.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
      openEditor(contacts.find((c) => c.id === Number(b.dataset.edit)));
    }));
    $main.querySelectorAll('[data-chat]').forEach((b) => b.addEventListener('click', async () => {
      const conv = await api('/conversations', { method: 'POST', body: { contact_id: Number(b.dataset.chat) } });
      state.activeConvId = conv.id; state.activeConv = null;
      location.hash = '#inbox';
    }));
  }

  // ---------- Broadcasts ----------
  async function renderBroadcasts($main) {
    const [broadcasts, templates, contacts] = await Promise.all([api('/broadcasts'), api('/templates'), api('/contacts')]);
    const allTags = [...new Set(contacts.flatMap((c) => c.tags))];

    const statusBadges = { draft: 'gray', scheduled: 'amber', sending: 'blue', completed: 'green', cancelled: 'red' };
    $main.innerHTML = `<div class="page">
      <div class="page-header">
        <div><h2>Broadcasts</h2><div class="sub">Send template campaigns to all contacts or a tagged segment</div></div>
        <button class="btn" id="new-bcast">+ New broadcast</button>
      </div>
      <div class="card">
        <table class="table">
          <thead><tr><th>Campaign</th><th>Template</th><th>Audience</th><th>Status</th><th>Progress</th><th>Sent / Delivered / Read</th><th></th></tr></thead>
          <tbody>
            ${broadcasts.map((b) => {
              const s = b.stats || {};
              const done = (s.sent || 0) + (s.delivered || 0) + (s.read || 0) + (s.failed || 0);
              const pct = s.total ? Math.round((done / s.total) * 100) : 0;
              return `<tr>
                <td><b>${esc(b.name)}</b><br/><span class="muted" style="font-size:12px">${b.scheduled_at ? '🕐 ' + esc(b.scheduled_at) + ' UTC' : 'by ' + esc(b.created_by_name || '—')}</span></td>
                <td class="mono">${esc(b.template_name)}</td>
                <td>${b.audience_tag ? `<span class="badge green">${esc(b.audience_tag)}</span>` : 'All contacts'}</td>
                <td><span class="badge ${statusBadges[b.status]}">${b.status}</span></td>
                <td><div class="progress"><div style="width:${pct}%"></div></div><span class="muted" style="font-size:11px">${done}/${s.total || 0}</span></td>
                <td>${s.sent + s.delivered + s.read || 0} / ${(s.delivered || 0) + (s.read || 0)} / ${s.read || 0}${s.failed ? ` <span class="badge red">${s.failed} failed</span>` : ''}</td>
                <td style="text-align:right">
                  ${['draft', 'scheduled'].includes(b.status) ? `<button class="btn small" data-send="${b.id}">Send now</button>` : ''}
                  ${['draft', 'scheduled', 'sending'].includes(b.status) ? `<button class="btn small danger" data-cancel="${b.id}">Cancel</button>` : ''}
                </td>
              </tr>`;
            }).join('') || '<tr><td colspan="7" class="muted">No broadcasts yet</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>`;

    document.getElementById('new-bcast').addEventListener('click', () => {
      if (!templates.length) return toast('Create a template first', true);
      const m = modal(`
        <h3>New broadcast</h3>
        <label class="field">Campaign name <input class="input" id="bc-name" placeholder="July promo blast" /></label>
        <label class="field">Template
          <select class="input" id="bc-template">${templates.map((t) => `<option value="${t.id}">${esc(t.name)} (${esc(t.language)})</option>`).join('')}</select>
        </label>
        <div class="tpl-preview" id="bc-preview"></div>
        <div id="bc-vars"></div>
        <label class="field">Header image URL override (optional — replaces the template's image)
          <input class="input" id="bc-image" placeholder="https://example.com/campaign-banner.jpg" /></label>
        <label class="field">Audience
          <select class="input" id="bc-audience">
            <option value="">All contacts</option>
            ${allTags.map((t) => `<option value="${esc(t)}">Tag: ${esc(t)}</option>`).join('')}
          </select>
        </label>
        <div class="muted" id="bc-count" style="margin-bottom:12px"></div>
        <label class="field">Schedule (optional, UTC) <input class="input" id="bc-schedule" type="datetime-local" /></label>
        <div class="actions">
          <button class="btn secondary" id="bc-cancel">Cancel</button>
          <button class="btn ghost" id="bc-draft">Save draft</button>
          <button class="btn" id="bc-send">${'Send now'}</button>
        </div>`);

      const varInputs = () => [...m.querySelectorAll('[data-var]')].map((i) => i.value);
      const refreshTemplate = () => {
        const t = templates.find((x) => x.id === Number(m.querySelector('#bc-template').value));
        const overrideUrl = m.querySelector('#bc-image').value.trim();
        const imageUrl = overrideUrl || t.header_image_url;
        m.querySelector('#bc-preview').innerHTML = `
          ${imageUrl ? `<img src="${esc(imageUrl)}" alt="" />` : ''}
          <div class="mono muted" style="white-space:pre-wrap">${esc(t.body)}</div>
          ${(t.buttons || []).length ? `<div class="pv-btns">${t.buttons.map((b) =>
            `<div class="pv-btn">${b.type === 'URL' ? '🔗' : '↩'} ${esc(b.text)}</div>`).join('')}</div>` : ''}`;
        const nVars = Math.max(0, ...[...t.body.matchAll(/\{\{(\d+)\}\}/g)].map((x) => Number(x[1])), 0);
        m.querySelector('#bc-vars').innerHTML = Array.from({ length: nVars }, (_, i) =>
          `<label class="field">Variable {{${i + 1}}} <input class="input" data-var placeholder="Value for {{${i + 1}}} — you can use {{name}}" /></label>`).join('');
      };
      const refreshCount = async () => {
        const tag = m.querySelector('#bc-audience').value;
        const { count } = await api('/broadcasts/0/audience-preview' + (tag ? '?tag=' + encodeURIComponent(tag) : ''));
        m.querySelector('#bc-count').textContent = `Audience: ${count} contact(s) (excludes opted-out)`;
      };
      refreshTemplate(); refreshCount();
      m.querySelector('#bc-template').addEventListener('change', refreshTemplate);
      m.querySelector('#bc-image').addEventListener('input', refreshTemplate);
      m.querySelector('#bc-audience').addEventListener('change', refreshCount);
      m.querySelector('#bc-cancel').addEventListener('click', () => m.remove());

      const create = async (sendNow) => {
        const scheduleRaw = m.querySelector('#bc-schedule').value;
        const body = {
          name: m.querySelector('#bc-name').value.trim() || 'Untitled broadcast',
          template_id: Number(m.querySelector('#bc-template').value),
          variables: varInputs(),
          audience_tag: m.querySelector('#bc-audience').value || null,
          scheduled_at: scheduleRaw ? scheduleRaw.replace('T', ' ') + ':00' : null,
          send_now: sendNow,
          header_image_url: m.querySelector('#bc-image').value.trim() || undefined,
        };
        try { await api('/broadcasts', { method: 'POST', body }); m.remove(); toast(sendNow ? 'Broadcast sending 🚀' : 'Broadcast saved'); renderRoute(); }
        catch (err) { toast(err.message, true); }
      };
      m.querySelector('#bc-draft').addEventListener('click', () => create(false));
      m.querySelector('#bc-send').addEventListener('click', () => create(true));
    });

    $main.querySelectorAll('[data-send]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/broadcasts/${b.dataset.send}/send`, { method: 'POST' }); toast('Broadcast sending 🚀'); renderRoute();
    }));
    $main.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/broadcasts/${b.dataset.cancel}/cancel`, { method: 'POST' }); toast('Broadcast cancelled'); renderRoute();
    }));
  }

  // ---------- Templates ----------
  async function renderTemplates($main) {
    const templates = await api('/templates');
    const isAdmin = state.user.role === 'admin';
    const tplBadge = (s) => ({ APPROVED: 'green', PENDING: 'amber', REJECTED: 'red', PAUSED: 'amber' }[s] || 'gray');
    $main.innerHTML = `<div class="page">
      <div class="page-header">
        <div><h2>Message templates</h2><div class="sub">Use {{name}} for the contact's name and {{1}}, {{2}}… for campaign variables. Templates sync with your Meta WhatsApp Business Account.</div></div>
        <div style="display:flex;gap:8px">
          ${isAdmin ? '<button class="btn ghost" id="sync-tpl">⟳ Sync from Meta</button>' : ''}
          <button class="btn" id="new-tpl">+ New template</button>
        </div>
      </div>
      <div class="card">
        <table class="table">
          <thead><tr><th>Name</th><th>Category</th><th>Language</th><th>Body</th><th>Status</th><th></th></tr></thead>
          <tbody>
            ${templates.map((t) => `<tr>
              <td class="mono"><b>${esc(t.name)}</b></td>
              <td><span class="badge ${t.category === 'MARKETING' ? 'purple' : 'blue'}">${t.category}</span></td>
              <td>${esc(t.language)}</td>
              <td style="max-width:380px">${esc(t.body)}
                <div style="margin-top:4px">
                  ${t.header_image_url ? '<span class="badge blue">🖼 image</span>' : ''}
                  ${(t.buttons || []).map((b) => `<span class="badge gray">${b.type === 'URL' ? '🔗' : '↩'} ${esc(b.text)}</span>`).join(' ')}
                </div>
              </td>
              <td><span class="badge ${tplBadge(t.status)}">${esc(t.status)}</span>${t.meta_id ? '<br/><span class="muted" style="font-size:11px">synced to Meta</span>' : ''}</td>
              <td style="text-align:right">${isAdmin ? `
                ${!t.meta_id ? `<button class="btn small ghost" data-submit="${t.id}">Submit to Meta</button>` : ''}
                <button class="btn small danger" data-del="${t.id}">Delete</button>` : ''}</td>
            </tr>`).join('') || '<tr><td colspan="6" class="muted">No templates yet</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>`;

    const syncBtn = document.getElementById('sync-tpl');
    if (syncBtn) syncBtn.addEventListener('click', async () => {
      syncBtn.disabled = true;
      try {
        const { count } = await api('/templates/sync', { method: 'POST' });
        toast(`Synced ${count} template(s) from Meta`);
        renderRoute();
      } catch (err) { toast(err.message, true); syncBtn.disabled = false; }
    });
    $main.querySelectorAll('[data-submit]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const { status } = await api(`/templates/${b.dataset.submit}/submit`, { method: 'POST' });
        toast(`Submitted to Meta — status: ${status}`);
        renderRoute();
      } catch (err) { toast(err.message, true); b.disabled = false; }
    }));

    document.getElementById('new-tpl').addEventListener('click', () => {
      const m = modal(`
        <h3>New template</h3>
        <label class="field">Name <input class="input" id="tp-name" placeholder="summer_sale" /></label>
        <div class="form-row">
          <label class="field">Category
            <select class="input" id="tp-cat"><option>MARKETING</option><option>UTILITY</option><option>AUTHENTICATION</option></select>
          </label>
          <label class="field">Language <input class="input" id="tp-lang" value="en" /></label>
        </div>
        <label class="field">Body <textarea class="input" id="tp-body" rows="4" placeholder="Hi {{name}}! Our summer sale starts {{1}} — up to {{2}} off."></textarea></label>
        <label class="field">Header image URL (optional) <input class="input" id="tp-image" placeholder="https://example.com/banner.jpg" /></label>
        <div style="margin-bottom:6px"><b style="font-size:13px;color:var(--muted)">BUTTONS (up to 3)</b></div>
        <div id="tp-buttons"></div>
        <button class="btn small ghost" id="tp-add-btn" type="button">+ Add button</button>
        <div class="actions"><button class="btn secondary" id="tp-cancel">Cancel</button><button class="btn" id="tp-save">Create</button></div>`);

      const buttonsWrap = m.querySelector('#tp-buttons');
      const addButtonRow = (btn) => {
        if (buttonsWrap.children.length >= 3) return toast('Maximum 3 buttons', true);
        const row = document.createElement('div');
        row.className = 'btn-row';
        row.innerHTML = `
          <select class="input bt-type">
            <option value="QUICK_REPLY" ${btn?.type !== 'URL' ? 'selected' : ''}>Quick reply</option>
            <option value="URL" ${btn?.type === 'URL' ? 'selected' : ''}>Link (URL)</option>
          </select>
          <input class="input bt-text" placeholder="Button text" maxlength="25" value="${esc(btn?.text || '')}" />
          <input class="input bt-url" placeholder="https://…" value="${esc(btn?.url || '')}" style="${btn?.type === 'URL' ? '' : 'display:none'}" />
          <button class="btn small danger bt-del" type="button">✕</button>`;
        row.querySelector('.bt-type').addEventListener('change', (e) => {
          row.querySelector('.bt-url').style.display = e.target.value === 'URL' ? '' : 'none';
        });
        row.querySelector('.bt-del').addEventListener('click', () => row.remove());
        buttonsWrap.appendChild(row);
      };
      m.querySelector('#tp-add-btn').addEventListener('click', () => addButtonRow(null));

      m.querySelector('#tp-cancel').addEventListener('click', () => m.remove());
      m.querySelector('#tp-save').addEventListener('click', async () => {
        const buttons = [...buttonsWrap.querySelectorAll('.btn-row')].map((row) => ({
          type: row.querySelector('.bt-type').value,
          text: row.querySelector('.bt-text').value.trim(),
          url: row.querySelector('.bt-url').value.trim(),
        })).filter((b) => b.text);
        try {
          await api('/templates', { method: 'POST', body: {
            name: m.querySelector('#tp-name').value.trim(),
            category: m.querySelector('#tp-cat').value,
            language: m.querySelector('#tp-lang').value.trim() || 'en',
            body: m.querySelector('#tp-body').value.trim(),
            header_image_url: m.querySelector('#tp-image').value.trim() || undefined,
            buttons,
          } });
          m.remove(); renderRoute();
        } catch (err) { toast(err.message, true); }
      });
    });
    $main.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      try { await api('/templates/' + b.dataset.del, { method: 'DELETE' }); renderRoute(); }
      catch (err) { toast(err.message, true); }
    }));
  }

  // ---------- AI Agents ----------
  async function renderAiAgents($main) {
    const agents = await api('/ai-agents');
    const isAdmin = state.user.role === 'admin';
    $main.innerHTML = `<div class="page">
      <div class="page-header">
        <div><h2>AI Agents</h2><div class="sub">Auto-reply bots powered by Claude — they pick up new chats and hand off to humans when needed</div></div>
        ${isAdmin ? '<button class="btn" id="new-agent">+ New AI agent</button>' : ''}
      </div>
      ${agents.map((a) => `
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap">
            <div>
              <b style="font-size:16px">🤖 ${esc(a.name)}</b>
              ${a.is_active ? '<span class="badge green">active</span>' : '<span class="badge gray">disabled</span>'}
              ${a.auto_assign_new ? '<span class="badge purple">picks up new chats</span>' : ''}
              ${(a.skills || []).length
                ? (a.skills || []).map((s) => `<span class="badge amber">🏷 ${esc(s)}</span>`).join(' ')
                : '<span class="badge gray">generalist</span>'}
              <div class="muted mt" style="max-width:640px;white-space:pre-wrap">${esc(a.system_prompt)}</div>
              <div class="mt">
                <span class="muted">Model:</span> <span class="mono">${esc(a.model)}</span> ·
                <span class="muted">Handoff keywords:</span> ${a.handoff_keywords.map((k) => `<span class="badge amber">${esc(k)}</span>`).join(' ')}
              </div>
            </div>
            ${isAdmin ? `<div style="display:flex;gap:8px">
              <button class="btn small secondary" data-edit="${a.id}">Edit</button>
              <button class="btn small ${a.is_active ? 'danger' : ''}" data-toggle="${a.id}" data-active="${a.is_active}">${a.is_active ? 'Disable' : 'Enable'}</button>
            </div>` : ''}
          </div>
        </div>`).join('') || '<div class="card muted">No AI agents yet</div>'}
      <div class="card" style="background:#fffbea">
        💡 <b>How it works:</b> when a new customer message arrives, its topic is detected from the routing skills (Team page).
        An active auto-pickup agent whose skills match the topic answers first; otherwise a generalist agent does.
        If the customer types a handoff keyword (or the AI decides it can't help), the chat is round-robin assigned to a teammate with the matching skill (falling back to the general pool).
        A human replying always takes over from the AI. Without an Anthropic API key (Settings), a built-in rule-based responder is used so you can demo the flow.
      </div>
    </div>`;

    const openEditor = (agent) => {
      const m = modal(`
        <h3>${agent ? 'Edit AI agent' : 'New AI agent'}</h3>
        <label class="field">Name <input class="input" id="ag-name" value="${esc(agent?.name || '')}" placeholder="Support Bot" /></label>
        <label class="field">System prompt <textarea class="input" id="ag-prompt" rows="6">${esc(agent?.system_prompt || '')}</textarea></label>
        <div class="form-row">
          <label class="field">Model <input class="input" id="ag-model" value="${esc(agent?.model || 'claude-haiku-4-5-20251001')}" /></label>
          <label class="field">Handoff keywords (comma sep.) <input class="input" id="ag-keywords" value="${esc((agent?.handoff_keywords || ['human', 'agent']).join(', '))}" /></label>
        </div>
        <label class="field">Skills (comma separated — leave empty for a generalist that handles any topic)
          <input class="input" id="ag-skills" value="${esc((agent?.skills || []).join(', '))}" placeholder="billing, shipping" /></label>
        <label style="display:flex;gap:8px;align-items:center;margin-bottom:8px">
          <input type="checkbox" id="ag-auto" ${agent ? (agent.auto_assign_new ? 'checked' : '') : 'checked'}/> Automatically pick up new conversations
        </label>
        <div class="actions"><button class="btn secondary" id="ag-cancel">Cancel</button><button class="btn" id="ag-save">Save</button></div>`);
      m.querySelector('#ag-cancel').addEventListener('click', () => m.remove());
      m.querySelector('#ag-save').addEventListener('click', async () => {
        const body = {
          name: m.querySelector('#ag-name').value.trim(),
          system_prompt: m.querySelector('#ag-prompt').value.trim(),
          model: m.querySelector('#ag-model').value.trim(),
          handoff_keywords: m.querySelector('#ag-keywords').value.split(',').map((k) => k.trim()).filter(Boolean),
          auto_assign_new: m.querySelector('#ag-auto').checked,
          skills: m.querySelector('#ag-skills').value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
        };
        try {
          if (agent) await api('/ai-agents/' + agent.id, { method: 'PATCH', body });
          else await api('/ai-agents', { method: 'POST', body });
          m.remove(); renderRoute();
        } catch (err) { toast(err.message, true); }
      });
    };

    const newBtn = document.getElementById('new-agent');
    if (newBtn) newBtn.addEventListener('click', () => openEditor(null));
    $main.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
      openEditor(agents.find((a) => a.id === Number(b.dataset.edit)));
    }));
    $main.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
      await api('/ai-agents/' + b.dataset.toggle, { method: 'PATCH', body: { is_active: b.dataset.active !== '1' } });
      renderRoute();
    }));
  }

  // ---------- Training (knowledge base) ----------
  const SOURCE_ICON = { manual: '✍️', document: '📄', conversation: '💬', url: '🔗' };
  let trainingFilter = 'pending';

  async function uploadKnowledgeFile(file) {
    const res = await fetch('/api/knowledge/upload', {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'text/plain',
        'X-Filename': encodeURIComponent(file.name || 'document.txt'),
        Authorization: 'Bearer ' + state.token,
      },
      body: file,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || 'Upload failed');
    return json;
  }

  async function renderTraining($main) {
    const [{ entries, counts }, settings] = await Promise.all([
      api('/knowledge?status=' + trainingFilter),
      api('/knowledge-settings'),
    ]);
    const tab = (key, label) => `<button class="ctab ${trainingFilter === key ? 'active' : ''}" data-kfilter="${key}">${label}${counts[key] ? ` (${counts[key]})` : ''}</button>`;

    $main.innerHTML = `<div class="page">
      <div class="page-header">
        <div><h2>🧠 Training</h2><div class="sub">Teach the AI from your own material. Entries are reviewed before they ground automated replies.</div></div>
      </div>

      <div class="train-grid">
        <div class="card">
          <b>📄 Upload documents</b>
          <div class="muted mt" style="font-size:12.5px">Plain text, Markdown or CSV. CSV with <span class="mono">question,answer</span> columns becomes one entry per row. (PDF/Word: paste the text below.)</div>
          <input type="file" id="kb-file" accept=".txt,.md,.csv,text/plain,text/markdown,text/csv" multiple hidden />
          <button class="btn small mt" id="kb-upload-btn">Choose files…</button>
        </div>
        <div class="card">
          <b>💬 Mine conversations</b>
          <div class="muted mt" style="font-size:12.5px">Extract question→answer pairs from your resolved chats — the answers your team already gave.</div>
          <button class="btn small mt" id="kb-mine-btn">Mine resolved chats</button>
        </div>
        <div class="card">
          <b>🔗 Add a web page</b>
          <div class="muted mt" style="font-size:12.5px">Fetch a help-center / FAQ page and chunk its text.</div>
          <div class="composer mt" style="border:none;padding:0">
            <input class="input" id="kb-url" placeholder="https://help.example.com/faq" />
            <button class="btn small" id="kb-url-btn">Add</button>
          </div>
        </div>
        <div class="card">
          <b>✍️ Add manually</b>
          <div class="muted mt" style="font-size:12.5px">Write a single FAQ answer or note.</div>
          <button class="btn small mt" id="kb-manual-btn">New entry</button>
        </div>
      </div>

      <div class="card" style="background:#fffbea">
        🔎 <b>Test retrieval</b> — see what the AI would pull for a customer question (searches active entries only).
        <div class="composer mt" style="border:none;padding:0">
          <input class="input" id="kb-test" placeholder="e.g. how long does shipping take?" />
          <button class="btn small" id="kb-test-btn">Search</button>
        </div>
        <div id="kb-test-out"></div>
      </div>

      <div class="composer-tabs" style="margin:16px 0 4px">
        ${tab('pending', 'Pending review')}${tab('active', 'Active')}${tab('archived', 'Archived')}${tab('all', 'All')}
      </div>

      ${entries.length ? entries.map((e) => `
        <div class="card kb-card">
          <div style="flex:1;min-width:0">
            <div>${SOURCE_ICON[e.source_type] || '•'} ${e.title ? `<b>${esc(e.title)}</b>` : '<span class="muted">(no title)</span>'}
              <span class="badge ${e.status === 'active' ? 'green' : e.status === 'pending' ? 'amber' : 'gray'}">${e.status}</span>
              ${e.source_ref ? `<span class="muted" style="font-size:12px">· ${esc(String(e.source_ref)).slice(0, 60)}</span>` : ''}
            </div>
            <div class="muted mt" style="white-space:pre-wrap;font-size:13px">${esc(e.content).slice(0, 400)}${e.content.length > 400 ? '…' : ''}</div>
          </div>
          <div class="kb-actions">
            ${e.status !== 'active' ? `<button class="btn small" data-kb-approve="${e.id}">✓ Approve</button>` : ''}
            ${e.status === 'active' ? `<button class="btn small secondary" data-kb-archive="${e.id}">Archive</button>` : ''}
            <button class="btn small secondary" data-kb-edit="${e.id}">Edit</button>
            <button class="btn small danger" data-kb-del="${e.id}">Delete</button>
          </div>
        </div>`).join('') : `<div class="card muted">No ${trainingFilter === 'all' ? '' : trainingFilter + ' '}entries yet. Add some above — new material lands in “Pending review” for you to approve.</div>`}

      <div class="card mt">
        <b>⚙️ Embeddings provider</b>
        <div class="muted mt" style="font-size:12.5px">How entries are matched to questions. <b>Local</b> needs no key and works out of the box; a provider gives higher-quality semantic matching.</div>
        <div class="form-row mt">
          <label class="field">Provider
            <select class="input" id="kb-provider">
              <option value="local" ${settings.provider === 'local' ? 'selected' : ''}>Local (built-in, no key)</option>
              <option value="voyage" ${settings.provider === 'voyage' ? 'selected' : ''}>Voyage AI</option>
              <option value="openai" ${settings.provider === 'openai' ? 'selected' : ''}>OpenAI</option>
            </select></label>
          <label class="field">API key ${settings.has_key ? '<span class="muted">(set — leave blank to keep)</span>' : ''}
            <input class="input" id="kb-key" type="password" placeholder="${settings.has_key ? '••••••••' : 'Paste provider API key'}" /></label>
        </div>
        <button class="btn small" id="kb-settings-save">Save provider</button>
      </div>
    </div>`;

    $main.querySelectorAll('[data-kfilter]').forEach((b) => b.addEventListener('click', () => { trainingFilter = b.dataset.kfilter; renderRoute(); }));

    // Ingestion actions
    const fileInput = document.getElementById('kb-file');
    document.getElementById('kb-upload-btn').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const files = [...fileInput.files];
      if (!files.length) return;
      try {
        let total = 0;
        for (const f of files) { const r = await uploadKnowledgeFile(f); total += r.added || 0; }
        toast(`Added ${total} entr${total === 1 ? 'y' : 'ies'} — review them in Pending`);
        trainingFilter = 'pending'; renderRoute();
      } catch (err) { toast(err.message, true); }
    });

    document.getElementById('kb-mine-btn').addEventListener('click', async (e) => {
      e.target.disabled = true; e.target.textContent = 'Mining…';
      try {
        const r = await api('/knowledge/mine', { method: 'POST' });
        toast(r.added ? `Mined ${r.added} Q&A pair${r.added === 1 ? '' : 's'} — review in Pending` : 'No new Q&A pairs found in resolved chats');
        trainingFilter = 'pending'; renderRoute();
      } catch (err) { toast(err.message, true); e.target.disabled = false; e.target.textContent = 'Mine resolved chats'; }
    });

    const urlBtn = document.getElementById('kb-url-btn');
    urlBtn.addEventListener('click', async () => {
      const url = document.getElementById('kb-url').value.trim();
      if (!url) return;
      urlBtn.disabled = true;
      try {
        const r = await api('/knowledge/url', { method: 'POST', body: { url } });
        toast(`Added ${r.added} entr${r.added === 1 ? 'y' : 'ies'} from the page — review in Pending`);
        trainingFilter = 'pending'; renderRoute();
      } catch (err) { toast(err.message, true); urlBtn.disabled = false; }
    });

    document.getElementById('kb-manual-btn').addEventListener('click', () => openKnowledgeEditor(null));

    // Test retrieval
    const testBtn = document.getElementById('kb-test-btn');
    const runTest = async () => {
      const q = document.getElementById('kb-test').value.trim();
      const out = document.getElementById('kb-test-out');
      if (!q) return;
      out.innerHTML = '<div class="muted mt">Searching…</div>';
      try {
        const { hits } = await api('/knowledge/search', { method: 'POST', body: { q } });
        out.innerHTML = hits.length
          ? hits.map((h) => `<div class="kb-hit"><span class="badge ${h.score >= 0.4 ? 'green' : 'gray'}">${h.score}</span> ${h.title ? '<b>' + esc(h.title) + '</b> — ' : ''}${esc(h.content).slice(0, 200)}</div>`).join('')
          : '<div class="muted mt">No active entries matched. Approve some entries first, or lower the wording overlap.</div>';
      } catch (err) { out.innerHTML = `<div class="error-box mt">${esc(err.message)}</div>`; }
    };
    testBtn.addEventListener('click', runTest);
    document.getElementById('kb-test').addEventListener('keydown', (e) => { if (e.key === 'Enter') runTest(); });

    // Entry actions
    $main.querySelectorAll('[data-kb-approve]').forEach((b) => b.addEventListener('click', async () => {
      try { await api('/knowledge/' + b.dataset.kbApprove, { method: 'PATCH', body: { status: 'active' } }); toast('Approved — now grounding AI replies'); renderRoute(); }
      catch (err) { toast(err.message, true); }
    }));
    $main.querySelectorAll('[data-kb-archive]').forEach((b) => b.addEventListener('click', async () => {
      try { await api('/knowledge/' + b.dataset.kbArchive, { method: 'PATCH', body: { status: 'archived' } }); renderRoute(); }
      catch (err) { toast(err.message, true); }
    }));
    $main.querySelectorAll('[data-kb-edit]').forEach((b) => b.addEventListener('click', () => openKnowledgeEditor(entries.find((e) => e.id === Number(b.dataset.kbEdit)))));
    $main.querySelectorAll('[data-kb-del]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Delete this knowledge entry?')) return;
      try { await api('/knowledge/' + b.dataset.kbDel, { method: 'DELETE' }); renderRoute(); }
      catch (err) { toast(err.message, true); }
    }));

    document.getElementById('kb-settings-save').addEventListener('click', async () => {
      const provider = document.getElementById('kb-provider').value;
      const key = document.getElementById('kb-key').value;
      try {
        await api('/knowledge-settings', { method: 'PUT', body: { provider, ...(key ? { api_key: key } : {}) } });
        toast('Embeddings provider saved'); renderRoute();
      } catch (err) { toast(err.message, true); }
    });
  }

  function openKnowledgeEditor(entry) {
    const m = modal(`
      <h3>${entry ? 'Edit knowledge entry' : 'New knowledge entry'}</h3>
      <label class="field">Title / question (optional) <input class="input" id="kb-e-title" value="${esc(entry?.title || '')}" placeholder="How long does shipping take?" /></label>
      <label class="field">Content / answer <textarea class="input" id="kb-e-content" rows="6" placeholder="Standard shipping takes 3–5 business days and is free over $50.">${esc(entry?.content || '')}</textarea></label>
      ${entry ? '' : '<div class="muted" style="font-size:12px;margin-bottom:8px">Saved as “pending” — approve it to start grounding replies.</div>'}
      <div class="actions"><button class="btn secondary" id="kb-e-cancel">Cancel</button><button class="btn" id="kb-e-save">Save</button></div>`);
    m.querySelector('#kb-e-cancel').addEventListener('click', () => m.remove());
    m.querySelector('#kb-e-save').addEventListener('click', async () => {
      const title = m.querySelector('#kb-e-title').value.trim();
      const content = m.querySelector('#kb-e-content').value.trim();
      if (!content) return toast('Content is required', true);
      try {
        if (entry) await api('/knowledge/' + entry.id, { method: 'PATCH', body: { title, content } });
        else await api('/knowledge', { method: 'POST', body: { title, content } });
        m.remove(); renderRoute();
      } catch (err) { toast(err.message, true); }
    });
  }

  // ---------- Team ----------
  async function renderTeam($main) {
    const [users, skills] = await Promise.all([api('/users'), api('/skills')]);
    $main.innerHTML = `<div class="page">
      <div class="page-header">
        <div><h2>Team</h2><div class="sub">Staff sign in to reply. New chats route by skill, then round-robin within the matching pool.</div></div>
        <button class="btn" id="new-user">+ Add teammate</button>
      </div>
      <div class="card">
        <table class="table">
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Skills</th><th>Account</th><th>Presence</th><th></th></tr></thead>
          <tbody>
            ${users.map((u) => {
              const st = u.status || (u.available ? 'online' : 'offline');
              const stBadge = { online: '<span class="badge green">🟢 online</span>', away: '<span class="badge amber">🟡 away</span>', offline: '<span class="badge gray">🔴 offline</span>' }[st];
              return `<tr>
              <td><span class="avatar" style="width:28px;height:28px;font-size:11px">${initials(u.name)}</span> <b>${esc(u.name)}</b></td>
              <td class="muted">${esc(u.email)}</td>
              <td><span class="badge ${u.role === 'admin' ? 'purple' : 'blue'}">${u.role}</span></td>
              <td>${(u.skills || []).map((s) => `<span class="badge amber">${esc(s)}</span>`).join(' ') || '<span class="muted">generalist</span>'}</td>
              <td>${u.is_active ? '<span class="badge green">active</span>' : '<span class="badge red">disabled</span>'}</td>
              <td>${u.is_active ? stBadge : '<span class="muted">—</span>'}${st === 'online' && u.is_active ? '' : '<div class="muted" style="font-size:11px">not in round-robin</div>'}</td>
              <td style="text-align:right"><button class="btn small secondary" data-edit="${u.id}">Edit</button></td>
            </tr>`; }).join('')}
          </tbody>
        </table>
      </div>
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
          <div><b>Routing skills</b><div class="muted" style="font-size:12.5px">Incoming messages are matched against these keywords and routed to teammates (or AI agents) with the skill</div></div>
          <button class="btn small" id="new-skill">+ Add skill</button>
        </div>
        <table class="table">
          <thead><tr><th>Skill</th><th>Keywords</th><th>Team members</th><th></th></tr></thead>
          <tbody>
            ${skills.map((s) => `<tr>
              <td><span class="badge amber">🏷 ${esc(s.name)}</span></td>
              <td style="max-width:420px">${s.keywords.map((k) => `<span class="badge gray">${esc(k)}</span>`).join(' ')}</td>
              <td>${users.filter((u) => (u.skills || []).includes(s.name)).map((u) => esc(u.name)).join(', ') || '<span class="muted">nobody — falls back to general pool</span>'}</td>
              <td style="text-align:right">
                <button class="btn small secondary" data-skill-edit="${s.id}">Edit</button>
                <button class="btn small danger" data-skill-del="${s.id}">Delete</button>
              </td>
            </tr>`).join('') || '<tr><td colspan="4" class="muted">No skills defined — all chats use the general round-robin pool</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>`;

    const openSkillEditor = (skill) => {
      const m = modal(`
        <h3>${skill ? 'Edit skill' : 'Add routing skill'}</h3>
        <label class="field">Name <input class="input" id="sk-name" value="${esc(skill?.name || '')}" ${skill ? 'disabled' : ''} placeholder="billing" /></label>
        <label class="field">Keywords (comma separated) <textarea class="input" id="sk-keywords" rows="3" placeholder="invoice, payment, refund">${esc((skill?.keywords || []).join(', '))}</textarea></label>
        <div class="actions"><button class="btn secondary" id="sk-cancel">Cancel</button><button class="btn" id="sk-save">Save</button></div>`);
      m.querySelector('#sk-cancel').addEventListener('click', () => m.remove());
      m.querySelector('#sk-save').addEventListener('click', async () => {
        const keywords = m.querySelector('#sk-keywords').value.split(',').map((k) => k.trim()).filter(Boolean);
        try {
          if (skill) await api('/skills/' + skill.id, { method: 'PATCH', body: { keywords } });
          else await api('/skills', { method: 'POST', body: { name: m.querySelector('#sk-name').value.trim(), keywords } });
          m.remove(); renderRoute();
        } catch (err) { toast(err.message, true); }
      });
    };
    document.getElementById('new-skill').addEventListener('click', () => openSkillEditor(null));
    $main.querySelectorAll('[data-skill-edit]').forEach((b) => b.addEventListener('click', () => {
      openSkillEditor(skills.find((s) => s.id === Number(b.dataset.skillEdit)));
    }));
    $main.querySelectorAll('[data-skill-del]').forEach((b) => b.addEventListener('click', async () => {
      try { await api('/skills/' + b.dataset.skillDel, { method: 'DELETE' }); renderRoute(); }
      catch (err) { toast(err.message, true); }
    }));

    const openEditor = (user) => {
      const m = modal(`
        <h3>${user ? 'Edit teammate' : 'Add teammate'}</h3>
        <label class="field">Name <input class="input" id="us-name" value="${esc(user?.name || '')}" /></label>
        ${user ? '' : '<label class="field">Email <input class="input" id="us-email" type="email" /></label>'}
        <label class="field">${user ? 'New password (leave blank to keep)' : 'Password'} <input class="input" id="us-pass" type="password" /></label>
        <label class="field">Role
          <select class="input" id="us-role">
            <option value="agent" ${user?.role === 'agent' ? 'selected' : ''}>Agent</option>
            <option value="admin" ${user?.role === 'admin' ? 'selected' : ''}>Admin</option>
          </select>
        </label>
        <label class="field">Skills (comma separated${skills.length ? ' — available: ' + skills.map((s) => esc(s.name)).join(', ') : ''})
          <input class="input" id="us-skills" value="${esc((user?.skills || []).join(', '))}" placeholder="billing, shipping" /></label>
        ${user ? `
          <label style="display:flex;gap:8px;align-items:center;margin-bottom:6px"><input type="checkbox" id="us-active" ${user.is_active ? 'checked' : ''}/> Account active</label>
          <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="us-avail" ${user.available ? 'checked' : ''}/> Available for round-robin</label>` : ''}
        <div class="actions"><button class="btn secondary" id="us-cancel">Cancel</button><button class="btn" id="us-save">Save</button></div>`);
      m.querySelector('#us-cancel').addEventListener('click', () => m.remove());
      m.querySelector('#us-save').addEventListener('click', async () => {
        const skillList = m.querySelector('#us-skills').value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        try {
          if (user) {
            await api('/users/' + user.id, { method: 'PATCH', body: {
              name: m.querySelector('#us-name').value.trim(),
              role: m.querySelector('#us-role').value,
              is_active: m.querySelector('#us-active').checked,
              available: m.querySelector('#us-avail').checked,
              password: m.querySelector('#us-pass').value || undefined,
              skills: skillList,
            } });
          } else {
            await api('/users', { method: 'POST', body: {
              name: m.querySelector('#us-name').value.trim(),
              email: m.querySelector('#us-email').value.trim(),
              password: m.querySelector('#us-pass').value,
              role: m.querySelector('#us-role').value,
              skills: skillList,
            } });
          }
          m.remove(); renderRoute();
        } catch (err) { toast(err.message, true); }
      });
    };
    document.getElementById('new-user').addEventListener('click', () => openEditor(null));
    $main.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
      openEditor(users.find((u) => u.id === Number(b.dataset.edit)));
    }));
  }

  // ---------- Analytics ----------
  function fmtDuration(secs) {
    if (secs == null) return '—';
    if (secs < 60) return `${secs}s`;
    const m = Math.round(secs / 60);
    if (m < 60) return `${m}m`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
  }

  async function renderAnalytics($main) {
    const { counters, perAgent, daily, sla, csat } = await api('/analytics');
    const maxDaily = Math.max(1, ...daily.map((d) => Math.max(d.inbound, d.outbound)));
    const slaCard = sla ? `
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px">
          <b>Service levels</b>
          <span class="muted" style="font-size:12.5px">${sla.enabled ? `Target: respond within ${sla.target_minutes} min` : 'SLA tracking is off — enable it in Settings'}</span>
        </div>
        <div class="stat-grid mt">
          <div class="stat"><div class="num">${fmtDuration(sla.avg_first_response_seconds)}</div><div class="lbl">Avg first response</div></div>
          <div class="stat"><div class="num">${sla.within_target_pct == null ? '—' : sla.within_target_pct + '%'}</div><div class="lbl">Within target (${sla.responded_count} chats)</div></div>
          <div class="stat"><div class="num">${fmtDuration(sla.avg_resolution_seconds)}</div><div class="lbl">Avg resolution (${sla.resolved_count})</div></div>
          <div class="stat"><div class="num" style="color:${sla.open_breaches ? 'var(--danger)' : 'var(--green-dark)'}">${sla.open_breaches}</div><div class="lbl">Open SLA breaches</div></div>
        </div>
      </div>` : '';
    const maxCsat = csat ? Math.max(1, ...(csat.distribution || []).map((d) => d.c)) : 1;
    const csatCard = csat ? `
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px">
          <b>Customer satisfaction (CSAT)</b>
          <span class="muted" style="font-size:12.5px">${csat.enabled ? `1–${csat.scale} rating on resolution` : 'CSAT is off — enable it in Settings'}</span>
        </div>
        <div class="stat-grid mt">
          <div class="stat"><div class="num">${csat.avg_score == null ? '—' : csat.avg_score + ' / ' + csat.scale}</div><div class="lbl">Average score</div></div>
          <div class="stat"><div class="num">${csat.responses}</div><div class="lbl">Ratings received</div></div>
          <div class="stat"><div class="num">${csat.surveys_sent ? Math.round((csat.responses / csat.surveys_sent) * 100) + '%' : '—'}</div><div class="lbl">Response rate</div></div>
        </div>
        ${(csat.distribution || []).length ? `<div class="mt">
          ${csat.distribution.map((d) => `<div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
            <span style="width:40px" class="muted">${d.score}★</span>
            <div style="flex:1;background:#eef;border-radius:4px;overflow:hidden;height:16px"><div style="width:${(d.c / maxCsat) * 100}%;height:100%;background:var(--green)"></div></div>
            <span style="width:30px;text-align:right" class="muted">${d.c}</span>
          </div>`).join('')}
        </div>` : '<div class="muted mt">No ratings yet</div>'}
      </div>` : '';
    $main.innerHTML = `<div class="page">
      <div class="page-header"><div><h2>Analytics</h2><div class="sub">Live overview of inbox and campaign activity</div></div></div>
      ${slaCard}
      ${csatCard}
      <div class="stat-grid">
        <div class="stat"><div class="num">${counters.contacts}</div><div class="lbl">Contacts</div></div>
        <div class="stat"><div class="num">${counters.conversations_open}</div><div class="lbl">Open conversations</div></div>
        <div class="stat"><div class="num">${counters.messages_in_24h}</div><div class="lbl">Inbound (24h)</div></div>
        <div class="stat"><div class="num">${counters.messages_out_24h}</div><div class="lbl">Outbound (24h)</div></div>
        <div class="stat"><div class="num">${counters.ai_replies_24h}</div><div class="lbl">AI replies (24h)</div></div>
        <div class="stat"><div class="num">${counters.broadcasts_completed}</div><div class="lbl">Broadcasts completed</div></div>
      </div>
      <div class="card">
        <b>Messages per day (last 14 days)</b>
        <div class="bar-chart">
          ${daily.map((d) => `
            <div class="bar-col">
              <div class="bars">
                <div class="bar in" style="height:${(d.inbound / maxDaily) * 100}%" title="${d.inbound} inbound"></div>
                <div class="bar out" style="height:${(d.outbound / maxDaily) * 100}%" title="${d.outbound} outbound"></div>
              </div>
              <div class="lbl">${d.day.slice(5)}</div>
            </div>`).join('') || '<div class="muted">No message activity yet</div>'}
        </div>
        <div class="legend">
          <span><span class="sw" style="background:var(--green)"></span>Inbound</span>
          <span><span class="sw" style="background:#53bdeb"></span>Outbound</span>
        </div>
      </div>
      <div class="card">
        <b>Open chats per teammate</b>
        <table class="table mt">
          <thead><tr><th>Teammate</th><th>Open chats</th></tr></thead>
          <tbody>${perAgent.map((a) => `<tr><td>${esc(a.name)}</td><td>${a.open_chats}</td></tr>`).join('')}</tbody>
        </table>
      </div>
    </div>`;
  }

  // ---------- Settings ----------
  const TIMEZONES = [
    'UTC', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
    'America/Sao_Paulo', 'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Europe/Moscow',
    'Africa/Cairo', 'Africa/Johannesburg', 'Asia/Dubai', 'Asia/Karachi', 'Asia/Kolkata',
    'Asia/Dhaka', 'Asia/Bangkok', 'Asia/Jakarta', 'Asia/Singapore', 'Asia/Shanghai',
    'Asia/Tokyo', 'Asia/Seoul', 'Australia/Sydney', 'Pacific/Auckland',
  ];
  const DAY_ORDER = [['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'], ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday']];

  async function renderSettings($main) {
    const [s, bh, holidays, optOut, slaCfg, csatCfg, canned, contactFields] = await Promise.all([api('/settings'), api('/business-hours'), api('/holidays'), api('/opt-out-settings'), api('/sla-settings'), api('/csat-settings'), api('/canned-replies'), api('/contact-fields')]);
    $main.innerHTML = `<div class="page">
      <div class="page-header"><div><h2>Settings</h2><div class="sub">WhatsApp Cloud API & AI configuration</div></div></div>
      <div class="card">
        <h3 style="margin-bottom:12px">Mode</h3>
        <label style="display:flex;gap:8px;align-items:center">
          <input type="checkbox" id="st-sandbox" ${s.sandbox_mode ? 'checked' : ''}/>
          <b>Sandbox mode</b> — simulate WhatsApp locally (no Meta account needed). Uncheck to send via the real Cloud API.
        </label>
      </div>
      <div class="card">
        <h3 style="margin-bottom:12px">WhatsApp Cloud API (live mode)</h3>
        <label class="field">Phone Number ID <input class="input" id="st-phoneid" value="${esc(s.wa_phone_number_id)}" placeholder="e.g. 123456789012345" /></label>
        <label class="field">WhatsApp Business Account (WABA) ID — needed for template sync <input class="input" id="st-wabaid" value="${esc(s.wa_waba_id)}" placeholder="e.g. 987654321098765" /></label>
        <label class="field">Access token ${s.wa_access_token_set ? '<span class="badge green">set</span>' : '<span class="badge gray">not set</span>'}
          <input class="input" id="st-token" type="password" placeholder="Paste a new token to replace" /></label>
        <label class="field">Webhook verify token <input class="input" id="st-verify" value="${esc(s.wa_verify_token)}" placeholder="Any secret string; also enter it in Meta's webhook config" /></label>
        <label class="field">App secret ${s.wa_app_secret_set ? '<span class="badge green">set</span>' : '<span class="badge red">not set — anyone can post fake messages to your webhook</span>'}
          <input class="input" id="st-appsecret" type="password" placeholder="Meta app dashboard → App settings → Basic → App secret" /></label>
        <div class="muted">Point Meta's webhook to <span class="mono">https://your-domain/webhook/whatsapp</span></div>
      </div>
      <div class="card">
        <h3 style="margin-bottom:12px">AI (Anthropic)</h3>
        <label class="field">Anthropic API key ${s.anthropic_api_key_set ? '<span class="badge green">set</span>' : '<span class="badge gray">not set — rule-based fallback in use</span>'}
          <input class="input" id="st-anthropic" type="password" placeholder="sk-ant-…" /></label>
      </div>
      <div class="card">
        <h3 style="margin-bottom:4px">Live customer data webhook</h3>
        <div class="muted" style="margin-bottom:12px">Optional. The CRM POSTs <span class="mono">{ wa_id, name }</span> to this URL and shows the JSON it returns (account, orders, balance…) in the contact panel — and gives it to AI agents so they answer from real data. Connect Shopify, your billing system, or any custom endpoint.</div>
        <label class="field">Webhook URL <input class="input" id="st-datawebhook" value="${esc(s.data_webhook_url)}" placeholder="https://your-backend.example.com/whatsapp-lookup" /></label>
        <label class="field">Shared secret ${s.data_webhook_secret_set ? '<span class="badge green">set</span>' : '<span class="badge gray">optional</span>'} — sent as the <span class="mono">X-Webhook-Secret</span> header
          <input class="input" id="st-datasecret" type="password" placeholder="Paste to set/replace" /></label>
      </div>
      <button class="btn" id="st-save">Save settings</button>

      <div class="card mt">
        <h3 style="margin-bottom:4px">Working hours</h3>
        <div class="muted" style="margin-bottom:12px">When enabled, messages that arrive outside these hours (or on a holiday below) get the automated away reply instead of AI/staff routing.</div>
        <label style="display:flex;gap:8px;align-items:center;margin-bottom:14px">
          <input type="checkbox" id="bh-enabled" ${bh.enabled ? 'checked' : ''}/>
          <b>Enable working hours</b>
        </label>
        <label class="field">Timezone
          <input class="input" id="bh-tz" list="tz-list" value="${esc(bh.timezone)}" placeholder="e.g. America/New_York" />
          <datalist id="tz-list">${TIMEZONES.map((z) => `<option value="${z}">`).join('')}</datalist>
        </label>
        <div class="cp-label" style="margin:14px 0 8px">Weekly schedule</div>
        <div id="bh-schedule">
          ${DAY_ORDER.map(([key, label]) => {
            const slot = bh.schedule[key];
            const open = slot?.open || '09:00';
            const close = slot?.close || '18:00';
            return `<div class="hours-row" data-day="${key}">
              <label class="hours-day"><input type="checkbox" class="day-toggle" ${slot ? 'checked' : ''}/> ${label}</label>
              <input class="input day-open" type="time" value="${open}" ${slot ? '' : 'disabled'} />
              <span class="muted">to</span>
              <input class="input day-close" type="time" value="${close}" ${slot ? '' : 'disabled'} />
            </div>`;
          }).join('')}
        </div>
        <label class="field mt">Away message
          <textarea class="input" id="bh-message" rows="3">${esc(bh.awayMessage)}</textarea>
        </label>
        <div class="muted" style="font-size:12px;margin-bottom:10px">
          Tokens: <span class="mono">{{name}}</span> contact's name · <span class="mono">{{reason}}</span> "outside our business hours" or "closed for X" · <span class="mono">{{next_open}}</span> e.g. "tomorrow at 9:00 AM"
        </div>
        <div class="cp-summary" id="bh-preview">${esc(bh.previewMessage)}</div>
        <button class="btn mt" id="bh-save">Save working hours</button>
      </div>

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
          <div><h3>Holidays</h3><div class="muted" style="font-size:12.5px">Dates the team is fully closed, even during working hours</div></div>
          <button class="btn small" id="new-holiday">+ Add holiday</button>
        </div>
        <table class="table">
          <thead><tr><th>Date</th><th>Name</th><th></th></tr></thead>
          <tbody>
            ${holidays.map((h) => `<tr>
              <td class="mono">${esc(h.date)}</td>
              <td>${esc(h.name || '—')}</td>
              <td style="text-align:right"><button class="btn small danger" data-holiday-del="${h.id}">Delete</button></td>
            </tr>`).join('') || '<tr><td colspan="3" class="muted">No holidays added</td></tr>'}
          </tbody>
        </table>
      </div>

      <div class="card">
        <h3 style="margin-bottom:4px">Compliance: opt-out / opt-in</h3>
        <div class="muted" style="margin-bottom:12px">A message whose <i>entire</i> text exactly matches one of these keywords (case-insensitive) automatically updates subscription status and sends the confirmation below — broadcasts always skip opted-out contacts.</div>
        <div class="form-row">
          <label class="field">Opt-out keywords (comma separated)
            <input class="input" id="oo-out-kw" value="${esc((optOut.optOutKeywords || []).join(', '))}" /></label>
          <label class="field">Opt-in keywords (comma separated)
            <input class="input" id="oo-in-kw" value="${esc((optOut.optInKeywords || []).join(', '))}" /></label>
        </div>
        <label class="field">Opt-out confirmation message <textarea class="input" id="oo-out-msg" rows="2">${esc(optOut.optOutMessage)}</textarea></label>
        <label class="field">Opt-in confirmation message <textarea class="input" id="oo-in-msg" rows="2">${esc(optOut.optInMessage)}</textarea></label>
        <button class="btn" id="oo-save">Save compliance settings</button>
      </div>

      <div class="card">
        <h3 style="margin-bottom:4px">Service level (SLA)</h3>
        <div class="muted" style="margin-bottom:12px">Track how long customers wait for a reply. Conversations past the target show an "Overdue" badge in the inbox, and Analytics reports average first-response time and breaches.</div>
        <label style="display:flex;gap:8px;align-items:center;margin-bottom:14px">
          <input type="checkbox" id="sla-enabled" ${slaCfg.enabled ? 'checked' : ''}/>
          <b>Enable SLA tracking</b>
        </label>
        <label class="field" style="max-width:280px">First-response target (minutes)
          <input class="input" id="sla-minutes" type="number" min="1" value="${slaCfg.responseMinutes}" /></label>
        <button class="btn" id="sla-save">Save SLA settings</button>
      </div>

      <div class="card">
        <h3 style="margin-bottom:4px">Satisfaction survey (CSAT)</h3>
        <div class="muted" style="margin-bottom:12px">When a conversation is resolved, ask the customer to rate it. Their next numeric reply is captured as the score; a short follow-up is saved as a comment.</div>
        <label style="display:flex;gap:8px;align-items:center;margin-bottom:14px">
          <input type="checkbox" id="csat-enabled" ${csatCfg.enabled ? 'checked' : ''}/>
          <b>Send a survey when a chat is resolved</b>
        </label>
        <label class="field" style="max-width:220px">Rating scale (1 to N)
          <input class="input" id="csat-scale" type="number" min="2" max="10" value="${csatCfg.scale}" /></label>
        <label class="field">Survey message <textarea class="input" id="csat-message" rows="2">${esc(csatCfg.message)}</textarea></label>
        <label class="field">Thank-you message <textarea class="input" id="csat-thanks" rows="2">${esc(csatCfg.thanksMessage)}</textarea></label>
        <button class="btn" id="csat-save">Save survey settings</button>
      </div>

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <div><h3>Canned replies</h3><div class="muted" style="font-size:12.5px">Agents insert these in the composer by typing “/shortcut”. Use {{name}} for the contact's name.</div></div>
          <button class="btn small" id="new-canned">+ Add snippet</button>
        </div>
        <table class="table">
          <thead><tr><th>Shortcut</th><th>Title</th><th>Body</th><th></th></tr></thead>
          <tbody>
            ${canned.map((cr) => `<tr>
              <td class="mono">/${esc(cr.shortcut)}</td>
              <td>${esc(cr.title || '—')}</td>
              <td style="max-width:360px">${esc(cr.body)}</td>
              <td style="text-align:right">
                <button class="btn small secondary" data-canned-edit="${cr.id}">Edit</button>
                <button class="btn small danger" data-canned-del="${cr.id}">Delete</button>
              </td>
            </tr>`).join('') || '<tr><td colspan="4" class="muted">No snippets yet</td></tr>'}
          </tbody>
        </table>
      </div>

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <div><h3>Custom contact fields</h3><div class="muted" style="font-size:12.5px">Store account details on each contact (plan, balance, account #…). Shown in the contact panel and given to AI agents so they can answer account questions.</div></div>
          <button class="btn small" id="cf-add">+ Add field</button>
        </div>
        <div id="cf-list">
          ${contactFields.map((f) => `<div class="hours-row cf-row" data-key="${esc(f.key)}">
            <input class="input cf-label" value="${esc(f.label)}" placeholder="Field label" style="flex:1" />
            <select class="input cf-type" style="width:120px">
              ${['text', 'number', 'date', 'url'].map((t) => `<option value="${t}" ${f.type === t ? 'selected' : ''}>${t}</option>`).join('')}
            </select>
            <button class="btn small danger cf-del" type="button">✕</button>
          </div>`).join('')}
        </div>
        <button class="btn mt" id="cf-save">Save fields</button>
      </div>
    </div>`;

    document.getElementById('st-save').addEventListener('click', async () => {
      try {
        await api('/settings', { method: 'PUT', body: {
          sandbox_mode: document.getElementById('st-sandbox').checked,
          wa_phone_number_id: document.getElementById('st-phoneid').value.trim(),
          wa_waba_id: document.getElementById('st-wabaid').value.trim(),
          wa_access_token: document.getElementById('st-token').value.trim() || undefined,
          wa_verify_token: document.getElementById('st-verify').value.trim(),
          wa_app_secret: document.getElementById('st-appsecret').value.trim() || undefined,
          anthropic_api_key: document.getElementById('st-anthropic').value.trim() || undefined,
          data_webhook_url: document.getElementById('st-datawebhook').value.trim(),
          data_webhook_secret: document.getElementById('st-datasecret').value.trim() || undefined,
        } });
        toast('Settings saved'); renderRoute();
      } catch (err) { toast(err.message, true); }
    });

    // Toggling a day enables/disables its time inputs.
    $main.querySelectorAll('.hours-row[data-day]').forEach((row) => {
      row.querySelector('.day-toggle').addEventListener('change', (e) => {
        row.querySelector('.day-open').disabled = !e.target.checked;
        row.querySelector('.day-close').disabled = !e.target.checked;
      });
    });

    document.getElementById('bh-save').addEventListener('click', async () => {
      const schedule = {};
      $main.querySelectorAll('.hours-row[data-day]').forEach((row) => {
        const day = row.dataset.day;
        const on = row.querySelector('.day-toggle').checked;
        schedule[day] = on ? { open: row.querySelector('.day-open').value, close: row.querySelector('.day-close').value } : null;
      });
      try {
        await api('/business-hours', { method: 'PUT', body: {
          enabled: document.getElementById('bh-enabled').checked,
          timezone: document.getElementById('bh-tz').value.trim() || 'UTC',
          schedule,
          awayMessage: document.getElementById('bh-message').value.trim(),
        } });
        toast('Working hours saved'); renderRoute();
      } catch (err) { toast(err.message, true); }
    });

    document.getElementById('new-holiday').addEventListener('click', () => {
      const m = modal(`
        <h3>Add holiday</h3>
        <label class="field">Date <input class="input" id="hd-date" type="date" /></label>
        <label class="field">Name (optional) <input class="input" id="hd-name" placeholder="e.g. Christmas Day" /></label>
        <div class="actions"><button class="btn secondary" id="hd-cancel">Cancel</button><button class="btn" id="hd-save">Add</button></div>`);
      m.querySelector('#hd-cancel').addEventListener('click', () => m.remove());
      m.querySelector('#hd-save').addEventListener('click', async () => {
        const date = m.querySelector('#hd-date').value;
        if (!date) return toast('Pick a date', true);
        try {
          await api('/holidays', { method: 'POST', body: { date, name: m.querySelector('#hd-name').value.trim() } });
          m.remove(); renderRoute();
        } catch (err) { toast(err.message, true); }
      });
    });
    $main.querySelectorAll('[data-holiday-del]').forEach((b) => b.addEventListener('click', async () => {
      await api('/holidays/' + b.dataset.holidayDel, { method: 'DELETE' }); renderRoute();
    }));

    document.getElementById('oo-save').addEventListener('click', async () => {
      try {
        await api('/opt-out-settings', { method: 'PUT', body: {
          optOutKeywords: document.getElementById('oo-out-kw').value.split(',').map((k) => k.trim()).filter(Boolean),
          optOutMessage: document.getElementById('oo-out-msg').value.trim(),
          optInKeywords: document.getElementById('oo-in-kw').value.split(',').map((k) => k.trim()).filter(Boolean),
          optInMessage: document.getElementById('oo-in-msg').value.trim(),
        } });
        toast('Compliance settings saved'); renderRoute();
      } catch (err) { toast(err.message, true); }
    });

    document.getElementById('sla-save').addEventListener('click', async () => {
      try {
        await api('/sla-settings', { method: 'PUT', body: {
          enabled: document.getElementById('sla-enabled').checked,
          responseMinutes: Number(document.getElementById('sla-minutes').value),
        } });
        toast('SLA settings saved'); renderRoute();
      } catch (err) { toast(err.message, true); }
    });

    document.getElementById('csat-save').addEventListener('click', async () => {
      try {
        await api('/csat-settings', { method: 'PUT', body: {
          enabled: document.getElementById('csat-enabled').checked,
          scale: Number(document.getElementById('csat-scale').value),
          message: document.getElementById('csat-message').value.trim(),
          thanksMessage: document.getElementById('csat-thanks').value.trim(),
        } });
        toast('Survey settings saved'); renderRoute();
      } catch (err) { toast(err.message, true); }
    });

    const openCanned = (cr) => {
      const m = modal(`
        <h3>${cr ? 'Edit snippet' : 'Add snippet'}</h3>
        <label class="field">Shortcut (typed after /) <input class="input" id="cr-shortcut" value="${esc(cr?.shortcut || '')}" ${cr ? 'disabled' : ''} placeholder="refund" /></label>
        <label class="field">Title (optional) <input class="input" id="cr-title" value="${esc(cr?.title || '')}" placeholder="Refund policy" /></label>
        <label class="field">Body <textarea class="input" id="cr-body" rows="4">${esc(cr?.body || '')}</textarea></label>
        <div class="actions"><button class="btn secondary" id="cr-cancel">Cancel</button><button class="btn" id="cr-save">Save</button></div>`);
      m.querySelector('#cr-cancel').addEventListener('click', () => m.remove());
      m.querySelector('#cr-save').addEventListener('click', async () => {
        const body = m.querySelector('#cr-body').value.trim();
        const title = m.querySelector('#cr-title').value.trim();
        try {
          if (cr) await api('/canned-replies/' + cr.id, { method: 'PATCH', body: { title, body } });
          else await api('/canned-replies', { method: 'POST', body: { shortcut: m.querySelector('#cr-shortcut').value.trim(), title, body } });
          m.remove(); renderRoute();
        } catch (err) { toast(err.message, true); }
      });
    };
    document.getElementById('new-canned').addEventListener('click', () => openCanned(null));
    $main.querySelectorAll('[data-canned-edit]').forEach((b) => b.addEventListener('click', () => openCanned(canned.find((cr) => cr.id === Number(b.dataset.cannedEdit)))));
    $main.querySelectorAll('[data-canned-del]').forEach((b) => b.addEventListener('click', async () => {
      await api('/canned-replies/' + b.dataset.cannedDel, { method: 'DELETE' }); renderRoute();
    }));

    // Custom contact fields
    const cfList = document.getElementById('cf-list');
    const addCfRow = (f) => {
      const row = document.createElement('div');
      row.className = 'hours-row cf-row';
      row.innerHTML = `
        <input class="input cf-label" value="${esc(f?.label || '')}" placeholder="Field label" style="flex:1" />
        <select class="input cf-type" style="width:120px">${['text', 'number', 'date', 'url'].map((t) => `<option value="${t}" ${f?.type === t ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <button class="btn small danger cf-del" type="button">✕</button>`;
      row.querySelector('.cf-del').addEventListener('click', () => row.remove());
      cfList.appendChild(row);
    };
    cfList.querySelectorAll('.cf-del').forEach((b) => b.addEventListener('click', (e) => e.target.closest('.cf-row').remove()));
    document.getElementById('cf-add').addEventListener('click', () => addCfRow(null));
    document.getElementById('cf-save').addEventListener('click', async () => {
      const fields = [...cfList.querySelectorAll('.cf-row')].map((row) => ({
        label: row.querySelector('.cf-label').value.trim(),
        type: row.querySelector('.cf-type').value,
      })).filter((f) => f.label);
      try {
        await api('/contact-fields', { method: 'PUT', body: { fields } });
        toast('Custom fields saved'); renderRoute();
      } catch (err) { toast(err.message, true); }
    });
  }

  // ---------- Router ----------
  const ROUTES = {
    inbox: renderInbox,
    contacts: renderContacts,
    broadcasts: renderBroadcasts,
    templates: renderTemplates,
    ai: renderAiAgents,
    training: renderTraining,
    team: renderTeam,
    analytics: renderAnalytics,
    settings: renderSettings,
  };

  let renderSeq = 0;
  let lastRenderedRoute = null;
  async function renderRoute() {
    const $main = document.getElementById('main');
    if (!$main) return;
    const seq = ++renderSeq;
    const fn = ROUTES[state.route] || renderInbox;
    // On an actual section change, paint a skeleton immediately so the click
    // feels instant instead of the old view freezing while data loads. Same-
    // route re-renders (after an action) skip this to avoid flicker.
    if (state.route !== lastRenderedRoute) $main.innerHTML = sectionLoadingHtml();
    lastRenderedRoute = state.route;
    try {
      // Render into a detached check: only apply if still the latest render.
      if (seq !== renderSeq) return;
      await fn($main);
    } catch (err) {
      if (err.message !== 'Session expired') $main.innerHTML = `<div class="page"><div class="error-box">${esc(err.message)}</div></div>`;
    }
  }

  function sectionLoadingHtml() {
    return '<div class="section-loading"><div class="thread-spinner"></div><div class="muted">Loading…</div></div>';
  }

  function onHashChange() {
    const route = location.hash.replace('#', '') || 'inbox';
    if (ROUTES[route]) state.route = route;
    if (!state.token) return renderLogin();
    renderShell();
    renderRoute();
  }

  function render() {
    if (!state.token) return renderLogin();
    connectEvents();
    onHashChange();
  }

  window.addEventListener('hashchange', onHashChange);
  render();
})();
