/*
 * Personal Autotyper · background.js (service worker)
 *
 * Coordinates typing runs. When you start one (popup, keyboard shortcut or
 * right-click menu) it injects the content script into the current tab, finds
 * the frame that holds the focused field, hands it the text, your profile and
 * settings, then relays progress to the popup, the toolbar badge and the
 * on-page panel. Nothing is sent over the network.
 *
 * Live run state is kept in chrome.storage.session (memory only, cleared when
 * the browser closes) so it survives this worker being suspended.
 */
'use strict';

importScripts('typing-engine.js', 'learning-engine.js', 'storage.js');

const Store = self.PATStorage;
const Engine = self.PATEngine;

const CONTENT_FILES = ['typing-engine.js', 'content.js'];
const SESSION_KEY = 'pat.session';
const PENDING_KEY = 'pat.pending';
const ACTIVE = new Set(['starting', 'armed', 'countdown', 'typing', 'paused']);
const FINAL = new Set(['done', 'stopped', 'error']);
const MENU = { typeHere: 'pat-type-here', toggle: 'pat-toggle', stop: 'pat-stop' };
const EXTENSION_ORIGIN = chrome.runtime.getURL('');

/* ------------------------------------------------------------------ *
 * Session state
 * ------------------------------------------------------------------ */

async function getSession() {
  const { [SESSION_KEY]: s } = await chrome.storage.session.get(SESSION_KEY);
  return s || null;
}

let queue = Promise.resolve();
/** Serialised read-modify-write of the session. fn returns the new session, null to clear, undefined to keep. */
function updateSession(fn) {
  const next = queue.then(async () => {
    const cur = await getSession();
    const upd = await fn(cur);
    if (upd === undefined) return cur;
    if (upd === null) {
      await chrome.storage.session.remove(SESSION_KEY);
      reflect(null, cur);
      return null;
    }
    upd.updatedAt = Date.now();
    await chrome.storage.session.set({ [SESSION_KEY]: upd });
    reflect(upd, cur);
    return upd;
  });
  queue = next.catch(() => {});
  return next;
}

function newSession(fields) {
  return Object.assign(
    {
      id: self.crypto.randomUUID(),
      tabId: null,
      frameId: null,
      status: 'starting',
      source: 'popup',
      profileId: null,
      profileName: '',
      total: 0,
      committed: 0,
      progress: 0,
      wpm: 0,
      avgWpm: 0,
      elapsedMs: 0,
      etaMs: 0,
      estimateMs: 0,
      corrections: 0,
      keystrokes: 0,
      countdown: null,
      pauseReason: null,
      error: null,
      field: null,
      startedAt: Date.now(),
      finishedAt: null,
      updatedAt: Date.now(),
    },
    fields || {}
  );
}

function mergeSnapshot(s, snap, frameId) {
  const status = snap.state === 'ready' ? 'typing' : snap.state;
  const out = Object.assign({}, s, {
    status: FINAL.has(status) || ACTIVE.has(status) ? status : s.status,
    total: Number.isFinite(snap.total) ? snap.total : s.total,
    committed: snap.committed || 0,
    progress: snap.progress || 0,
    wpm: snap.wpm || 0,
    avgWpm: snap.avgWpm || 0,
    elapsedMs: snap.elapsedMs || 0,
    etaMs: snap.etaMs || 0,
    estimateMs: snap.estimateMs || s.estimateMs || 0,
    corrections: snap.corrections || 0,
    keystrokes: snap.keystrokes || 0,
    countdown: status === 'countdown' ? snap.countdown || null : null,
    pauseReason: snap.pauseReason || null,
    error: snap.error || null,
    field: snap.field || s.field,
  });
  if (frameId != null) out.frameId = frameId;
  if (FINAL.has(out.status) && !out.finishedAt) out.finishedAt = Date.now();
  return out;
}

/**
 * Ends a session from here (tab closed, page reloaded, cancelled…). `orphaned`
 * marks an end decided without hearing from the page, so a late final report
 * from the page still counts.
 */
function endSession(id, status, error, orphaned) {
  return updateSession((cur) => {
    if (!cur || (id && cur.id !== id) || FINAL.has(cur.status)) return undefined;
    return Object.assign({}, cur, { status, error: error || null, countdown: null, finishedAt: Date.now(), orphaned: !!orphaned });
  });
}

/* ------------------------------------------------------------------ *
 * Toolbar badge and context menu
 * ------------------------------------------------------------------ */

const badgeCache = new Map();
const badgeTimers = new Map();

function badgeFor(s) {
  if (!s) return { text: '', color: '#6d5dfc' };
  switch (s.status) {
    case 'armed':
      return { text: '…', color: '#6d5dfc' };
    case 'countdown':
      return { text: String(s.countdown || ''), color: '#6d5dfc' };
    case 'typing':
      return { text: `${Math.min(99, Math.floor((s.progress || 0) * 100))}%`, color: '#6d5dfc' };
    case 'paused':
      return { text: '❚❚', color: '#c98a1c' };
    case 'done':
      return { text: '✓', color: '#1f9d63' };
    case 'error':
      return { text: '!', color: '#d64545' };
    default:
      return { text: '', color: '#6d5dfc' };
  }
}

async function setBadge(tabId, badge) {
  if (tabId == null) return;
  const key = `${badge.text}|${badge.color}`;
  if (badgeCache.get(tabId) === key) return;
  badgeCache.set(tabId, key);
  try {
    if (badge.text) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: badge.color });
      if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' });
    }
    await chrome.action.setBadgeText({ tabId, text: badge.text });
  } catch (e) {
    badgeCache.delete(tabId); // the tab is gone
  }
}

let menuKey = '';
function updateMenus(s) {
  const status = s && ACTIVE.has(s.status) ? s.status : 'idle';
  if (status === menuKey) return;
  menuKey = status;
  const running = status === 'typing' || status === 'paused';
  const cb = () => void chrome.runtime.lastError;
  try {
    chrome.contextMenus.update(MENU.toggle, { visible: running, title: status === 'paused' ? 'Resume typing' : 'Pause typing' }, cb);
    chrome.contextMenus.update(
      MENU.stop,
      { visible: status !== 'idle', title: status === 'typing' || status === 'paused' ? 'Stop typing' : 'Cancel typing' },
      cb
    );
  } catch (e) {
    /* menus are created on install/startup */
  }
}

/** Mirrors the session on the badge and in the context menu. */
function reflect(s, prev) {
  if (prev && prev.tabId != null && (!s || s.tabId !== prev.tabId)) setBadge(prev.tabId, badgeFor(null));
  if (s) {
    setBadge(s.tabId, badgeFor(s));
    clearTimeout(badgeTimers.get(s.tabId));
    if (FINAL.has(s.status)) {
      const tabId = s.tabId;
      const id = s.id;
      badgeTimers.set(
        tabId,
        setTimeout(
          async () => {
            const cur = await getSession();
            if (!cur || cur.id !== id || FINAL.has(cur.status)) setBadge(tabId, badgeFor(null));
          },
          s.status === 'error' ? 12000 : 6000
        )
      );
    }
  }
  updateMenus(s);
}

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    const cb = () => void chrome.runtime.lastError;
    chrome.contextMenus.create({ id: MENU.typeHere, title: 'Type my saved text here', contexts: ['editable'] }, cb);
    chrome.contextMenus.create({ id: MENU.toggle, title: 'Pause typing', contexts: ['all'], visible: false }, cb);
    chrome.contextMenus.create({ id: MENU.stop, title: 'Stop typing', contexts: ['all'], visible: false }, cb);
    menuKey = '';
    getSession().then((s) => updateMenus(s), () => {});
  });
}

/* ------------------------------------------------------------------ *
 * Reaching the page
 * ------------------------------------------------------------------ */

function fail(code, message, extra) {
  return Object.assign({ ok: false, code, message }, extra || {});
}

function restrictedPage(url) {
  if (!url) return null;
  if (/^(chrome|edge|brave|opera|vivaldi|chrome-extension|chrome-search|chrome-untrusted|devtools|view-source|about):/i.test(url)) {
    return 'Chrome does not let extensions type into its own pages (settings, new tab, extensions…). Switch to a regular website.';
  }
  if (/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url)) {
    return 'Chrome does not let extensions work on the Chrome Web Store.';
  }
  return null;
}

async function friendlyError(err, tab) {
  const m = String((err && err.message) || err || '');
  const url = (tab && tab.url) || '';
  if (/^file:/i.test(url) || /file:\/\//i.test(m)) {
    let allowed = true;
    try {
      allowed = await chrome.extension.isAllowedFileSchemeAccess();
    } catch (e) {
      allowed = true;
    }
    if (!allowed) {
      return fail(
        'file-access',
        'To type into files opened from your computer, turn on “Allow access to file URLs” for Personal Autotyper on the chrome://extensions page.'
      );
    }
  }
  if (/gallery cannot be scripted|webstore/i.test(m)) return fail('restricted', 'Chrome does not let extensions work on the Chrome Web Store.');
  if (/chrome:\/\/|chrome-extension:\/\/|edge:\/\/|about:/i.test(m)) {
    return fail('restricted', 'Chrome does not let extensions type into its own pages. Switch to a regular website.');
  }
  if (/error page/i.test(m)) return fail('error-page', 'This tab is showing an error page. Load the page first.');
  if (/No tab with id/i.test(m)) return fail('no-tab', 'That tab is no longer open.');
  if (/Cannot access|permission/i.test(m)) {
    return fail(
      'no-access',
      'Personal Autotyper needs your go-ahead for this page. Open the popup while this tab is in front (or use the shortcut) and try again.'
    );
  }
  return fail('inject-failed', 'Could not connect to this page. Reload the tab and try again.');
}

/**
 * Runs in every frame (serialised by chrome.scripting, so it must be self-contained).
 * Returns the content script's own description when it is loaded, otherwise a quick look.
 */
function probeFrame() {
  const c = globalThis.__PAT_CONTENT__;
  try {
    if (c && c.alive()) return Object.assign({ injected: true }, c.describe());
  } catch (e) {
    /* a copy left behind by a reloaded extension */
  }
  const TEXT = { text: 1, search: 1, email: 1, url: 1, tel: 1, password: 1, number: 1 };
  const deep = (doc) => {
    let a = doc.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  };
  const editable = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'TEXTAREA') return !el.disabled && !el.readOnly;
    if (el.tagName === 'INPUT') return !!TEXT[String(el.type || 'text').toLowerCase()] && !el.disabled && !el.readOnly;
    return !!el.isContentEditable || el.ownerDocument.designMode === 'on';
  };
  const top = deep(document);
  const activeIsFrame = !!top && (top.tagName === 'IFRAME' || top.tagName === 'FRAME');
  let node = top;
  let nested = false;
  for (let i = 0; i < 6 && node && (node.tagName === 'IFRAME' || node.tagName === 'FRAME'); i++) {
    let d = null;
    try {
      d = node.contentDocument;
    } catch (e) {
      d = null;
    }
    if (!d) break;
    node = deep(d);
    nested = true;
  }
  const ok = editable(node);
  // An idle editor frame (TinyMCE, designMode) reports its editable <body> as active even when you are
  // not in it; pickFrame only trusts that with other evidence.
  const atBody = ok && !nested && !!node && (node === node.ownerDocument.body || node === node.ownerDocument.documentElement);
  let hasEditable = ok;
  if (!hasEditable) {
    try {
      hasEditable =
        document.designMode === 'on' ||
        !!document.querySelector('textarea, input, [contenteditable]:not([contenteditable="false"])');
    } catch (e) {
      hasEditable = false;
    }
  }
  return {
    injected: false,
    url: location.href,
    isTop: window.top === window,
    hasFocus: document.hasFocus(),
    focusedField: ok && !nested,
    nestedField: ok && nested,
    bodyField: atBody,
    activeIsFrame,
    activeFrameUrl: activeIsFrame ? top.src || null : null,
    hasEditable,
    lastFocusAt: 0,
    info: null,
  };
}

async function probe(tabId, frameIds) {
  const target = frameIds ? { tabId, frameIds } : { tabId, allFrames: true };
  const results = await chrome.scripting.executeScript({ target, func: probeFrame });
  return (results || []).filter((r) => r && r.result).map((r) => Object.assign({ frameId: r.frameId }, r.result));
}

/**
 * Loads the content script where it is needed (the top frame and frames with
 * text fields) and returns a description of every reachable frame.
 */
async function prepareTab(tabId) {
  let frames;
  try {
    frames = await probe(tabId);
  } catch (err) {
    frames = await probe(tabId, [0]); // throws again when the page itself is off limits
  }
  const missing = frames
    .filter((f) => !f.injected && (f.frameId === 0 || f.focusedField || f.nestedField || f.hasEditable))
    .map((f) => f.frameId);
  if (!missing.length) return frames;
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: missing }, files: CONTENT_FILES });
  } catch (err) {
    if (missing.includes(0)) await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: CONTENT_FILES });
    await Promise.all(
      missing
        .filter((id) => id !== 0)
        .map((id) => chrome.scripting.executeScript({ target: { tabId, frameIds: [id] }, files: CONTENT_FILES }).catch(() => null))
    );
  }
  let fresh = [];
  try {
    fresh = await probe(tabId, missing);
  } catch (err) {
    fresh = [];
  }
  const byId = new Map(fresh.map((f) => [f.frameId, f]));
  return frames.map((f) => byId.get(f.frameId) || f);
}

/** Picks the frame whose focused field should be typed into. */
function pickFrame(frames) {
  const ready = frames.filter((f) => f.injected !== false);
  const top = frames.find((f) => f.frameId === 0) || null;
  // A frame whose editable <body> is "active" only counts when it has focus, or when the page's focus is on it.
  const real = (f) =>
    !f.bodyField || f.hasFocus || (!!top && f !== top && top.activeIsFrame && !!top.activeFrameUrl && top.activeFrameUrl === f.url);
  if (top && top.focusedField && top.injected !== false && real(top)) return { frameId: 0, info: top.info };
  const rank = (list) =>
    list.slice().sort((a, b) => {
      if (a.hasFocus !== b.hasFocus) return a.hasFocus ? -1 : 1;
      const am = top && top.activeFrameUrl && a.url === top.activeFrameUrl;
      const bm = top && top.activeFrameUrl && b.url === top.activeFrameUrl;
      if (am !== bm) return am ? -1 : 1;
      return (b.lastFocusAt || 0) - (a.lastFocusAt || 0);
    });
  const direct = rank(ready.filter((f) => f.focusedField && real(f)));
  if (direct.length) return { frameId: direct[0].frameId, info: direct[0].info };
  const nested = rank(ready.filter((f) => f.nestedField));
  if (nested.length) return { frameId: nested[0].frameId, info: nested[0].info };
  // Focus sits in an embedded frame we cannot reach (another site, no permission).
  const blocked = !!top && top.activeIsFrame;
  return { frameId: null, info: null, frameBlocked: blocked };
}

async function getTab(tabId) {
  try {
    if (tabId != null) return await chrome.tabs.get(tabId);
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab || null;
  } catch (e) {
    return null;
  }
}

function sendToFrame(tabId, frameId, msg) {
  const opts = frameId == null ? undefined : { frameId };
  return chrome.tabs.sendMessage(tabId, msg, opts).catch(() => null);
}

function siteOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'file:' ? 'local file' : u.hostname;
  } catch (e) {
    return '';
  }
}

/* ------------------------------------------------------------------ *
 * Runs
 * ------------------------------------------------------------------ */

const FRAME_BLOCKED_MESSAGE =
  'The focused field is inside a frame from another website. Allow access to all sites in Settings → Site access, or click into a different field.';

/** What the popup shows as the target before you start. */
async function describeTarget(tabId) {
  const tab = await getTab(tabId);
  if (!tab) return fail('no-tab', 'Open the page you want to type into.');
  const restricted = restrictedPage(tab.url);
  if (restricted) return fail('restricted', restricted, { tabId: tab.id });
  let frames;
  try {
    frames = await prepareTab(tab.id);
  } catch (err) {
    return Object.assign(await friendlyError(err, tab), { tabId: tab.id });
  }
  const pick = pickFrame(frames);
  const s = await getSession();
  return {
    ok: true,
    tabId: tab.id,
    site: siteOf(tab.url) || (frames[0] && siteOf(frames[0].url)) || '',
    frameId: pick.frameId,
    field: pick.info,
    focused: pick.frameId != null,
    frameBlocked: !!pick.frameBlocked,
    frames: frames.length,
    session: s && s.tabId === tab.id ? s : null,
  };
}

async function startRun(opts) {
  const o = opts || {};
  await Store.init();
  const tab = await getTab(o.tabId);
  if (!tab) return fail('no-tab', 'Open the page you want to type into.');
  const restricted = restrictedPage(tab.url);
  if (restricted) return fail('restricted', restricted);

  const [settings, profile] = await Promise.all([Store.getSettings(), Store.getActiveProfile()]);
  const text = o.text != null ? String(o.text) : (await Store.getDraft()).text;
  if (!text.trim()) {
    return fail('empty', 'There is nothing to type yet. Open Personal Autotyper and paste your text first.');
  }

  await stopActive('replaced');

  let frames;
  try {
    frames = await prepareTab(tab.id);
  } catch (err) {
    return friendlyError(err, tab);
  }

  let pick;
  if (o.frameId != null) {
    const f = frames.find((x) => x.frameId === o.frameId && x.injected !== false);
    if (!f) return fail('frame-blocked', FRAME_BLOCKED_MESSAGE);
    pick = { frameId: o.frameId, info: f.info };
  } else pick = pickFrame(frames);
  if (pick.frameId == null && pick.frameBlocked) return fail('frame-blocked', FRAME_BLOCKED_MESSAGE);

  const session = newSession({
    tabId: tab.id,
    source: o.source || 'popup',
    profileId: profile.id,
    profileName: profile.name,
    total: Engine.graphemes(Engine.prepareText(text)).length,
    countdown: settings.countdown || null,
  });
  const payload = {
    text,
    model: profile.model,
    settings,
    profileName: profile.name,
    countdown: settings.countdown,
  };
  await updateSession(() => session);

  if (pick.frameId != null) {
    const res = await begin(tab.id, pick.frameId, session.id, payload);
    if (res && res.ok) return { ok: true, mode: 'direct', sessionId: session.id, field: res.field, countdown: settings.countdown };
  }
  // No focused field: wait for a click into one.
  await chrome.storage.session.set({ [PENDING_KEY]: { sessionId: session.id, tabId: tab.id, payload } });
  await updateSession((cur) => (cur && cur.id === session.id ? Object.assign({}, cur, { status: 'armed' }) : undefined));
  await sendToFrame(tab.id, null, { type: 'pat:arm', sessionId: session.id });
  return { ok: true, mode: 'armed', sessionId: session.id };
}

async function begin(tabId, frameId, sessionId, payload) {
  const res = await sendToFrame(tabId, frameId, Object.assign({ type: 'pat:begin', sessionId }, payload));
  if (!res || !res.ok) return res || { ok: false, reason: 'unreachable' };
  await updateSession((cur) => {
    if (!cur || cur.id !== sessionId) return undefined;
    const next = Object.assign({}, cur, { frameId, field: res.field || cur.field });
    if (cur.status === 'starting' || cur.status === 'armed') next.status = payload.countdown > 0 ? 'countdown' : 'typing';
    return next;
  });
  return res;
}

async function cancelArmed(s, status) {
  await chrome.storage.session.remove(PENDING_KEY);
  if (s.tabId != null) await sendToFrame(s.tabId, null, { type: 'pat:disarm' });
  await endSession(s.id, status || 'stopped', null);
}

async function stopActive(reason) {
  const s = await getSession();
  if (!s || !ACTIVE.has(s.status)) return;
  if (s.status === 'armed' || s.status === 'starting' || s.frameId == null) {
    await cancelArmed(s, 'stopped');
    return;
  }
  await sendToFrame(s.tabId, s.frameId, { type: 'pat:control', action: 'stop', sessionId: s.id, reason });
  await endSession(s.id, 'stopped', null);
}

async function control(action, reason) {
  const s = await getSession();
  if (!s || !ACTIVE.has(s.status)) return fail('no-run', 'Nothing is being typed right now.');
  if (s.status === 'armed' || s.status === 'starting' || s.frameId == null) {
    if (action === 'stop' || action === 'toggle') {
      await cancelArmed(s, 'stopped');
      return { ok: true };
    }
    return { ok: false };
  }
  const res = await sendToFrame(s.tabId, s.frameId, { type: 'pat:control', action, sessionId: s.id, reason });
  if (!res) {
    await endSession(s.id, 'stopped', 'The page was closed or reloaded, so typing stopped.', true);
    return fail('gone', 'The page was closed or reloaded, so typing stopped.');
  }
  return { ok: !!res.ok };
}

/** Confirms that an active run is still alive in its page (it may have been reloaded). */
async function verifySession() {
  const s = await getSession();
  if (!s || !ACTIVE.has(s.status)) return s;
  if (s.status === 'starting') {
    if (Date.now() - s.startedAt > 20000) await endSession(s.id, 'error', 'Typing did not start. Try again.');
    return getSession();
  }
  if (s.status === 'armed') {
    const res = await sendToFrame(s.tabId, 0, { type: 'pat:ping' });
    if (!res || !res.armed) {
      await chrome.storage.session.remove(PENDING_KEY);
      await endSession(s.id, 'stopped', null);
    }
    return getSession();
  }
  const res = await sendToFrame(s.tabId, s.frameId, { type: 'pat:ping' });
  if (!res || res.sessionId !== s.id) await endSession(s.id, 'stopped', 'The page was reloaded or closed, so typing stopped.', true);
  return getSession();
}

/** Shows a short message on the page, or a red badge where the page cannot show one (the popup explains it). */
async function notify(tabId, message) {
  if (tabId == null) return;
  const shown = await sendToFrame(tabId, 0, { type: 'pat:toast', message, tone: 'warn' });
  if (shown) return;
  await setBadge(tabId, { text: '!', color: '#d64545' });
  clearTimeout(badgeTimers.get(tabId));
  badgeTimers.set(
    tabId,
    setTimeout(async () => {
      const cur = await getSession();
      if (!cur || cur.tabId !== tabId || !ACTIVE.has(cur.status)) setBadge(tabId, badgeFor(null));
    }, 8000)
  );
}

/* ------------------------------------------------------------------ *
 * Messages from the content script and the extension pages
 * ------------------------------------------------------------------ */

function fromExtensionPage(sender) {
  return !!sender && sender.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(EXTENSION_ORIGIN);
}

function fromContentScript(sender) {
  return !!sender && sender.id === chrome.runtime.id && !!sender.tab && !fromExtensionPage(sender);
}

const handlers = {
  async 'pat:target'(msg, sender) {
    if (!fromExtensionPage(sender)) return fail('denied', 'Not allowed.');
    return describeTarget(msg.tabId);
  },

  async 'pat:start'(msg, sender) {
    if (!fromExtensionPage(sender)) return fail('denied', 'Not allowed.');
    return startRun({ tabId: msg.tabId, text: msg.text, source: msg.source || 'popup' });
  },

  async 'pat:get-session'(msg, sender) {
    if (!fromExtensionPage(sender)) return fail('denied', 'Not allowed.');
    return { ok: true, session: await verifySession() };
  },

  async 'pat:control'(msg, sender) {
    if (!fromExtensionPage(sender) && !fromContentScript(sender)) return fail('denied', 'Not allowed.');
    const action = ['pause', 'resume', 'toggle', 'stop'].includes(msg.action) ? msg.action : null;
    if (!action) return fail('bad-action', 'Unknown action.');
    return control(action, msg.reason);
  },

  async 'pat:armed-target'(msg, sender) {
    if (!fromContentScript(sender)) return fail('denied', 'Not allowed.');
    const tabId = sender.tab.id;
    const { [PENDING_KEY]: pending } = await chrome.storage.session.get(PENDING_KEY);
    if (!pending || pending.sessionId !== msg.sessionId || pending.tabId !== tabId) return { ok: false };
    await chrome.storage.session.remove(PENDING_KEY);
    await sendToFrame(tabId, null, { type: 'pat:disarm' });
    const res = await begin(tabId, sender.frameId, pending.sessionId, pending.payload);
    if (!res || !res.ok) {
      await endSession(pending.sessionId, 'error', 'Could not type into that field. Click into a text field and start again.');
      await notify(tabId, 'Could not type into that field. Click into a text field and start again.');
      return { ok: false };
    }
    return { ok: true };
  },

  async 'pat:progress'(msg, sender) {
    if (!fromContentScript(sender) || !msg.snapshot) return { ok: false };
    const snap = msg.snapshot;
    const s = await updateSession((cur) => {
      if (!cur || cur.id !== snap.sessionId || FINAL.has(cur.status)) return undefined;
      return mergeSnapshot(cur, snap, sender.frameId);
    });
    if (s && s.id === snap.sessionId && sender.frameId !== 0) {
      // Runs inside a frame: the panel lives in the top frame.
      sendToFrame(sender.tab.id, 0, { type: 'pat:hud', snapshot: snap });
    }
    return { ok: true };
  },

  async 'pat:finished'(msg, sender) {
    if (!fromContentScript(sender) || !msg.snapshot) return { ok: false };
    const snap = msg.snapshot;
    // The page's last progress report may already have marked the run finished; record it once either way.
    let record = false;
    const s = await updateSession((cur) => {
      if (!cur || cur.id !== snap.sessionId) return undefined;
      record = !cur.recorded;
      return Object.assign(mergeSnapshot(cur, snap, sender.frameId), { orphaned: false, recorded: true });
    });
    if (s && s.id === snap.sessionId) {
      if (sender.frameId !== 0) sendToFrame(sender.tab.id, 0, { type: 'pat:hud', snapshot: snap });
      if (record && (s.status === 'done' || s.committed > 0)) {
        await Store.saveLastRun({
          state: s.status,
          total: s.total,
          committed: s.committed,
          avgWpm: s.avgWpm,
          elapsedMs: s.elapsedMs,
          corrections: s.corrections,
          keystrokes: s.keystrokes,
          profileName: s.profileName,
          source: s.source,
          error: s.error,
        });
      }
    }
    return { ok: true };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  const handler = handlers[msg.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then(
      (res) => sendResponse(res === undefined ? { ok: true } : res),
      (err) => {
        console.error('[Personal Autotyper]', msg.type, err);
        sendResponse(fail('internal', (err && err.message) || 'Something went wrong.'));
      }
    );
  return true;
});

/* ------------------------------------------------------------------ *
 * Keyboard shortcuts and context menu
 * ------------------------------------------------------------------ */

async function toggleFromShortcut(tab) {
  const s = await verifySession();
  if (s && ACTIVE.has(s.status) && (!tab || s.tabId === tab.id)) {
    if (s.status === 'typing') return control('pause');
    if (s.status === 'paused') return control('resume');
    return control('stop'); // cancels a countdown or a wait for a click
  }
  const res = await startRun({ tabId: tab ? tab.id : null, source: 'shortcut' });
  if (!res.ok) await notify(tab ? tab.id : null, res.message);
  return res;
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'toggle-typing') toggleFromShortcut(tab).catch((e) => console.error(e));
  else if (command === 'stop-typing') control('stop').catch((e) => console.error(e));
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU.typeHere && tab) {
    startRun({ tabId: tab.id, frameId: info.frameId, source: 'menu' })
      .then((res) => (res.ok ? null : notify(tab.id, res.message)))
      .catch((e) => console.error(e));
  } else if (info.menuItemId === MENU.toggle) control('toggle').catch((e) => console.error(e));
  else if (info.menuItemId === MENU.stop) control('stop').catch((e) => console.error(e));
});

/* ------------------------------------------------------------------ *
 * Tabs and lifecycle
 * ------------------------------------------------------------------ */

chrome.tabs.onRemoved.addListener(async (tabId) => {
  badgeCache.delete(tabId);
  const s = await getSession();
  if (s && s.tabId === tabId && ACTIVE.has(s.status)) {
    await chrome.storage.session.remove(PENDING_KEY);
    await endSession(s.id, 'stopped', 'The tab was closed.');
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.status !== 'loading') return;
  badgeCache.delete(tabId);
  const s = await getSession();
  if (!s || s.tabId !== tabId || !ACTIVE.has(s.status)) return;
  // Single-page apps change URL without reloading; only a real reload ends the run.
  setTimeout(() => verifySession().catch(() => {}), 800);
});

chrome.runtime.onInstalled.addListener((details) => {
  createMenus();
  Store.init().catch((e) => console.error(e));
  if (details.reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('training.html?welcome=1') });
});

chrome.runtime.onStartup.addListener(() => {
  createMenus();
  Store.init().catch((e) => console.error(e));
});

// Handy for automated tests (only reachable from inside the extension).
self.PATBackground = { startRun, control, describeTarget, verifySession, getSession, pickFrame, restrictedPage, toggleFromShortcut };
