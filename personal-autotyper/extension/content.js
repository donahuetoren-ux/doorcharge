/*
 * Personal Autotyper · content.js
 *
 * Injected on demand (when you open the popup, press the shortcut or use the
 * right-click menu) into the frames of the current tab. It finds the field to
 * type into, runs the typing session from typing-engine.js and shows the
 * on-page progress panel.
 *
 * It never reads or records what you type on websites: your own key presses
 * are only used to pause a running session (Esc stops it).
 */
(() => {
  'use strict';

  const VERSION = '1.0.0';
  const prior = globalThis.__PAT_CONTENT__;
  if (prior && prior.alive()) return;
  if (prior) {
    try {
      prior.teardown();
    } catch (e) {
      /* the previous copy belonged to an extension version that was reloaded */
    }
  }

  const Engine = globalThis.PATEngine;
  if (!Engine) return;
  const { resolveEditable, deepActiveElement } = Engine.dom;
  const isTop = window.top === window;
  const ac = new AbortController();
  const listen = (target, type, fn, opts) => target.addEventListener(type, fn, Object.assign({ signal: ac.signal }, opts || {}));

  /* ------------------------------------------------------------------ *
   * Extension messaging
   * ------------------------------------------------------------------ */

  function alive() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  function send(msg) {
    if (!alive()) {
      onInvalidated();
      return Promise.resolve(null);
    }
    try {
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch (e) {
      onInvalidated();
      return Promise.resolve(null);
    }
  }

  /* ------------------------------------------------------------------ *
   * Fields
   * ------------------------------------------------------------------ */

  let lastField = null;
  let lastFocusAt = 0;
  const adapters = new WeakMap();

  function adapterFor(el) {
    let a = adapters.get(el);
    if (!a) {
      a = Engine.createInputAdapter(el);
      adapters.set(el, a);
    }
    return a;
  }

  function eventField(e) {
    const node = e.composedPath ? e.composedPath()[0] : e.target;
    return node && node.nodeType === 1 ? resolveEditable(node) : null;
  }

  /**
   * The focused element, looking inside shadow roots and same-origin frames
   * (classic rich-text editors such as TinyMCE put their editing area in an
   * about:blank iframe that may not get its own copy of this script).
   */
  function findFocus() {
    let active = deepActiveElement(document);
    let nested = false;
    for (let i = 0; i < 6 && active && (active.tagName === 'IFRAME' || active.tagName === 'FRAME'); i++) {
      let inner = null;
      try {
        inner = active.contentDocument;
      } catch (e) {
        inner = null;
      }
      if (!inner) break;
      active = deepActiveElement(inner);
      nested = true;
    }
    return { active, nested };
  }

  function currentField() {
    const { active } = findFocus();
    const el = active ? resolveEditable(active) : null;
    if (el && !isOwnUi(el)) return { el, focused: true };
    if (lastField && lastField.isConnected && resolveEditable(lastField) === lastField) return { el: lastField, focused: false };
    return null;
  }

  function labelText(el) {
    try {
      if (el.labels && el.labels.length) return el.labels[0].textContent;
      const ids = el.getAttribute('aria-labelledby');
      if (ids) {
        const l = el.ownerDocument.getElementById(ids.split(/\s+/)[0]);
        if (l) return l.textContent;
      }
    } catch (e) {
      /* ignore */
    }
    return '';
  }

  function describeField(el) {
    const tag = el.tagName;
    let kind;
    let editor = null;
    if (tag === 'TEXTAREA') kind = 'Text area';
    else if (tag === 'INPUT') {
      kind =
        { email: 'Email field', search: 'Search box', url: 'URL field', tel: 'Phone field', password: 'Password field', number: 'Number field' }[
          el.type
        ] || 'Text field';
    } else {
      kind = 'Rich text editor';
      const has = (sel) => {
        try {
          return !!el.closest(sel);
        } catch (e) {
          return false;
        }
      };
      if (has('.ProseMirror')) editor = 'ProseMirror';
      else if (el.hasAttribute('data-lexical-editor')) editor = 'Lexical';
      else if (el.hasAttribute('data-slate-editor')) editor = 'Slate';
      else if (el.classList.contains('ql-editor')) editor = 'Quill';
      else if (has('.DraftEditor-root')) editor = 'Draft.js';
      else if (el.classList.contains('ck-editor__editable')) editor = 'CKEditor';
      else if (el.id === 'tinymce' || el.classList.contains('mce-content-body')) editor = 'TinyMCE';
      else if (el.classList.contains('cm-content')) editor = 'CodeMirror';
      else if (el.ownerDocument.designMode === 'on') editor = 'Document';
      if (editor) kind = `${editor} editor`;
    }
    const raw =
      el.getAttribute('aria-label') ||
      el.getAttribute('placeholder') ||
      el.getAttribute('data-placeholder') ||
      labelText(el) ||
      el.getAttribute('title') ||
      el.getAttribute('name') ||
      '';
    return {
      kind,
      editor,
      label: String(raw).trim().replace(/\s+/g, ' ').slice(0, 48),
      multiline: tag !== 'INPUT',
      site: location.hostname || (location.protocol === 'file:' ? 'local file' : 'this page'),
    };
  }

  /** Called by the background (through scripting.executeScript) to pick the frame with the focused field. */
  function describe() {
    const top = deepActiveElement(document);
    const activeIsFrame = !!top && (top.tagName === 'IFRAME' || top.tagName === 'FRAME');
    let activeFrameUrl = null;
    if (activeIsFrame) {
      try {
        activeFrameUrl = top.src || null;
      } catch (e) {
        activeFrameUrl = null;
      }
    }
    const { active, nested } = findFocus();
    const field = active ? resolveEditable(active) : null;
    const ok = !!(field && !isOwnUi(field));
    const shown = ok ? field : lastField && lastField.isConnected ? lastField : null;
    // An idle editor frame reports its editable <body> as active even when you are not in it (see pickFrame).
    const doc = active && active.ownerDocument;
    const atBody = ok && !nested && !!doc && (active === doc.body || active === doc.documentElement);
    return {
      version: VERSION,
      url: location.href,
      isTop,
      hasFocus: document.hasFocus(),
      focusedField: ok && !nested,
      nestedField: ok && nested,
      bodyField: atBody,
      info: shown ? describeField(shown) : null,
      activeIsFrame,
      activeFrameUrl,
      lastFocusAt,
      running: !!run,
    };
  }

  listen(
    document,
    'focusin',
    (e) => {
      const el = eventField(e);
      if (!el || isOwnUi(el)) return;
      lastField = el;
      lastFocusAt = Date.now();
      // Only a field you click or tab into counts; pages also move focus by script.
      if (armed && e.isTrusted && Date.now() - lastGestureAt < 1500) onArmedField(el);
      if (run && run.waitingForField && e.isTrusted) reattach(el);
    },
    { capture: true }
  );

  listen(
    document,
    'focusout',
    (e) => {
      const el = eventField(e);
      if (el && el === lastField) adapterFor(el).saveCaret();
    },
    { capture: true }
  );

  /* ------------------------------------------------------------------ *
   * On-page interface (shadow DOM, never steals focus from the field)
   * ------------------------------------------------------------------ */

  const ICONS = {
    pause: '<svg viewBox="0 0 16 16" width="14" height="14"><rect x="3.5" y="2.5" width="3" height="11" rx="1" fill="currentColor"/><rect x="9.5" y="2.5" width="3" height="11" rx="1" fill="currentColor"/></svg>',
    play: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M4.5 2.8v10.4a.8.8 0 0 0 1.2.7l8.3-5.2a.8.8 0 0 0 0-1.4L5.7 2.1a.8.8 0 0 0-1.2.7z" fill="currentColor"/></svg>',
    stop: '<svg viewBox="0 0 16 16" width="14" height="14"><rect x="3" y="3" width="10" height="10" rx="2" fill="currentColor"/></svg>',
    min: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M4 8h8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    close: '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M4.5 4.5l7 7m0-7l-7 7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
    cursor: '<svg viewBox="0 0 16 16" width="15" height="15"><path d="M6 2.5h4M6 13.5h4M8 2.5v11" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  };

  const UI_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .layer { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647;
      font: 500 12.5px/1.4 ui-sans-serif, system-ui, -apple-system, "Segoe UI Variable Text", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      color: #e8eaf2; -webkit-font-smoothing: antialiased; letter-spacing: .005em; }
    .num { font-variant-numeric: tabular-nums; }
    .hl { position: fixed; border-radius: 8px; border: 2px solid rgba(139,124,255,.95);
      box-shadow: 0 0 0 5px rgba(139,124,255,.18), 0 0 24px rgba(139,124,255,.25); opacity: 0;
      transition: opacity .3s ease, top .12s ease, left .12s ease, width .12s ease, height .12s ease; }
    .hl.on { opacity: 1; }
    .hl.soft { border-style: dashed; border-color: rgba(139,124,255,.75); box-shadow: 0 0 0 4px rgba(139,124,255,.10); }
    .panel { position: fixed; pointer-events: auto; background: rgba(16,18,25,.94);
      -webkit-backdrop-filter: blur(16px) saturate(1.3); backdrop-filter: blur(16px) saturate(1.3);
      border: 1px solid rgba(255,255,255,.08); border-radius: 14px;
      box-shadow: 0 18px 48px rgba(0,0,0,.42), 0 2px 8px rgba(0,0,0,.25);
      opacity: 0; transform: translateY(10px) scale(.98); transition: opacity .22s ease, transform .22s cubic-bezier(.2,.8,.2,1); }
    .panel.show { opacity: 1; transform: none; }
    .hud { right: 20px; bottom: 20px; width: 296px; padding: 12px 12px 11px; }
    .hud.top { bottom: auto; top: 20px; }
    .hud.min { width: auto; padding: 8px 10px; border-radius: 999px; }
    .hud.min .body, .hud.min .meta { display: none; }
    .row { display: flex; align-items: center; gap: 8px; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #8b7cff; flex: none; box-shadow: 0 0 0 3px rgba(139,124,255,.2); }
    .hud[data-state="typing"] .dot { animation: pulse 1.4s ease-in-out infinite; }
    .hud[data-state="paused"] .dot { background: #f5b454; box-shadow: 0 0 0 3px rgba(245,180,84,.18); }
    .hud[data-state="done"] .dot { background: #3dd68c; box-shadow: 0 0 0 3px rgba(61,214,140,.18); }
    .hud[data-state="error"] .dot, .hud[data-state="stopped"] .dot { background: #ff6b6b; box-shadow: 0 0 0 3px rgba(255,107,107,.16); }
    @keyframes pulse { 0%,100% { transform: scale(1); opacity: 1 } 50% { transform: scale(.75); opacity: .6 } }
    .title { font-weight: 650; font-size: 13px; color: #f4f5fa; white-space: nowrap; }
    .meta { color: #8c93a6; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex: 1; }
    .actions { display: flex; gap: 4px; margin-left: auto; }
    button { all: unset; cursor: pointer; display: inline-grid; place-items: center; width: 28px; height: 28px; border-radius: 8px;
      color: #c9cede; background: rgba(255,255,255,.05); transition: background .15s, color .15s, transform .08s; }
    button:hover { background: rgba(255,255,255,.11); color: #fff; }
    button:active { transform: scale(.94); }
    button.primary { background: rgba(139,124,255,.22); color: #d9d3ff; }
    button.primary:hover { background: rgba(139,124,255,.34); color: #fff; }
    button.text { width: auto; padding: 0 12px; font-weight: 600; font-size: 12px; }
    .body { margin-top: 10px; }
    .bar { height: 4px; border-radius: 4px; background: rgba(255,255,255,.07); overflow: hidden; }
    .fill { height: 100%; width: 0%; border-radius: 4px; background: linear-gradient(90deg, #8b7cff, #5aa8ff);
      transition: width .25s ease; position: relative; }
    .hud[data-state="typing"] .fill::after { content: ""; position: absolute; inset: 0;
      background: linear-gradient(90deg, transparent, rgba(255,255,255,.35), transparent); animation: shimmer 1.6s linear infinite; }
    @keyframes shimmer { from { transform: translateX(-100%) } to { transform: translateX(100%) } }
    .hud[data-state="done"] .fill { background: linear-gradient(90deg, #3dd68c, #5ee0d1); }
    .hud[data-state="paused"] .fill { background: linear-gradient(90deg, #f5b454, #f59e54); }
    .stats { display: flex; justify-content: space-between; margin-top: 8px; color: #9aa1b4; font-size: 11.5px; }
    .stats b { color: #e8eaf2; font-weight: 600; }
    .note { margin-top: 8px; color: #b9bfd0; font-size: 11.5px; }
    .note:empty { display: none; }
    .count { font-size: 30px; font-weight: 700; color: #fff; text-align: center; line-height: 1; padding: 6px 0 2px; }
    .count span { display: inline-block; animation: pop .9s ease both; }
    @keyframes pop { 0% { transform: scale(.6); opacity: 0 } 25% { transform: scale(1.08); opacity: 1 } 100% { transform: scale(1); opacity: 1 } }
    .banner { left: 50%; top: 18px; transform: translate(-50%, -10px); display: flex; align-items: center; gap: 10px;
      padding: 9px 10px 9px 14px; border-radius: 999px; }
    .banner.show { transform: translate(-50%, 0); }
    .banner .ico { color: #b4a9ff; display: grid; place-items: center; }
    .banner .msg { font-weight: 600; color: #f4f5fa; white-space: nowrap; }
    .banner .sub { color: #8c93a6; white-space: nowrap; }
    .toast { left: 50%; bottom: 24px; transform: translate(-50%, 10px); padding: 10px 14px; max-width: 420px; }
    .toast.show { transform: translate(-50%, 0); }
    .toast.warn { border-color: rgba(245,180,84,.35); }
    @media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
  `;

  let uiHost = null;
  let uiRoot = null;

  function isOwnUi(node) {
    return !!(uiHost && node && (node === uiHost || (node.nodeType === 1 && uiHost.contains(node))));
  }

  function ensureUi() {
    if (uiHost && uiHost.isConnected) return uiRoot;
    uiHost = document.createElement('div');
    uiHost.setAttribute('data-personal-autotyper', '');
    uiHost.style.cssText = 'all: initial; position: fixed; inset: auto; width: 0; height: 0; z-index: 2147483647;';
    uiRoot = uiHost.attachShadow({ mode: 'closed' });
    try {
      // A constructed style sheet is not affected by the page's Content-Security-Policy.
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(UI_CSS);
      uiRoot.adoptedStyleSheets = [sheet];
      uiRoot.innerHTML = '<div class="layer"></div>';
    } catch (e) {
      uiRoot.innerHTML = `<style>${UI_CSS}</style><div class="layer"></div>`;
    }
    (document.documentElement || document.body).appendChild(uiHost);
    // Clicks in the panel must not move focus out of the field being typed into.
    uiRoot.addEventListener('mousedown', (e) => e.preventDefault(), true);
    uiRoot.addEventListener('pointerdown', (e) => e.stopPropagation(), true);
    return uiRoot;
  }

  function layer() {
    return ensureUi().querySelector('.layer');
  }

  function el(tag, cls, html) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  }

  /* Field highlight ---------------------------------------------------- */

  let hlBox = null;
  let hlTimer = null;
  function highlight(target, opts) {
    const o = opts || {};
    if (!target || !target.getBoundingClientRect) return;
    const r = target.getBoundingClientRect();
    if (!hlBox || !hlBox.isConnected) {
      hlBox = el('div', 'hl');
      layer().appendChild(hlBox);
    }
    hlBox.classList.toggle('soft', !!o.soft);
    Object.assign(hlBox.style, {
      left: `${Math.round(r.left - 4)}px`,
      top: `${Math.round(r.top - 4)}px`,
      width: `${Math.round(r.width + 8)}px`,
      height: `${Math.round(r.height + 8)}px`,
    });
    requestAnimationFrame(() => hlBox && hlBox.classList.add('on'));
    clearTimeout(hlTimer);
    if (!o.sticky) hlTimer = setTimeout(clearHighlight, o.ms || 1100);
  }

  function clearHighlight() {
    clearTimeout(hlTimer);
    if (hlBox) hlBox.classList.remove('on');
  }

  /* Toast -------------------------------------------------------------- */

  let toastEl = null;
  let toastTimer = null;
  function toast(message, tone) {
    if (!toastEl || !toastEl.isConnected) {
      toastEl = el('div', 'panel toast');
      layer().appendChild(toastEl);
    }
    toastEl.className = `panel toast${tone === 'warn' ? ' warn' : ''}`;
    toastEl.textContent = message;
    requestAnimationFrame(() => toastEl.classList.add('show'));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl && toastEl.classList.remove('show'), 4200);
  }

  /* Armed-mode banner ---------------------------------------------------- */

  let bannerEl = null;
  function showBanner() {
    if (!isTop) return;
    if (!bannerEl || !bannerEl.isConnected) {
      bannerEl = el(
        'div',
        'panel banner',
        `<span class="ico">${ICONS.cursor}</span><span class="msg">Click into the field you want typed into</span><span class="sub">Esc to cancel</span><button class="text" data-act="cancel">Cancel</button>`
      );
      bannerEl.querySelector('[data-act="cancel"]').addEventListener('click', () => {
        if (armed) send({ type: 'pat:control', action: 'stop' });
        disarm();
      });
      layer().appendChild(bannerEl);
    }
    requestAnimationFrame(() => bannerEl.classList.add('show'));
  }

  function hideBanner() {
    if (bannerEl) bannerEl.classList.remove('show');
  }

  /* Progress panel (top frame only) -------------------------------------- */

  const hud = {
    node: null,
    minimized: false,
    hideTimer: null,
    lastState: null,
    remote: null, // session snapshot of a run in another frame

    mount() {
      if (this.node && this.node.isConnected) return this.node;
      const n = el(
        'div',
        'panel hud',
        `<div class="row">
           <span class="dot"></span><span class="title">Typing</span><span class="meta"></span>
           <div class="actions">
             <button data-act="toggle" class="b-toggle primary" title="Pause">${ICONS.pause}</button>
             <button data-act="stop" class="b-stop" title="Stop (Esc)">${ICONS.stop}</button>
             <button data-act="min" class="b-min" title="Minimise">${ICONS.min}</button>
           </div>
         </div>
         <div class="body">
           <div class="count" hidden></div>
           <div class="bar"><div class="fill"></div></div>
           <div class="stats num"><span class="pct"></span><span class="wpm"></span><span class="eta"></span></div>
           <div class="note"></div>
         </div>`
      );
      n.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        const act = b.getAttribute('data-act');
        if (act === 'min') {
          this.minimized = !this.minimized;
          n.classList.toggle('min', this.minimized);
          return;
        }
        if (act === 'close') {
          this.hide(0);
          return;
        }
        if (run) control(act === 'toggle' ? 'toggle' : 'stop');
        else send({ type: 'pat:control', action: act === 'toggle' ? 'toggle' : 'stop' });
      });
      layer().appendChild(n);
      this.node = n;
      return n;
    },

    render(s) {
      if (!isTop || !s) return;
      const settingsShow = s.showOverlay !== false;
      if (!settingsShow) {
        this.hide(0);
        return;
      }
      const n = this.mount();
      clearTimeout(this.hideTimer);
      const state = s.state;
      n.setAttribute('data-state', state);
      const q = (sel) => n.querySelector(sel);
      const titles = {
        countdown: 'Get ready',
        typing: 'Typing',
        paused: 'Paused',
        done: 'Done',
        stopped: 'Stopped',
        error: 'Something went wrong',
      };
      q('.title').textContent = titles[state] || 'Typing';
      const where = s.field ? s.field.label || s.field.kind : '';
      q('.meta').textContent = [s.profileName, where].filter(Boolean).join(' · ');
      const toggle = q('.b-toggle');
      const stop = q('.b-stop');
      const minBtn = q('.b-min');
      const finished = state === 'done' || state === 'stopped' || state === 'error';
      toggle.hidden = finished || state === 'countdown';
      toggle.innerHTML = state === 'paused' ? ICONS.play : ICONS.pause;
      toggle.title = state === 'paused' ? 'Resume' : 'Pause';
      stop.innerHTML = finished ? ICONS.close : ICONS.stop;
      stop.title = finished ? 'Close' : state === 'countdown' ? 'Cancel (Esc)' : 'Stop (Esc)';
      stop.setAttribute('data-act', finished ? 'close' : 'stop');
      minBtn.hidden = finished;
      const count = q('.count');
      if (state === 'countdown') {
        count.hidden = false;
        const v = String(s.countdown || '');
        if (count.textContent !== v) count.innerHTML = `<span>${v}</span>`;
      } else count.hidden = true;
      const pct = Math.round((s.progress || 0) * 100);
      q('.fill').style.width = `${state === 'done' ? 100 : pct}%`;
      q('.pct').innerHTML = `<b>${state === 'done' ? 100 : pct}%</b>&nbsp; ${fmtInt(s.committed)} / ${fmtInt(s.total)}`;
      q('.wpm').innerHTML = state === 'done' ? `<b>${s.avgWpm || 0}</b> WPM avg` : `<b>${s.wpm || 0}</b> WPM`;
      q('.eta').textContent = state === 'done' ? fmtTime(s.elapsedMs) : state === 'countdown' ? '' : `${fmtTime(s.etaMs)} left`;
      q('.note').textContent = noteFor(s);
      this.place();
      requestAnimationFrame(() => n.classList.add('show'));
      if (finished) this.hide(state === 'done' ? 5200 : state === 'error' ? 8000 : 2600);
      this.lastState = state;
    },

    /** Keeps the panel clear of the field being typed into (chat boxes often sit bottom right). */
    place() {
      if (!this.node) return;
      let rect = null;
      try {
        if (run && run.el && run.el.ownerDocument === document) rect = run.el.getBoundingClientRect();
      } catch (e) {
        rect = null;
      }
      const w = window.innerWidth;
      const h = window.innerHeight;
      const overlaps = !!rect && rect.bottom > h - 150 && rect.right > w - 340 && rect.top < h;
      this.node.classList.toggle('top', overlaps);
    },

    hide(delay) {
      clearTimeout(this.hideTimer);
      const go = () => {
        if (this.node) this.node.classList.remove('show');
      };
      if (delay) this.hideTimer = setTimeout(go, delay);
      else go();
    },
  };

  const PAUSE_NOTES = {
    user: 'Paused. Press resume to continue.',
    'you-typed': 'Paused because you typed. Resume when ready.',
    'you-clicked': 'Paused because you clicked. Resume to continue where it left off.',
    'tab-hidden': 'Paused while this tab is in the background.',
    'target-lost': 'The text field disappeared. Click into it to continue.',
  };

  function noteFor(s) {
    if (s.state === 'paused') return PAUSE_NOTES[s.pauseReason] || 'Paused.';
    if (s.state === 'error') return s.error || 'Typing stopped unexpectedly.';
    if (s.state === 'stopped') return s.pauseReason === 'escape' ? 'Stopped with Esc.' : '';
    if (s.state === 'done') {
      const n = s.corrections || 0;
      return `${fmtInt(s.total)} ${s.total === 1 ? 'character' : 'characters'} · ${n} ${n === 1 ? 'correction' : 'corrections'}`;
    }
    if (s.state === 'countdown') return 'Esc cancels. Your own typing or clicks pause it.';
    return '';
  }

  function fmtInt(n) {
    return (Number(n) || 0).toLocaleString();
  }

  function fmtTime(ms) {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}:${String(s % 60).padStart(2, '0')}`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
  }

  /* ------------------------------------------------------------------ *
   * Armed mode: wait for the user to click into a field
   * ------------------------------------------------------------------ */

  let armed = null; // { sessionId }
  let hoverRaf = 0;
  let lastGestureAt = 0;

  // Remembers your last click or key press, so armed mode can tell your choice from script focus.
  const noteGesture = (e) => {
    if (e.isTrusted) lastGestureAt = Date.now();
  };
  listen(document, 'pointerdown', noteGesture, { capture: true, passive: true });
  listen(document, 'keydown', noteGesture, { capture: true, passive: true });

  function arm(msg) {
    armed = { sessionId: msg.sessionId };
    if (isTop) showBanner();
  }

  function disarm() {
    armed = null;
    hideBanner();
    clearHighlight();
  }

  function onArmedField(field) {
    const id = armed.sessionId;
    disarm();
    highlight(field);
    send({ type: 'pat:armed-target', sessionId: id });
  }

  listen(
    document,
    'mousemove',
    (e) => {
      if (!armed || hoverRaf) return;
      hoverRaf = requestAnimationFrame(() => {
        hoverRaf = 0;
        if (!armed) return;
        const field = eventField(e);
        if (field && !isOwnUi(field)) highlight(field, { soft: true, sticky: true });
        else clearHighlight();
      });
    },
    { passive: true }
  );

  listen(
    document,
    'pointerdown',
    (e) => {
      if (!armed || !e.isTrusted) return;
      const field = eventField(e);
      if (!field || isOwnUi(field)) return;
      // A click into a field that was already focused does not fire focusin.
      setTimeout(() => {
        if (armed && resolveEditable(deepActiveElement(document)) === field) onArmedField(field);
      }, 60);
    },
    { capture: true }
  );

  /* ------------------------------------------------------------------ *
   * Typing runs
   * ------------------------------------------------------------------ */

  let run = null;
  let lastReport = 0;
  let reportTimer = null;

  function snapshotFor(r, extra) {
    const base = r.session
      ? r.session.snapshot()
      : { state: r.state, total: r.total, committed: 0, progress: 0, wpm: 0, avgWpm: 0, elapsedMs: 0, etaMs: r.estimateMs || 0, corrections: 0 };
    return Object.assign(
      base,
      {
        sessionId: r.id,
        profileName: r.profileName,
        field: r.field,
        showOverlay: r.settings.showOverlay,
        pauseOnInteract: r.settings.pauseOnInteract !== false,
      },
      extra || {}
    );
  }

  function report(r, extra, force) {
    const snap = snapshotFor(r, extra);
    if (isTop) {
      try {
        hud.render(snap);
      } catch (e) {
        /* the panel is optional; progress must still be reported */
      }
    }
    const t = Date.now();
    clearTimeout(reportTimer);
    if (force || t - lastReport >= 200) {
      lastReport = t;
      send({ type: 'pat:progress', snapshot: snap });
    } else {
      reportTimer = setTimeout(() => {
        lastReport = Date.now();
        if (run === r || r.finished) send({ type: 'pat:progress', snapshot: snapshotFor(r, extra) });
      }, 200 - (t - lastReport));
    }
  }

  function beginRun(msg) {
    if (run) stopRun('replaced');
    const field = currentField();
    if (!field) return { ok: false, reason: 'no-field' };
    const settings = Object.assign({}, msg.settings || {});
    const adapter = adapterFor(field.el);
    adapter.setOptions({ keyEvents: settings.keyEvents !== false, newlineMode: settings.newlineMode });
    if (!field.focused) adapter.focus();
    const info = describeField(field.el);
    const r = {
      id: msg.sessionId,
      el: field.el,
      adapter,
      settings,
      profileName: msg.profileName || '',
      field: info,
      state: 'countdown',
      session: null,
      text: msg.text,
      model: msg.model,
      total: Engine.graphemes(Engine.prepareText(msg.text, { multiline: adapter.multiline })).length,
      estimateMs: 0,
      countdownTimer: null,
    };
    run = r;
    watchDocument(field.el.ownerDocument);
    highlight(field.el, { ms: 1300 });
    const secs = Math.max(0, Math.min(10, Number(msg.countdown != null ? msg.countdown : settings.countdown) || 0));
    if (secs > 0) {
      let left = secs;
      report(r, { state: 'countdown', countdown: left }, true);
      const tickDown = () => {
        if (run !== r || r.state !== 'countdown') return;
        left -= 1;
        if (left <= 0) startSession(r);
        else {
          report(r, { state: 'countdown', countdown: left }, true);
          r.countdownTimer = setTimeout(tickDown, 1000);
        }
      };
      r.countdownTimer = setTimeout(tickDown, 1000);
    } else setTimeout(() => startSession(r), 0);
    return { ok: true, field: info };
  }

  function startSession(r) {
    if (run !== r || r.state !== 'countdown') return;
    if (!r.el.isConnected) {
      const again = currentField();
      if (!again) {
        finishRun(r, snapshotFor(r, { state: 'error', error: 'The text field is gone. Click into a field and start again.' }));
        return;
      }
      r.el = again.el;
      r.adapter = adapterFor(again.el);
    }
    r.session = new Engine.TypingSession({
      adapter: r.adapter,
      text: r.text,
      model: r.model,
      settings: r.settings,
      seed: (Date.now() ^ Engine.hashString(r.id)) >>> 0,
      onUpdate: (snap) => {
        if (snap.state === 'paused' && snap.pauseReason === 'target-lost') handleTargetLost(r);
        report(r, null, snap.state !== 'typing');
      },
      onFinish: (snap) => finishRun(r, snapshotFor(r)),
    });
    r.state = 'typing';
    r.session.start();
  }

  function handleTargetLost(r) {
    // Editors sometimes re-render the field; continue in the field that has focus now.
    setTimeout(() => {
      if (run !== r || !r.session || r.session.state !== 'paused') return;
      const el = resolveEditable(deepActiveElement(document));
      if (el && el !== r.el && !isOwnUi(el)) reattach(el);
      else r.waitingForField = true;
    }, 250);
  }

  function reattach(el) {
    const r = run;
    if (!r || !r.session) return;
    r.waitingForField = false;
    watchDocument(el.ownerDocument);
    r.el = el;
    r.adapter = adapterFor(el);
    r.adapter.setOptions({ keyEvents: r.settings.keyEvents !== false, newlineMode: r.settings.newlineMode });
    r.session.adapter = r.adapter;
    r.field = describeField(el);
    if (r.session.state === 'paused' && r.session.pauseReason === 'target-lost') r.session.resume();
  }

  function finishRun(r, snap) {
    if (r.finished) return;
    r.finished = true;
    clearTimeout(r.countdownTimer);
    r.state = snap.state;
    if (run === r) run = null;
    report(r, { state: snap.state, error: snap.error }, true);
    send({ type: 'pat:finished', snapshot: Object.assign(snapshotFor(r), { state: snap.state, error: snap.error }) });
  }

  function stopRun(reason) {
    const r = run;
    if (!r) return false;
    if (r.session && (r.session.state === 'typing' || r.session.state === 'paused' || r.session.state === 'ready')) {
      r.session.stop(reason);
      if (!r.finished) finishRun(r, snapshotFor(r, { state: 'stopped' }));
    } else finishRun(r, snapshotFor(r, { state: 'stopped', pauseReason: reason }));
    return true;
  }

  function control(action, sessionId, reason) {
    const r = run;
    if (!r || (sessionId && sessionId !== r.id)) return false;
    const s = r.session;
    switch (action) {
      case 'pause':
        return s ? s.pause(reason || 'user') : false;
      case 'resume':
        if (s && s.state === 'paused') {
          if (r.waitingForField || !r.el.isConnected) {
            const el = resolveEditable(deepActiveElement(document));
            if (el && !isOwnUi(el)) reattach(el);
            return true;
          }
          return s.resume();
        }
        return false;
      case 'toggle':
        if (r.state === 'countdown' && !s) return stopRun('user');
        if (s && s.state === 'typing') return s.pause('user');
        if (s && s.state === 'paused') return control('resume', sessionId);
        return false;
      case 'stop':
        return stopRun('user');
      default:
        return false;
    }
  }

  /* Your own input pauses the run --------------------------------------- */

  const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn', 'FnLock', 'OS', 'AltGraph', 'Hyper', 'Super']);

  function onUserKey(e) {
    if (!e.isTrusted) return;
    if (e.key === 'Escape') {
      if (armed) {
        send({ type: 'pat:control', action: 'stop' });
        disarm();
        e.stopPropagation();
        return;
      }
      if (run) {
        stopRun('escape');
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (isTop && hud.remote && (hud.remote.state === 'typing' || hud.remote.state === 'paused' || hud.remote.state === 'countdown')) {
        send({ type: 'pat:control', action: 'stop' });
        e.stopPropagation();
      }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || MODIFIER_KEYS.has(e.key)) return;
    if (run && run.session && run.session.state === 'typing' && run.settings.pauseOnInteract) run.session.pause('you-typed');
    else if (isTop && !run && hud.remote && hud.remote.state === 'typing' && hud.remote.pauseOnInteract !== false) {
      send({ type: 'pat:control', action: 'pause', reason: 'you-typed' });
    }
  }

  function onUserPointer(e) {
    if (!e.isTrusted) return;
    const node = e.composedPath ? e.composedPath()[0] : e.target;
    if (isOwnUi(node)) return;
    if (run && run.session && run.session.state === 'typing' && run.settings.pauseOnInteract) run.session.pause('you-clicked');
    else if (isTop && !run && hud.remote && hud.remote.state === 'typing' && hud.remote.pauseOnInteract !== false) {
      send({ type: 'pat:control', action: 'pause', reason: 'you-clicked' });
    }
  }

  listen(window, 'keydown', onUserKey, { capture: true });
  listen(window, 'pointerdown', onUserPointer, { capture: true });

  const watchedDocs = new WeakSet();
  /** A field inside a same-origin child frame: listen there for your own typing and clicks too. */
  function watchDocument(doc) {
    if (!doc || doc === document || watchedDocs.has(doc)) return;
    const win = doc.defaultView;
    if (!win) return;
    watchedDocs.add(doc);
    listen(win, 'keydown', onUserKey, { capture: true });
    listen(win, 'pointerdown', onUserPointer, { capture: true });
  }

  let hiddenResumeTimer = null;
  listen(document, 'visibilitychange', () => {
    const r = run;
    if (!r || !r.session) return;
    clearTimeout(hiddenResumeTimer);
    if (document.hidden) {
      if (r.session.state === 'typing' && r.settings.pauseOnHidden !== false) r.session.pause('tab-hidden');
    } else if (r.session.state === 'paused' && r.session.pauseReason === 'tab-hidden') {
      hiddenResumeTimer = setTimeout(() => {
        if (run === r && r.session.state === 'paused' && r.session.pauseReason === 'tab-hidden') r.session.resume();
      }, 700);
    }
  });

  /* ------------------------------------------------------------------ *
   * Messages from the extension
   * ------------------------------------------------------------------ */

  function onMessage(msg, sender, sendResponse) {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('pat:')) return undefined;
    switch (msg.type) {
      case 'pat:ping':
        sendResponse({ ok: true, version: VERSION, isTop, sessionId: run ? run.id : null, armed: !!armed });
        return undefined;
      case 'pat:begin':
        disarm();
        sendResponse(beginRun(msg));
        return undefined;
      case 'pat:arm':
        arm(msg);
        sendResponse({ ok: true });
        return undefined;
      case 'pat:disarm':
        disarm();
        sendResponse({ ok: true });
        return undefined;
      case 'pat:control':
        sendResponse({ ok: control(msg.action, msg.sessionId, msg.reason) });
        return undefined;
      case 'pat:hud':
        if (isTop && !run) {
          hud.remote = msg.snapshot;
          try {
            hud.render(msg.snapshot);
          } catch (e) {
            /* ignore */
          }
        }
        sendResponse({ ok: true });
        return undefined;
      case 'pat:toast':
        if (isTop) toast(msg.message, msg.tone);
        sendResponse({ ok: true });
        return undefined;
      default:
        return undefined;
    }
  }

  function onStorage(changes, areaName) {
    if (areaName !== 'local' || !changes['pat.settings'] || !run) return;
    const s = changes['pat.settings'].newValue || {};
    run.settings = Object.assign({}, run.settings, s);
    if (run.session) run.session.updateSettings(s);
    run.adapter.setOptions({ keyEvents: s.keyEvents !== false, newlineMode: s.newlineMode });
    report(run, null, true);
  }

  chrome.runtime.onMessage.addListener(onMessage);
  chrome.storage.onChanged.addListener(onStorage);

  /* ------------------------------------------------------------------ *
   * Lifecycle
   * ------------------------------------------------------------------ */

  let torn = false;
  function teardown() {
    if (torn) return;
    torn = true;
    try {
      if (run && run.session) run.session.stop('unloaded');
    } catch (e) {
      /* ignore */
    }
    run = null;
    armed = null;
    ac.abort();
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onStorage);
    } catch (e) {
      /* the extension context may already be gone */
    }
    if (uiHost) uiHost.remove();
    if (globalThis.__PAT_CONTENT__ === api) delete globalThis.__PAT_CONTENT__;
  }

  function onInvalidated() {
    // The extension was reloaded or removed while this page stayed open.
    teardown();
  }

  const api = { version: VERSION, alive, teardown, describe };
  globalThis.__PAT_CONTENT__ = api;
})();
