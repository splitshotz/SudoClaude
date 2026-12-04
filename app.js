/* Murmur: a small Instagram DM client on Meta's official Messaging API.
   Runs entirely in the browser. Tokens are kept in memory only; the App ID
   and the last-used account id are the only things saved (localStorage). */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const DEMO = new URLSearchParams(location.search).has('demo');
  const K = { cfg: 'murmur.cfg', acct: 'murmur.acct', read: 'murmur.read' };
  const SCOPES = [
    'instagram_basic',
    'instagram_manage_messages',
    'pages_show_list',
    'pages_manage_metadata',
    'pages_read_engagement',
    'business_management',
  ].join(',');
  const MSG_FIELDS_FULL = 'id,created_time,from,to,message,attachments,shares,story';
  const MSG_FIELDS_MIN = 'id,created_time,from,to,message';
  const THREAD_POLL_MS = 4000;
  const LIST_POLL_MS = 20000;
  const WINDOW_MS = 24 * 3600 * 1000;

  const load = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
  const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

  let cfg = DEMO ? { appId: 'demo', ver: 'v24.0' } : load(K.cfg);
  const lastRead = load(K.read) || {};

  const st = {
    userToken: null,
    accounts: [],
    acct: null,
    convos: [],
    active: null,
    server: new Map(),  // convoId -> [messages] from the API (oldest first)
    local: new Map(),   // convoId -> [locally sent messages not yet confirmed by a reload]
    peers: new Map(),   // igsid -> {name, username, pic} | 'loading' | 'failed'
    msgFields: MSG_FIELDS_FULL,
    renderSig: '',
  };

  /* ---------------- Views ---------------- */
  const VIEWS = ['view-setup', 'view-login', 'view-accounts', 'view-app'];
  function show(id) { VIEWS.forEach((v) => { $(v).hidden = v !== id; }); }

  let toastT;
  function toast(text, ms = 3500) {
    const t = $('toast');
    t.textContent = text; t.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, ms);
  }

  /* ---------------- Graph API ---------------- */
  async function graph(path, { params = {}, method = 'GET', token } = {}) {
    if (DEMO) return demoGraph(path, { params, method });
    const url = new URL(`https://graph.facebook.com/${cfg.ver}/${path}`);
    const body = new URLSearchParams();
    const target = method === 'GET' ? url.searchParams : body;
    for (const [k, v] of Object.entries(params)) target.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    target.set('access_token', token);
    let res;
    try {
      res = await fetch(url, method === 'GET' ? { cache: 'no-store' } : { method, body });
    } catch {
      throw Object.assign(new Error('Network error. Check your connection.'), { code: -1 });
    }
    const j = await res.json().catch(() => ({}));
    if (j.error) {
      throw Object.assign(new Error(j.error.error_user_msg || j.error.message || 'Request failed'), {
        code: j.error.code, sub: j.error.error_subcode,
      });
    }
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { code: res.status });
    return j;
  }

  // Calls made with the current Page token; re-authenticates once on an expired token.
  async function api(path, opts = {}) {
    try {
      return await graph(path, { ...opts, token: st.acct.pageToken });
    } catch (e) {
      if (e.code !== 190) throw e;
      await reauth();
      return graph(path, { ...opts, token: st.acct.pageToken });
    }
  }

  let reauthP = null;
  function reauth() {
    if (!reauthP) {
      reauthP = (async () => {
        const r = await fbStatus(true);
        if (r.status !== 'connected') { signOutLocal('Your session expired. Sign in again.'); throw new Error('signed out'); }
        st.userToken = r.authResponse.accessToken;
        await loadAccounts();
        const fresh = st.accounts.find((a) => a.igId === st.acct.igId);
        if (!fresh) { signOutLocal('Lost access to this account. Sign in again.'); throw new Error('no account'); }
        st.acct.pageToken = fresh.pageToken;
      })().finally(() => { reauthP = null; });
    }
    return reauthP;
  }

  /* ---------------- Facebook SDK ---------------- */
  let sdkP = null;
  function loadSdk() {
    if (DEMO) return Promise.resolve();
    if (!sdkP) {
      sdkP = new Promise((resolve, reject) => {
        window.fbAsyncInit = () => {
          FB.init({ appId: cfg.appId, cookie: false, xfbml: false, version: cfg.ver });
          resolve();
        };
        const s = document.createElement('script');
        s.src = 'https://connect.facebook.net/en_US/sdk.js';
        s.async = true; s.crossOrigin = 'anonymous';
        s.onerror = () => { sdkP = null; reject(new Error('Could not load Meta’s login script. An ad or tracker blocker may be blocking connect.facebook.net.')); };
        document.head.append(s);
      });
    }
    return sdkP;
  }
  const fbStatus = (force) => DEMO
    ? Promise.resolve({ status: 'connected', authResponse: { accessToken: 'demo' } })
    : new Promise((res) => FB.getLoginStatus(res, force));

  /* ---------------- Boot / auth ---------------- */
  async function boot() {
    $('origin-hint').textContent = location.origin + location.pathname;
    if (!cfg) return showSetup();
    showLogin();
    try { await loadSdk(); } catch (e) { return loginError(e.message); }
    $('btn-login').disabled = false;
    $('btn-login').textContent = 'Continue with Facebook';
    const r = await fbStatus(false);
    if (r.status === 'connected') await onAuthed(r.authResponse.accessToken);
  }

  function showSetup() {
    const f = $('setup-form');
    if (cfg) { f.appId.value = cfg.appId || ''; f.configId.value = cfg.configId || ''; f.ver.value = cfg.ver || 'v24.0'; }
    show('view-setup');
  }
  $('setup-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const f = ev.target;
    cfg = { appId: f.appId.value.trim(), configId: f.configId.value.trim(), ver: f.ver.value.trim() };
    save(K.cfg, cfg);
    location.reload(); // the SDK can only be initialised once per page
  });

  function showLogin() {
    $('login-error').hidden = true;
    $('btn-login').disabled = true;
    $('btn-login').textContent = 'Loading…';
    show('view-login');
  }
  function loginError(msg) { const e = $('login-error'); e.textContent = msg; e.hidden = false; }

  function doLogin() {
    $('login-error').hidden = true;
    if (DEMO) return onAuthed('demo');
    // FB.login must run synchronously inside the click handler or the popup gets blocked.
    const opts = cfg.configId ? { config_id: cfg.configId } : { scope: SCOPES, return_scopes: true };
    FB.login((r) => {
      if (r.status === 'connected') onAuthed(r.authResponse.accessToken);
      else loginError('Sign-in was cancelled or not completed.');
    }, opts);
  }
  $('btn-login').addEventListener('click', doLogin);
  $('btn-relogin').addEventListener('click', () => { show('view-login'); doLogin(); });
  $('btn-edit-setup').addEventListener('click', showSetup);

  async function onAuthed(token) {
    st.userToken = token;
    try {
      await loadAccounts();
    } catch (e) {
      show('view-login');
      return loginError(`Couldn’t load your accounts: ${e.message}`);
    }
    const savedId = load(K.acct);
    const saved = st.accounts.find((a) => a.igId === savedId);
    if (saved) return openAccount(saved);
    if (st.accounts.length === 1) return openAccount(st.accounts[0]);
    showAccounts();
  }

  async function loadAccounts() {
    const j = await graph('me/accounts', {
      token: st.userToken,
      params: { fields: 'id,name,access_token,instagram_business_account{id,username,name,profile_picture_url}', limit: 100 },
    });
    st.accounts = (j.data || []).filter((p) => p.instagram_business_account).map((p) => ({
      pageId: p.id,
      pageName: p.name,
      pageToken: p.access_token,
      igId: p.instagram_business_account.id,
      username: p.instagram_business_account.username,
      name: p.instagram_business_account.name,
      pic: p.instagram_business_account.profile_picture_url,
    }));
  }

  function showAccounts() {
    const ul = $('account-list');
    ul.replaceChildren(...st.accounts.map((a) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      const label = document.createElement('div');
      label.innerHTML = '<div style="font-weight:600"></div><div class="muted small"></div>';
      label.children[0].textContent = '@' + a.username;
      label.children[1].textContent = `via Page “${a.pageName}”`;
      b.append(avatarEl(a.username, a.pic), label);
      b.addEventListener('click', () => openAccount(a));
      li.append(b);
      return li;
    }));
    $('accounts-empty').hidden = st.accounts.length > 0;
    stopPolling();
    show('view-accounts');
  }

  function signOutLocal(msg) {
    stopPolling();
    st.acct = null; st.active = null; st.convos = [];
    st.server.clear(); st.local.clear();
    localStorage.removeItem(K.acct);
    showLogin();
    $('btn-login').disabled = false;
    $('btn-login').textContent = 'Continue with Facebook';
    if (msg) loginError(msg);
  }
  $('btn-logout').addEventListener('click', () => {
    if (!DEMO && window.FB) { try { FB.logout(() => {}); } catch { /* not logged in */ } }
    signOutLocal();
  });
  $('btn-me').addEventListener('click', () => {
    if (st.accounts.length > 1) showAccounts();
    else toast('Only one Instagram account is connected.');
  });

  /* ---------------- Inbox ---------------- */
  async function openAccount(a) {
    st.acct = a;
    st.active = null;
    st.server.clear(); st.local.clear();
    save(K.acct, a.igId);
    $('me-name').textContent = a.username;
    const meAv = avatarEl(a.username, a.pic);
    meAv.id = 'me-avatar';
    $('me-avatar').replaceWith(meAv);
    closeThread(true);
    show('view-app');
    $('convo-list').replaceChildren(skeleton());
    await refreshConvos(true);
    startPolling();
  }

  function skeleton() {
    const p = document.createElement('p');
    p.className = 'muted pad'; p.textContent = 'Loading conversations…';
    return p;
  }

  async function refreshConvos(loud) {
    const a = st.acct;
    if (!a) return;
    const btn = $('btn-refresh');
    btn.classList.add('spin');
    try {
      const j = await api(`${a.pageId}/conversations`, {
        params: { platform: 'instagram', fields: 'id,updated_time,participants,messages.limit(1){message,from,created_time}', limit: 50 },
      });
      if (a !== st.acct) return;
      st.convos = (j.data || []).map((c) => toConvo(c, a)).filter(Boolean);
      if (st.active) {
        const fresh = st.convos.find((c) => c.id === st.active.id);
        if (fresh) { fresh.last = newest(fresh.last, st.active.last); st.active = fresh; }
      }
      renderConvos();
      fetchPeers(st.convos.map((c) => c.peer.id));
    } catch (e) {
      if (loud) {
        $('convo-list').replaceChildren();
        const p = document.createElement('p');
        p.className = 'error pad';
        p.textContent = explain(e);
        $('convo-list').append(p);
      }
    } finally {
      btn.classList.remove('spin');
    }
  }

  function toConvo(c, a) {
    const parts = (c.participants && c.participants.data) || [];
    const peer = parts.find((p) => p.id !== a.igId && p.username !== a.username) || parts[0];
    if (!peer) return null;
    const m = c.messages && c.messages.data && c.messages.data[0];
    return {
      id: c.id,
      updated: c.updated_time,
      peer: { id: peer.id, username: peer.username || 'Instagram user' },
      last: m ? { text: m.message || '', fromMe: isMine(m, a), time: m.created_time } : null,
    };
  }
  const newest = (x, y) => (!x ? y : !y ? x : (Date.parse(y.time) > Date.parse(x.time) ? y : x));
  const isMine = (m, a = st.acct) => !!m.from && (m.from.id === a.igId || (a.username && m.from.username === a.username));

  function renderConvos() {
    const q = $('search').value.trim().toLowerCase();
    const list = st.convos
      .slice()
      .sort((x, y) => Date.parse((y.last && y.last.time) || y.updated) - Date.parse((x.last && x.last.time) || x.updated))
      .filter((c) => !q || peerLabel(c.peer).toLowerCase().includes(q) || c.peer.username.toLowerCase().includes(q));
    $('convo-empty').hidden = st.convos.length > 0;
    $('convo-list').replaceChildren(...list.map((c) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      const unread = c.last && !c.last.fromMe && (lastRead[c.id] || '') < c.last.time && (!st.active || st.active.id !== c.id);
      b.className = 'convo' + (st.active && st.active.id === c.id ? ' active' : '') + (unread ? ' unread' : '');
      const info = st.peers.get(c.peer.id);
      const av = avatarEl(c.peer.username, info && info.pic);
      av.dataset.peer = c.peer.id;
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.innerHTML = '<div class="row"><span class="name"></span><span class="time"></span></div><div class="preview"></div>';
      meta.querySelector('.name').textContent = peerLabel(c.peer);
      meta.querySelector('.time').textContent = c.last ? relTime(c.last.time) : '';
      meta.querySelector('.preview').textContent = c.last
        ? (c.last.fromMe ? 'You: ' : '') + (c.last.text || 'Sent an attachment')
        : '';
      b.append(av, meta);
      b.addEventListener('click', () => openConvo(c));
      li.append(b);
      return li;
    }));
  }
  $('search').addEventListener('input', renderConvos);
  $('btn-refresh').addEventListener('click', () => { refreshConvos(true); if (st.active) loadMessages(st.active); });

  function peerLabel(p) {
    const info = st.peers.get(p.id);
    return (info && typeof info === 'object' && info.name) || p.username;
  }

  // Profile names and pictures (User Profile API). Best effort, silent on failure.
  async function fetchPeers(ids) {
    const todo = ids.filter((id) => !st.peers.has(id)).slice(0, 30);
    for (const id of todo) {
      st.peers.set(id, 'loading');
      try {
        const p = await api(id, { params: { fields: 'name,username,profile_pic' } });
        st.peers.set(id, { name: p.name, username: p.username, pic: p.profile_pic });
        document.querySelectorAll(`[data-peer="${CSS.escape(id)}"]`).forEach((el) => {
          const c = st.convos.find((x) => x.peer.id === id);
          const n = avatarEl(c ? c.peer.username : '', p.profile_pic);
          n.dataset.peer = id; n.className = el.className.replace('initials', '').trim();
          if (!p.profile_pic) n.classList.add('initials');
          el.replaceWith(n);
        });
      } catch {
        st.peers.set(id, 'failed');
      }
    }
    if (todo.length) { renderConvos(); if (st.active) renderHead(st.active); }
  }

  /* ---------------- Thread ---------------- */
  function openConvo(c) {
    st.active = c;
    st.renderSig = '';
    markRead(c);
    renderConvos();
    renderHead(c);
    $('thread-empty').hidden = true;
    $('thread-head').hidden = false;
    $('messages').hidden = false;
    $('composer').hidden = false;
    const box = $('messages');
    if (!st.server.has(c.id)) box.replaceChildren(notice('Loading messages…'));
    else renderMessages(true);
    if (!$('view-app').classList.contains('show-thread') && matchMedia('(max-width: 760px)').matches) {
      history.pushState({ thread: c.id }, '');
    }
    $('view-app').classList.add('show-thread');
    loadMessages(c, true);
    if (!matchMedia('(pointer: coarse)').matches) $('input').focus();
  }

  function closeThread(silent) {
    st.active = null;
    $('view-app').classList.remove('show-thread');
    $('thread-empty').hidden = false;
    $('thread-head').hidden = true;
    $('messages').hidden = true;
    $('composer').hidden = true;
    if (!silent) renderConvos();
  }
  $('btn-back').addEventListener('click', () => { if (history.state && history.state.thread) history.back(); else closeThread(); });
  window.addEventListener('popstate', () => { if (st.active) closeThread(); });

  function renderHead(c) {
    const info = st.peers.get(c.peer.id);
    const av = avatarEl(c.peer.username, info && info.pic);
    av.id = 'peer-avatar';
    $('peer-avatar').replaceWith(av);
    $('peer-name').textContent = peerLabel(c.peer);
    $('peer-sub').textContent = '@' + c.peer.username;
  }

  function markRead(c) {
    if (c.last) { lastRead[c.id] = c.last.time; save(K.read, lastRead); }
  }

  async function loadMessages(c, scrollToEnd) {
    let j;
    try {
      j = await api(c.id, { params: { fields: `messages.limit(40){${st.msgFields}}` } });
    } catch (e) {
      if (e.code === 100 && st.msgFields !== MSG_FIELDS_MIN) {
        st.msgFields = MSG_FIELDS_MIN; // some API versions reject optional fields
        return loadMessages(c, scrollToEnd);
      }
      if (st.active === c && !st.server.has(c.id)) $('messages').replaceChildren(notice(explain(e)));
      return;
    }
    const msgs = ((j.messages && j.messages.data) || []).slice().reverse();
    st.server.set(c.id, msgs);
    // Drop local messages the server now knows about.
    const ids = new Set(msgs.map((m) => m.id));
    const local = (st.local.get(c.id) || []).filter((l) => !(l.id && ids.has(l.id)));
    st.local.set(c.id, local);
    const lastM = msgs[msgs.length - 1];
    if (lastM) {
      const l = { text: lastM.message || '', fromMe: isMine(lastM), time: lastM.created_time };
      if (!c.last || c.last.time !== l.time) { c.last = newest(c.last, l); if (st.active === c) markRead(c); renderConvos(); }
    }
    if (st.active === c) renderMessages(scrollToEnd);
  }

  function renderMessages(forceBottom) {
    const c = st.active;
    if (!c) return;
    const server = st.server.get(c.id) || [];
    const local = st.local.get(c.id) || [];
    const sig = c.id + '|' + server.map((m) => m.id).join(',') + '|' + local.map((l) => l.tempId + l.state).join(',');
    if (sig === st.renderSig && !forceBottom) return;
    st.renderSig = sig;

    const box = $('messages');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    const frag = document.createDocumentFragment();
    let prevDay = '', prevMine = null, prevTime = 0;

    const all = [
      ...server.map((m) => ({ kind: 'server', m, mine: isMine(m), time: m.created_time })),
      ...local.map((l) => ({ kind: 'local', l, mine: true, time: l.time })),
    ];
    if (!all.length) frag.append(notice('No messages yet.'));

    for (const item of all) {
      const t = new Date(item.time);
      const day = t.toDateString();
      if (day !== prevDay) {
        const d = document.createElement('div');
        d.className = 'day'; d.textContent = dayLabel(t);
        frag.append(d); prevDay = day; prevMine = null;
      }
      const el = item.kind === 'server' ? serverMsgEl(item.m, item.mine) : localMsgEl(item.l);
      if (prevMine !== null && (prevMine !== item.mine || t - prevTime > 10 * 60 * 1000)) el.classList.add('gap');
      el.title = t.toLocaleString();
      frag.append(el);
      prevMine = item.mine; prevTime = t;
    }

    // Instagram's 24-hour reply window for third-party apps.
    const lastTheirs = [...server].reverse().find((m) => !isMine(m));
    if (lastTheirs && Date.now() - Date.parse(lastTheirs.created_time) > WINDOW_MS) {
      frag.append(notice(`It’s been over 24 hours since @${c.peer.username} last messaged you. Instagram may block replies from apps until they message again.`));
    } else if (!lastTheirs && server.length) {
      frag.append(notice('Instagram only lets apps reply after the other person has messaged you.'));
    }

    box.replaceChildren(frag);
    if (forceBottom || nearBottom) box.scrollTop = box.scrollHeight;
  }

  function serverMsgEl(m, mine) {
    const wrap = document.createElement('div');
    wrap.className = 'msg ' + (mine ? 'mine' : 'theirs');
    let any = false;
    if (m.story) {
      const s = m.story.reply_to || m.story.mention;
      const n = document.createElement('div');
      n.className = 'status';
      n.textContent = m.story.mention ? 'Mentioned you in their story' : (mine ? 'You replied to their story' : 'Replied to your story');
      wrap.append(n);
      if (s && s.link) { wrap.append(mediaBubble(s.link, 'image')); any = true; }
    }
    for (const a of (m.attachments && m.attachments.data) || []) {
      const img = a.image_data && (a.image_data.url || a.image_data.preview_url);
      const vid = a.video_data && a.video_data.url;
      if (img) wrap.append(mediaBubble(img, 'image'));
      else if (vid) wrap.append(mediaBubble(vid, 'video'));
      else if (a.file_url) wrap.append(linkBubble(a.file_url, a.name || 'Attachment'));
      else continue;
      any = true;
    }
    for (const s of (m.shares && m.shares.data) || []) {
      if (s.link) { wrap.append(linkBubble(s.link, s.name || 'Shared a post')); any = true; }
    }
    if (m.message) {
      const b = document.createElement('div');
      b.className = 'bubble'; b.textContent = m.message;
      wrap.append(b); any = true;
    }
    if (!any) {
      const b = document.createElement('div');
      b.className = 'bubble'; b.style.fontStyle = 'italic';
      b.textContent = 'Message type not supported here. Open Instagram to view it.';
      wrap.append(b);
    }
    return wrap;
  }

  function mediaBubble(src, type) {
    const b = document.createElement('a');
    b.className = 'bubble media'; b.href = src; b.target = '_blank'; b.rel = 'noopener noreferrer';
    const el = document.createElement(type === 'video' ? 'video' : 'img');
    el.src = src;
    if (type === 'video') { el.controls = true; el.preload = 'metadata'; } else { el.loading = 'lazy'; el.alt = ''; }
    el.addEventListener('error', () => { b.className = 'bubble'; b.textContent = type === 'video' ? 'Video' : 'Photo'; });
    b.append(el);
    return b;
  }
  function linkBubble(href, text) {
    const b = document.createElement('div');
    b.className = 'bubble';
    const a = document.createElement('a');
    a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = text;
    b.append(a);
    return b;
  }

  function localMsgEl(l) {
    const wrap = document.createElement('div');
    wrap.className = 'msg mine ' + l.state;
    const b = document.createElement('div');
    b.className = 'bubble'; b.textContent = l.text;
    wrap.append(b);
    if (l.state !== 'sent') {
      const s = document.createElement('div');
      s.className = 'status';
      if (l.state === 'pending') s.textContent = 'Sending…';
      else {
        s.textContent = l.err + ' ';
        const r = document.createElement('button');
        r.textContent = 'Retry';
        r.addEventListener('click', () => {
          const c = st.active;
          st.local.set(c.id, st.local.get(c.id).filter((x) => x !== l));
          sendMessage(c, l.text);
        });
        const x = document.createElement('button');
        x.textContent = 'Remove';
        x.addEventListener('click', () => {
          const c = st.active;
          st.local.set(c.id, st.local.get(c.id).filter((y) => y !== l));
          renderMessages();
        });
        s.append(r, x);
      }
      wrap.append(s);
    }
    return wrap;
  }

  function notice(text) {
    const n = document.createElement('div');
    n.className = 'notice'; n.textContent = text;
    return n;
  }

  /* ---------------- Sending ---------------- */
  const input = $('input');
  function syncComposer() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 160) + 'px';
    $('btn-send').disabled = !input.value.trim();
  }
  input.addEventListener('input', syncComposer);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !matchMedia('(pointer: coarse)').matches) {
      e.preventDefault();
      $('composer').requestSubmit();
    }
  });
  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || !st.active) return;
    input.value = '';
    syncComposer();
    sendMessage(st.active, text);
  });

  async function sendMessage(c, text) {
    const l = { tempId: Math.random().toString(36).slice(2), text, state: 'pending', time: new Date().toISOString() };
    if (!st.local.has(c.id)) st.local.set(c.id, []);
    st.local.get(c.id).push(l);
    if (st.active === c) renderMessages(true);
    try {
      const r = await api(`${st.acct.pageId}/messages`, {
        method: 'POST',
        params: { recipient: { id: c.peer.id }, message: { text } },
      });
      l.id = r.message_id;
      l.state = 'sent';
      c.last = { text, fromMe: true, time: l.time };
      markRead(c);
      renderConvos();
      setTimeout(() => { if (st.active === c) loadMessages(c); }, 1200);
    } catch (e) {
      l.state = 'failed';
      l.err = explain(e);
    }
    if (st.active === c) renderMessages(true);
  }

  function explain(e) {
    const m = (e && e.message) || '';
    if (e.code === 10 && (e.sub === 2018278 || /window/i.test(m))) return 'Outside Instagram’s 24-hour reply window. Reply from the Instagram app, or wait for them to message again.';
    if (e.code === 551 || e.sub === 2534014) return 'This person isn’t available to message right now.';
    if (e.code === 200 || e.code === 10 || e.code === 3) return `Permission missing: ${m} Check that “Allow access to messages” is on in Instagram’s settings.`;
    if (e.code === 4 || e.code === 613 || e.code === 32) return 'Rate limited by Instagram. Try again in a minute.';
    return m || 'Something went wrong.';
  }

  /* ---------------- Polling ---------------- */
  let threadT = null, listT = null;
  function startPolling() {
    stopPolling();
    const threadTick = async () => {
      if (!document.hidden && st.active) await loadMessages(st.active);
      threadT = setTimeout(threadTick, THREAD_POLL_MS);
    };
    const listTick = async () => {
      if (!document.hidden) await refreshConvos(false);
      listT = setTimeout(listTick, LIST_POLL_MS);
    };
    threadT = setTimeout(threadTick, THREAD_POLL_MS);
    listT = setTimeout(listTick, LIST_POLL_MS);
  }
  function stopPolling() { clearTimeout(threadT); clearTimeout(listT); }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !st.acct) return;
    refreshConvos(false);
    if (st.active) loadMessages(st.active);
  });

  /* ---------------- Helpers ---------------- */
  function avatarEl(name, url) {
    if (url) {
      const img = document.createElement('img');
      img.className = 'avatar'; img.alt = ''; img.src = url; img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => {
        const f = avatarEl(name);
        if (img.dataset.peer) f.dataset.peer = img.dataset.peer;
        if (img.id) f.id = img.id;
        img.replaceWith(f);
      });
      return img;
    }
    const d = document.createElement('div');
    d.className = 'avatar initials';
    const clean = (name || '?').replace(/[^a-z0-9]/gi, '');
    d.textContent = (clean[0] || '?').toUpperCase();
    let h = 0;
    for (const ch of name || '') h = (h * 31 + ch.charCodeAt(0)) % 360;
    d.style.background = `hsl(${h} 45% 42%)`;
    return d;
  }

  function relTime(iso) {
    const t = Date.parse(iso), s = (Date.now() - t) / 1000;
    if (s < 60) return 'now';
    if (s < 3600) return Math.floor(s / 60) + 'm';
    if (s < 86400) return Math.floor(s / 3600) + 'h';
    if (s < 7 * 86400) return Math.floor(s / 86400) + 'd';
    return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  function dayLabel(d) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const that = new Date(d); that.setHours(0, 0, 0, 0);
    const diff = Math.round((today - that) / 86400000);
    const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    if (diff === 0) return `Today ${time}`;
    if (diff === 1) return `Yesterday ${time}`;
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) + ' ' + time;
  }

  /* ---------------- Demo mode (?demo) ---------------- */
  // A fake Graph API so the whole UI can be tried without a Meta app.
  let demo = null;
  function demoData() {
    const now = Date.now();
    const ago = (min) => new Date(now - min * 60000).toISOString();
    const me = { id: 'ig_me', username: 'harbor.studio' };
    const people = [
      ['u1', 'mara.lens', 'Mara Quint', [[-1, 'hey! saw your new print series 😍', 190], [1, 'thank you!! it took forever to get the colors right', 185], [-1, 'do you ship to Lisbon?', 6]]],
      ['u2', 'okafor.builds', 'Tobi Okafor', [[-1, 'are you around for a collab in Jan?', 600], [1, 'yes! send me details', 590], [-1, 'will do, drafting a brief now', 45]]],
      ['u3', 'june.k', 'June Kim', [[1, 'your order shipped today 📦', 1600], [-1, 'yay thank you', 1500]]],
      ['u4', 'pinecone.press', 'Pinecone Press', [[-1, 'Love the zine. Any copies left?', 3000]]],
    ];
    const convos = people.map(([id, username, name, msgs], i) => ({
      id: 'c' + (i + 1),
      peer: { id, username, name },
      messages: msgs.map(([who, text, min], k) => ({
        id: `m${i}_${k}`, created_time: ago(min), message: text,
        from: who === 1 ? me : { id, username },
      })),
    }));
    return { me, convos, n: 0 };
  }
  async function demoGraph(path, { params, method }) {
    await new Promise((r) => setTimeout(r, 150));
    if (!demo) demo = demoData();
    const { me, convos } = demo;
    if (path === 'me/accounts') {
      return { data: [{ id: 'p1', name: 'Harbor Studio', access_token: 'demo', instagram_business_account: { id: me.id, username: me.username, name: 'Harbor Studio' } }] };
    }
    if (path === 'p1/conversations') {
      return {
        data: convos.map((c) => {
          const last = c.messages[c.messages.length - 1];
          return { id: c.id, updated_time: last.created_time, participants: { data: [{ id: me.id, username: me.username }, { id: c.peer.id, username: c.peer.username }] }, messages: { data: [last] } };
        }),
      };
    }
    if (path === 'p1/messages' && method === 'POST') {
      const to = params.recipient.id;
      const text = params.message.text;
      const c = convos.find((x) => x.peer.id === to);
      if (c.peer.id === 'u4') throw Object.assign(new Error('outside of allowed window'), { code: 10, sub: 2018278 });
      const id = 'mx' + (++demo.n);
      c.messages.push({ id, created_time: new Date().toISOString(), message: text, from: me });
      setTimeout(() => {
        c.messages.push({ id: 'mr' + (++demo.n), created_time: new Date().toISOString(), message: ['haha love it', 'perfect 🙌', 'ok sounds good!', 'wait really?'][demo.n % 4], from: { id: c.peer.id, username: c.peer.username } });
      }, 3000);
      return { recipient_id: to, message_id: id };
    }
    const conv = convos.find((x) => x.id === path);
    if (conv) return { id: conv.id, messages: { data: conv.messages.slice().reverse() } };
    const person = convos.find((x) => x.peer.id === path);
    if (person) return { name: person.peer.name, username: person.peer.username };
    throw Object.assign(new Error('Unknown demo path ' + path), { code: 100 });
  }

  if (DEMO) {
    document.title = 'Murmur — demo';
    $('btn-edit-setup').textContent = 'Leave demo';
    $('btn-edit-setup').onclick = () => { location.href = location.pathname; };
  }

  boot();
})();
