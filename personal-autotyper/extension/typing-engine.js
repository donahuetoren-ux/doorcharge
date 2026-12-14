/*
 * Personal Autotyper · typing-engine.js
 *
 * Turns text plus a learned typing profile into a stream of timed keystrokes
 * and plays them into a text field with standard browser input methods.
 *
 *   Planner        A lazy generator of actions ({kind: 'type' | 'delete', delay, …}).
 *                  Pure JavaScript with a seeded random source, so it is unit
 *                  tested in Node and reused to estimate how long a run takes.
 *   TypingSession  Plays a plan with timers: start, pause, resume, stop, live
 *                  settings changes, current/average WPM and time remaining.
 *   Input adapter  Inserts and deletes text in <textarea>, <input> and
 *                  contenteditable editors using the event sequence a real key
 *                  press produces: keydown → beforeinput → editing command
 *                  (document.execCommand) → input → keyup, with a manual
 *                  fallback when the editing command is unavailable.
 *
 * The text that ends up in the field is always exactly the text you gave it.
 * Simulated typos are corrected with backspaces before the run ends.
 */
(function (root, factory) {
  'use strict';
  const api = factory(root);
  root.PATEngine = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const VERSION = '1.0.0';

  /* ------------------------------------------------------------------ *
   * Small helpers
   * ------------------------------------------------------------------ */

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function num(v, fallback) {
    const n = typeof v === 'string' ? parseFloat(v) : v;
    return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
  }

  function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  /** Recursively fills `over` with values from `base`; invalid numbers fall back to the base value. */
  function deepMerge(base, over) {
    if (Array.isArray(base)) return Array.isArray(over) && over.length ? over.slice() : base.slice();
    if (isPlainObject(base)) {
      const out = {};
      const src = isPlainObject(over) ? over : {};
      for (const key of Object.keys(base)) out[key] = deepMerge(base[key], src[key]);
      for (const key of Object.keys(src)) if (!(key in base)) out[key] = src[key];
      return out;
    }
    if (typeof base === 'number') return typeof over === 'number' && Number.isFinite(over) ? over : base;
    if (typeof base === 'boolean') return typeof over === 'boolean' ? over : base;
    if (typeof base === 'string') return typeof over === 'string' ? over : base;
    return over === undefined ? base : over;
  }

  /** FNV-1a string hash, used to derive seeds. */
  function hashString(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  /** Seeded random source (mulberry32) with normal, log-normal and weighted draws. */
  function createRng(seed) {
    let s = seed >>> 0 || 0x9e3779b9;
    let spare = null;
    function next() {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    function normal() {
      if (spare !== null) {
        const v = spare;
        spare = null;
        return v;
      }
      let u = 0;
      while (u <= 1e-12) u = next();
      const v = next();
      const mag = Math.sqrt(-2 * Math.log(u));
      spare = mag * Math.sin(2 * Math.PI * v);
      return mag * Math.cos(2 * Math.PI * v);
    }
    return {
      next,
      normal,
      range: (a, b) => a + (b - a) * next(),
      int: (a, b) => a + Math.floor(next() * (b - a + 1)),
      chance: (p) => next() < p,
      pick: (arr) => arr[Math.floor(next() * arr.length)],
      weighted(weights) {
        let total = 0;
        for (const k in weights) total += Math.max(0, weights[k]);
        if (total <= 0) return Object.keys(weights)[0];
        let r = next() * total;
        for (const k in weights) {
          r -= Math.max(0, weights[k]);
          if (r <= 0) return k;
        }
        return Object.keys(weights)[Object.keys(weights).length - 1];
      },
      weightedIndex(arr) {
        let total = 0;
        for (const w of arr) total += Math.max(0, w);
        let r = next() * total;
        for (let i = 0; i < arr.length; i++) {
          r -= Math.max(0, arr[i]);
          if (r <= 0) return i;
        }
        return arr.length - 1;
      },
    };
  }

  /* ------------------------------------------------------------------ *
   * Text: graphemes and character classes
   * ------------------------------------------------------------------ */

  const segmenter =
    typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      : null;

  /** Splits text into user-perceived characters so emoji and accents are never split. */
  function graphemes(text) {
    if (!text) return [];
    if (segmenter) {
      const out = [];
      for (const s of segmenter.segment(text)) out.push(s.segment);
      return out;
    }
    return Array.from(text);
  }

  /**
   * Normalises line endings and invisible copy-paste artefacts (non-breaking
   * and zero-width spaces) that cannot be typed on a keyboard. Single-line
   * inputs get their line breaks turned into spaces.
   */
  function prepareText(text, options) {
    const multiline = !options || options.multiline !== false;
    let t = String(text == null ? '' : text)
      .replace(/\r\n?/g, '\n')
      .replace(/[  -   　]/g, ' ')
      .replace(/[​﻿]/g, '');
    if (!multiline) t = t.replace(/[ \t]*\n+[ \t]*/g, ' ');
    return t;
  }

  const RE_LETTER = /\p{L}/u;
  const RE_UPPER = /\p{Lu}/u;
  const RE_DIGIT = /\p{Nd}/u;
  const RE_EMOJI = /\p{Extended_Pictographic}/u;
  const ASCII_PUNCT = new Set(['.', ',', ';', ':', '!', '?', "'", '"', '-']);

  /** lower | upper | digit | space | newline | tab | punct | symbol | foreign | emoji */
  function charClass(g) {
    if (g === ' ') return 'space';
    if (g === '\n') return 'newline';
    if (g === '\t') return 'tab';
    const c = g.codePointAt(0);
    if (g.length === 1 && c < 128) {
      if (c >= 97 && c <= 122) return 'lower';
      if (c >= 65 && c <= 90) return 'upper';
      if (c >= 48 && c <= 57) return 'digit';
      if (ASCII_PUNCT.has(g)) return 'punct';
      return 'symbol';
    }
    if (RE_EMOJI.test(g)) return 'emoji';
    if (RE_LETTER.test(g)) return RE_UPPER.test(g) ? 'upper' : 'lower';
    if (RE_DIGIT.test(g)) return 'digit';
    return 'foreign';
  }

  /** Characters that can appear while typing on through a typo (no line breaks, emoji…). */
  function isSimple(g) {
    const c = charClass(g);
    return c === 'lower' || c === 'upper' || c === 'digit' || c === 'space' || c === 'punct' || c === 'symbol';
  }

  function isWordCore(g) {
    const c = charClass(g);
    return c === 'lower' || c === 'upper' || c === 'digit';
  }

  function isJoiner(g) {
    return g === "'" || g === '’' || g === '-';
  }

  function swapCase(g) {
    const up = g.toUpperCase();
    return up === g ? g.toLowerCase() : up;
  }

  /* ------------------------------------------------------------------ *
   * Keyboard model (US QWERTY)
   * ------------------------------------------------------------------ */

  // Finger ids: 0–3 left pinky→index, 4–7 right index→pinky, 8 thumb.
  const KEY_ROWS = [
    { base: '`1234567890-=', shift: '~!@#$%^&*()_+', x0: 0, fingers: [0, 0, 1, 2, 3, 3, 4, 4, 5, 6, 7, 7, 7] },
    { base: 'qwertyuiop[]\\', shift: 'QWERTYUIOP{}|', x0: 1.5, fingers: [0, 1, 2, 3, 3, 4, 4, 5, 6, 7, 7, 7, 7] },
    { base: "asdfghjkl;'", shift: 'ASDFGHJKL:"', x0: 1.75, fingers: [0, 1, 2, 3, 3, 4, 4, 5, 6, 7, 7] },
    { base: 'zxcvbnm,./', shift: 'ZXCVBNM<>?', x0: 2.25, fingers: [0, 1, 2, 3, 3, 4, 4, 5, 6, 7] },
  ];
  const CODE_NAMES = {
    '`': ['Backquote', 192], '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219],
    ']': ['BracketRight', 221], '\\': ['Backslash', 220], ';': ['Semicolon', 186], "'": ['Quote', 222],
    ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191],
  };
  /** char → { key, code, keyCode, shift, row, x, finger, hand, base } */
  const KEYS = new Map();
  KEY_ROWS.forEach((row, r) => {
    for (let c = 0; c < row.base.length; c++) {
      const base = row.base[c];
      const finger = row.fingers[c];
      let code;
      let keyCode;
      if (/[a-z]/.test(base)) {
        code = 'Key' + base.toUpperCase();
        keyCode = base.toUpperCase().charCodeAt(0);
      } else if (/[0-9]/.test(base)) {
        code = 'Digit' + base;
        keyCode = base.charCodeAt(0);
      } else {
        [code, keyCode] = CODE_NAMES[base];
      }
      const pos = { base, row: r, x: row.x0 + c, finger, hand: finger <= 3 ? 'L' : 'R', code, keyCode };
      KEYS.set(base, Object.assign({ key: base, shift: false }, pos));
      KEYS.set(row.shift[c], Object.assign({ key: row.shift[c], shift: true }, pos));
    }
  });
  KEYS.set(' ', { key: ' ', code: 'Space', keyCode: 32, shift: false, base: ' ', row: 4, x: 6.5, finger: 8, hand: 'B' });
  const SPECIAL_KEYS = {
    Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
    Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  };

  /** Physically adjacent keys, used for substitution typos (letters ↔ letters, digits ↔ digits). */
  const NEIGHBORS = new Map();
  (function buildNeighbors() {
    const entries = [];
    KEY_ROWS.forEach((row, r) => {
      for (let c = 0; c < row.base.length; c++) entries.push({ ch: row.base[c], r, x: row.x0 + c });
    });
    for (const a of entries) {
      if (!/[a-z0-9]/.test(a.ch)) continue;
      const list = [];
      for (const b of entries) {
        if (a === b || !/[a-z0-9]/.test(b.ch)) continue;
        if (/[0-9]/.test(a.ch) !== /[0-9]/.test(b.ch)) continue;
        const dy = Math.abs(a.r - b.r);
        const dx = Math.abs(a.x - b.x);
        if ((dy === 0 && dx <= 1.01) || (dy === 1 && dx <= 1.0)) list.push(b.ch);
      }
      if (list.length) NEIGHBORS.set(a.ch, list);
    }
  })();

  /**
   * Relative speed of typing `b` right after `a` from finger mechanics:
   * alternating hands and repeated keys are quick, same-finger jumps are slow.
   */
  function heuristicDigraph(a, b) {
    const ka = KEYS.get(a);
    const kb = KEYS.get(b);
    if (!ka || !kb) return 1;
    if (ka.base === kb.base) return 0.86;
    if (ka.hand === 'B' || kb.hand === 'B') return 0.93;
    if (ka.hand !== kb.hand) return 0.88;
    const dRow = Math.abs(ka.row - kb.row);
    if (ka.finger === kb.finger) return 1.26 + 0.06 * dRow;
    const dist = Math.hypot(ka.x - kb.x, dRow);
    let f = 1 + 0.035 * Math.max(0, dist - 1);
    if (dRow >= 2) f += 0.08;
    const inward = ka.hand === 'L' ? kb.finger > ka.finger : kb.finger < ka.finger;
    if (inward && dRow <= 1) f -= 0.06;
    return f;
  }

  function sameFinger(a, b) {
    const ka = KEYS.get(a);
    const kb = KEYS.get(b);
    return !!(ka && kb && ka.base !== kb.base && ka.finger === kb.finger && ka.hand !== 'B');
  }

  /* ------------------------------------------------------------------ *
   * Words and structure
   * ------------------------------------------------------------------ */

  const COMMON_WORDS = new Set(
    (
      'the be to of and a in that have i it for not on with he as you do at this but his by from they we say her she or an ' +
      'will my one all would there their what so up out if about who get which go me when make can like time no just him ' +
      'know take people into year your good some could them see other than then now look only come its over think also ' +
      'back after use two how our work first well way even new want because any these give day most us is are was were ' +
      'been has had did said am more very much where here why still own through down too should may each such made many ' +
      'those find long little thing things really right going got let need sure yes ok okay thanks thank please hi hello ' +
      'great best last next before never always every something nothing anything everything before while both few off ' +
      'again same another around being does done during else ever feel few help home keep kind least less life lot might ' +
      'must part place point put show since small start tell three try under until used week went without world'
    ).split(/\s+/)
  );
  const CONJUNCTIONS = new Set([
    'and', 'but', 'or', 'so', 'because', 'which', 'that', 'while', 'although', 'though', 'however', 'if', 'when',
    'where', 'since', 'unless', 'whereas', 'yet', 'therefore', 'meanwhile', 'instead',
  ]);
  const SENTENCE_END = new Set(['.', '!', '?', '…']);
  const CLAUSE_END = new Set([',', ';', ':']);
  const CLOSERS = new Set(['"', "'", ')', ']', '}', '”', '’', '»']);
  const DASHES = new Set(['—', '–']);

  /**
   * Annotates every grapheme with its word and its position in the text's
   * structure (word, clause, sentence, line and paragraph starts).
   */
  function annotate(chars) {
    const n = chars.length;
    const words = [];
    const wordOf = new Int32Array(n).fill(-1);
    let i = 0;
    while (i < n) {
      if (isWordCore(chars[i])) {
        let j = i + 1;
        while (j < n && (isWordCore(chars[j]) || (isJoiner(chars[j]) && j + 1 < n && isWordCore(chars[j + 1])))) j++;
        const id = words.length;
        words.push({ start: i, end: j, text: chars.slice(i, j).join('') });
        for (let k = i; k < j; k++) wordOf[k] = id;
        i = j;
      } else i++;
    }

    const info = new Array(n);
    let wsNewlines = 0; // newlines in the whitespace run that ends right before k
    for (let k = 0; k < n; k++) {
      const g = chars[k];
      const cls = charClass(g);
      const w = wordOf[k];
      const word = w >= 0 ? words[w] : null;
      const prev = k > 0 ? chars[k - 1] : null;
      const a = {
        cls,
        word: w,
        posInWord: word ? k - word.start : -1,
        wordLen: word ? word.end - word.start : 0,
        wordStart: !!word && k === word.start,
        lineStart: k > 0 && prev === '\n' && g !== '\n',
        paragraphStart: false,
        sentenceStart: false,
        clauseStart: false,
      };
      a.paragraphStart = a.lineStart && wsNewlines >= 2;
      const isWs = g === ' ' || g === '\t' || g === '\n';
      if (!isWs && k > 0 && !a.lineStart) {
        // Starts of sentences and clauses: the first visible character after whitespace.
        if (prev === ' ' || prev === '\t') {
          let j = k - 1;
          while (j >= 0 && (chars[j] === ' ' || chars[j] === '\t')) j--;
          while (j >= 0 && CLOSERS.has(chars[j])) j--;
          const p = j >= 0 ? chars[j] : null;
          if (p && SENTENCE_END.has(p)) a.sentenceStart = true;
          else if (p && (CLAUSE_END.has(p) || DASHES.has(p) || (p === '-' && j > 0 && chars[j - 1] === ' '))) {
            a.clauseStart = true;
          }
        } else if (prev && DASHES.has(prev)) {
          a.clauseStart = true;
        }
      }
      if (g === '\n') wsNewlines++;
      else if (!isWs) wsNewlines = 0;
      info[k] = a;
    }
    info.words = words;
    return info;
  }

  function countWords(text) {
    const m = String(text || '').match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu);
    return m ? m.length : 0;
  }

  /** prose | list | code | numeric | technical | empty — shown next to the time estimate. */
  function classifyText(text) {
    const t = String(text || '');
    if (!t.trim()) return 'empty';
    const total = Math.max(1, t.length);
    const digits = (t.match(/\d/g) || []).length;
    const symbols = (t.match(/[{}()[\];=<>_\\/|*&^%$#@~`+]/g) || []).length;
    const lines = t.split('\n').filter((l) => l.trim());
    const listLines = lines.filter((l) => /^\s*([-*•]|\d+[.)])\s+/.test(l)).length;
    if (symbols / total > 0.06) return 'code';
    if (digits / total > 0.15) return 'numeric';
    if (lines.length >= 3 && listLines / lines.length > 0.5) return 'list';
    if (/(https?:\/\/|www\.|\S+@\S+\.\w)/.test(t)) return 'technical';
    return 'prose';
  }

  /* ------------------------------------------------------------------ *
   * Typing model
   * ------------------------------------------------------------------ */

  /**
   * Baseline typist used before any training and as the prior that learned
   * values are blended with. Durations are milliseconds; `median`/`sigma`
   * describe log-normal distributions; `p` is a probability per opportunity.
   */
  const DEFAULT_MODEL = {
    version: 1,
    wpm: 58,
    sigma: 0.36,
    minIki: 28,
    ctx: {
      wordStart: 1.1,
      space: 0.92,
      upper: 1.32,
      digit: 1.42,
      punct: 1.22,
      symbol: 1.75,
      foreign: 2.3,
      emoji: 3.2,
      newline: 1.25,
      tab: 1.3,
      afterPunct: 1.08,
      repeat: 0.86,
    },
    digraphs: {},
    digraphWeight: 1,
    charFamiliarity: {},
    vocabulary: null,
    familiarity: { common: 0.88, known: 0.93, unfamiliarLong: 1.1 },
    pauses: {
      word: { p: 0.045, median: 420, sigma: 0.55 },
      clause: { p: 0.32, median: 360, sigma: 0.5 },
      sentence: { p: 0.88, median: 720, sigma: 0.5 },
      paragraph: { p: 1, median: 1650, sigma: 0.5 },
      midword: { p: 0.006, median: 260, sigma: 0.5 },
      think: { median: 1900, sigma: 0.45 },
    },
    burst: { median: 85, sigma: 0.45 },
    errors: {
      rate: 0.028,
      types: { adjacent: 0.42, transpose: 0.18, double: 0.1, omission: 0.14, case: 0.06, space: 0.1 },
      detect: [0.46, 0.24, 0.14, 0.08, 0.05, 0.03],
      late: { p: 0.07, minChars: 6, maxChars: 20 },
      react: { median: 320, sigma: 0.45 },
      backspace: { median: 105, sigma: 0.3 },
      resume: { median: 190, sigma: 0.45 },
      holdRepeat: false,
      wordDelete: 0,
    },
    drift: { rho: 0.985, sigma: 0.016 },
    warmup: { chars: 18, factor: 1.12 },
  };

  /** Engine-relevant settings and their defaults (the popup stores more). */
  const DEFAULT_SETTINGS = {
    speedMode: 'profile', // 'profile' uses the learned WPM, 'custom' uses customWpm
    customWpm: 60,
    variation: 1, // 0–2 × learned rhythm variation
    pauseIntensity: 1, // 0–2 × hesitation pauses
    sentencePause: 1, // 0–3 × pause between sentences
    paragraphPause: 1, // 0–3 × pause between paragraphs
    corrections: true,
    correctionRate: 1, // 0–3 × learned typo rate
    typingMode: 'char', // 'char' | 'word'
    keyEvents: true, // dispatch keydown/keyup around insertions
    newlineMode: 'paragraph', // rich editors: 'paragraph' (Enter) | 'linebreak' (Shift+Enter)
    burstRatio: 1, // internal: burst speed ÷ overall speed, solved so a custom WPM is the overall pace
  };

  function normalizeModel(model) {
    const m = deepMerge(DEFAULT_MODEL, model || {});
    m.wpm = clamp(m.wpm, 5, 300);
    m.sigma = clamp(m.sigma, 0.02, 1.2);
    m.errors.rate = clamp(m.errors.rate, 0, 0.3);
    if (!isPlainObject(m.digraphs)) m.digraphs = {};
    if (!isPlainObject(m.charFamiliarity)) m.charFamiliarity = {};
    if (!isPlainObject(m.vocabulary)) m.vocabulary = null;
    return m;
  }

  function normalizeSettings(settings) {
    const s = deepMerge(DEFAULT_SETTINGS, settings || {});
    s.customWpm = clamp(num(s.customWpm, 60), 5, 300);
    s.variation = clamp(num(s.variation, 1), 0, 3);
    s.pauseIntensity = clamp(num(s.pauseIntensity, 1), 0, 3);
    s.sentencePause = clamp(num(s.sentencePause, 1), 0, 5);
    s.paragraphPause = clamp(num(s.paragraphPause, 1), 0, 5);
    s.correctionRate = clamp(num(s.correctionRate, 1), 0, 5);
    s.burstRatio = clamp(num(s.burstRatio, 1), 0.5, 5);
    if (s.speedMode !== 'custom') s.speedMode = 'profile';
    if (s.typingMode !== 'word') s.typingMode = 'char';
    if (s.newlineMode !== 'linebreak') s.newlineMode = 'paragraph';
    return s;
  }

  /** Speed factor for a whole word: everyday and personally familiar words are quicker. */
  function familiarityFactor(model, wordText) {
    const fam = model.familiarity;
    const t = wordText.toLowerCase();
    if (COMMON_WORDS.has(t)) return fam.common;
    const vocab = model.vocabulary;
    if (vocab) {
      const c = vocab[t];
      if (c >= 3) return fam.known;
      if (c) return (fam.known + 1) / 2;
    }
    if (wordText.length >= 2 && /[A-Z]/.test(wordText) && wordText === wordText.toUpperCase()) return 0.85; // caps held
    if (/\d/.test(t) && /\p{L}/u.test(t)) return 1.15;
    if (t.length >= 9) return fam.unfamiliarLong;
    return 1;
  }

  /** How likely a hesitation is before this word (long, rare, capitalised, linking words). */
  function hesitationFactor(wordText) {
    const t = wordText.toLowerCase();
    let f = 1;
    if (wordText.length >= 9) f *= 1.6;
    else if (wordText.length <= 3) f *= 0.6;
    if (CONJUNCTIONS.has(t)) f *= 1.5;
    if (RE_UPPER.test(wordText[0])) f *= 1.3;
    if (/\d/.test(t)) f *= 1.4;
    if (COMMON_WORDS.has(t)) f *= 0.7;
    return f;
  }

  function digraphFactor(model, a, b) {
    const learned = model.digraphs[(a + b).toLowerCase()];
    if (learned) return learned;
    if (a === b) return model.ctx.repeat;
    const h = heuristicDigraph(a, b);
    return model.digraphWeight === 1 ? h : Math.pow(h, model.digraphWeight);
  }

  /** Deterministic part of a keystroke interval (context × digraph × familiarity). */
  function charFactor(model, wordSpeed, prev, g, a) {
    const cls = charClass(g);
    let f = cls === 'lower' ? 1 : num(model.ctx[cls], 1);
    if (a) {
      if (a.wordStart && (cls === 'lower' || cls === 'upper' || cls === 'digit')) f *= model.ctx.wordStart;
      if (a.word >= 0 && wordSpeed) f *= wordSpeed[a.word];
    }
    if (prev) {
      const pc = charClass(prev);
      if (pc === 'punct' || pc === 'foreign') f *= model.ctx.afterPunct;
      f *= digraphFactor(model, prev, g);
    }
    const cf = model.charFamiliarity[g];
    if (cf) f *= cf;
    return f;
  }

  /** Relative chance of a slip at position k (0 where typos are not simulated). */
  function errorWeight(chars, info, k, prev) {
    const a = info[k];
    const cls = a.cls;
    if (!(cls === 'lower' || cls === 'upper' || cls === 'digit' || cls === 'space')) return 0;
    let w = 1;
    if (cls === 'space') w *= 0.45;
    if (cls === 'upper') w *= 1.15;
    if (a.wordLen >= 8) w *= 1.2;
    if (a.wordStart) w *= 0.6;
    if (prev && sameFinger(prev, chars[k])) w *= 1.3;
    return w;
  }

  const REFERENCE_TEXT =
    'When I sit down to write, I usually start with a rough idea and let the sentences find their own shape. ' +
    'Some days the words come quickly; other days I pause, reread what I have, and change a phrase or two before moving on. ' +
    'Most of what I type is ordinary prose: emails, notes, short reports, and the occasional longer piece. ' +
    'I try to keep my paragraphs short and my points clear, because people read faster when the structure is simple. ' +
    'If something needs a number, like 3 options or a 15 minute call, I include it. Then I read it once more and send it.';

  /**
   * Mean deterministic factor on a reference passage. Dividing by it calibrates
   * the base interval so ordinary prose comes out at the target WPM, while text
   * full of numbers or symbols is naturally slower.
   */
  function referenceMean(model) {
    const chars = graphemes(REFERENCE_TEXT);
    const info = annotate(chars);
    const wordSpeed = info.words.map((w) => familiarityFactor(model, w.text));
    let sum = 0;
    for (let k = 0; k < chars.length; k++) sum += charFactor(model, wordSpeed, k > 0 ? chars[k - 1] : null, chars[k], info[k]);
    return sum / chars.length;
  }

  /** Mean slip weight per typed character on the reference passage, so `errors.rate` means slips per character. */
  let refErrorMeanCache = null;
  function referenceErrorMean() {
    if (refErrorMeanCache) return refErrorMeanCache;
    const chars = graphemes(REFERENCE_TEXT);
    const info = annotate(chars);
    let sum = 0;
    for (let k = 0; k < chars.length; k++) sum += errorWeight(chars, info, k, k > 0 ? chars[k - 1] : null);
    refErrorMeanCache = sum / chars.length;
    return refErrorMeanCache;
  }

  /* ------------------------------------------------------------------ *
   * Planner
   * ------------------------------------------------------------------ */

  /**
   * Yields actions until the field holds exactly `chars`:
   *   { kind: 'type', text, delay, committed, tag?, episode? }
   *   { kind: 'delete', count, delay, committed, tag }
   * `delay` is the wait before the action; `committed` is how many characters
   * of the text are correctly in place after it (the progress).
   */
  function* planGenerator(chars, info, model, settingsRef, seed) {
    const rng = createRng(seed);
    const n = chars.length;
    const E = model.errors;
    const P = model.pauses;
    const refMean = referenceMean(model);
    const words = info.words;
    const wordSpeed = words.map((w) => familiarityFactor(model, w.text));
    const wordHes = words.map((w) => hesitationFactor(w.text));
    const S = () => settingsRef.current;

    const field = []; // what the planner believes is in the field
    let committed = 0;
    let prevG = null;
    let typed = 0;
    let drift = 0;
    let suppress = 0;
    let pauseDoneUpTo = 0;
    let resumeDelay = 0;

    function lognormal(spec, lo, hi) {
      const median = Math.max(1, num(spec.median, 300));
      const v = median * Math.exp(num(spec.sigma, 0.5) * rng.normal());
      return clamp(v, median * (lo || 0.15), median * (hi || 8));
    }
    let burstLeft = Math.max(12, lognormal(model.burst));

    const errNorm = referenceErrorMean();

    function targetWpm() {
      const s = S();
      return s.speedMode === 'custom' ? clamp(s.customWpm * s.burstRatio, 5, 400) : model.wpm;
    }

    /**
     * With a custom speed, pauses and the pauses around corrections stretch or
     * shrink with the chosen pace (partly: people who type faster still pause),
     * so the overall pace can reach the chosen WPM even on short texts.
     */
    function tempo() {
      const s = S();
      if (s.speedMode !== 'custom') return 1;
      const natural = model.overallWpm || model.wpm * 0.72;
      return clamp(Math.pow(natural / Math.max(5, s.customWpm), 0.75), 0.2, 3);
    }

    function iki(g, a) {
      const s = S();
      const variation = s.variation;
      let f = charFactor(model, wordSpeed, prevG, g, a);
      if (typed < model.warmup.chars) f *= 1 + (model.warmup.factor - 1) * (1 - typed / model.warmup.chars);
      drift = model.drift.rho * drift + model.drift.sigma * variation * rng.normal();
      const sig = model.sigma * variation;
      f *= Math.exp(drift + sig * rng.normal() - (sig * sig) / 2);
      return clamp((12000 / targetWpm() / refMean) * f, model.minIki, 5000);
    }

    function takeResume() {
      const r = resumeDelay;
      resumeDelay = 0;
      return r;
    }

    function emitType(g, delay, tag, episode) {
      if (field.length === committed && committed < n && chars[committed] === g) committed++;
      field.push(g);
      prevG = g;
      typed++;
      burstLeft--;
      const act = { kind: 'type', text: g, delay, committed, tag: tag || null };
      if (episode) act.episode = true;
      return act;
    }

    function emitDelete(count, delay) {
      field.length = Math.max(0, field.length - count);
      if (committed > field.length) committed = field.length;
      prevG = null;
      return { kind: 'delete', count, delay, committed, tag: 'correction' };
    }

    /** Pause before the first time source position k is typed. */
    function boundaryPause(k) {
      if (k <= 0 || k <= pauseDoneUpTo || k >= n) return null;
      pauseDoneUpTo = k;
      const a = info[k];
      const s = S();
      const intensity = s.pauseIntensity;
      const durScale = 0.5 + 0.5 * intensity;
      let ms = 0;
      let tag = null;
      if (a.lineStart) {
        const sc = s.paragraphPause * (a.paragraphStart ? 1 : 0.5);
        if (sc > 0 && rng.chance(P.paragraph.p)) {
          ms = lognormal(P.paragraph) * sc;
          tag = a.paragraphStart ? 'paragraph' : 'line';
        }
      } else if (a.sentenceStart) {
        if (s.sentencePause > 0 && rng.chance(P.sentence.p)) {
          ms = lognormal(P.sentence) * s.sentencePause;
          tag = 'sentence';
        }
      } else if (a.clauseStart) {
        if (intensity > 0 && rng.chance(clamp(P.clause.p * intensity, 0, 0.95))) {
          ms = lognormal(P.clause) * durScale;
          tag = 'clause';
        }
      } else if (a.wordStart) {
        const p = P.word.p * (a.word >= 0 ? wordHes[a.word] : 1) * intensity;
        if (intensity > 0 && rng.chance(clamp(p, 0, 0.9))) {
          ms = lognormal(P.word) * durScale;
          tag = 'word';
        }
      } else if (a.posInWord > 1 && a.wordLen >= 7 && intensity > 0 && rng.chance(P.midword.p * intensity)) {
        ms = lognormal(P.midword) * durScale;
        tag = 'midword';
      }
      // Bursts: after a run of fluent typing, a longer "thinking" pause at a word boundary.
      if (intensity > 0 && burstLeft <= 0 && (a.wordStart || a.clauseStart) && !a.lineStart && !a.sentenceStart) {
        const t = lognormal(P.think) * durScale;
        if (t > ms) {
          ms = t;
          tag = 'think';
        }
        burstLeft = Math.max(12, lognormal(model.burst));
      }
      if (ms >= 1200) burstLeft = Math.max(12, lognormal(model.burst));
      return ms > 0 ? { ms: ms * tempo(), tag } : null;
    }

    function errorProbability(k) {
      const s = S();
      if (!s.corrections || s.correctionRate <= 0) return 0;
      const w = errorWeight(chars, info, k, prevG);
      if (!w) return 0;
      let p = (E.rate * s.correctionRate * w) / errNorm;
      if (s.speedMode === 'custom') {
        // Typing faster than your natural pace brings a few more slips (and slower, a few less).
        // Kept gentle: the correction slider is the main control.
        const natural = model.overallWpm || model.wpm * 0.72;
        p *= clamp(Math.sqrt(clamp(s.customWpm / natural, 0.25, 4)), 0.7, 1.6);
      }
      return clamp(p, 0, 0.25);
    }

    function sampleDetect() {
      return rng.weightedIndex(E.detect);
    }

    function ctrlBackspaceLength() {
      let j = field.length;
      let c = 0;
      while (j > 0 && (field[j - 1] === ' ' || field[j - 1] === '\t')) {
        j--;
        c++;
      }
      while (j > 0 && !/\s/.test(field[j - 1])) {
        j--;
        c++;
      }
      return Math.max(1, c);
    }

    function charsBackToLineStart() {
      let j = field.length;
      let c = 0;
      while (j > 0 && field[j - 1] !== '\n') {
        j--;
        c++;
      }
      return Math.max(1, c);
    }

    function* deletions(count, late) {
      const useWord = count >= 5 && E.wordDelete > 0 && rng.chance(E.wordDelete);
      const hold = !useWord && E.holdRepeat && count >= 4;
      let remaining = count;
      let step = 0;
      while (remaining > 0 && field.length > 0) {
        let delay;
        if (step === 0) delay = lognormal(E.react) * (late ? 1.6 : 1) * tempo();
        else if (hold) delay = step === 1 ? rng.range(380, 520) : rng.range(28, 40);
        else if (useWord) delay = lognormal({ median: 240, sigma: 0.35 }) * Math.sqrt(tempo());
        else delay = clamp(lognormal(E.backspace) * Math.sqrt(tempo()), 30, 900);
        let cnt = 1;
        if (useWord) cnt = Math.max(1, Math.min(ctrlBackspaceLength(), charsBackToLineStart()));
        yield emitDelete(cnt, delay);
        remaining -= cnt;
        step++;
      }
    }

    /** Builds a typo episode at source position k, or returns null when none fits here. */
    function makeTypo(k) {
      const g = chars[k];
      const a = info[k];
      const next = k + 1 < n ? chars[k + 1] : null;
      const na = next !== null ? info[k + 1] : null;
      const lower = g.toLowerCase();
      const cls = a.cls;
      const T = E.types;
      const inWordNext = !!(na && a.word >= 0 && na.word === a.word);
      const opts = {};
      if (cls === 'space') {
        if (next && next !== ' ' && isSimple(next)) opts.omission = num(T.space, 0.1) + num(T.omission, 0.14) * 0.2;
      } else {
        if (NEIGHBORS.has(lower)) opts.adjacent = T.adjacent;
        if (inWordNext && next !== g && cls === 'lower' && charClass(next) === 'lower') opts.transpose = T.transpose;
        if (inWordNext && next !== g && (cls === 'lower' || cls === 'digit')) opts.double = T.double;
        if (inWordNext && next !== g && isSimple(next)) opts.omission = T.omission;
        if (cls === 'lower' && a.posInWord === 1 && k > 0 && charClass(chars[k - 1]) === 'upper') opts.case = T.case * 3;
        else if (cls === 'upper' && a.wordStart && !(na && charClass(next) === 'upper')) opts.case = T.case;
      }
      for (const key of Object.keys(opts)) if (!(opts[key] > 0)) delete opts[key];
      if (!Object.keys(opts).length) return null;

      const type = rng.weighted(opts);
      let wrong;
      let resumeFrom;
      let typedFirst = null;
      if (type === 'adjacent') {
        const nb = rng.pick(NEIGHBORS.get(lower));
        wrong = [cls === 'upper' ? nb.toUpperCase() : nb];
        resumeFrom = k + 1;
      } else if (type === 'transpose') {
        wrong = [next, g];
        resumeFrom = k + 2;
      } else if (type === 'double') {
        typedFirst = g;
        wrong = [g];
        resumeFrom = k + 1;
      } else if (type === 'omission') {
        wrong = [];
        resumeFrom = k + 1;
      } else {
        wrong = [swapCase(g)];
        resumeFrom = k + 1;
      }

      // How many more characters are typed before the slip is noticed.
      let d = sampleDetect();
      const late = rng.chance(E.late.p);
      if (late) d = rng.int(E.late.minChars, Math.max(E.late.minChars, E.late.maxChars));
      if (type === 'omission') d = Math.max(1, d);
      let avail = 0;
      for (let j = resumeFrom; j < n && avail < d; j++) {
        if (!isSimple(chars[j])) break;
        avail++;
      }
      d = Math.min(d, avail);
      if (type === 'omission' && d < 1) return null;
      if (wrong.length + d === 0) return null;

      return (function* episode() {
        let first = true;
        if (typedFirst !== null) {
          const pause = boundaryPause(k);
          yield emitType(typedFirst, iki(typedFirst, a) + (pause ? pause.ms : 0) + takeResume(), pause ? pause.tag : null);
          first = false;
        }
        let markEpisode = true;
        for (const w of wrong) {
          const pause = first ? boundaryPause(k) : null;
          const extra = first ? takeResume() : 0;
          yield emitType(w, iki(w, a) + (pause ? pause.ms : 0) + extra, 'typo', markEpisode);
          markEpisode = false;
          first = false;
        }
        for (let j = resumeFrom; j < resumeFrom + d; j++) {
          const cg = chars[j];
          let pauseMs = 0;
          let tag = 'continue';
          if (first) {
            const p0 = boundaryPause(k);
            if (p0) pauseMs += p0.ms;
            pauseMs += takeResume();
          }
          const p1 = boundaryPause(j);
          if (p1) {
            pauseMs += p1.ms;
            tag = p1.tag;
          }
          if (markEpisode) tag = 'typo';
          yield emitType(cg, iki(cg, info[j]) + pauseMs, tag, markEpisode);
          markEpisode = false;
          first = false;
        }
        yield* deletions(field.length - committed, late || d >= 5);
        resumeDelay = lognormal(E.resume) * tempo();
        suppress = 3;
      })();
    }

    while (committed < n) {
      const k = committed;
      if (suppress === 0) {
        const p = errorProbability(k);
        if (p > 0 && rng.next() < p) {
          const ep = makeTypo(k);
          if (ep) {
            yield* ep;
            continue;
          }
        }
      }
      const g = chars[k];
      const pause = boundaryPause(k);
      const resume = takeResume();
      const delay = iki(g, info[k]) + (pause ? pause.ms : 0) + resume;
      if (suppress > 0) suppress--;
      yield emitType(g, delay, pause ? pause.tag : resume ? 'resume' : null);
    }
  }

  /** Word-by-word mode: merges keystrokes into word chunks (a word plus the spaces/punctuation after it). */
  function* groupWords(iter) {
    let buf = null;
    for (const act of iter) {
      if (act.kind === 'type' && act.text !== '\n' && act.text !== '\t') {
        const isSpace = act.text === ' ';
        if (buf && !isSpace && /\s$/.test(buf.text)) {
          yield buf;
          buf = null;
        }
        if (!buf) {
          buf = { kind: 'type', text: act.text, delay: act.delay, committed: act.committed, tag: act.tag };
          if (act.episode) buf.episode = true;
        } else {
          buf.text += act.text;
          buf.delay += act.delay;
          buf.committed = act.committed;
          if (act.tag === 'typo') buf.tag = 'typo';
          if (act.episode) buf.episode = true;
        }
      } else {
        if (buf) {
          yield buf;
          buf = null;
        }
        yield act;
      }
    }
    if (buf) yield buf;
  }

  /**
   * Creates a plan for already-prepared text.
   * options: { seed, settingsRef } — pass a settingsRef ({ current }) to change
   * settings live while the plan is being consumed.
   */
  function createPlan(text, model, settings, options) {
    const opts = options || {};
    const m = normalizeModel(model);
    const chars = graphemes(text);
    const info = annotate(chars);
    const settingsRef = opts.settingsRef || { current: normalizeSettings(settings) };
    const seed = opts.seed != null ? opts.seed >>> 0 : (Date.now() ^ hashString(text)) >>> 0;
    const base = planGenerator(chars, info, m, settingsRef, seed);
    const iterator = settingsRef.current.typingMode === 'word' ? groupWords(base) : base;
    return { chars, info, total: chars.length, iterator, settingsRef, model: m };
  }

  /** Applies a list of actions to a string buffer (used by tests and the Training Studio preview). */
  function applyActions(actions, initial) {
    const buf = graphemes(initial || '');
    for (const act of actions) {
      if (act.kind === 'type') {
        if (act.text.length === 1) buf.push(act.text);
        else for (const g of graphemes(act.text)) buf.push(g);
      } else if (act.kind === 'delete') {
        buf.length = Math.max(0, buf.length - (act.count || 1));
      }
    }
    return buf.join('');
  }

  /**
   * Seeds shared by the speed solver and the estimate, so an estimate shows the
   * pace a run is calibrated to. Short texts use more plans (they are cheap and
   * one random draw would swing the result).
   */
  const PLAN_SEEDS = [99, 7, 1234, 4242, 515, 8080, 2718, 3141];
  function seedsFor(length) {
    return PLAN_SEEDS.slice(0, clamp(Math.floor(6000 / Math.max(1, length)), 1, PLAN_SEEDS.length));
  }

  function planTotals(text, model, settings, seed) {
    const plan = createPlan(text, model, settings, { seed });
    let ms = 0;
    for (const act of plan.iterator) ms += act.delay;
    return { ms, chars: plan.total };
  }

  /**
   * With a custom speed, the slider means the overall pace (pauses and
   * corrections included). Returns the burst-speed multiplier that achieves it
   * on this text.
   */
  function solveBurstRatio(text, model, settings) {
    const s = normalizeSettings(settings);
    if (s.speedMode !== 'custom') return 1;
    const all = graphemes(prepareText(text));
    if (all.length < 20) return 1;
    const sample = all.length > 4000 ? all.slice(0, 4000).join('') : all.join('');
    const seeds = seedsFor(Math.min(all.length, 4000));
    let r = 1;
    for (let it = 0; it < 6; it++) {
      let ms = 0;
      let chars = 0;
      for (const seed of seeds) {
        const t = planTotals(sample, model, Object.assign({}, s, { burstRatio: r }), seed);
        ms += t.ms;
        chars += t.chars;
      }
      if (!(ms > 0)) break;
      const wpm = chars / 5 / (ms / 60000);
      const next = clamp(r * (s.customWpm / wpm), 0.5, 5);
      const done = Math.abs(next - r) < 0.005;
      r = next;
      if (done) break;
    }
    return r;
  }

  /**
   * Estimates a run by planning it with a fixed seed. Long texts are
   * estimated from their first 20,000 characters.
   */
  function estimate(text, model, settings, options) {
    const opts = options || {};
    const prepared = prepareText(text, { multiline: opts.multiline !== false });
    const all = graphemes(prepared);
    const words = countWords(prepared);
    if (!all.length) return { ms: 0, chars: 0, words: 0, corrections: 0, pauses: 0, wpm: 0, textType: 'empty' };
    const sample = all.length > 20000 ? all.slice(0, 20000).join('') : prepared;
    const s = normalizeSettings(settings);
    if (s.speedMode === 'custom' && opts.solve !== false) s.burstRatio = solveBurstRatio(sample, model, s);
    const seeds = seedsFor(Math.min(all.length, 20000));
    let ms = 0;
    let pauseMs = 0;
    let corrections = 0;
    let keystrokes = 0;
    let planned = 0;
    for (const seed of seeds) {
      const plan = createPlan(sample, model, s, { seed });
      for (const act of plan.iterator) {
        ms += act.delay;
        if (act.episode) corrections++;
        if (act.tag && act.tag !== 'typo' && act.tag !== 'continue' && act.tag !== 'correction') pauseMs += Math.max(0, act.delay - 200);
        keystrokes += act.kind === 'delete' ? act.count : graphemes(act.text).length;
      }
      planned += plan.total;
    }
    const scale = all.length / Math.max(1, planned);
    const totalMs = ms * scale;
    return {
      ms: totalMs,
      chars: all.length,
      words,
      corrections: Math.round(corrections * scale),
      pauses: pauseMs * scale,
      keystrokes: Math.round(keystrokes * scale),
      wpm: totalMs > 0 ? all.length / 5 / (totalMs / 60000) : 0,
      textType: classifyText(prepared),
      burstRatio: s.burstRatio,
    };
  }

  /* ------------------------------------------------------------------ *
   * DOM: finding editable fields
   * ------------------------------------------------------------------ */

  const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number']);

  function deepActiveElement(doc) {
    let a = (doc || (typeof document !== 'undefined' ? document : null))?.activeElement || null;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  /** Returns the element to type into for `el` (the field itself or the editing host), or null. */
  function resolveEditable(el) {
    if (!el || el.nodeType !== 1) return null;
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return el.disabled || el.readOnly ? null : el;
    if (tag === 'INPUT') {
      const type = String(el.type || 'text').toLowerCase();
      return TEXT_INPUT_TYPES.has(type) && !el.disabled && !el.readOnly ? el : null;
    }
    if (el.isContentEditable) {
      let host = el;
      for (;;) {
        const p = host.parentElement;
        if (p && p.isContentEditable) host = p;
        else break;
      }
      return host;
    }
    const doc = el.ownerDocument;
    if (doc && doc.designMode === 'on' && doc.body && (el === doc.body || el === doc.documentElement)) return doc.body;
    return null;
  }

  /* ------------------------------------------------------------------ *
   * DOM: input adapter
   * ------------------------------------------------------------------ */

  /**
   * Wraps a field and performs keystrokes on it.
   * options: { keyEvents: boolean, newlineMode: 'paragraph' | 'linebreak' }
   */
  function createInputAdapter(target, options) {
    const el = target;
    const doc = el.ownerDocument;
    const win = doc.defaultView || root;
    const tag = el.tagName;
    const kind = tag === 'TEXTAREA' ? 'textarea' : tag === 'INPUT' ? 'input' : 'rich';
    const textControl = kind !== 'rich';
    const draft = kind === 'rich' && !!(el.closest && el.closest('.DraftEditor-root'));
    const opts = Object.assign({ keyEvents: true, newlineMode: 'paragraph' }, options || {});
    let saved = null;

    let valueSetter = null;
    if (textControl) {
      const proto = kind === 'textarea' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      valueSetter = desc && desc.set;
    }

    function setValue(v) {
      if (valueSetter) valueSetter.call(el, v);
      else el.value = v;
    }

    function selection() {
      const rootNode = el.getRootNode ? el.getRootNode() : doc;
      if (rootNode && rootNode !== doc && typeof rootNode.getSelection === 'function') return rootNode.getSelection();
      return win.getSelection ? win.getSelection() : null;
    }

    function isFocused() {
      const active = deepActiveElement(doc);
      if (!active) return false;
      return active === el || (kind === 'rich' && el.contains(active));
    }

    function eventTarget() {
      const active = deepActiveElement(doc);
      return active && (active === el || el.contains(active)) ? active : el;
    }

    function saveCaret() {
      try {
        if (textControl) {
          saved = el.selectionStart != null ? { start: el.selectionStart, end: el.selectionEnd } : null;
          return;
        }
        const sel = selection();
        if (sel && sel.rangeCount) {
          const r = sel.getRangeAt(0);
          if (el.contains(r.startContainer)) saved = r.cloneRange();
        }
      } catch (e) {
        /* selection APIs can throw on exotic inputs */
      }
    }

    function caretToEnd() {
      try {
        if (textControl) {
          if (el.setSelectionRange && el.selectionStart != null) el.setSelectionRange(el.value.length, el.value.length);
          return;
        }
        const sel = selection();
        if (!sel) return;
        const range = doc.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      } catch (e) {
        /* ignore */
      }
    }

    function restoreCaret() {
      try {
        if (textControl) {
          if (saved && el.setSelectionRange && el.selectionStart != null) {
            const len = el.value.length;
            el.setSelectionRange(Math.min(saved.start, len), Math.min(saved.end, len));
          }
          return;
        }
        const sel = selection();
        if (!sel) return;
        if (saved && saved.startContainer.isConnected && el.contains(saved.startContainer)) {
          sel.removeAllRanges();
          sel.addRange(saved);
        } else caretToEnd();
      } catch (e) {
        caretToEnd();
      }
    }

    function ensureFocus() {
      if (isFocused()) return true;
      try {
        el.focus({ preventScroll: true });
      } catch (e) {
        try {
          el.focus();
        } catch (_) {
          /* ignore */
        }
      }
      restoreCaret();
      return isFocused();
    }

    function fireKey(type, info, extra) {
      const ev = new win.KeyboardEvent(type, {
        key: info.key,
        code: info.code || '',
        keyCode: info.keyCode || 0,
        which: info.keyCode || 0,
        shiftKey: !!(extra && extra.shift != null ? extra.shift : info.shift),
        bubbles: true,
        cancelable: true,
        composed: true,
        view: win,
      });
      eventTarget().dispatchEvent(ev);
      return ev.defaultPrevented;
    }

    function fireBeforeInput(inputType, data) {
      const ev = new win.InputEvent('beforeinput', {
        inputType,
        data: data == null ? null : data,
        bubbles: true,
        cancelable: true,
        composed: true,
      });
      eventTarget().dispatchEvent(ev);
      return ev.defaultPrevented;
    }

    function fireInput(inputType, data) {
      el.dispatchEvent(
        new win.InputEvent('input', { inputType, data: data == null ? null : data, bubbles: true, composed: true })
      );
    }

    function fireTextInput(data) {
      try {
        const ev = doc.createEvent('TextEvent');
        ev.initTextEvent('textInput', true, true, win, data);
        eventTarget().dispatchEvent(ev);
        return ev.defaultPrevented;
      } catch (e) {
        return false;
      }
    }

    function exec(command, value) {
      try {
        return doc.execCommand(command, false, value);
      } catch (e) {
        return false;
      }
    }

    function manualTextControlInsert(text) {
      try {
        const start = el.selectionStart;
        if (start == null) setValue(el.value + text);
        else el.setRangeText(text, start, el.selectionEnd, 'end');
      } catch (e) {
        try {
          setValue(el.value + text);
        } catch (_) {
          return false;
        }
      }
      fireInput(text === '\n' ? 'insertLineBreak' : 'insertText', text === '\n' ? null : text);
      return true;
    }

    function manualRichInsertNode(node, inputType, data) {
      const sel = selection();
      if (!sel) return false;
      if (!sel.rangeCount || !el.contains(sel.getRangeAt(0).startContainer)) restoreCaret();
      if (!sel.rangeCount) return false;
      try {
        const range = sel.getRangeAt(0);
        range.deleteContents();
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      } catch (e) {
        return false;
      }
      fireInput(inputType, data);
      return true;
    }

    function insertText(text) {
      if (textControl) {
        const before = el.value;
        if (exec('insertText', text) && el.value !== before) return true;
        if (el.maxLength > 0 && before.length >= el.maxLength) return false;
        return manualTextControlInsert(text);
      }
      if (exec('insertText', text)) return true;
      return manualRichInsertNode(doc.createTextNode(text), 'insertText', text);
    }

    function deleteOne() {
      if (textControl) {
        const before = el.value;
        if (exec('delete') && el.value !== before) return true;
        try {
          const start = el.selectionStart;
          const end = el.selectionEnd;
          if (start == null) {
            const g = graphemes(before);
            g.pop();
            setValue(g.join(''));
          } else if (start !== end) el.setRangeText('', start, end, 'end');
          else if (start > 0) {
            const tail = graphemes(before.slice(Math.max(0, start - 16), start));
            const last = tail.pop() || '';
            el.setRangeText('', start - last.length, start, 'end');
          } else return false;
        } catch (e) {
          return false;
        }
        fireInput('deleteContentBackward', null);
        return true;
      }
      if (exec('delete')) return true;
      const sel = selection();
      if (!sel || !sel.rangeCount) return false;
      try {
        if (sel.isCollapsed) sel.modify('extend', 'backward', 'character');
        sel.getRangeAt(0).deleteContents();
      } catch (e) {
        return false;
      }
      fireInput('deleteContentBackward', null);
      return true;
    }

    function typeGrapheme(g) {
      const key = opts.keyEvents ? KEYS.get(g) : null;
      let handled = false;
      if (key) handled = fireKey('keydown', key);
      if (!handled && draft) handled = fireTextInput(g);
      if (!handled) handled = fireBeforeInput('insertText', g);
      if (!handled) insertText(g);
      if (key) fireKey('keyup', key);
    }

    function typeChunk(text, gs) {
      let handled = false;
      if (draft) handled = fireTextInput(text);
      if (!handled) handled = fireBeforeInput('insertText', text);
      if (!handled) insertText(text);
      const last = opts.keyEvents ? KEYS.get(gs[gs.length - 1]) : null;
      if (last) fireKey('keyup', last);
    }

    function newline() {
      if (kind === 'input') return typeGrapheme(' ');
      const soft = opts.newlineMode === 'linebreak';
      if (draft) {
        const handled = fireKey('keydown', SPECIAL_KEYS.Enter, { shift: soft });
        fireKey('keyup', SPECIAL_KEYS.Enter, { shift: soft });
        if (handled) return;
      }
      const inputType = kind === 'textarea' || soft ? 'insertLineBreak' : 'insertParagraph';
      if (fireBeforeInput(inputType, null)) return;
      if (kind === 'textarea') {
        const before = el.value;
        if (!(exec('insertLineBreak') && el.value !== before)) manualTextControlInsert('\n');
        return;
      }
      if (!exec(inputType)) manualRichInsertNode(doc.createElement('br'), inputType, null);
    }

    function tab() {
      if (!fireBeforeInput('insertText', '\t')) insertText('\t');
    }

    const adapter = {
      kind,
      element: el,
      multiline: kind !== 'input',
      isDraft: draft,
      isConnected: () => el.isConnected && !!doc.defaultView,
      isFocused,
      focus: ensureFocus,
      saveCaret,
      restoreCaret,
      caretToEnd,
      setOptions(next) {
        Object.assign(opts, next || {});
      },
      /** Types one grapheme, a newline, a tab, or (word mode) a whole chunk. */
      typeText(text) {
        ensureFocus();
        if (text === '\n') newline();
        else if (text === '\t') tab();
        else {
          const gs = text.length === 1 ? [text] : graphemes(text);
          if (gs.length === 1) typeGrapheme(gs[0]);
          else typeChunk(text, gs);
        }
        saveCaret();
      },
      deleteBackward(count) {
        ensureFocus();
        const c = Math.max(1, count || 1);
        for (let i = 0; i < c; i++) {
          let handled = false;
          const keys = opts.keyEvents || draft;
          if (keys) handled = fireKey('keydown', SPECIAL_KEYS.Backspace);
          if (!handled) handled = fireBeforeInput('deleteContentBackward', null);
          if (!handled) deleteOne();
          if (keys) fireKey('keyup', SPECIAL_KEYS.Backspace);
        }
        saveCaret();
      },
      /** Current plain text of the field (for checks and tests). */
      readText() {
        return textControl ? el.value : el.innerText;
      },
    };
    saveCaret();
    return adapter;
  }

  /* ------------------------------------------------------------------ *
   * Typing session (plays a plan in real time)
   * ------------------------------------------------------------------ */

  const noop = () => {};

  /**
   * new TypingSession({ adapter, text, model, settings, seed, onUpdate, onFinish, onAction })
   * States: ready → typing ⇄ paused → done | stopped | error
   */
  class TypingSession {
    constructor(opts) {
      this.adapter = opts.adapter;
      const multiline = this.adapter ? this.adapter.multiline !== false : true;
      this.text = prepareText(opts.text, { multiline });
      this.settingsRef = { current: normalizeSettings(opts.settings) };
      this.model = normalizeModel(opts.model);
      this.settingsRef.current.burstRatio = solveBurstRatio(this.text, this.model, this.settingsRef.current);
      this.plan = createPlan(this.text, this.model, null, { settingsRef: this.settingsRef, seed: opts.seed });
      this.total = this.plan.total;
      this.state = 'ready';
      this.committed = 0;
      this.keystrokes = 0;
      this.corrections = 0;
      this.activeMs = 0;
      this.resumedAt = 0;
      this.pauseReason = null;
      this.error = null;
      this.current = null;
      this.remaining = 0;
      this.timer = null;
      this.lastDue = 0;
      this.samples = [];
      this.lastEmit = 0;
      this.onUpdate = opts.onUpdate || noop;
      this.onFinish = opts.onFinish || noop;
      this.onAction = opts.onAction || noop;
      this.now = opts.now || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
      this.setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
      this.clearTimer = opts.clearTimer || ((t) => clearTimeout(t));
      if (this.adapter && this.adapter.setOptions) {
        this.adapter.setOptions({
          keyEvents: this.settingsRef.current.keyEvents,
          newlineMode: this.settingsRef.current.newlineMode,
        });
      }
      try {
        this.estimateMs = estimate(this.text, this.model, this.settingsRef.current, { multiline: true, solve: false }).ms;
      } catch (e) {
        this.estimateMs = 0;
      }
    }

    activeNow() {
      return this.activeMs + (this.state === 'typing' ? this.now() - this.resumedAt : 0);
    }

    snapshot() {
      const active = this.activeNow();
      const progress = this.total ? this.committed / this.total : 1;
      const avgWpm = active > 500 ? this.committed / 5 / (active / 60000) : 0;
      let wpm = avgWpm;
      const s = this.samples;
      if (s.length >= 2) {
        const a = s[0];
        const b = s[s.length - 1];
        const span = b[0] - a[0];
        if (span >= 1500) wpm = Math.max(0, (b[1] - a[1]) / 5 / (span / 60000));
      }
      const remainingChars = this.total - this.committed;
      const estRemaining = this.estimateMs * (remainingChars / Math.max(1, this.total));
      const paceRemaining = this.committed > 0 ? (active / this.committed) * remainingChars : estRemaining;
      const w = clamp(this.committed / 200, 0, 1);
      return {
        state: this.state,
        total: this.total,
        committed: this.committed,
        progress,
        wpm: Math.round(wpm),
        avgWpm: Math.round(avgWpm),
        elapsedMs: Math.round(active),
        etaMs: this.state === 'done' ? 0 : Math.round(w * paceRemaining + (1 - w) * estRemaining),
        estimateMs: Math.round(this.estimateMs),
        keystrokes: this.keystrokes,
        corrections: this.corrections,
        pauseReason: this.pauseReason,
        error: this.error,
        mode: this.settingsRef.current.typingMode,
      };
    }

    emit(force) {
      const t = this.now();
      if (!force && t - this.lastEmit < 100) return;
      this.lastEmit = t;
      try {
        this.onUpdate(this.snapshot());
      } catch (e) {
        /* listener errors must not break typing */
      }
    }

    start() {
      if (this.state !== 'ready') return;
      this.state = 'typing';
      this.resumedAt = this.now();
      this.lastDue = this.resumedAt;
      if (this.adapter) this.adapter.focus();
      this.samples = [[0, 0]];
      this.emit(true);
      if (!this.total) return this.finish();
      this.scheduleNext();
    }

    scheduleNext() {
      if (this.state !== 'typing') return;
      if (!this.current) {
        const r = this.plan.iterator.next();
        if (r.done) return this.finish();
        this.current = r.value;
        this.remaining = r.value.delay;
      }
      const t = this.now();
      // Keep to the planned timeline (timers fire late), but never fire a burst to catch up.
      if (this.lastDue < t - 120) this.lastDue = t - 120;
      const due = this.lastDue + this.remaining;
      this.dueAt = due;
      this.timer = this.setTimer(() => this.tick(), Math.max(0, due - t));
    }

    tick() {
      this.timer = null;
      if (this.state !== 'typing') return;
      const act = this.current;
      this.current = null;
      this.lastDue = this.dueAt;
      if (this.adapter && !this.adapter.isConnected()) {
        this.current = act;
        this.remaining = 400;
        this.pause('target-lost');
        return;
      }
      try {
        if (this.adapter) {
          if (act.kind === 'type') this.adapter.typeText(act.text);
          else this.adapter.deleteBackward(act.count);
        }
      } catch (e) {
        this.fail(e);
        return;
      }
      this.committed = act.committed;
      this.keystrokes += act.kind === 'delete' ? act.count : act.text.length === 1 ? 1 : graphemes(act.text).length;
      if (act.episode) this.corrections++;
      const active = this.activeNow();
      this.samples.push([active, this.committed]);
      while (this.samples.length > 2 && active - this.samples[0][0] > 10000) this.samples.shift();
      try {
        this.onAction(act);
      } catch (e) {
        /* ignore */
      }
      this.emit(false);
      this.scheduleNext();
    }

    pause(reason) {
      if (this.state !== 'typing') return false;
      if (this.timer) {
        this.clearTimer(this.timer);
        this.timer = null;
        if (this.current) this.remaining = Math.max(0, this.dueAt - this.now());
      }
      this.activeMs += this.now() - this.resumedAt;
      this.state = 'paused';
      this.pauseReason = reason || 'user';
      if (this.adapter) this.adapter.saveCaret();
      this.emit(true);
      return true;
    }

    resume() {
      if (this.state !== 'paused') return false;
      this.state = 'typing';
      this.pauseReason = null;
      this.resumedAt = this.now();
      this.lastDue = this.resumedAt;
      if (this.adapter) this.adapter.focus();
      // Take a short moment to "find your place" before continuing.
      this.remaining = Math.max(this.remaining, 350);
      this.samples = [[this.activeNow(), this.committed]];
      this.emit(true);
      this.scheduleNext();
      return true;
    }

    stop(reason) {
      if (this.state === 'done' || this.state === 'stopped' || this.state === 'error') return false;
      if (this.timer) this.clearTimer(this.timer);
      this.timer = null;
      if (this.state === 'typing') this.activeMs += this.now() - this.resumedAt;
      this.state = 'stopped';
      this.pauseReason = reason || null;
      this.emit(true);
      this.onFinish(this.snapshot());
      return true;
    }

    finish() {
      if (this.state === 'typing') this.activeMs += this.now() - this.resumedAt;
      this.state = 'done';
      this.committed = this.total;
      this.emit(true);
      this.onFinish(this.snapshot());
    }

    fail(err) {
      if (this.timer) this.clearTimer(this.timer);
      this.timer = null;
      if (this.state === 'typing') this.activeMs += this.now() - this.resumedAt;
      this.state = 'error';
      this.error = (err && err.message) || String(err);
      this.emit(true);
      this.onFinish(this.snapshot());
    }

    /** Applies new settings to the rest of the run (speed, pauses, corrections…). */
    updateSettings(settings) {
      const prev = this.settingsRef.current;
      const next = normalizeSettings(Object.assign({}, prev, settings || {}));
      next.typingMode = prev.typingMode; // fixed for the run
      const speedChanged =
        next.speedMode !== prev.speedMode ||
        next.customWpm !== prev.customWpm ||
        next.pauseIntensity !== prev.pauseIntensity ||
        next.sentencePause !== prev.sentencePause ||
        next.paragraphPause !== prev.paragraphPause ||
        next.corrections !== prev.corrections ||
        next.correctionRate !== prev.correctionRate;
      if (speedChanged) {
        const rest = graphemes(this.text).slice(this.committed).join('');
        next.burstRatio = solveBurstRatio(rest.length >= 20 ? rest : this.text, this.model, next);
      }
      this.settingsRef.current = next;
      if (this.adapter && this.adapter.setOptions) {
        this.adapter.setOptions({ keyEvents: next.keyEvents, newlineMode: next.newlineMode });
      }
    }
  }

  return {
    VERSION,
    DEFAULT_MODEL,
    DEFAULT_SETTINGS,
    normalizeModel,
    normalizeSettings,
    prepareText,
    graphemes,
    charClass,
    countWords,
    classifyText,
    annotate,
    createRng,
    hashString,
    createPlan,
    applyActions,
    estimate,
    solveBurstRatio,
    heuristicDigraph,
    familiarityFactor,
    referenceMean,
    REFERENCE_TEXT,
    TypingSession,
    createInputAdapter,
    dom: { deepActiveElement, resolveEditable, TEXT_INPUT_TYPES },
    keyboard: { KEYS, NEIGHBORS, SPECIAL_KEYS },
    COMMON_WORDS,
  };
});
