/*
 * Personal Autotyper · training.js
 * The Training Studio: what has been learned (overview), writing samples,
 * the typing recorder, a local test drive, profiles, and privacy & data.
 * Everything is read from and written to chrome.storage.local on this computer.
 */
(function () {
  'use strict';

  const { el, $, $$, toast, fmt, ICONS } = PATUI;
  const Store = PATStorage;
  const Engine = PATEngine;
  const Learning = PATLearning;
  const Charts = PATCharts;

  const params = new URLSearchParams(location.search);
  const PAGES = {
    overview: 'Overview',
    samples: 'Writing samples',
    record: 'Record typing',
    testdrive: 'Test drive',
    profiles: 'Profiles',
    privacy: 'Privacy & data',
  };
  const BUNDLE_FORMAT = 'personal-autotyper-backup';
  const RECORD_GOAL = 1500;
  const RECORD_MIN = 60;

  const state = {
    settings: null,
    profiles: [],
    profile: null,
    samples: [],
    recordings: [],
    page: null,
    welcome: params.get('welcome') === '1',
  };

  // Apply the last theme straight away to avoid a flash before storage answers.
  try {
    const cached = localStorage.getItem('pat.theme');
    if (cached) PATUI.applyTheme(cached);
  } catch (e) {
    /* storage may be unavailable */
  }

  /* ------------------------------------------------------------------ *
   * Small helpers
   * ------------------------------------------------------------------ */

  function hydrateIcons(scope) {
    $$('[data-icon]', scope).forEach((n) => {
      if (!n.childElementCount) n.innerHTML = ICONS[n.dataset.icon] || '';
    });
  }

  function icon(name) {
    return el('span', { class: 'ni-inline', html: ICONS[name] || '' });
  }

  function button(label, onclick, cls, iconName) {
    return el('button', { type: 'button', class: `btn ${cls || 'small'}`, onclick }, [iconName ? icon(iconName) : null, label]);
  }

  function iconButton(name, label, onclick) {
    return el('button', { type: 'button', class: 'btn ghost small icon', 'aria-label': label, title: label, onclick, html: ICONS[name] || '' });
  }

  function pct(v, digits) {
    return v == null || !isFinite(v) ? '–' : `${fmt.dec(v * 100, digits || 0)}%`;
  }

  function secs(ms) {
    if (ms == null || !isFinite(ms)) return '–';
    const v = ms / 1000;
    return `${fmt.dec(v, v < 10 ? 1 : 0)} s`;
  }

  function sum(arr) {
    return (arr || []).reduce((a, b) => a + (Number(b) || 0), 0);
  }

  function debounce(fn, ms) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  function qualityTone(label) {
    return { Strong: 'success', Good: 'accent', Basic: 'warn' }[label] || '';
  }

  function slug(name) {
    return (
      String(name || 'profile')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'profile'
    );
  }

  function shortDate(ts) {
    return ts ? new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
  }

  function sourceLabel(source) {
    if (!source || source === 'paste') return 'Pasted';
    if (source === 'popup') return 'From the popup';
    return source.replace(/^file/, 'File');
  }

  /** Runs an async action, disabling `btn` meanwhile and showing errors as toasts. */
  async function guard(fn, btn) {
    if (btn) btn.disabled = true;
    try {
      return await fn();
    } catch (e) {
      console.error(e);
      toast((e && e.message) || String(e), 'error');
      return undefined;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function confirmBox({ title, text, ok, danger }) {
    const dialog = $('#confirmDialog');
    $('#confirmTitle').textContent = title;
    $('#confirmText').textContent = text || '';
    const okBtn = $('#confirmOk');
    okBtn.textContent = ok || 'Delete';
    okBtn.className = danger === false ? 'btn primary' : 'btn danger-solid';
    if (dialog.open) dialog.close();
    dialog.returnValue = '';
    return new Promise((resolve) => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
      dialog.showModal();
      okBtn.focus();
    });
  }

  function kpi(label, value, unit, note) {
    return el('div', { class: 'kpi' }, [
      el('div', { class: 'k-label', text: label }),
      el('div', { class: 'k-value' }, [String(value), unit ? el('span', { class: 'k-unit', text: unit }) : null]),
      note ? el('div', { class: 'k-note', text: note }) : null,
    ]);
  }

  /* ------------------------------------------------------------------ *
   * Data
   * ------------------------------------------------------------------ */

  async function loadAll() {
    await Store.init();
    const [settings, profiles, active] = await Promise.all([Store.getSettings(), Store.listProfiles(), Store.getActiveProfile()]);
    const [samples, recordings] = await Promise.all([Store.getSamples(active.id), Store.getRecordings(active.id)]);
    Object.assign(state, { settings, profiles, profile: active, samples, recordings });
  }

  // Changes made by this page are re-rendered right away; storage events that
  // follow them are ignored for a moment so the page does not draw twice.
  let selfWriteAt = 0;
  function markSelf() {
    selfWriteAt = Date.now();
  }

  async function refresh() {
    markSelf();
    await loadAll();
    renderChrome();
    renderPage(state.page);
  }

  const refreshSoon = debounce(() => refresh().catch((e) => console.error(e)), 150);

  async function rebuild() {
    markSelf();
    state.profile = await Store.rebuildProfile(state.profile.id);
    await refresh();
    return state.profile;
  }

  function onStoreChange(changes) {
    if (changes.settings) {
      state.settings = changes.settings;
      setTheme(changes.settings.theme);
      renderChrome();
      if (state.page === 'testdrive') renderTdSummary();
    }
    if ((changes.profiles || changes.training) && Date.now() - selfWriteAt > 800) refreshSoon();
  }

  function setTheme(theme) {
    PATUI.applyTheme(theme || 'dark');
    try {
      localStorage.setItem('pat.theme', theme || 'dark');
    } catch (e) {
      /* ignore */
    }
  }

  /* ------------------------------------------------------------------ *
   * Shell: sidebar and router
   * ------------------------------------------------------------------ */

  function renderChrome() {
    const sel = $('#sideProfile');
    sel.textContent = '';
    for (const p of state.profiles) sel.appendChild(el('option', { value: p.id, text: p.name, selected: p.id === state.profile.id }));
    const theme = (state.settings && state.settings.theme) || 'dark';
    $$('#sideTheme button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === theme)));
    $('#navSamples').textContent = state.samples.length ? fmt.int(state.samples.length) : '';
    $('#navRecordings').textContent = state.recordings.length ? fmt.int(state.recordings.length) : '';
  }

  function route() {
    let id = location.hash.replace(/^#/, '');
    if (!PAGES[id]) id = 'overview';
    const changed = state.page !== id;
    state.page = id;
    $$('.page').forEach((p) => {
      p.hidden = p.dataset.page !== id;
    });
    $$('.side-nav a').forEach((a) => {
      if (a.dataset.page === id) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    document.title = `${PAGES[id]} · Personal Autotyper`;
    Charts.tooltip.hide();
    if (changed) window.scrollTo({ top: 0 });
    renderPage(id);
    if (id === 'record') ensureRecorder();
  }

  function renderPage(id) {
    if (!state.profile) return;
    try {
      if (id === 'overview') renderOverview();
      else if (id === 'samples') renderSamples();
      else if (id === 'record') renderRecordings();
      else if (id === 'testdrive') renderTdSummary();
      else if (id === 'profiles') renderProfiles();
      else if (id === 'privacy') renderPrivacy();
    } catch (e) {
      console.error(e);
      toast(`Could not show this page: ${e.message}`, 'error');
    }
  }

  /* ------------------------------------------------------------------ *
   * Overview
   * ------------------------------------------------------------------ */

  function renderOverview() {
    const p = state.profile;
    const d = Learning.describeModel(p.model);
    const q = p.quality || Learning.profileQuality(p.style, p.timing);
    const t = p.timing;
    const s = p.style;
    const hasSamples = state.samples.length > 0;
    const hasRecs = state.recordings.length > 0;

    // Welcome steps
    $('#welcome').hidden = !(state.welcome || !hasSamples || !hasRecs);
    $('#welcomeTitle').textContent = state.welcome && !hasSamples && !hasRecs ? 'Welcome to Personal Autotyper' : 'Teach it how you type';
    $('#step1').classList.toggle('done', hasSamples);
    $('#step2').classList.toggle('done', hasRecs);
    $('#ovLede').textContent = p.trainedAt
      ? `What “${p.name}” has learned about how you type and write. Last analyzed ${fmt.timeAgo(p.trainedAt)}.`
      : `“${p.name}” types like a natural baseline typist until you add writing samples or record your typing.`;
    $('#ovRebuild').disabled = !(hasSamples || hasRecs);

    // Hero figure
    $('#heroWpm').textContent = fmt.int(d.overallWpm);
    $('#heroSub').textContent = t
      ? `Learned from ${fmt.plural(p.counts.recordings, 'recording')} (${fmt.int(t.typedChars)} keys). Pauses and corrections included.`
      : 'Baseline pace. Record your typing to learn your own.';

    // Profile strength
    $('#ovDot').style.background = p.color;
    $('#ovName').textContent = p.name;
    const chip = $('#ovQuality');
    chip.textContent = q.label;
    chip.className = `chip ${qualityTone(q.label)}`;
    const overall = Math.round((q.overall || 0) * 100);
    $('#ovMeter').style.width = `${overall}%`;
    $('#ovMeterWrap').setAttribute('aria-valuenow', String(overall));
    $('#ovTiming').textContent = pct(q.timingScore);
    $('#ovStyle').textContent = pct(q.styleScore);
    const tips = $('#ovTips');
    tips.textContent = '';
    const tipList = q.tips && q.tips.length ? q.tips : ['Well trained. Add more samples or recordings any time to keep it current.'];
    for (const tip of tipList) tips.appendChild(el('li', { text: tip }));

    // Typing KPIs
    const learned = !!t;
    const note = (x) => (learned ? x : 'Baseline');
    const kpis = $('#ovKpis');
    kpis.textContent = '';
    kpis.append(
      kpi('Burst speed', fmt.int(d.burstWpm), 'WPM', note('between pauses')),
      kpi('Rhythm variation', fmt.int(d.variationPct), '%', note('how uneven your keystrokes are')),
      kpi('Pauses', fmt.dec(d.pausesPer100Words, 1), 'per 100 words', note('longer than a keystroke')),
      kpi('Typos fixed', fmt.dec(d.correctionsPer100Chars, 1), 'per 100 chars', t ? `${pct(t.accuracy)} of keys kept` : 'Baseline'),
      kpi('Backspacing', t ? fmt.dec(t.corrections.backspaceShare * 100, 1) : '–', t ? '%' : '', t ? 'of all keystrokes' : 'Record typing to measure'),
      kpi(
        'Revisions',
        t ? fmt.dec(t.revisions.per100Words, 1) : '–',
        t ? 'per 100 words' : '',
        t ? `${pct(t.revisions.sentenceShare)} of sentences edited` : 'Record typing to measure'
      ),
      kpi('Sentence pause', fmt.dec(d.sentencePauseMs / 1000, 1), 's', note('typical, after . ! ?')),
      kpi('Paragraph pause', fmt.dec(d.paragraphPauseMs / 1000, 1), 's', note('typical, between paragraphs'))
    );

    // Typing charts
    $('#ovTimingEmpty').hidden = learned;
    const tc = $('#ovTimingCharts');
    Charts.disposeIn(tc);
    tc.textContent = '';
    if (t) for (const c of timingCharts(t)) tc.appendChild(c);

    // Writing style
    $('#ovStyleEmpty').hidden = !!s;
    const sk = $('#ovStyleKpis');
    sk.textContent = '';
    const sc = $('#ovStyleCharts');
    Charts.disposeIn(sc);
    sc.textContent = '';
    $('#ovFacts').hidden = !s;
    if (s) {
      styleKpis(s).forEach((k) => sk.appendChild(k));
      styleCharts(s).forEach((c) => sc.appendChild(c));
      renderFacts(s);
    }
  }

  function timingCharts(t) {
    const cards = [];

    // 1. Time between keys
    const ih = t.ikiHistogram;
    if (ih && Array.isArray(ih.counts)) {
      const c = ih.counts;
      const groups = [
        ['<100', 'Under 100 ms', [0, 1]],
        ['100–150', '100–150 ms', [2]],
        ['150–200', '150–200 ms', [3]],
        ['200–300', '200–300 ms', [4, 5]],
        ['300–500', '300–500 ms', [6, 7]],
        ['500+', '500 ms or more', [8, 9, 10]],
      ];
      const total = sum(c);
      if (total > 0) {
        const rows = groups.map(([label, long, idx]) => {
          const n = sum(idx.map((i) => c[i]));
          return { label, long, n, share: n / total };
        });
        cards.push(
          Charts.card({
            title: 'Time between keys',
            subtitle: `Share of keystrokes by the gap since the previous key, in milliseconds (pauses left out). Typical gap: ${fmt.int(t.medianIki)} ms.`,
            draw: (host) =>
              Charts.columns(host, {
                label: 'Time between keys',
                data: rows.map((r) => ({ label: r.label, value: r.share * 100, valueText: pct(r.share), tipLabel: `${r.long} · ${fmt.plural(r.n, 'keystroke')}` })),
                tickFormat: (v) => `${v}%`,
              }),
            table: {
              columns: [{ label: 'Gap between keys' }, { label: 'Keystrokes', numeric: true }, { label: 'Share', numeric: true }],
              rows: rows.map((r) => [r.long, fmt.int(r.n), pct(r.share, 1)]),
            },
          })
        );
      }
    }

    // 2. What slows you down
    const CTX = [
      ['upper', 'Capital letters'],
      ['digit', 'Digits'],
      ['punct', 'Punctuation'],
      ['symbol', 'Symbols'],
      ['space', 'Spaces'],
      ['newline', 'Line breaks'],
      ['wordStart', 'First letter of a word'],
    ];
    const ctxRows = CTX.map(([k, label]) => ({ label, v: t.ctx && t.ctx[k] }))
      .filter((r) => r.v && r.v.ratio != null && r.v.n >= 5)
      .map((r) => ({ label: r.label, ratio: r.v.ratio, n: r.v.n }))
      .sort((a, b) => b.ratio - a.ratio);
    if (ctxRows.length >= 2) {
      cards.push(
        Charts.card({
          title: 'What slows you down',
          subtitle: 'Typical time per key, compared with letters inside a word.',
          draw: (host) =>
            Charts.bars(host, {
              label: 'Time per key type',
              data: ctxRows.map((r) => ({ label: r.label, value: r.ratio, valueText: `${fmt.dec(r.ratio, 2)}×`, tipLabel: `${r.label} · ${fmt.plural(r.n, 'key')} measured` })),
              ref: { value: 1, label: 'Letters in words 1.0×' },
            }),
          table: {
            columns: [{ label: 'Key type' }, { label: 'Time per key', numeric: true }, { label: 'Keys measured', numeric: true }],
            rows: ctxRows.map((r) => [r.label, `${fmt.dec(r.ratio, 2)}×`, fmt.int(r.n)]),
          },
        })
      );
    }

    // 3. Where you pause
    const PK = [
      ['word', 'Between words'],
      ['clause', 'After , ; :'],
      ['sentence', 'After a sentence'],
      ['paragraph', 'Between paragraphs'],
      ['line', 'At line breaks'],
      ['midword', 'Inside a word'],
    ];
    const P = t.pauses || {};
    const pRows = PK.map(([k, label]) => ({ label, v: P[k] }))
      .filter((r) => r.v && r.v.n >= 3 && r.v.p != null)
      .map((r) => ({ label: r.label, p: r.v.p, count: r.v.count, n: r.v.n, median: r.v.median }))
      .sort((a, b) => b.p - a.p);
    if (pRows.length) {
      const think = P.think || {};
      cards.push(
        Charts.card({
          title: 'Where you pause',
          subtitle: 'How often you stop for longer than a normal keystroke at each point.',
          note: think.count ? `Plus ${fmt.plural(think.count, 'longer thinking pause')}, typically ${secs(think.median)}.` : null,
          draw: (host) =>
            Charts.bars(host, {
              label: 'Where you pause',
              data: pRows.map((r) => ({
                label: r.label,
                value: r.p * 100,
                valueText: pct(r.p),
                tipLabel: `${r.label} · ${fmt.int(r.count)} of ${fmt.int(r.n)}${r.median ? ` · typically +${secs(r.median)}` : ''}`,
              })),
            }),
          table: {
            columns: [{ label: 'Where' }, { label: 'Pauses', numeric: true }, { label: 'Chances', numeric: true }, { label: 'Share', numeric: true }, { label: 'Typical extra', numeric: true }],
            rows: pRows.map((r) => [r.label, fmt.int(r.count), fmt.int(r.n), pct(r.p, 1), r.median ? secs(r.median) : '–']),
          },
        })
      );
    }

    // 4. How long pauses last
    const ph = t.pauseHistogram;
    if (ph && Array.isArray(ph.counts) && sum(ph.counts) > 0) {
      const labels = ['<1 s', '1–1.5 s', '1.5–2 s', '2–3 s', '3–5 s', '5–8 s', '8 s+'];
      const longLabels = ['Under 1 second', '1 to 1.5 seconds', '1.5 to 2 seconds', '2 to 3 seconds', '3 to 5 seconds', '5 to 8 seconds', '8 seconds or more'];
      const total = sum(ph.counts);
      const rows = ph.counts.map((n, i) => ({ label: labels[i], long: longLabels[i], n, share: n / total }));
      cards.push(
        Charts.card({
          title: 'How long your pauses last',
          subtitle: total === 1 ? 'Your one pause, by length.' : `All ${fmt.int(total)} pauses, by total length.`,
          draw: (host) =>
            Charts.columns(host, {
              label: 'Pause length',
              data: rows.map((r) => ({ label: r.label, value: r.share * 100, valueText: pct(r.share), tipLabel: `${r.long} · ${fmt.plural(r.n, 'pause')}` })),
              tickFormat: (v) => `${v}%`,
            }),
          table: {
            columns: [{ label: 'Length' }, { label: 'Pauses', numeric: true }, { label: 'Share', numeric: true }],
            rows: rows.map((r) => [r.long, fmt.int(r.n), pct(r.share, 1)]),
          },
        })
      );
    }

    const cr = t.corrections || {};
    // 5. When typos are noticed
    const det = (cr.detect || []).concat([cr.late || 0]);
    const detTotal = sum(det);
    if (detTotal >= 3) {
      const labels = ['0', '1', '2', '3', '4', '5', '6+'];
      const longLabels = ['Noticed right away', 'Noticed 1 key later', 'Noticed 2 keys later', 'Noticed 3 keys later', 'Noticed 4 keys later', 'Noticed 5 keys later', 'Noticed 6 or more keys later'];
      const rows = det.map((n, i) => ({ label: labels[i], long: longLabels[i], n, share: n / detTotal }));
      cards.push(
        Charts.card({
          title: 'When you notice a typo',
          subtitle: 'How many more keys you typed before going back to fix a typo (0 means right away).',
          draw: (host) =>
            Charts.columns(host, {
              label: 'When typos are noticed',
              data: rows.map((r) => ({ label: r.label, value: r.share * 100, valueText: pct(r.share), tipLabel: `${r.long} · ${fmt.plural(r.n, 'typo')}` })),
              tickFormat: (v) => `${v}%`,
            }),
          table: {
            columns: [{ label: 'Noticed' }, { label: 'Typos', numeric: true }, { label: 'Share', numeric: true }],
            rows: rows.map((r) => [r.long, fmt.int(r.n), pct(r.share, 1)]),
          },
        })
      );
    }

    // 6. Kinds of corrections
    const TYPES = {
      adjacent: 'Neighboring key',
      transpose: 'Swapped letters',
      double: 'Doubled letter',
      omission: 'Missed letter',
      case: 'Wrong capital',
      space: 'Spacing',
      other: 'Other wrong key',
      revision: 'Reworded',
    };
    const types = cr.types || {};
    const typeTotal = sum(Object.values(types));
    const typeRows = Object.entries(TYPES)
      .map(([k, label]) => ({ label, n: types[k] || 0 }))
      .filter((r) => r.n > 0)
      .sort((a, b) => b.n - a.n);
    if (typeRows.length) {
      cards.push(
        Charts.card({
          title: 'What you fix',
          subtitle: `${fmt.plural(cr.episodes || typeTotal, 'correction')} recorded; ${pct(cr.wordDeleteShare)} deleted a whole word at once.`,
          draw: (host) =>
            Charts.bars(host, {
              label: 'Kinds of corrections',
              data: typeRows.map((r) => ({ label: r.label, value: r.n, valueText: fmt.int(r.n), tipLabel: `${r.label} · ${pct(r.n / typeTotal)} of corrections` })),
            }),
          table: {
            columns: [{ label: 'Kind' }, { label: 'Corrections', numeric: true }, { label: 'Share', numeric: true }],
            rows: typeRows.map((r) => [r.label, fmt.int(r.n), pct(r.n / typeTotal, 1)]),
          },
        })
      );
    }
    return cards;
  }

  function styleKpis(s) {
    const st = s.style || {};
    const ease = st.readingEase;
    const easeLabel = ease == null ? '' : ease >= 70 ? 'Easy to read' : ease >= 50 ? 'Plain English' : ease >= 30 ? 'Fairly hard' : 'Hard';
    return [
      kpi(
        'Sentence length',
        fmt.dec(s.sentences.avgWords, 1),
        'words',
        s.sentences.longest != null ? `median ${fmt.dec(s.sentences.medianWords, 1)} · longest ${fmt.int(s.sentences.longest)}` : null
      ),
      kpi('Paragraph length', fmt.int(s.paragraphs.avgWords), 'words', `${fmt.dec(s.paragraphs.avgSentences, 1)} sentences on average`),
      kpi('Tone', st.tone || '–', '', st.formality != null ? `formality ${fmt.int(st.formality)} of 100` : null),
      kpi('Reading ease', ease == null ? '–' : fmt.int(ease), '', ease == null ? null : `${easeLabel} · grade ${fmt.int(Math.max(1, st.gradeLevel || 1))}`),
      kpi('Vocabulary variety', fmt.int((s.words.typeTokenRatio || 0) * 100), '%', `${fmt.int(s.counts.uniqueWords)} different words`),
      kpi('Words analyzed', fmt.compact(s.counts.words), '', `${fmt.plural(s.counts.sentences, 'sentence')} · ${fmt.plural(s.counts.paragraphs, 'paragraph')}`),
    ];
  }

  function styleCharts(s) {
    const cards = [];
    const sh = s.sentences.histogram;
    if (sh && sum(sh.counts) > 0) {
      const labels = ['1–5', '6–10', '11–15', '16–20', '21–25', '26–30', '31–40', '41+'];
      const total = sum(sh.counts);
      const rows = sh.counts.map((n, i) => ({ label: labels[i], n, share: n / total }));
      cards.push(
        Charts.card({
          title: 'Sentence length',
          subtitle: `Share of your sentences by number of words. Average: ${fmt.dec(s.sentences.avgWords, 1)} words.`,
          draw: (host) =>
            Charts.columns(host, {
              label: 'Sentence length',
              data: rows.map((r) => ({ label: r.label, value: r.share * 100, valueText: pct(r.share), tipLabel: `${r.label} words · ${fmt.plural(r.n, 'sentence')}` })),
              tickFormat: (v) => `${v}%`,
            }),
          table: {
            columns: [{ label: 'Words per sentence' }, { label: 'Sentences', numeric: true }, { label: 'Share', numeric: true }],
            rows: rows.map((r) => [r.label, fmt.int(r.n), pct(r.share, 1)]),
          },
        })
      );
    }

    const PUNCT = {
      comma: 'Commas',
      period: 'Periods',
      question: 'Question marks',
      exclamation: 'Exclamation marks',
      dash: 'Dashes',
      semicolon: 'Semicolons',
      colon: 'Colons',
      parentheses: 'Parentheses',
      quote: 'Quotations',
      ellipsis: 'Ellipses',
    };
    const per = s.punctuation.per100Words || {};
    const pRows = Object.entries(PUNCT)
      .map(([k, label]) => ({ label, v: per[k] || 0 }))
      .filter((r) => r.v > 0)
      .sort((a, b) => b.v - a.v);
    if (pRows.length) {
      cards.push(
        Charts.card({
          title: 'Punctuation',
          subtitle: 'How often you use each mark, per 100 words.',
          draw: (host) =>
            Charts.bars(host, {
              label: 'Punctuation per 100 words',
              data: pRows.map((r) => ({ label: r.label, value: r.v, valueText: fmt.dec(r.v, 1), tipLabel: `${r.label} per 100 words` })),
            }),
          table: {
            columns: [{ label: 'Mark' }, { label: 'Per 100 words', numeric: true }],
            rows: pRows.map((r) => [r.label, fmt.dec(r.v, 2)]),
          },
        })
      );
    }

    const gh = s.paragraphs.histogram;
    if (gh && s.counts.paragraphs >= 2 && sum(gh.counts) > 0) {
      const labels = ['<20', '20–39', '40–59', '60–79', '80–119', '120–159', '160+'];
      const total = sum(gh.counts);
      const rows = gh.counts.map((n, i) => ({ label: labels[i], n, share: n / total }));
      cards.push(
        Charts.card({
          title: 'Paragraph length',
          subtitle: `Share of your paragraphs by number of words. Average: ${fmt.int(s.paragraphs.avgWords)} words.`,
          draw: (host) =>
            Charts.columns(host, {
              label: 'Paragraph length',
              data: rows.map((r) => ({ label: r.label, value: r.share * 100, valueText: pct(r.share), tipLabel: `${r.label} words · ${fmt.plural(r.n, 'paragraph')}` })),
              tickFormat: (v) => `${v}%`,
            }),
          table: {
            columns: [{ label: 'Words per paragraph' }, { label: 'Paragraphs', numeric: true }, { label: 'Share', numeric: true }],
            rows: rows.map((r) => [r.label, fmt.int(r.n), pct(r.share, 1)]),
          },
        })
      );
    }

    const caps = s.capitalization || {};
    const sent = s.sentences;
    const habitRows = [
      { label: 'Capitalized starts', v: caps.sentenceStartRate, tip: 'Sentences that start with a capital letter' },
      { label: 'Questions', v: sent.questionRate, tip: 'Sentences that end with a question mark' },
      { label: 'Exclamations', v: sent.exclamationRate, tip: 'Sentences that end with an exclamation mark' },
      { label: 'Start with And, But, So', v: sent.conjunctionStartRate, tip: 'Sentences that start with a conjunction' },
      { label: 'Lowercase “i”', v: caps.lowercaseIRate, tip: '“i” written in lowercase, of all uses of the word' },
    ].filter((r) => r.v != null);
    if (habitRows.length) {
      cards.push(
        Charts.card({
          title: 'Sentence habits',
          subtitle: 'Share of your sentences with each habit.',
          draw: (host) =>
            Charts.bars(host, {
              label: 'Sentence habits',
              data: habitRows.map((r) => ({ label: r.label, value: r.v * 100, valueText: pct(r.v), tipLabel: r.tip })),
            }),
          table: {
            columns: [{ label: 'Habit' }, { label: 'Share', numeric: true }],
            rows: habitRows.map((r) => [r.tip, pct(r.v, 1)]),
          },
        })
      );
    }
    return cards;
  }

  function renderFacts(s) {
    const p = s.punctuation || {};
    const st = s.style || {};
    const facts = [];
    const QUOTES = { straight: 'Straight " "', curly: 'Curly “ ”' };
    const DASHES = { em: 'Em dash —', en: 'En dash –', 'double-hyphen': 'Double hyphen --', 'spaced-hyphen': 'Spaced hyphen -' };
    const ELLIPSES = { character: 'One character …', 'three-dots': 'Three dots ...' };
    if (p.quoteStyle && QUOTES[p.quoteStyle]) facts.push(['Quotes', QUOTES[p.quoteStyle]]);
    if (p.dashStyle && DASHES[p.dashStyle]) facts.push(['Dashes', DASHES[p.dashStyle]]);
    if (p.ellipsisStyle && ELLIPSES[p.ellipsisStyle]) facts.push(['Ellipses', ELLIPSES[p.ellipsisStyle]]);
    if (p.oxfordComma != null) facts.push(['Oxford comma', `${p.oxfordComma >= 0.5 ? 'Usually' : 'Rarely'} (${pct(p.oxfordComma)})`]);
    facts.push(['After a sentence', p.spacesAfterSentence === 2 ? 'Two spaces' : 'One space']);
    facts.push(['Commas', `${fmt.dec(s.sentences.commasPerSentence, 1)} per sentence`]);
    if (st.contractionsPer100Words) facts.push(['Contractions', `${fmt.dec(st.contractionsPer100Words, 1)} per 100 words`]);
    if (st.firstPersonPer100Words) facts.push(['I, me, my', `${fmt.dec(st.firstPersonPer100Words, 1)} per 100 words`]);
    if (st.emojiPer100Words) facts.push(['Emoji', `${fmt.dec(st.emojiPer100Words, 1)} per 100 words`]);
    if (s.capitalization && s.capitalization.allCapsPer100Words) facts.push(['ALL CAPS words', `${fmt.dec(s.capitalization.allCapsPer100Words, 1)} per 100 words`]);
    if (st.digitsPer1000Chars) facts.push(['Digits', `${fmt.dec(st.digitsPer1000Chars, 1)} per 1,000 characters`]);
    facts.push(['Average word', `${fmt.dec(s.words.avgLength, 1)} letters`]);
    const starters = (s.sentences.topStarters || []).slice(0, 4).map(([w]) => (w === 'i' ? 'I' : w.charAt(0).toUpperCase() + w.slice(1)));
    if (starters.length) facts.push(['Often starts with', starters.join(', ')]);

    const list = $('#ovFactList');
    list.textContent = '';
    for (const [label, value] of facts) list.appendChild(el('span', { class: 'fact' }, [el('span', { text: label }), el('b', { text: value })]));

    const words = $('#ovWords');
    words.textContent = '';
    const top = (s.words.top || []).slice(0, 20);
    if (!top.length) words.appendChild(el('span', { class: 'faint', text: 'Not enough text yet.' }));
    for (const [w, n] of top) words.appendChild(el('span', { class: 'chip', title: `${fmt.plural(n, 'time')}` }, [el('b', { text: w }), ` ${fmt.int(n)}`]));
  }

  /* ------------------------------------------------------------------ *
   * Writing samples
   * ------------------------------------------------------------------ */

  function renderSamples() {
    const list = $('#samplesList');
    list.textContent = '';
    const words = sum(state.samples.map((x) => x.words));
    $('#samplesSummary').textContent = state.samples.length ? `${fmt.plural(state.samples.length, 'sample')} · ${fmt.plural(words, 'word')}` : '';
    if (!state.samples.length) {
      list.appendChild(el('div', { class: 'list-empty', text: 'No samples yet. Paste text or import files above.' }));
      return;
    }
    for (const smp of state.samples.slice().reverse()) list.appendChild(sampleRow(smp));
  }

  function sampleRow(smp) {
    const preview = el('div', { class: 'lr-preview', hidden: true, text: smp.text.length > 6000 ? `${smp.text.slice(0, 6000)}…` : smp.text });
    const view = el('button', {
      type: 'button',
      class: 'btn ghost small',
      text: 'View',
      'aria-expanded': 'false',
      onclick: () => {
        preview.hidden = !preview.hidden;
        view.textContent = preview.hidden ? 'View' : 'Hide';
        view.setAttribute('aria-expanded', String(!preview.hidden));
      },
    });
    const del = iconButton('trash', `Delete sample “${smp.title}”`, () =>
      guard(async () => {
        const ok = await confirmBox({ title: 'Delete this sample?', text: `“${smp.title}” is removed and the profile is analyzed again.` });
        if (!ok) return;
        markSelf();
        await Store.deleteSample(state.profile.id, smp.id);
        await rebuild();
        toast('Sample deleted. Profile updated.', 'success');
      })
    );
    const firstLine = smp.text.replace(/\s+/g, ' ').trim().slice(0, 160);
    return el('div', { class: 'list-row' }, [
      el('div', { class: 'lr-main' }, [el('div', { class: 'lr-title', text: smp.title }), el('div', { class: 'lr-sub', text: firstLine })]),
      el('div', { class: 'lr-stat', text: fmt.plural(smp.words, 'word') }),
      el('div', { class: 'lr-stat faint', text: `${sourceLabel(smp.source)} · ${fmt.timeAgo(smp.addedAt)}` }),
      el('div', { class: 'lr-actions' }, [view, del]),
      preview,
    ]);
  }

  function updateSampleCount() {
    const text = $('#sampleText').value;
    const n = Engine.countWords(text);
    $('#sampleCount').textContent = fmt.plural(n, 'word');
    $('#sampleAdd').disabled = !text.trim();
  }

  async function addPastedSample() {
    const text = $('#sampleText').value;
    if (!text.trim()) return;
    const title = $('#sampleTitle').value.trim();
    markSelf();
    const added = await Store.addSamples(state.profile.id, [{ text, title, source: 'paste' }]);
    $('#sampleText').value = '';
    $('#sampleTitle').value = '';
    updateSampleCount();
    await rebuild();
    const words = sum(added.map((a) => a.words));
    toast(`Sample added (${fmt.plural(words, 'word')}). Profile updated.`, 'success');
  }

  async function importFiles(files) {
    if (!files || !files.length) return;
    const { items, errors } = await PATUI.readFiles(files);
    for (const m of errors) toast(m, 'error', 7000);
    if (!items.length) return;
    markSelf();
    const added = await Store.addSamples(state.profile.id, items);
    await rebuild();
    toast(`Imported ${fmt.plural(added.length, 'file')} (${fmt.int(sum(added.map((a) => a.words)))} words). Profile updated.`, 'success');
  }

  /* ------------------------------------------------------------------ *
   * Record typing
   * ------------------------------------------------------------------ */

  const PROMPTS = [
    'Describe what a typical weekday morning looks like for you.',
    'Write a short email to a friend about your plans for the weekend.',
    'Explain how to cook a meal you make often.',
    'Describe a place you would like to visit, and why.',
    'Write about a book, show or film you enjoyed recently.',
    'What is something you learned this year, and how did you learn it?',
    'Write a thank-you note to someone who helped you.',
    'Explain what you do at work or school to someone who knows nothing about it.',
    'Describe a problem you solved recently and how you did it.',
    'Write about a hobby you enjoy and how you got into it.',
    'Plan a perfect day off, from morning to night.',
    'Write a message to yourself to read one year from now.',
  ];

  const PASSAGES = [
    {
      title: 'Notes from the garden',
      text: "The tomatoes finally ripened in late August, three weeks later than last year. I planted them along the south fence, where they get about six hours of sun, and watered them every other morning. Next spring I'll try the cherry variety again; the larger ones split after heavy rain.",
    },
    {
      title: 'A short email',
      text: "Hi Jordan,\nThanks for the quick reply! Tuesday at 10:30 works for me. I'll bring the draft budget (version 2) and the notes from Friday's meeting. If anything changes, just send me a message and we can find another time.\nSee you then,\nMorgan",
    },
    {
      title: 'Trip planning',
      text: 'We leave on May 14 and come back on the 22nd, which gives us eight full days. The plan is simple: two nights in the city, three by the lake, and the rest wherever the road takes us. Pack light, bring a good map, and remember the chargers!',
    },
    {
      title: 'How it works',
      text: 'Every evening at 6 p.m., the system checks for new orders, sorts them by region and prints a list for the morning shift. Most days there are between 40 and 60 orders. When the list is longer than usual, a second printer starts on its own.',
    },
    {
      title: 'A small story',
      text: 'The bus was late again, so Elena walked. It was cold, but the sky was clear and the streets were quiet. By the time she reached the bakery, the first loaves were coming out of the oven, and the whole block smelled of fresh bread.',
    },
  ];

  const rec = {
    mode: 'free',
    promptIndex: Math.floor(Math.random() * PROMPTS.length),
    passageIndex: 0,
    passagesUsed: [],
    recorder: null,
    timer: null,
  };

  function currentPrompt() {
    return rec.mode === 'copy' ? PASSAGES[rec.passageIndex].text : PROMPTS[rec.promptIndex];
  }

  function renderPrompt() {
    const copy = rec.mode === 'copy';
    $('#recPromptLabel').textContent = copy ? `Type this passage · ${PASSAGES[rec.passageIndex].title}` : 'Need an idea?';
    $('#recPromptText').textContent = currentPrompt();
    $('#recArea').placeholder = copy ? 'Type the passage above the way you normally would. Press Another for more.' : 'Start typing here…';
    $$('#recMode button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === rec.mode)));
    if (copy && !rec.passagesUsed.includes(rec.passageIndex)) rec.passagesUsed.push(rec.passageIndex);
  }

  function recStarted() {
    return !!(rec.recorder && rec.recorder.events.length);
  }

  function ensureRecorder() {
    if (rec.recorder) return;
    rec.recorder = new Learning.KeystrokeRecorder($('#recArea'), { onEvent: updateRecStats });
    rec.recorder.start();
  }

  function tickClock() {
    if (rec.recorder) $('#recTime').textContent = fmt.clock(rec.recorder.elapsedSinceStart());
  }

  function updateRecStats() {
    const r = rec.recorder;
    if (!r) return;
    const st = r.liveStats();
    const started = recStarted();
    $('#recChars').textContent = fmt.int(st.chars);
    $('#recWpm').textContent = st.wpm ? `${st.wpm} WPM` : '–';
    $('#recBs').textContent = fmt.int(st.backspaces);
    const goal = Math.min(1, st.typed / RECORD_GOAL);
    $('#recGoal').style.width = `${(goal * 100).toFixed(1)}%`;
    $('#recGoalPct').textContent = `${Math.round(goal * 100)}%`;
    const save = $('#recSave');
    save.disabled = st.typed < RECORD_MIN;
    save.title = st.typed < RECORD_MIN ? `Type at least ${RECORD_MIN} characters to save` : '';
    $('#recDiscard').disabled = !started;
    $('#recArea').classList.toggle('live', started);
    const warn = $('#recWarn');
    if (st.pasted > 0) {
      warn.hidden = false;
      warn.textContent = 'Pasted text is skipped: only keys you type yourself are measured.';
    } else warn.hidden = true;
    if (started && !rec.timer) rec.timer = setInterval(tickClock, 250);
    tickClock();
  }

  function resetRecArea() {
    clearInterval(rec.timer);
    rec.timer = null;
    $('#recArea').value = '';
    $('#recArea').classList.remove('live');
    $('#recTime').textContent = '0:00';
    $('#recChars').textContent = '0';
    $('#recWpm').textContent = '–';
    $('#recBs').textContent = '0';
    $('#recGoal').style.width = '0%';
    $('#recGoalPct').textContent = '0%';
    $('#recWarn').hidden = true;
    $('#recSave').disabled = true;
    $('#recDiscard').disabled = true;
    rec.passagesUsed = [];
  }

  async function discardRecording(skipConfirm) {
    if (recStarted() && !skipConfirm) {
      const ok = await confirmBox({ title: 'Discard this recording?', text: 'What you typed in the box is thrown away. Nothing is saved.', ok: 'Discard' });
      if (!ok) return false;
    }
    if (rec.recorder) rec.recorder.stop();
    rec.recorder = null;
    resetRecArea();
    if (state.page === 'record') ensureRecorder();
    return true;
  }

  async function saveRecording() {
    const r = rec.recorder;
    if (!r) return;
    const st = r.liveStats();
    if (st.typed < RECORD_MIN) return;
    const result = r.stop();
    rec.recorder = null;
    const copy = rec.mode === 'copy';
    const used = rec.passagesUsed.length ? rec.passagesUsed : [rec.passageIndex];
    const title = copy ? `Copied: ${used.map((i) => PASSAGES[i].title).join(', ')}` : PROMPTS[rec.promptIndex].replace(/[.?!]$/, '');
    const prompt = copy ? used.map((i) => PASSAGES[i].text).join('\n\n') : PROMPTS[rec.promptIndex];
    const minutes = Math.max(result.durationMs, 1) / 60000;
    const summary = { chars: st.chars, typed: st.typed, backspaces: st.backspaces, pasted: st.pasted, wpm: Math.round(st.chars / 5 / minutes) };
    markSelf();
    await Store.addRecording(state.profile.id, { title, mode: rec.mode, prompt, durationMs: result.durationMs, events: result.events, finalText: result.finalText, summary });
    resetRecArea();
    if (copy) rec.passageIndex = (rec.passageIndex + 1) % PASSAGES.length;
    else rec.promptIndex = (rec.promptIndex + 1) % PROMPTS.length;
    renderPrompt();
    ensureRecorder();
    const profile = await rebuild();
    const d = Learning.describeModel(profile.model);
    toast(`Recording saved. Your learned pace is now ${d.overallWpm} WPM.`, 'success');
  }

  function renderRecordings() {
    const list = $('#recList');
    list.textContent = '';
    const typed = (state.profile.counts && state.profile.counts.typedChars) || 0;
    $('#recSummary').textContent = state.recordings.length ? `${fmt.plural(state.recordings.length, 'recording')} · ${fmt.int(typed)} keys analyzed` : '';
    if (!state.recordings.length) {
      list.appendChild(el('div', { class: 'list-empty', text: 'No recordings yet. Type in the box above, then save it.' }));
      return;
    }
    for (const r of state.recordings.slice().reverse()) list.appendChild(recordingRow(r));
  }

  function recordingRow(r) {
    const sm = r.summary || {};
    const minutes = Math.max(r.durationMs || 0, 1) / 60000;
    const wpm = sm.wpm || Math.round(Engine.graphemes(r.finalText || '').length / 5 / minutes);
    const del = iconButton('trash', `Delete recording “${r.title}”`, () =>
      guard(async () => {
        const ok = await confirmBox({ title: 'Delete this recording?', text: `“${r.title}” is removed and the profile is analyzed again.` });
        if (!ok) return;
        markSelf();
        await Store.deleteRecording(state.profile.id, r.id);
        await rebuild();
        toast('Recording deleted. Profile updated.', 'success');
      })
    );
    return el('div', { class: 'list-row' }, [
      el('div', { class: 'lr-main' }, [
        el('div', { class: 'lr-title', text: r.title }),
        el('div', { class: 'lr-sub', text: `${r.mode === 'copy' ? 'Copied passage' : 'Free writing'} · ${fmt.timeAgo(r.createdAt)}` }),
      ]),
      el('div', { class: 'lr-stat', text: `${fmt.int(wpm)} WPM` }),
      el('div', { class: 'lr-stat faint', text: `${fmt.int(sm.typed || r.events.length)} keys · ${fmt.clock(r.durationMs)}` }),
      el('div', { class: 'lr-actions' }, [del]),
    ]);
  }

  /* ------------------------------------------------------------------ *
   * Test drive
   * ------------------------------------------------------------------ */

  const TD_SAMPLE =
    "Hi Sam,\n\nThanks for sending the notes over. I read through them this morning and they look great. Could we move Thursday's call to 3 pm? I'd like to go over the budget numbers before we share them with the team.\n\nBest,\nAlex";

  const td = { session: null, kind: 'plain', ticker: null };
  const PAUSE_TEXT = {
    'you-typed': 'you pressed a key',
    'you-clicked': 'you clicked the box',
    'tab-hidden': 'this tab is in the background',
    'target-lost': 'the box went away',
  };

  function tdField() {
    return td.kind === 'rich' ? $('#tdRich') : $('#tdOut');
  }

  function renderTdSummary() {
    const box = $('#tdSummary');
    box.textContent = '';
    const text = $('#tdText').value;
    if (!text.trim()) {
      box.appendChild(el('span', { class: 'faint', text: 'Type or paste some text to try.' }));
      return;
    }
    const settings = state.settings || {};
    try {
      const est = Engine.estimate(text, state.profile.model, settings, { multiline: true });
      const custom = settings.speedMode === 'custom';
      box.append(
        el('span', { class: 'chip', text: fmt.plural(Engine.countWords(text), 'word') }),
        el('span', { class: 'chip', text: `≈ ${fmt.duration(est.ms)}` }),
        el('span', { class: 'chip', text: `${fmt.int(est.wpm)} WPM` }),
        el('span', { class: 'chip', text: settings.typingMode === 'word' ? 'Word by word' : 'Character by character' }),
        el('span', { class: 'chip accent', text: custom ? `Custom speed ${fmt.int(settings.customWpm)} WPM` : `Pace of “${state.profile.name}”` })
      );
    } catch (e) {
      box.appendChild(el('span', { class: 'faint', text: 'Could not estimate this text.' }));
    }
  }

  function renderTd(snap) {
    const progress = Math.max(0, Math.min(1, snap.progress || 0));
    $('#tdFill').style.width = `${(progress * 100).toFixed(1)}%`;
    $('#tdPct').textContent = `${Math.round(progress * 100)}%`;
    $('#tdWpm').textContent = snap.state === 'typing' ? fmt.int(snap.wpm) : '–';
    $('#tdAvg').textContent = fmt.int(snap.avgWpm);
    $('#tdCorr').textContent = fmt.int(snap.corrections);
    $('#tdCorr').nextElementSibling.textContent = snap.corrections === 1 ? 'correction' : 'corrections';
    $('#tdTime').textContent = fmt.clock(snap.elapsedMs);
    let label = 'Ready';
    if (snap.state === 'typing') label = `Typing · about ${fmt.duration(snap.etaMs)} left`;
    else if (snap.state === 'paused') label = `Paused${PAUSE_TEXT[snap.pauseReason] ? `: ${PAUSE_TEXT[snap.pauseReason]}` : ''}`;
    else if (snap.state === 'done') label = `Done in ${fmt.duration(snap.elapsedMs)}`;
    else if (snap.state === 'stopped') label = 'Stopped';
    else if (snap.state === 'error') label = `Stopped: ${snap.error || 'something went wrong'}`;
    $('#tdState').textContent = label;
    const pauseBtn = $('#tdPause');
    const paused = snap.state === 'paused';
    pauseBtn.textContent = '';
    pauseBtn.append(icon(paused ? 'play' : 'pause'), paused ? 'Resume' : 'Pause');
  }

  function setTdRunning(on) {
    $('#tdStart').disabled = on;
    $('#tdPause').disabled = !on;
    $('#tdStop').disabled = !on;
    $('#tdText').readOnly = on;
    $('#tdUseDraft').disabled = on;
    $$('#tdKind button').forEach((b) => {
      b.disabled = on;
    });
  }

  function tdStart() {
    const text = $('#tdText').value;
    if (!text.trim()) {
      toast('Add some text to type first.');
      return;
    }
    tdStop();
    const field = tdField();
    if (field.tagName === 'TEXTAREA') field.value = '';
    else field.textContent = '';
    field.focus();
    const session = new Engine.TypingSession({
      adapter: Engine.createInputAdapter(field),
      text,
      model: state.profile.model,
      settings: state.settings,
      seed: Date.now() >>> 0,
      onUpdate: (snap) => {
        if (td.session === session) renderTd(snap);
      },
      onFinish: (snap) => {
        if (td.session !== session) return;
        renderTd(snap);
        td.session = null;
        clearInterval(td.ticker);
        td.ticker = null;
        setTdRunning(false);
      },
    });
    td.session = session;
    setTdRunning(true);
    session.start();
    clearInterval(td.ticker);
    td.ticker = setInterval(() => {
      if (td.session && td.session.state === 'typing') renderTd(td.session.snapshot());
    }, 250);
  }

  function tdStop() {
    if (td.session) td.session.stop('user');
  }

  function tdTogglePause() {
    const s = td.session;
    if (!s) return;
    if (s.state === 'paused') s.resume();
    else s.pause('user');
  }

  /* ------------------------------------------------------------------ *
   * Profiles
   * ------------------------------------------------------------------ */

  let renamingId = null;

  function renderProfiles() {
    if (renamingId) return;
    const grid = $('#profileGrid');
    grid.textContent = '';
    for (const p of state.profiles) grid.appendChild(profileCard(p));
  }

  function profileCard(p) {
    const active = p.id === state.profile.id;
    const d = Learning.describeModel(p.model);
    const q = p.quality || { label: 'Untrained' };
    const counts = p.counts || {};
    const title = el('div', { class: 'pc-title', text: p.name, title: p.name });
    const fig = (value, label) => el('div', null, [el('b', { text: value }), el('span', { text: label })]);
    const card = el('div', { class: `pcard${active ? ' active' : ''}`, dataset: { id: p.id } });
    const actions = el('div', { class: 'pc-actions' }, [
      active ? null : button('Use', () => guard(() => useProfile(p)), 'primary small'),
      button('Rename', () => startRename(p, title)),
      button('Duplicate', () =>
        guard(async () => {
          markSelf();
          const copy = await Store.duplicateProfile(p.id);
          await refresh();
          toast(`Created “${copy.name}”.`, 'success');
        })
      ),
      button('Export', () =>
        guard(async () => {
          const data = await Store.exportProfile(p.id);
          PATUI.download(`personal-autotyper-${slug(p.name)}.json`, data);
          toast('Profile exported to your downloads.', 'success');
        })
      ),
      button('Reset', () =>
        guard(async () => {
          const ok = await confirmBox({
            title: `Reset “${p.name}”?`,
            text: 'Its writing samples and recordings are deleted and it goes back to typing like the baseline typist. Your settings are kept.',
            ok: 'Reset profile',
          });
          if (!ok) return;
          markSelf();
          await Store.resetProfile(p.id);
          await refresh();
          toast(`“${p.name}” was reset.`, 'success');
        })
      ),
      state.profiles.length > 1
        ? button(
            'Delete',
            () =>
              guard(async () => {
                const ok = await confirmBox({ title: `Delete “${p.name}”?`, text: 'The profile and its samples and recordings are deleted. This cannot be undone.' });
                if (!ok) return;
                markSelf();
                await Store.deleteProfile(p.id);
                await refresh();
                toast('Profile deleted.', 'success');
              }),
            'danger small'
          )
        : null,
    ]);
    card.append(
      el('div', { class: 'pc-top' }, [
        el('span', { class: 'dot', style: { background: p.color } }),
        title,
        active ? el('span', { class: 'chip accent', text: 'Active' }) : null,
        el('span', { class: `chip ${qualityTone(q.label)}`, text: q.label }),
      ]),
      el('div', { class: 'pc-figs' }, [
        fig(`${d.overallWpm} WPM`, 'pace'),
        fig(fmt.int(counts.samples || 0), counts.samples === 1 ? 'sample' : 'samples'),
        fig(fmt.int(counts.recordings || 0), counts.recordings === 1 ? 'recording' : 'recordings'),
      ]),
      el('div', {
        class: 'pc-meta',
        text: p.trainedAt ? `Analyzed ${fmt.timeAgo(p.trainedAt)} · created ${shortDate(p.createdAt)}` : `Not trained yet · created ${shortDate(p.createdAt)}`,
      }),
      actions
    );
    return card;
  }

  async function useProfile(p) {
    markSelf();
    await Store.setActiveProfile(p.id);
    await refresh();
    toast(`Now using “${p.name}”.`, 'success');
  }

  function startRename(p, titleEl) {
    if (!titleEl || !titleEl.isConnected) return;
    renamingId = p.id;
    const input = el('input', { class: 'input pc-title-input', value: p.name, maxlength: '60', 'aria-label': 'Profile name' });
    titleEl.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = async (save) => {
      if (done) return;
      done = true;
      renamingId = null;
      const name = input.value.trim();
      if (save && name && name !== p.name) {
        await guard(async () => {
          markSelf();
          await Store.renameProfile(p.id, name);
          await refresh();
          toast('Profile renamed.', 'success');
        });
      } else renderProfiles();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
  }

  async function newProfile() {
    markSelf();
    const p = await Store.createProfile();
    await Store.setActiveProfile(p.id);
    await refresh();
    toast(`Created “${p.name}” and made it active. Name it, then add samples or record your typing.`, 'success');
    const card = $(`.pcard[data-id="${p.id}"]`);
    if (card) startRename(p, $('.pc-title', card));
  }

  async function importProfiles(file) {
    let obj;
    try {
      obj = JSON.parse(await file.text());
    } catch (e) {
      throw new Error('That file is not a Personal Autotyper export (it is not valid JSON).');
    }
    const list = obj && obj.format === BUNDLE_FORMAT && Array.isArray(obj.profiles) ? obj.profiles : [obj];
    markSelf();
    const imported = [];
    for (const item of list) imported.push(await Store.importProfile(item));
    await refresh();
    toast(imported.length === 1 ? `Imported “${imported[0].name}”.` : `Imported ${fmt.plural(imported.length, 'profile')}.`, 'success');
  }

  /* ------------------------------------------------------------------ *
   * Privacy & data
   * ------------------------------------------------------------------ */

  async function renderPrivacy() {
    const totals = state.profiles.reduce(
      (a, p) => {
        const c = p.counts || {};
        a.samples += c.samples || 0;
        a.words += c.sampleWords || 0;
        a.recordings += c.recordings || 0;
        a.keys += c.typedChars || 0;
        return a;
      },
      { samples: 0, words: 0, recordings: 0, keys: 0 }
    );
    const rows = $('#pvCounts');
    rows.textContent = '';
    const row = (label, value) => rows.appendChild(el('div', null, [el('span', { text: label }), el('b', { class: 'num', text: value })]));
    row('Profiles', fmt.int(state.profiles.length));
    row('Writing samples', `${fmt.int(totals.samples)} (${fmt.plural(totals.words, 'word')})`);
    row('Typing recordings', `${fmt.int(totals.recordings)} (${fmt.int(totals.keys)} keys)`);
    try {
      $('#pvBytes').textContent = fmt.bytes(await Store.bytesInUse());
    } catch (e) {
      $('#pvBytes').textContent = '–';
    }
  }

  async function exportAll() {
    const profiles = [];
    for (const p of state.profiles) profiles.push(await Store.exportProfile(p.id));
    const stamp = new Date().toISOString().slice(0, 10);
    PATUI.download(`personal-autotyper-backup-${stamp}.json`, { format: BUNDLE_FORMAT, version: 1, exportedAt: new Date().toISOString(), profiles });
    toast(`Exported ${fmt.plural(profiles.length, 'profile')} to your downloads.`, 'success');
  }

  async function wipeEverything() {
    const ok = await confirmBox({
      title: 'Delete all data?',
      text: 'Every profile, writing sample, recording and setting is removed from this computer. This cannot be undone.',
      ok: 'Delete everything',
    });
    if (!ok) return;
    tdStop();
    await discardRecording(true);
    markSelf();
    await Store.wipeAll();
    await refresh();
    setTheme(state.settings.theme);
    toast('All data deleted. You are starting fresh.', 'success');
  }

  /* ------------------------------------------------------------------ *
   * Wiring
   * ------------------------------------------------------------------ */

  function bind() {
    window.addEventListener('hashchange', route);

    // Sidebar
    $('#sideProfile').addEventListener('change', (e) =>
      guard(async () => {
        const p = state.profiles.find((x) => x.id === e.target.value);
        if (p) await useProfile(p);
      })
    );
    $('#sideTheme').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-v]');
      if (!b) return;
      guard(async () => {
        setTheme(b.dataset.v);
        state.settings = await Store.saveSettings({ theme: b.dataset.v });
        renderChrome();
      });
    });

    // Overview
    $('#ovRebuild').addEventListener('click', (e) => {
      const btn = e.currentTarget;
      guard(async () => {
        await rebuild();
        toast('Analyzed again with everything you have added.', 'success');
      }, btn);
    });

    // Samples
    $('#sampleText').addEventListener('input', updateSampleCount);
    $('#sampleAdd').addEventListener('click', (e) => guard(addPastedSample, e.currentTarget));
    const dz = $('#dropzone');
    const fileInput = $('#sampleFiles');
    dz.addEventListener('click', () => fileInput.click());
    dz.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        fileInput.click();
      }
    });
    dz.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dz.classList.add('over');
    });
    dz.addEventListener('dragover', (e) => {
      e.preventDefault();
      dz.classList.add('over');
    });
    dz.addEventListener('dragleave', (e) => {
      if (!dz.contains(e.relatedTarget)) dz.classList.remove('over');
    });
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('over');
      guard(() => importFiles(e.dataTransfer && e.dataTransfer.files));
    });
    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput.files || []);
      fileInput.value = '';
      guard(() => importFiles(files));
    });
    // A file dropped anywhere else should not replace the page.
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => e.preventDefault());

    // Record
    $('#recMode').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-v]');
      if (!b || b.dataset.v === rec.mode) return;
      guard(async () => {
        if (recStarted() && !(await discardRecording())) return;
        rec.mode = b.dataset.v;
        rec.passagesUsed = [];
        renderPrompt();
        $('#recArea').focus();
      });
    });
    $('#recNewPrompt').addEventListener('click', () => {
      if (!recStarted()) rec.passagesUsed = [];
      if (rec.mode === 'copy') rec.passageIndex = (rec.passageIndex + 1) % PASSAGES.length;
      else rec.promptIndex = (rec.promptIndex + 1) % PROMPTS.length;
      renderPrompt();
      $('#recArea').focus();
    });
    $('#recSave').addEventListener('click', (e) => guard(saveRecording, e.currentTarget));
    $('#recDiscard').addEventListener('click', () => guard(() => discardRecording(false)));
    window.addEventListener('beforeunload', (e) => {
      if (recStarted()) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    // Test drive
    $('#tdText').addEventListener('input', debounce(renderTdSummary, 200));
    $('#tdUseDraft').addEventListener('click', () =>
      guard(async () => {
        const d = await Store.getDraft();
        if (!d.text.trim()) {
          toast('The popup has no text in it yet.');
          return;
        }
        $('#tdText').value = d.text;
        renderTdSummary();
      })
    );
    $('#tdStart').addEventListener('click', () => guard(tdStart));
    $('#tdPause').addEventListener('click', tdTogglePause);
    $('#tdStop').addEventListener('click', tdStop);
    $('#tdKind').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-v]');
      if (!b || td.session) return;
      td.kind = b.dataset.v;
      $$('#tdKind button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      $('#tdOut').hidden = td.kind !== 'plain';
      $('#tdRich').hidden = td.kind !== 'rich';
    });
    // Like on websites: your own key presses or clicks in the box pause typing, and Esc stops it.
    document.addEventListener(
      'keydown',
      (e) => {
        const s = td.session;
        if (!s || !e.isTrusted || (s.state !== 'typing' && s.state !== 'paused')) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          tdStop();
          return;
        }
        if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return;
        if (s.state === 'typing' && (!state.settings || state.settings.pauseOnInteract !== false)) {
          e.preventDefault();
          s.pause('you-typed');
        }
      },
      true
    );
    document.addEventListener(
      'pointerdown',
      (e) => {
        const s = td.session;
        if (!s || !e.isTrusted || s.state !== 'typing') return;
        if (!tdField().contains(e.target)) return;
        if (!state.settings || state.settings.pauseOnInteract !== false) s.pause('you-clicked');
      },
      true
    );
    document.addEventListener('visibilitychange', () => {
      const s = td.session;
      if (document.hidden && s && s.state === 'typing' && (!state.settings || state.settings.pauseOnHidden !== false)) s.pause('tab-hidden');
    });

    // Profiles
    $('#profNew').addEventListener('click', (e) => guard(newProfile, e.currentTarget));
    $('#profImport').addEventListener('click', () => $('#profImportFile').click());
    $('#profImportFile').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (file) guard(() => importProfiles(file));
    });

    // Privacy
    $('#pvExport').addEventListener('click', (e) => guard(exportAll, e.currentTarget));
    $('#pvWipe').addEventListener('click', (e) => guard(wipeEverything, e.currentTarget));
  }

  async function main() {
    hydrateIcons(document);
    bind();
    try {
      await loadAll();
    } catch (e) {
      console.error(e);
      toast(`Could not load your data: ${e.message}`, 'error', 10000);
      return;
    }
    setTheme(state.settings.theme);
    renderChrome();
    renderPrompt();
    updateSampleCount();
    const draft = await Store.getDraft();
    $('#tdText').value = draft.text.trim() ? draft.text : TD_SAMPLE;
    route();
    Store.onChange(onStoreChange);
  }

  main();
})();
