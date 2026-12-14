/*
 * Personal Autotyper · popup.js
 * Dashboard (text, target field, start/pause/stop, live progress),
 * settings, and a compact view of the active typing profile.
 */
(() => {
  'use strict';

  const { el, $, $$, toast, fmt, send, ICONS } = PATUI;
  const Store = PATStorage;
  const Engine = PATEngine;
  const Learning = PATLearning;

  const params = new URLSearchParams(location.search);
  const inTab = params.has('tab'); // opened as a page (tests, or "open in tab"): never auto-close
  const ACTIVE = new Set(['starting', 'armed', 'countdown', 'typing', 'paused']);
  const FINAL = new Set(['done', 'stopped', 'error']);
  const TABS = ['type', 'settings', 'training'];

  const state = {
    tabId: null,
    settings: null,
    profile: null,
    profiles: [],
    target: null,
    session: null,
    lastRun: null,
    shortcut: '',
    describe: null,
  };

  const textEl = $('#text');

  /* ------------------------------------------------------------------ *
   * Small helpers
   * ------------------------------------------------------------------ */

  function paintIcons(scope) {
    $$('[data-icon]', scope).forEach((n) => {
      if (!n.childElementCount) n.innerHTML = ICONS[n.dataset.icon] || '';
    });
  }

  function setIcon(node, name) {
    node.dataset.icon = name;
    node.innerHTML = ICONS[name] || '';
  }

  function debounce(fn, ms) {
    let t = null;
    const d = (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
    d.flush = (...args) => {
      clearTimeout(t);
      fn(...args);
    };
    return d;
  }

  function fieldName(f) {
    if (!f) return 'Text field';
    return f.label ? `${f.kind} · “${f.label}”` : f.kind;
  }

  function closeSoon(ms) {
    if (inTab) return;
    setTimeout(() => window.close(), ms);
  }

  function openStudio(hash) {
    const url = chrome.runtime.getURL(`training.html${hash ? `#${hash}` : ''}`);
    chrome.tabs.create({ url });
    closeSoon(50);
  }

  /* ------------------------------------------------------------------ *
   * Tabs
   * ------------------------------------------------------------------ */

  function showTab(name, focus) {
    $$('.tabs [role="tab"]').forEach((b) => {
      const on = b.dataset.tab === name;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
    });
    $('.tab-ink').style.transform = `translateX(${TABS.indexOf(name) * 100}%)`;
    for (const t of TABS) $(`#tab-${t}`).hidden = t !== name;
    if (name === 'training') renderTraining();
    if (name === 'settings') renderSettings();
  }

  $('.tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[role="tab"]');
    if (b) showTab(b.dataset.tab);
  });
  $('.tabs').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const cur = TABS.indexOf($('.tabs [aria-selected="true"]').dataset.tab);
    const next = TABS[(cur + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
    showTab(next, true);
    e.preventDefault();
  });

  /* ------------------------------------------------------------------ *
   * Profile chip and menu
   * ------------------------------------------------------------------ */

  function renderProfileChip() {
    const p = state.profile;
    if (!p) return;
    $('#profileName').textContent = p.name;
    $('#profileDot').style.background = p.color || 'var(--accent)';
  }

  function closeMenu() {
    $('#profileMenu').hidden = true;
    $('#profileChip').setAttribute('aria-expanded', 'false');
  }

  function openMenu() {
    const menu = $('#profileMenu');
    menu.textContent = '';
    for (const p of state.profiles) {
      const active = state.profile && p.id === state.profile.id;
      const item = el(
        'button',
        { class: 'menu-item', role: 'menuitemradio', 'aria-checked': String(active), type: 'button' },
        [
          el('span', { class: 'mi-check', html: active ? ICONS.check : '' }),
          el('span', { class: 'dot', style: { background: p.color || 'var(--accent)' } }),
          el('span', { class: 'mi-name', text: p.name }),
          el('span', { class: 'mi-meta', text: (p.quality && p.quality.label) || 'Untrained' }),
        ]
      );
      item.addEventListener('click', async () => {
        closeMenu();
        if (active) return;
        await Store.setActiveProfile(p.id);
        await loadProfiles();
        toast(`Using “${p.name}”`);
      });
      menu.appendChild(item);
    }
    menu.appendChild(el('div', { class: 'menu-sep' }));
    menu.appendChild(
      el('button', { class: 'menu-item', type: 'button', role: 'menuitem', onclick: () => openStudio('profiles') }, [
        el('span', { class: 'mi-check', html: ICONS.plus }),
        el('span', { class: 'mi-name', text: 'New or manage profiles…' }),
      ])
    );
    menu.hidden = false;
    $('#profileChip').setAttribute('aria-expanded', 'true');
    const first = menu.querySelector('.menu-item');
    if (first) first.focus();
  }

  $('#profileChip').addEventListener('click', (e) => {
    e.stopPropagation();
    if ($('#profileMenu').hidden) openMenu();
    else closeMenu();
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.profile-wrap')) closeMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#profileMenu').hidden) {
      closeMenu();
      $('#profileChip').focus();
      e.preventDefault();
    }
  });

  async function loadProfiles() {
    const [profiles, active] = await Promise.all([Store.listProfiles(), Store.getActiveProfile()]);
    state.profiles = profiles;
    state.profile = active;
    state.describe = Learning.describeModel(active.model);
    renderProfileChip();
    updateEstimate.flush();
    if (!$('#tab-training').hidden) renderTraining();
    if (!$('#tab-settings').hidden) renderSettings();
  }

  /* ------------------------------------------------------------------ *
   * Target field
   * ------------------------------------------------------------------ */

  function setTarget(stateName, title, sub, icon) {
    const t = $('#target');
    t.dataset.state = stateName;
    $('#targetTitle').textContent = title;
    $('#targetSub').textContent = sub || '';
    setIcon($('#targetIcon'), icon || (stateName === 'blocked' || stateName === 'error' ? 'warn' : stateName === 'ready' ? 'cursor' : 'target'));
  }

  function renderTarget() {
    const action = $('#targetAction');
    action.hidden = true;
    action.textContent = '';
    const s = state.session;
    const here = s && s.tabId === state.tabId;
    if (here && s.status === 'armed') {
      setTarget('armed', 'Waiting for your click', 'Click into the field you want typed into on the page.');
      return;
    }
    if (here && (s.status === 'countdown' || s.status === 'typing' || s.status === 'paused')) {
      setTarget('ready', fieldName(s.field), s.field && s.field.site ? s.field.site : 'This page', 'cursor');
      return;
    }
    const t = state.target;
    if (!t) {
      setTarget('loading', 'Checking this page…', '');
      return;
    }
    if (!t.ok) {
      const restricted = t.code === 'restricted';
      setTarget(restricted ? 'blocked' : 'error', restricted ? 'Can’t type on this page' : 'Can’t reach this page', t.message, restricted ? 'lock' : 'warn');
      if (t.code === 'file-access') {
        action.hidden = false;
        action.appendChild(
          el('button', { class: 'btn small', type: 'button', text: 'Open extension settings', onclick: () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }) })
        );
      }
      return;
    }
    if (t.frameBlocked) {
      setTarget('blocked', 'The field is in an embedded frame', 'It belongs to another website. Allow access to fields inside frames to type there.');
      action.hidden = false;
      action.appendChild(el('button', { class: 'btn small', type: 'button', text: 'Allow access to frames', onclick: () => requestAllSites(true) }));
      return;
    }
    if (t.focused) {
      setTarget('ready', fieldName(t.field), `${t.site || 'This page'} · ready`, 'cursor');
      return;
    }
    setTarget('none', 'No field selected', 'Click into a field on the page first, or press Start and then click one.');
  }

  async function refreshTarget() {
    if (state.tabId == null) {
      state.target = { ok: false, code: 'no-tab', message: 'Open a web page to type into.' };
      renderTarget();
      return;
    }
    state.target = null;
    renderTarget();
    state.target = await send({ type: 'pat:target', tabId: state.tabId });
    renderTarget();
    updateEstimate();
  }

  $('#targetRefresh').addEventListener('click', refreshTarget);

  /* ------------------------------------------------------------------ *
   * Composer
   * ------------------------------------------------------------------ */

  const saveDraft = debounce((text) => Store.saveDraft(text), 350);

  function textIsMultiline() {
    const t = state.target;
    return !(t && t.ok && t.field && t.field.multiline === false);
  }

  function renderCounts() {
    const text = textEl.value;
    const chars = text ? Engine.graphemes(text).length : 0;
    const words = text ? Engine.countWords(text) : 0;
    $('#counts').textContent = chars ? `${fmt.plural(chars, 'character')} · ${fmt.plural(words, 'word')}` : 'No text yet';
    $('#clearText').hidden = !chars;
    updateStartEnabled();
  }

  const updateEstimate = debounce(() => {
    const text = textEl.value;
    const s = state.settings;
    const p = state.profile;
    if (!s || !p) return;
    let wpm = s.speedMode === 'custom' ? s.customWpm : state.describe ? state.describe.overallWpm : 0;
    if (text.trim()) {
      try {
        const est = Engine.estimate(text, p.model, s, { multiline: textIsMultiline() });
        $('#estimate').textContent = `≈ ${fmt.duration(est.ms)}`;
        if (s.speedMode !== 'custom' && est.wpm) wpm = est.wpm;
      } catch (e) {
        $('#estimate').textContent = '';
      }
    } else $('#estimate').textContent = '';
    $('#speedValue').textContent = wpm ? Math.round(wpm) : '–';
    $('#speedSource').textContent = s.speedMode === 'custom' ? 'Custom' : 'My profile';
    $('#speedSource').className = `chip${s.speedMode === 'custom' ? '' : ' accent'}`;
  }, 220);

  textEl.addEventListener('input', () => {
    renderCounts();
    saveDraft(textEl.value);
    updateEstimate();
  });
  textEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      start();
    }
  });

  $('#clearText').addEventListener('click', () => {
    textEl.value = '';
    renderCounts();
    saveDraft.flush('');
    updateEstimate.flush();
    textEl.focus();
  });

  /* Typing mode (char / word) */
  function renderMode() {
    const mode = state.settings.typingMode;
    $$('#modeSeg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
  }
  $('#modeSeg').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    state.settings = await Store.saveSettings({ typingMode: b.dataset.mode });
    renderMode();
    updateEstimate();
  });

  $('#speedReadout').addEventListener('click', () => showTab('settings'));

  /* ------------------------------------------------------------------ *
   * Start / pause / stop and live progress
   * ------------------------------------------------------------------ */

  function updateStartEnabled() {
    const s = state.session;
    const busy = s && ACTIVE.has(s.status);
    $('#startBtn').disabled = busy || !textEl.value.trim() || (state.target && !state.target.ok && state.target.code === 'restricted');
  }

  async function start() {
    const text = textEl.value;
    if (!text.trim()) {
      const c = $('#composer');
      c.classList.remove('shake');
      void c.offsetWidth;
      c.classList.add('shake');
      textEl.focus();
      return;
    }
    const btn = $('#startBtn');
    btn.disabled = true;
    btn.classList.add('busy');
    saveDraft.flush(text);
    const res = await send({ type: 'pat:start', tabId: state.tabId, text, source: 'popup' });
    btn.classList.remove('busy');
    if (!res.ok) {
      updateStartEnabled();
      if (res.code === 'frame-blocked') {
        state.target = Object.assign({}, state.target || { ok: true }, { ok: true, frameBlocked: true });
        renderTarget();
      } else if (res.code === 'restricted' || res.code === 'no-access' || res.code === 'file-access' || res.code === 'error-page') {
        state.target = res;
        renderTarget();
      }
      toast(res.message || 'Could not start typing.', 'error');
      return;
    }
    if (res.mode === 'armed') {
      toast('Now click into the field you want typed into.');
      closeSoon(900);
      return;
    }
    if (state.settings.closePopupOnStart) closeSoon(400);
  }

  $('#startBtn').addEventListener('click', start);
  $('#pauseBtn').addEventListener('click', () => send({ type: 'pat:control', action: 'toggle' }));
  $('#stopBtn').addEventListener('click', () => send({ type: 'pat:control', action: 'stop' }));

  const PAUSE_NOTES = {
    user: 'Paused. Press Resume to continue where it left off.',
    'you-typed': 'Paused because you typed on the page.',
    'you-clicked': 'Paused because you clicked on the page.',
    'tab-hidden': 'Paused while the tab is in the background.',
    'target-lost': 'The text field disappeared. Click into it on the page to continue.',
  };

  function renderSession() {
    const s = state.session;
    const run = $('#run');
    const active = !!s && ACTIVE.has(s.status);
    const recent = !!s && FINAL.has(s.status) && Date.now() - (s.finishedAt || s.updatedAt || 0) < 90000;
    run.hidden = !(active || recent);
    $('#startBtn').hidden = active;
    $('#pauseBtn').hidden = !(active && (s.status === 'typing' || s.status === 'paused'));
    $('#stopBtn').hidden = !active;
    updateStartEnabled();
    if (!s || run.hidden) return;

    const elsewhere = s.tabId !== state.tabId;
    run.dataset.state = s.status === 'paused' || FINAL.has(s.status) ? s.status : 'typing';
    const titles = {
      starting: 'Starting…',
      armed: 'Waiting for your click',
      countdown: `Starting in ${s.countdown || 0}…`,
      typing: 'Typing',
      paused: 'Paused',
      done: 'Done',
      stopped: 'Stopped',
      error: 'Stopped',
    };
    $('#runTitle').textContent = titles[s.status] || 'Typing';
    $('#runMeta').textContent = elsewhere ? 'In another tab' : s.field ? fieldName(s.field) : s.profileName || '';
    const done = s.status === 'done';
    const pct = done ? 100 : Math.floor((s.progress || 0) * 100);
    $('#runFill').style.width = `${pct}%`;
    $('#runPct').textContent = `${pct}%`;
    $('#runWpm').textContent = String(done || FINAL.has(s.status) ? s.avgWpm || 0 : s.wpm || 0);
    $('#runWpm').nextElementSibling.textContent = FINAL.has(s.status) ? 'WPM avg' : 'WPM now';
    if (FINAL.has(s.status)) {
      $('#runEta').textContent = fmt.clock(s.elapsedMs);
      $('#runEtaLabel').textContent = 'total';
    } else {
      $('#runEta').textContent = s.status === 'armed' || s.status === 'starting' ? '–' : fmt.clock(s.etaMs || s.estimateMs);
      $('#runEtaLabel').textContent = 'left';
    }
    $('#runCorr').textContent = String(s.corrections || 0);
    $('#runCorr').nextElementSibling.textContent = s.corrections === 1 ? 'fix' : 'fixes';

    let note = '';
    if (s.status === 'paused') note = PAUSE_NOTES[s.pauseReason] || 'Paused.';
    else if (s.status === 'armed') note = 'Click into the field you want typed into. Esc cancels.';
    else if (s.status === 'countdown') note = 'Your own typing or clicks will pause it. Esc stops.';
    else if (s.status === 'error') note = s.error || 'Typing stopped unexpectedly.';
    else if (s.status === 'stopped') note = s.error || `Stopped after ${fmt.int(s.committed)} of ${fmt.int(s.total)} characters.`;
    else if (done) note = `Typed ${fmt.plural(s.total, 'character')} with ${fmt.plural(s.corrections || 0, 'correction')}.`;
    $('#runNote').textContent = note;

    const pauseBtn = $('#pauseBtn');
    const paused = s.status === 'paused';
    pauseBtn.innerHTML = '';
    pauseBtn.append(el('span', { html: paused ? ICONS.play : ICONS.pause }), el('span', { text: paused ? 'Resume' : 'Pause' }));
    pauseBtn.classList.toggle('primary', paused);
    const stopBtn = $('#stopBtn');
    stopBtn.innerHTML = '';
    const cancel = s.status === 'countdown' || s.status === 'armed' || s.status === 'starting';
    stopBtn.append(el('span', { html: ICONS.stop }), el('span', { text: cancel ? 'Cancel' : 'Stop' }));
  }

  function renderLastRun() {
    const r = state.lastRun;
    const box = $('#lastRun');
    const s = state.session;
    if (!r || (s && (ACTIVE.has(s.status) || !$('#run').hidden))) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const what = r.state === 'done' ? `${fmt.plural(r.total, 'character')}` : `${fmt.int(r.committed)} of ${fmt.int(r.total)} characters`;
    box.textContent = `Last run: ${what} at ${r.avgWpm || 0} WPM · ${fmt.timeAgo(r.at)}`;
  }

  async function renderHint() {
    let shortcut = '';
    try {
      const cmds = await chrome.commands.getAll();
      const c = cmds.find((x) => x.name === 'toggle-typing');
      shortcut = (c && c.shortcut) || '';
    } catch (e) {
      shortcut = '';
    }
    state.shortcut = shortcut;
    const hint = $('#hint');
    hint.textContent = '';
    if (shortcut) {
      const keys = shortcut.split('+');
      keys.forEach((k, i) => {
        hint.appendChild(el('kbd', { text: k }));
        if (i < keys.length - 1) hint.appendChild(document.createTextNode('+'));
      });
      hint.appendChild(document.createTextNode(' start or pause · '));
    }
    hint.appendChild(el('kbd', { text: 'Esc' }));
    hint.appendChild(document.createTextNode(' stops'));
  }

  /* ------------------------------------------------------------------ *
   * Settings
   * ------------------------------------------------------------------ */

  const PCT_SLIDERS = ['variation', 'pauseIntensity', 'sentencePause', 'paragraphPause', 'correctionRate'];
  let pendingPatch = {};
  const flushSettings = debounce(async () => {
    const patch = pendingPatch;
    pendingPatch = {};
    if (!Object.keys(patch).length) return;
    state.settings = await Store.saveSettings(patch);
    updateEstimate();
  }, 140);

  /** Applies a settings change at once in the popup and saves it (a running session picks it up live). */
  function queueSetting(patch) {
    Object.assign(pendingPatch, patch);
    Object.assign(state.settings, patch);
    flushSettings();
  }
  window.addEventListener('pagehide', () => flushSettings.flush());

  function paintRange(input) {
    const min = Number(input.min);
    const max = Number(input.max);
    const pct = ((Number(input.value) - min) / (max - min)) * 100;
    input.style.setProperty('--pct', `${Math.max(0, Math.min(100, pct))}%`);
  }

  function pctLabel(v) {
    return v === 0 ? 'Off' : `${v}%`;
  }

  function renderSettings() {
    const s = state.settings;
    if (!s) return;
    const learned = state.describe ? state.describe.overallWpm : 0;
    $$('#speedModeSeg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === s.speedMode)));
    const wpmInput = $('#customWpm');
    wpmInput.value = String(s.speedMode === 'custom' ? s.customWpm : Math.round(learned || s.customWpm));
    $('#customWpmOut').textContent = `${wpmInput.value} WPM`;
    $('#speedHelp').textContent =
      s.speedMode === 'custom'
        ? `Overall pace, pauses and corrections included. Your learned pace is about ${learned} WPM.`
        : `Uses the pace learned for “${state.profile ? state.profile.name : 'your profile'}”: about ${learned} WPM. Move the slider to set your own.`;
    paintRange(wpmInput);
    for (const key of PCT_SLIDERS) {
      const input = $(`#${key}`);
      input.value = String(Math.round((s[key] || 0) * 100));
      $(`#${key}Out`).textContent = pctLabel(Number(input.value));
      paintRange(input);
    }
    $('#corrections').checked = !!s.corrections;
    $('#correctionRateField').classList.toggle('disabled', !s.corrections);
    $('#countdown').value = String(s.countdown);
    if (!$('#countdown').value) $('#countdown').value = '3';
    $('#newlineMode').value = s.newlineMode;
    for (const key of ['showOverlay', 'pauseOnInteract', 'pauseOnHidden', 'keyEvents', 'closePopupOnStart']) $(`#${key}`).checked = !!s[key];
    $$('#themeSeg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === s.theme)));
    chrome.permissions.contains({ origins: ['<all_urls>'] }).then((ok) => {
      $('#allSites').checked = ok;
    });
  }

  $('#speedModeSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const patch = { speedMode: b.dataset.v };
    if (b.dataset.v === 'custom' && state.settings.speedMode !== 'custom') patch.customWpm = Number($('#customWpm').value) || state.settings.customWpm;
    queueSetting(patch);
    renderSettings();
  });

  $('#customWpm').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    $('#customWpmOut').textContent = `${v} WPM`;
    paintRange(e.target);
    queueSetting({ speedMode: 'custom', customWpm: v });
    $$('#speedModeSeg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === 'custom')));
    const learned = state.describe ? state.describe.overallWpm : 0;
    $('#speedHelp').textContent = `Overall pace, pauses and corrections included. Your learned pace is about ${learned} WPM.`;
  });

  for (const key of PCT_SLIDERS) {
    $(`#${key}`).addEventListener('input', (e) => {
      const v = Number(e.target.value);
      $(`#${key}Out`).textContent = pctLabel(v);
      paintRange(e.target);
      queueSetting({ [key]: v / 100 });
    });
  }

  $('#corrections').addEventListener('change', (e) => {
    queueSetting({ corrections: e.target.checked });
    $('#correctionRateField').classList.toggle('disabled', !e.target.checked);
  });
  $('#countdown').addEventListener('change', (e) => queueSetting({ countdown: Number(e.target.value) }));
  $('#newlineMode').addEventListener('change', (e) => queueSetting({ newlineMode: e.target.value }));
  for (const key of ['showOverlay', 'pauseOnInteract', 'pauseOnHidden', 'keyEvents', 'closePopupOnStart']) {
    $(`#${key}`).addEventListener('change', (e) => queueSetting({ [key]: e.target.checked }));
  }

  $('#themeSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    queueSetting({ theme: b.dataset.v });
    PATUI.applyTheme(b.dataset.v);
    $$('#themeSeg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  });

  async function requestAllSites(on) {
    let ok;
    try {
      ok = on ? await chrome.permissions.request({ origins: ['<all_urls>'] }) : await chrome.permissions.remove({ origins: ['<all_urls>'] });
    } catch (e) {
      ok = false;
    }
    const has = await chrome.permissions.contains({ origins: ['<all_urls>'] });
    $('#allSites').checked = has;
    if (on && has) {
      toast('Access to embedded frames allowed.', 'success');
      refreshTarget();
    } else if (on && !ok) toast('Access was not granted.', 'error');
  }
  $('#allSites').addEventListener('change', (e) => requestAllSites(e.target.checked));

  $('#resetSettings').addEventListener('click', async () => {
    state.settings = await Store.resetSettings();
    renderSettings();
    renderMode();
    updateEstimate();
    toast('Settings reset to defaults.');
  });
  $('#openShortcuts').addEventListener('click', () => {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
    closeSoon(50);
  });

  /* ------------------------------------------------------------------ *
   * Training
   * ------------------------------------------------------------------ */

  function kpi(label, value, unit, note) {
    return el('div', { class: 'kpi' }, [
      el('div', { class: 'k-label', text: label }),
      el('div', { class: 'k-value' }, [String(value), unit ? el('span', { class: 'k-unit', text: unit }) : null]),
      note ? el('div', { class: 'k-note', text: note }) : null,
    ]);
  }

  function renderTraining() {
    const p = state.profile;
    if (!p) return;
    const d = state.describe || Learning.describeModel(p.model);
    const q = p.quality || Learning.profileQuality(null, null);
    $('#tpName').textContent = p.name;
    $('#tpDot').style.background = p.color || 'var(--accent)';
    const chip = $('#tpQuality');
    chip.textContent = q.label;
    chip.className = `chip ${q.label === 'Strong' ? 'success' : q.label === 'Good' ? 'accent' : q.label === 'Basic' ? 'warn' : ''}`;
    const pct = Math.round((q.overall || 0) * 100);
    $('#tpMeter').style.width = `${Math.max(pct, 2)}%`;
    $('#tpMeterWrap').setAttribute('aria-valuenow', String(pct));
    const c = p.counts || {};
    $('#tpSub').textContent = p.trainedAt
      ? `Updated ${fmt.timeAgo(p.trainedAt)} · ${fmt.plural(c.samples || 0, 'sample')} · ${fmt.plural(c.recordings || 0, 'recording')} · ${fmt.compact(c.typedChars || 0)} keys learned`
      : 'Not trained yet: typing like a natural baseline typist.';

    const kpis = $('#kpis');
    kpis.textContent = '';
    kpis.append(
      kpi('Typing pace', d.overallWpm, 'WPM', 'pauses included'),
      kpi('Burst speed', d.burstWpm, 'WPM', 'between pauses'),
      kpi('Rhythm variation', `${d.variationPct}%`, '', 'key to key'),
      kpi('Pauses', fmt.dec(d.pausesPer100Words, 1), 'per 100 words', ''),
      kpi('Corrections', fmt.dec(d.correctionsPer100Chars, 1), 'per 100 keys', ''),
      kpi('Sentence pause', fmt.seconds(d.sentencePauseMs), '', `paragraph ${fmt.seconds(d.paragraphPauseMs)}`)
    );
    const tips = $('#tpTips');
    tips.textContent = '';
    for (const tip of (q.tips || []).slice(0, 2)) tips.appendChild(el('li', { text: tip }));
  }

  async function rebuild(message) {
    const btn = $('#analyzeBtn');
    btn.classList.add('busy');
    try {
      await Store.rebuildProfile(state.profile.id);
      await loadProfiles();
      toast(message || 'Profile updated from your samples and recordings.', 'success');
    } catch (e) {
      toast((e && e.message) || 'Could not analyze this profile.', 'error');
    } finally {
      btn.classList.remove('busy');
    }
  }

  $('#analyzeBtn').addEventListener('click', () => rebuild());
  $('#importBtn').addEventListener('click', () => openStudio('samples'));
  $('#recordBtn').addEventListener('click', () => openStudio('record'));
  $('#openStudio').addEventListener('click', () => openStudio(''));
  $('#pasteSampleBtn').addEventListener('click', () => {
    $('#pasteBox').hidden = false;
    $('#pasteText').focus();
  });
  $('#pasteCancel').addEventListener('click', () => {
    $('#pasteBox').hidden = true;
    $('#pasteText').value = '';
  });
  $('#pasteAdd').addEventListener('click', async () => {
    const text = $('#pasteText').value;
    if (!text.trim()) {
      $('#pasteText').focus();
      return;
    }
    const added = await Store.addSamples(state.profile.id, [{ text, source: 'paste' }]);
    $('#pasteText').value = '';
    $('#pasteBox').hidden = true;
    await rebuild(`Sample added (${fmt.plural(added[0] ? added[0].words : 0, 'word')}). Profile updated.`);
  });

  /* ------------------------------------------------------------------ *
   * Live updates
   * ------------------------------------------------------------------ */

  let lastFinalId = null;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes['pat.session']) {
      state.session = changes['pat.session'].newValue || null;
      renderSession();
      renderTarget();
      renderLastRun();
      const s = state.session;
      if (s && FINAL.has(s.status) && s.id !== lastFinalId) {
        lastFinalId = s.id;
        setTimeout(refreshTarget, 400);
      }
    }
  });

  Store.onChange(async (what) => {
    if (what.settings) {
      state.settings = what.settings;
      renderMode();
      updateEstimate();
    }
    if (what.profiles) await loadProfiles();
    if (what.lastRun) {
      state.lastRun = what.lastRun;
      renderLastRun();
    }
  });

  /* ------------------------------------------------------------------ *
   * Start-up
   * ------------------------------------------------------------------ */

  async function init() {
    paintIcons(document);
    await Store.init();
    const [settings, draft, lastRun] = await Promise.all([Store.getSettings(), Store.getDraft(), Store.getLastRun()]);
    state.settings = settings;
    state.lastRun = lastRun;
    PATUI.applyTheme(settings.theme);
    await loadProfiles();

    textEl.value = draft.text || '';
    renderCounts();
    renderMode();
    updateEstimate.flush();
    textEl.focus();
    textEl.setSelectionRange(textEl.value.length, textEl.value.length);

    if (params.get('tab')) state.tabId = Number(params.get('tab'));
    else {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        state.tabId = tab ? tab.id : null;
      } catch (e) {
        state.tabId = null;
      }
    }

    const res = await send({ type: 'pat:get-session' });
    state.session = res && res.ok ? res.session : null;
    renderSession();
    renderLastRun();
    renderHint();
    await refreshTarget();
    const initial = params.get('view');
    if (initial && TABS.includes(initial)) showTab(initial);
  }

  init().catch((e) => {
    console.error(e);
    toast('Something went wrong while loading. Close and reopen the popup.', 'error');
  });
})();
