/*
 * Personal Autotyper · learning-engine.js
 *
 * Learns how you write and how you type, and turns that into the model the
 * typing engine plays back.
 *
 *   analyzeText(text)            Writing style from samples: sentence and
 *                                paragraph length, punctuation and
 *                                capitalisation habits, vocabulary, tone.
 *   KeystrokeRecorder            Records a typing session in a field of the
 *                                Training Studio (only there — the extension
 *                                never records keystrokes on websites).
 *   analyzeRecordings(list)      Keystroke dynamics: speed, rhythm variation,
 *                                pauses by position, corrections, backspacing,
 *                                revisions, typo types, letter-pair timing.
 *   buildModel(style, timing)    Blends what was learned with the baseline
 *                                typist; small samples move it only a little.
 *   profileQuality(style, timing)How much there is to learn from, with tips.
 *
 * Everything runs locally; nothing is sent anywhere.
 */
(function (root, factory) {
  'use strict';
  const engine = root.PATEngine || (typeof require === 'function' ? require('./typing-engine.js') : null);
  const api = factory(root, engine);
  root.PATLearning = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root, Engine) {
  'use strict';

  if (!Engine) throw new Error('typing-engine.js must be loaded before learning-engine.js');

  const { graphemes, charClass } = Engine;

  /* ------------------------------------------------------------------ *
   * Statistics helpers
   * ------------------------------------------------------------------ */

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function sum(arr) {
    let s = 0;
    for (const v of arr) s += v;
    return s;
  }

  function mean(arr) {
    return arr.length ? sum(arr) / arr.length : NaN;
  }

  function quantile(arr, q) {
    if (!arr.length) return NaN;
    const s = arr.slice().sort((a, b) => a - b);
    const pos = (s.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return s[lo] + (s[hi] - s[lo]) * (pos - lo);
  }

  function median(arr) {
    return quantile(arr, 0.5);
  }

  function sd(arr) {
    if (arr.length < 2) return NaN;
    const m = mean(arr);
    let s = 0;
    for (const v of arr) s += (v - m) * (v - m);
    return Math.sqrt(s / (arr.length - 1));
  }

  /** Log-normal fit: median and sigma of positive values (robust: MAD-based sigma). */
  function fitLogNormal(values) {
    const logs = values.filter((v) => v > 0).map(Math.log);
    if (!logs.length) return null;
    const m = median(logs);
    const mad = median(logs.map((v) => Math.abs(v - m)));
    let sigma = mad * 1.4826;
    if (!(sigma > 0)) sigma = sd(logs) || 0.3;
    return { median: Math.exp(m), sigma: clamp(sigma, 0.05, 1.5), n: logs.length };
  }

  function histogram(values, edges) {
    const counts = new Array(edges.length + 1).fill(0);
    for (const v of values) {
      let i = 0;
      while (i < edges.length && v >= edges[i]) i++;
      counts[i]++;
    }
    return counts;
  }

  function round(v, digits) {
    if (!Number.isFinite(v)) return null;
    const f = Math.pow(10, digits == null ? 2 : digits);
    return Math.round(v * f) / f;
  }

  /** Shrinks a learned value toward a default; n observations against a prior worth k. */
  function blend(learned, def, n, k) {
    if (learned == null || !Number.isFinite(learned) || !(n > 0)) return def;
    const w = n / (n + k);
    return def + (learned - def) * w;
  }

  function blendLog(learned, def, n, k) {
    if (!(learned > 0) || !(def > 0)) return def;
    return Math.exp(blend(Math.log(learned), Math.log(def), n, k));
  }

  /* ------------------------------------------------------------------ *
   * Writing style analysis
   * ------------------------------------------------------------------ */

  const WORD_RE = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;
  const ABBREVIATIONS = new Set(
    (
      'mr mrs ms dr prof sr jr st vs etc e.g i.e eg ie inc ltd co no fig approx dept est min max misc ' +
      'jan feb mar apr jun jul aug sep sept oct nov dec mon tue wed thu fri sat sun al cf ca vol p pp ft'
    ).split(' ')
  );
  const STOPWORDS = new Set(
    (
      'a about above after again against all am an and any are as at be because been before being below between both but by ' +
      'can could did do does doing down during each few for from further had has have having he her here hers herself him ' +
      'himself his how i if in into is it its itself just let me more most my myself no nor not now of off on once only or ' +
      'other our ours ourselves out over own same she should so some such than that the their theirs them themselves then ' +
      'there these they this those through to too under until up very was we were what when where which while who whom why ' +
      'will with would you your yours yourself yourselves also get got really like one two much many well even still im ' +
      "i'm it's don't that's can't i've i'll you're we're there's"
    ).split(/\s+/)
  );
  const FIRST_PERSON = new Set(['i', 'me', 'my', 'mine', 'myself', 'we', 'us', 'our', 'ours', 'ourselves']);
  const CONTRACTION_RE = /\b\p{L}+(?:n['’]t|['’](?:s|re|ve|ll|d|m))\b/giu;
  const STARTER_CONJ = new Set(['and', 'but', 'so', 'or', 'because', 'yet']);
  /** Typical English rates per 1,000 characters, for punctuation familiarity. */
  const BASELINE_PER_1000 = {
    ',': 9, '.': 9, ';': 0.4, ':': 0.7, '!': 0.6, '?': 0.9, '"': 2, "'": 2.5, '(': 0.6, ')': 0.6, '-': 2,
    '/': 0.3, '&': 0.1, '@': 0.05, '#': 0.05, '%': 0.1, '$': 0.1, '*': 0.1,
  };

  function splitParagraphs(text) {
    const t = text.replace(/\r\n?/g, '\n').trim();
    if (!t) return [];
    const parts = /\n[ \t]*\n/.test(t) ? t.split(/\n[ \t]*\n+/) : t.split('\n');
    return parts.map((p) => p.trim()).filter((p) => /[\p{L}\p{N}]/u.test(p));
  }

  function splitSentences(paragraph) {
    const sentences = [];
    const re = /[.!?…]+["'”’)\]]*(?=\s|$)/g;
    let start = 0;
    let m;
    while ((m = re.exec(paragraph))) {
      const end = m.index + m[0].length;
      if (m[0][0] === '.' && m[0].length === 1) {
        const before = paragraph.slice(start, m.index);
        const token = (before.match(/([\p{L}.]+)$/u) || ['', ''])[1].toLowerCase();
        if (ABBREVIATIONS.has(token) || ABBREVIATIONS.has(token.replace(/\.$/, '')) || /^\p{L}$/u.test(token)) continue;
      }
      const s = paragraph.slice(start, end).trim();
      if (/[\p{L}\p{N}]/u.test(s)) sentences.push(s);
      start = end;
    }
    const rest = paragraph.slice(start).trim();
    if (/[\p{L}\p{N}]/u.test(rest)) sentences.push(rest);
    return sentences;
  }

  function countSyllables(word) {
    const w = word.toLowerCase().replace(/[^a-z]/g, '');
    if (!w) return 1;
    if (w.length <= 3) return 1;
    const groups = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '').match(/[aeiouy]{1,2}/g);
    return Math.max(1, groups ? groups.length : 1);
  }

  function countMatches(text, re) {
    const m = text.match(re);
    return m ? m.length : 0;
  }

  function dominant(map) {
    let best = null;
    let bestN = 0;
    let total = 0;
    for (const [k, n] of Object.entries(map)) {
      total += n;
      if (n > bestN) {
        best = k;
        bestN = n;
      }
    }
    if (!total) return null;
    return bestN / total >= 0.75 ? best : 'mixed';
  }

  /**
   * Writing-style analysis of a text (or several samples joined by blank lines).
   * Returns plain JSON so it can be stored with the profile.
   */
  function analyzeText(input) {
    const text = String(input || '').replace(/\r\n?/g, '\n');
    const paragraphs = splitParagraphs(text);
    const sentenceList = [];
    const paragraphWords = [];
    const paragraphSentences = [];
    for (const p of paragraphs) {
      const ss = splitSentences(p);
      paragraphSentences.push(ss.length);
      let pw = 0;
      for (const s of ss) {
        const wc = (s.match(WORD_RE) || []).length;
        sentenceList.push({ text: s, words: wc });
        pw += wc;
      }
      paragraphWords.push(pw);
    }
    const words = text.match(WORD_RE) || [];
    const wordCount = words.length;
    const per100 = (n) => (wordCount ? (n / wordCount) * 100 : 0);
    const charCount = graphemes(text).length;
    const per1000 = (n) => (charCount ? (n / charCount) * 1000 : 0);

    // Sentences
    const sentLens = sentenceList.map((s) => s.words).filter((n) => n > 0);
    const sentenceEdges = [6, 11, 16, 21, 26, 31, 41];
    const questions = sentenceList.filter((s) => /\?["'”’)\]]*$/.test(s.text)).length;
    const exclamations = sentenceList.filter((s) => /!["'”’)\]]*$/.test(s.text)).length;

    // Punctuation
    const counts = {
      comma: countMatches(text, /,/g),
      period: countMatches(text, /\.(?!\.)/g) - countMatches(text, /\.\.\./g) * 0,
      semicolon: countMatches(text, /;/g),
      colon: countMatches(text, /:(?!\/\/)/g),
      exclamation: countMatches(text, /!/g),
      question: countMatches(text, /\?/g),
      emDash: countMatches(text, /—/g),
      enDash: countMatches(text, /–/g),
      doubleHyphen: countMatches(text, /--/g),
      spacedHyphen: countMatches(text, / - /g),
      ellipsisChar: countMatches(text, /…/g),
      threeDots: countMatches(text, /\.\.\./g),
      parentheses: countMatches(text, /\(/g),
      straightDouble: countMatches(text, /"/g),
      curlyDouble: countMatches(text, /[“”]/g),
      straightApostrophe: countMatches(text, /'/g),
      curlyApostrophe: countMatches(text, /[‘’]/g),
    };
    const oxfordWith = countMatches(text, /\b[\p{L}-]+, [\p{L}-]+(?: [\p{L}-]+)?, (?:and|or) \p{L}/gu);
    const oxfordWithout = countMatches(text, /\b[\p{L}-]+, [\p{L}-]+(?: [\p{L}-]+)? (?:and|or) \p{L}/gu);
    const twoSpaces = countMatches(text, /[.!?]["'”’)]? {2}\S/g);
    const oneSpace = countMatches(text, /[.!?]["'”’)]? \S/g);

    // Capitalisation
    let sentCapStarts = 0;
    let sentWithLetter = 0;
    const starters = {};
    let conjStarts = 0;
    for (const s of sentenceList) {
      const m = s.text.match(/\p{L}/u);
      if (!m) continue;
      sentWithLetter++;
      if (m[0] === m[0].toUpperCase() && m[0] !== m[0].toLowerCase()) sentCapStarts++;
      const first = (s.text.match(WORD_RE) || [''])[0].toLowerCase();
      if (first) {
        starters[first] = (starters[first] || 0) + 1;
        if (STARTER_CONJ.has(first)) conjStarts++;
      }
    }
    const lowerI = countMatches(text, /(^|[^\p{L}'’])i(?=$|[^\p{L}'’]|['’](?:m|ll|ve|d)\b)/gu);
    const upperI = countMatches(text, /(^|[^\p{L}'’])I(?=$|[^\p{L}'’]|['’](?:m|ll|ve|d)\b)/gu);
    let allCaps = 0;
    let midCaps = 0;
    for (const s of sentenceList) {
      const ws = s.text.match(WORD_RE) || [];
      ws.forEach((w, idx) => {
        if (w.length >= 2 && /\p{Lu}/u.test(w) && w === w.toUpperCase() && /\p{L}/u.test(w)) allCaps++;
        else if (idx > 0 && /^\p{Lu}/u.test(w) && w !== 'I' && !/^I['’]/.test(w)) midCaps++;
      });
    }

    // Vocabulary
    const freq = {};
    let syllables = 0;
    let letters = 0;
    let firstPerson = 0;
    for (const w of words) {
      const lw = w.toLowerCase();
      freq[lw] = (freq[lw] || 0) + 1;
      if (FIRST_PERSON.has(lw)) firstPerson++;
      syllables += countSyllables(w);
      letters += graphemes(w).length;
    }
    const uniqueWords = Object.keys(freq).length;
    let ttr = wordCount ? uniqueWords / wordCount : 0;
    if (wordCount >= 100) {
      // Moving-average type/token ratio over 50-word windows (independent of length).
      const lw = words.map((w) => w.toLowerCase());
      const win = 50;
      let total = 0;
      let windows = 0;
      for (let i = 0; i + win <= lw.length; i += 10) {
        total += new Set(lw.slice(i, i + win)).size / win;
        windows++;
      }
      ttr = windows ? total / windows : ttr;
    }
    const topWords = Object.entries(freq)
      .filter(([w]) => !STOPWORDS.has(w) && w.length > 2 && !/^\d+$/.test(w))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 24)
      .map(([w, c]) => [w, c]);
    const vocabulary = {};
    Object.entries(freq)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3000)
      .forEach(([w, c]) => {
        vocabulary[w] = c;
      });

    // Characters (for punctuation familiarity in the typing model)
    const charRates = {};
    for (const ch of Object.keys(BASELINE_PER_1000)) {
      const re = new RegExp(ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
      charRates[ch] = round(per1000(countMatches(text, re)), 2);
    }
    charRates.digits = round(per1000(countMatches(text, /\d/g)), 2);
    const emoji = countMatches(text, /\p{Extended_Pictographic}/gu);
    const contractions = countMatches(text, CONTRACTION_RE);

    const avgSentenceWords = mean(sentLens);
    const avgWordLength = wordCount ? letters / wordCount : 0;
    const flesch = wordCount && sentLens.length ? 206.835 - 1.015 * (wordCount / sentLens.length) - 84.6 * (syllables / wordCount) : null;
    const grade = wordCount && sentLens.length ? 0.39 * (wordCount / sentLens.length) + 11.8 * (syllables / wordCount) - 15.59 : null;

    // Tone: a rough casual ↔ formal score from contractions, first person, exclamations, word and sentence length.
    let formality = 50;
    formality -= clamp(per100(contractions) * 4, 0, 20);
    formality -= clamp(per100(firstPerson) * 1.2, 0, 12);
    formality -= clamp((exclamations / Math.max(1, sentLens.length)) * 60, 0, 12);
    formality -= clamp(per100(emoji) * 10, 0, 10);
    formality -= lowerI > upperI && lowerI > 0 ? 10 : 0;
    formality += clamp((avgWordLength - 4.2) * 12, -10, 15);
    formality += clamp(((avgSentenceWords || 15) - 15) * 0.8, -8, 12);
    formality = clamp(Math.round(formality), 0, 100);
    const toneLabel = formality < 30 ? 'Casual' : formality < 48 ? 'Conversational' : formality < 66 ? 'Balanced' : 'Formal';

    const quoteMap = { straight: counts.straightDouble + counts.straightApostrophe, curly: counts.curlyDouble + counts.curlyApostrophe };
    const dashMap = { em: counts.emDash, en: counts.enDash, 'double-hyphen': counts.doubleHyphen, 'spaced-hyphen': counts.spacedHyphen };
    const ellipsisMap = { character: counts.ellipsisChar, 'three-dots': counts.threeDots };

    return {
      version: 1,
      counts: {
        characters: charCount,
        words: wordCount,
        sentences: sentLens.length,
        paragraphs: paragraphs.length,
        uniqueWords,
      },
      words: {
        avgLength: round(avgWordLength, 2),
        typeTokenRatio: round(ttr, 3),
        avgSyllables: round(wordCount ? syllables / wordCount : 0, 2),
        top: topWords,
      },
      sentences: {
        avgWords: round(avgSentenceWords, 1),
        medianWords: round(median(sentLens), 1),
        sdWords: round(sd(sentLens), 1),
        shortest: sentLens.length ? Math.min(...sentLens) : null,
        longest: sentLens.length ? Math.max(...sentLens) : null,
        histogram: { edges: sentenceEdges, counts: histogram(sentLens, sentenceEdges) },
        questionRate: round(sentLens.length ? questions / sentLens.length : 0, 3),
        exclamationRate: round(sentLens.length ? exclamations / sentLens.length : 0, 3),
        commasPerSentence: round(sentLens.length ? counts.comma / sentLens.length : 0, 2),
        conjunctionStartRate: round(sentWithLetter ? conjStarts / sentWithLetter : 0, 3),
        topStarters: Object.entries(starters)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 6),
      },
      paragraphs: {
        avgSentences: round(mean(paragraphSentences), 1),
        avgWords: round(mean(paragraphWords), 1),
        medianWords: round(median(paragraphWords), 1),
        histogram: { edges: [20, 40, 60, 80, 120, 160], counts: histogram(paragraphWords, [20, 40, 60, 80, 120, 160]) },
      },
      punctuation: {
        per100Words: {
          comma: round(per100(counts.comma), 2),
          period: round(per100(counts.period), 2),
          semicolon: round(per100(counts.semicolon), 2),
          colon: round(per100(counts.colon), 2),
          exclamation: round(per100(counts.exclamation), 2),
          question: round(per100(counts.question), 2),
          dash: round(per100(counts.emDash + counts.enDash + counts.doubleHyphen + counts.spacedHyphen), 2),
          ellipsis: round(per100(counts.ellipsisChar + counts.threeDots), 2),
          parentheses: round(per100(counts.parentheses), 2),
          quote: round(per100((counts.straightDouble + counts.curlyDouble) / 2), 2),
        },
        quoteStyle: dominant(quoteMap),
        dashStyle: dominant(dashMap),
        ellipsisStyle: dominant(ellipsisMap),
        oxfordComma: oxfordWith + oxfordWithout >= 3 ? round(oxfordWith / (oxfordWith + oxfordWithout), 2) : null,
        spacesAfterSentence: twoSpaces > oneSpace && twoSpaces >= 2 ? 2 : 1,
      },
      capitalization: {
        sentenceStartRate: round(sentWithLetter ? sentCapStarts / sentWithLetter : 1, 3),
        lowercaseIRate: round(lowerI + upperI ? lowerI / (lowerI + upperI) : 0, 3),
        allCapsPer100Words: round(per100(allCaps), 2),
        midSentenceCapsPer100Words: round(per100(midCaps), 2),
      },
      style: {
        contractionsPer100Words: round(per100(contractions), 2),
        firstPersonPer100Words: round(per100(firstPerson), 2),
        emojiPer100Words: round(per100(emoji), 2),
        digitsPer1000Chars: charRates.digits,
        readingEase: round(flesch, 1),
        gradeLevel: round(grade, 1),
        formality,
        tone: toneLabel,
      },
      charRates,
      vocabulary,
    };
  }

  /** Style of several samples ({ text }) analysed as one body of writing. */
  function analyzeSamples(samples) {
    const texts = (samples || []).map((s) => (typeof s === 'string' ? s : s && s.text) || '').filter((t) => t.trim());
    if (!texts.length) return null;
    return analyzeText(texts.join('\n\n'));
  }

  /* ------------------------------------------------------------------ *
   * Keystroke recorder (Training Studio only)
   * ------------------------------------------------------------------ */

  const OP_INSERT = 'i';
  const OP_DELETE = 'd';
  const OP_PASTE = 'p';
  const OP_OTHER = 'r';

  function diffValues(before, after) {
    let start = 0;
    const max = Math.min(before.length, after.length);
    while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++;
    let endB = before.length;
    let endA = after.length;
    while (endB > start && endA > start && before.charCodeAt(endB - 1) === after.charCodeAt(endA - 1)) {
      endB--;
      endA--;
    }
    // Do not split a surrogate pair.
    if (start > 0 && /[\ud800-\udbff]/.test(before[start - 1] || '')) start--;
    return { pos: start, del: before.slice(start, endB), ins: after.slice(start, endA) };
  }

  function opForInputType(inputType, ins, del) {
    const t = inputType || '';
    if (/^insertFrom|^insertReplacementText|^insertTranspose/.test(t)) return OP_PASTE;
    if (/^history/.test(t)) return OP_OTHER;
    if (/^delete/.test(t)) return ins ? OP_OTHER : OP_DELETE;
    if (!ins && del) return OP_DELETE;
    if (ins) {
      if (ins === '\n' || graphemes(ins).length === 1 || t === 'insertCompositionText') return OP_INSERT;
      return OP_PASTE;
    }
    return OP_OTHER;
  }

  /**
   * Records a typing session in a <textarea>. Times are milliseconds from the
   * first keystroke. Events: [t, op, pos, inserted, deleted] where op is
   * 'i' typed, 'd' deleted, 'p' pasted/autocompleted, 'r' other (undo…).
   */
  class KeystrokeRecorder {
    constructor(element, options) {
      this.el = element;
      this.opts = options || {};
      this.events = [];
      this.t0 = null;
      this.lastT = 0;
      this.value = '';
      this.running = false;
      this.stats = { typed: 0, deleted: 0, pasted: 0 };
      this.onInput = this.onInput.bind(this);
      this.onComposition = this.onComposition.bind(this);
      this.composing = false;
    }

    start() {
      if (this.running) return;
      this.running = true;
      this.value = this.el.value;
      this.el.addEventListener('input', this.onInput);
      this.el.addEventListener('compositionstart', this.onComposition);
      this.el.addEventListener('compositionend', this.onComposition);
    }

    onComposition(e) {
      this.composing = e.type === 'compositionstart';
      if (!this.composing) this.onInput({ inputType: 'insertCompositionText', timeStamp: e.timeStamp });
    }

    onInput(e) {
      if (!this.running || this.composing) return;
      const now = typeof e.timeStamp === 'number' && e.timeStamp > 0 ? e.timeStamp : performance.now();
      const after = this.el.value;
      const before = this.value;
      if (after === before) return;
      const { pos, del, ins } = diffValues(before, after);
      this.value = after;
      if (this.t0 === null) this.t0 = now;
      const t = Math.round((now - this.t0) * 10) / 10;
      const op = opForInputType(e.inputType, ins, del);
      this.events.push([t, op, pos, ins, del]);
      this.lastT = t;
      if (op === OP_INSERT) this.stats.typed++;
      else if (op === OP_DELETE) this.stats.deleted += graphemes(del).length;
      else if (op === OP_PASTE) this.stats.pasted += ins.length;
      if (this.opts.onEvent) this.opts.onEvent(this.liveStats());
    }

    /** Running numbers for the recorder UI. */
    liveStats() {
      const elapsed = this.t0 === null ? 0 : Math.max(this.lastT, 1);
      const chars = graphemes(this.value).length;
      return {
        elapsedMs: this.t0 === null ? 0 : elapsed,
        chars,
        typed: this.stats.typed,
        backspaces: this.stats.deleted,
        pasted: this.stats.pasted,
        wpm: elapsed > 3000 ? Math.round(chars / 5 / (elapsed / 60000)) : 0,
      };
    }

    elapsedSinceStart(nowTs) {
      if (this.t0 === null) return 0;
      return Math.max(0, (nowTs == null ? performance.now() : nowTs) - this.t0);
    }

    stop() {
      if (!this.running) return null;
      this.running = false;
      this.el.removeEventListener('input', this.onInput);
      this.el.removeEventListener('compositionstart', this.onComposition);
      this.el.removeEventListener('compositionend', this.onComposition);
      return this.result();
    }

    result() {
      return {
        version: 1,
        durationMs: this.lastT,
        events: this.events.slice(),
        finalText: this.el.value,
      };
    }
  }

  /* ------------------------------------------------------------------ *
   * Keystroke dynamics
   * ------------------------------------------------------------------ */

  const SENTENCE_END = new Set(['.', '!', '?', '…']);
  const CLAUSE_END = new Set([',', ';', ':', '—', '–']);
  const CLOSERS = new Set(['"', "'", ')', ']', '}', '”', '’', '»']);

  function isWordChar(g) {
    const c = charClass(g);
    return c === 'lower' || c === 'upper' || c === 'digit';
  }

  /** Context of a character typed at `pos` given the text before it. */
  function contextAt(textBefore, ch) {
    const prev = textBefore.length ? textBefore[textBefore.length - 1] : null;
    const cls = charClass(ch);
    if (ch === '\n') return { cat: 'newline', cls };
    if (prev === null) return { cat: 'first', cls };
    if (prev === '\n') {
      const blank = /\n[ \t]*\n$/.test(textBefore);
      return { cat: blank ? 'paragraphStart' : 'lineStart', cls };
    }
    if (ch === ' ' || ch === '\t') {
      let j = textBefore.length - 1;
      while (j >= 0 && CLOSERS.has(textBefore[j])) j--;
      const p = j >= 0 ? textBefore[j] : null;
      if (p && SENTENCE_END.has(p)) return { cat: 'sentenceSpace', cls };
      if (p && CLAUSE_END.has(p)) return { cat: 'clauseSpace', cls };
      return { cat: 'space', cls };
    }
    if (prev === ' ' || prev === '\t') {
      let j = textBefore.length - 1;
      while (j >= 0 && (textBefore[j] === ' ' || textBefore[j] === '\t')) j--;
      while (j >= 0 && CLOSERS.has(textBefore[j])) j--;
      const p = j >= 0 ? textBefore[j] : null;
      if (p === null || p === '\n') return { cat: 'wordStart', cls };
      if (SENTENCE_END.has(p)) return { cat: 'sentenceStart', cls };
      if (CLAUSE_END.has(p) || (p === '-' && j > 0 && textBefore[j - 1] === ' ')) return { cat: 'clauseStart', cls };
      return { cat: 'wordStart', cls };
    }
    if (isWordChar(ch) && isWordChar(prev)) return { cat: 'inWord', cls };
    return { cat: 'other', cls };
  }

  /** First pass over one recording: raw intervals, correction episodes and revisions. */
  function collectRecording(rec) {
    const raw = { items: [], episodes: [], revisions: 0, inTextEdits: 0, keystrokes: 0, typedChars: 0, totalMs: 0, finalText: '' };
    const events = (rec && rec.events) || [];
    let value = '';
    let prevT = null;
    let prevKind = null; // 'ins' | 'del' | null
    let prevChar = null;
    let episode = null;
    let retypeTarget = null; // episode collecting retyped characters
    let editingInside = false;

    for (const ev of events) {
      const [t, op, pos, ins, del] = ev;
      const dt = prevT === null ? null : t - prevT;
      const before = value;
      const atEnd = pos + del.length >= before.length;
      value = before.slice(0, pos) + ins + before.slice(pos + del.length);
      raw.keystrokes++;

      if (!atEnd && (op === OP_INSERT || op === OP_DELETE)) {
        if (!editingInside) {
          raw.inTextEdits++;
          raw.revisions++;
        }
        editingInside = true;
      } else if (atEnd) editingInside = false;

      if (op === OP_PASTE || op === OP_OTHER) {
        prevKind = null;
        prevChar = null;
        episode = null;
        retypeTarget = null;
        prevT = t;
        continue;
      }

      if (op === OP_DELETE || (op === OP_INSERT && del)) {
        const delG = graphemes(del);
        if (prevKind !== 'del' || !episode) {
          episode = {
            react: dt,
            bs: [],
            count: 0,
            deleted: '',
            wordDelete: false,
            atEnd,
            charBefore: before.slice(0, pos).slice(-1),
            retyped: '',
            resume: null,
          };
          raw.episodes.push(episode);
        } else if (dt !== null) episode.bs.push(dt);
        episode.charBefore = before.slice(0, pos).slice(-1);
        episode.count += delG.length;
        episode.deleted = del + episode.deleted;
        if (delG.length > 1) episode.wordDelete = true;
        retypeTarget = null;
        if (op === OP_DELETE) {
          prevKind = 'del';
          prevChar = null;
          prevT = t;
          continue;
        }
        // A typed character replaced a selection: the deletion is done, fall through to the insertion.
        prevKind = 'del';
      }

      // Typed insertion (one grapheme or a newline)
      if (prevKind === 'del' && episode) {
        episode.resume = op === OP_INSERT && del ? null : dt;
        retypeTarget = episode;
        episode = null;
      } else if (prevKind === 'ins' && dt !== null && atEnd) {
        const ctx = contextAt(before.slice(0, pos), ins);
        raw.items.push({ dt, ch: ins, prev: prevChar, cat: ctx.cat, cls: ctx.cls });
      }
      if (retypeTarget) {
        retypeTarget.retyped += ins;
        if (graphemes(retypeTarget.retyped).length >= graphemes(retypeTarget.deleted).length + 2) retypeTarget = null;
      }
      raw.typedChars++;
      prevKind = 'ins';
      prevChar = ins;
      prevT = t;
    }
    raw.totalMs = events.length ? events[events.length - 1][0] : 0;
    raw.finalText = rec && typeof rec.finalText === 'string' ? rec.finalText : value;
    return raw;
  }

  function isNeighbor(a, b) {
    const list = Engine.keyboard.NEIGHBORS.get(String(a).toLowerCase());
    return !!(list && list.includes(String(b).toLowerCase()));
  }

  /** Classifies a correction by comparing what was deleted with what was typed instead. */
  function classifyEpisode(ep) {
    const D = graphemes(ep.deleted);
    const R = graphemes(ep.retyped);
    if (!D.length || !R.length) return 'other';
    if (D.length >= 5 && R.slice(0, D.length).join('') !== D.join('') && R.slice(0, 2).join('') !== D.slice(0, 2).join('')) {
      // Long deletion replaced by different text: a rewrite, not a slip.
      let same = 0;
      for (let i = 0; i < Math.min(D.length, R.length); i++) if (D[i] === R[i]) same++;
      if (same / D.length < 0.5) return 'revision';
    }
    const rest = (a, b, n) => a.slice(0, n).join('') === b.slice(0, n).join('');
    if (D[0] !== R[0] && D[0].toLowerCase() === R[0].toLowerCase()) return 'case';
    if (D[0] === ' ' || R[0] === ' ') return 'space';
    if (D.length >= 2 && R.length >= 2 && D[0] === R[1] && D[1] === R[0] && D[0] !== D[1]) return 'transpose';
    if (D[0] === ep.charBefore && rest(D.slice(1), R, D.length - 1)) return 'double';
    if (rest(D, R.slice(1), D.length) && R.length > D.length) return 'omission';
    if (D[0] !== R[0] && isNeighbor(D[0], R[0])) return 'adjacent';
    // A wrong key that is not next to the right one (buildModel counts these with substitutions).
    return 'other';
  }

  const BOUNDARY_CATS = new Set(['wordStart', 'sentenceStart', 'clauseStart', 'lineStart', 'paragraphStart']);

  /**
   * Keystroke dynamics of one or more recordings, pooled. Returns null when
   * there is too little to learn from.
   */
  function analyzeRecordings(recordings) {
    const list = (recordings || []).filter((r) => r && Array.isArray(r.events) && r.events.length);
    if (!list.length) return null;
    const pooled = { items: [], episodes: [], revisions: 0, inTextEdits: 0, keystrokes: 0, typedChars: 0, totalMs: 0, finalChars: 0, finalWords: 0, finalSentences: 0 };
    for (const rec of list) {
      const raw = collectRecording(rec);
      pooled.items.push(...raw.items);
      pooled.episodes.push(...raw.episodes);
      pooled.revisions += raw.revisions;
      pooled.inTextEdits += raw.inTextEdits;
      pooled.keystrokes += raw.keystrokes;
      pooled.typedChars += raw.typedChars;
      pooled.totalMs += raw.totalMs;
      pooled.finalChars += graphemes(raw.finalText).length;
      pooled.finalWords += Engine.countWords(raw.finalText);
      pooled.finalSentences += Math.max(1, (raw.finalText.match(/[.!?]+(\s|$)/g) || []).length);
    }
    const items = pooled.items.filter((it) => it.dt > 0 && it.dt < 60000);
    if (items.length < 20) return null;

    // Typing intervals and the pause threshold.
    const inWord = items.filter((it) => it.cat === 'inWord' && it.cls === 'lower').map((it) => it.dt);
    const baseSet = inWord.length >= 20 ? inWord : items.map((it) => it.dt);
    const m = median(baseSet);
    const T = Math.max(2.5 * m, 600);
    const fluent = items.filter((it) => it.dt < T);
    const meanIki = mean(fluent.map((it) => it.dt));
    const wpm = 12000 / meanIki;

    // Rhythm variation: spread around each letter pair's own median (pure noise, not finger mechanics).
    const pairBuckets = {};
    for (const it of fluent) {
      if (it.cat !== 'inWord' || !it.prev) continue;
      const key = (it.prev + it.ch).toLowerCase();
      (pairBuckets[key] = pairBuckets[key] || []).push(it.dt);
    }
    const residuals = [];
    const digraphs = {};
    const inWordFluent = fluent.filter((it) => it.cat === 'inWord').map((it) => it.dt);
    const inWordMedian = median(inWordFluent.length ? inWordFluent : fluent.map((it) => it.dt));
    const pairStats = [];
    for (const [key, arr] of Object.entries(pairBuckets)) {
      if (arr.length < 3) continue;
      const med = median(arr);
      for (const v of arr) residuals.push(Math.log(v / med));
      if (arr.length >= 4) {
        const ratio = med / inWordMedian;
        const shrunk = Math.exp((arr.length / (arr.length + 4)) * Math.log(ratio));
        pairStats.push({ key, n: arr.length, ms: med, ratio: shrunk });
      }
    }
    pairStats.sort((a, b) => b.n - a.n);
    for (const p of pairStats.slice(0, 220)) digraphs[p.key] = Math.round(clamp(p.ratio, 0.4, 2.5) * 1000) / 1000;
    let sigma;
    if (residuals.length >= 40) {
      const mad = median(residuals.map((r) => Math.abs(r - median(residuals))));
      sigma = clamp(mad * 1.4826, 0.08, 0.9);
    } else {
      const logs = inWordFluent.map(Math.log);
      sigma = clamp((sd(logs) || 0.4) * 0.85, 0.08, 0.9);
    }
    const ikiCv = sd(fluent.map((it) => it.dt)) / meanIki;

    // Context multipliers relative to lowercase letters inside words.
    const ctxRatio = (pred) => {
      const arr = fluent.filter(pred).map((it) => it.dt);
      return { ratio: arr.length ? median(arr) / inWordMedian : null, n: arr.length };
    };
    const ctx = {
      upper: ctxRatio((it) => it.cls === 'upper' && !BOUNDARY_CATS.has(it.cat)),
      upperAny: ctxRatio((it) => it.cls === 'upper'),
      digit: ctxRatio((it) => it.cls === 'digit'),
      punct: ctxRatio((it) => it.cls === 'punct'),
      symbol: ctxRatio((it) => it.cls === 'symbol'),
      space: ctxRatio((it) => it.cat === 'space' || it.cat === 'sentenceSpace' || it.cat === 'clauseSpace'),
      newline: ctxRatio((it) => it.cat === 'newline'),
      wordStart: ctxRatio((it) => it.cat === 'wordStart' && it.cls === 'lower'),
    };
    if (ctx.upper.n < 5 && ctx.upperAny.n >= 5) ctx.upper = { ratio: ctx.upperAny.ratio / (ctx.wordStart.ratio || 1.1), n: ctx.upperAny.n };

    // Pauses by position. Sentence and clause boundaries include the space before the next word.
    const pauseData = { word: [], clause: [], sentence: [], paragraph: [], line: [], midword: [], think: [] };
    const opportunities = { word: 0, clause: 0, sentence: 0, paragraph: 0, line: 0, midword: 0 };
    let pendingSpace = null;
    let pendingNewlines = [];
    for (const it of items) {
      if (it.cat === 'sentenceSpace' || it.cat === 'clauseSpace') {
        pendingSpace = it;
        continue;
      }
      if (it.cat === 'newline') {
        pendingNewlines.push(it.dt);
        continue;
      }
      let kind = null;
      let excess = 0;
      if (it.cat === 'paragraphStart' || it.cat === 'lineStart') {
        kind = it.cat === 'paragraphStart' ? 'paragraph' : 'line';
        const total = it.dt + sum(pendingNewlines);
        excess = total - m * (1 + pendingNewlines.length);
      } else if (it.cat === 'sentenceStart' || it.cat === 'clauseStart') {
        kind = it.cat === 'sentenceStart' ? 'sentence' : 'clause';
        const total = it.dt + (pendingSpace ? pendingSpace.dt : 0);
        excess = total - m * (pendingSpace ? 2 : 1);
      } else if (it.cat === 'wordStart') {
        kind = 'word';
        excess = it.dt - m;
      } else if (it.cat === 'inWord') {
        kind = 'midword';
        excess = it.dt - m;
      }
      pendingSpace = null;
      pendingNewlines = [];
      if (!kind) continue;
      opportunities[kind]++;
      if (excess >= T - m) {
        if ((kind === 'word' || kind === 'clause') && excess >= 1500) pauseData.think.push(excess);
        else pauseData[kind].push(excess);
      }
    }
    const pauses = {};
    for (const kind of ['word', 'clause', 'sentence', 'paragraph', 'line', 'midword']) {
      const fit = fitLogNormal(pauseData[kind]);
      pauses[kind] = {
        n: opportunities[kind],
        count: pauseData[kind].length,
        p: opportunities[kind] ? pauseData[kind].length / opportunities[kind] : null,
        median: fit ? fit.median : null,
        sigma: fit ? fit.sigma : null,
      };
    }
    const thinkFit = fitLogNormal(pauseData.think);
    pauses.think = { count: pauseData.think.length, median: thinkFit ? thinkFit.median : null, sigma: thinkFit ? thinkFit.sigma : null };
    const burstMedian = pooled.typedChars / (pauseData.think.length + 1);
    const allPauses = [].concat(pauseData.word, pauseData.clause, pauseData.sentence, pauseData.paragraph, pauseData.line, pauseData.midword, pauseData.think);

    // Corrections and backspacing.
    const eps = pooled.episodes.filter((e) => e.atEnd && e.count > 0);
    const reacts = eps.map((e) => e.react).filter((v) => v > 0 && v < 10000);
    const bsIntervals = [].concat(...eps.map((e) => e.bs)).filter((v) => v > 0 && v < 3000);
    const resumes = eps.map((e) => e.resume).filter((v) => v > 0 && v < 10000);
    const detect = [0, 0, 0, 0, 0, 0];
    let late = 0;
    const lateSizes = [];
    const types = { adjacent: 0, transpose: 0, double: 0, omission: 0, case: 0, space: 0, other: 0, revision: 0 };
    let backspaces = 0;
    for (const e of pooled.episodes) backspaces += e.count;
    for (const e of eps) {
      const type = classifyEpisode(e);
      types[type]++;
      if (type === 'revision') continue;
      const k = Math.max(0, e.count - (type === 'transpose' ? 2 : type === 'omission' || type === 'space' ? 0 : 1));
      if (k >= 6) {
        late++;
        lateSizes.push(k);
      } else detect[k]++;
    }
    const slipEpisodes = eps.length - types.revision;
    const bsFit = fitLogNormal(bsIntervals);
    const rewordings = types.revision;

    return {
      version: 1,
      recordings: list.length,
      typedChars: pooled.typedChars,
      keystrokes: pooled.keystrokes,
      totalMs: pooled.totalMs,
      threshold: Math.round(T),
      calibration: list
        .map((r) => ({ text: typeof r.finalText === 'string' ? r.finalText : '', ms: r.events[r.events.length - 1][0] }))
        .filter((c) => graphemes(c.text).length >= 80 && c.ms > 0)
        .map((c) => ({ text: c.text.slice(0, 6000), ms: c.ms })),
      wpm: round(wpm, 1),
      overallWpm: round(pooled.totalMs > 0 ? pooled.finalChars / 5 / (pooled.totalMs / 60000) : 0, 1),
      meanIki: round(meanIki, 1),
      medianIki: round(m, 1),
      sigma: round(sigma, 3),
      variationPct: round(ikiCv * 100, 1),
      inWordCount: inWordFluent.length,
      ctx: Object.fromEntries(Object.entries(ctx).map(([k, v]) => [k, { ratio: round(v.ratio, 3), n: v.n }])),
      digraphs,
      fastestPairs: pairStats
        .slice()
        .sort((a, b) => a.ms - b.ms)
        .slice(0, 8)
        .map((p) => [p.key, Math.round(p.ms)]),
      slowestPairs: pairStats
        .slice()
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 8)
        .map((p) => [p.key, Math.round(p.ms)]),
      ikiHistogram: { edges: [50, 100, 150, 200, 250, 300, 400, 500, 700, 1000], counts: histogram(fluent.map((it) => it.dt), [50, 100, 150, 200, 250, 300, 400, 500, 700, 1000]) },
      pauses,
      pausesPer100Words: round(pooled.finalWords ? (allPauses.length / pooled.finalWords) * 100 : 0, 1),
      avgPauseMs: round(mean(allPauses), 0),
      pauseHistogram: { edges: [1000, 1500, 2000, 3000, 5000, 8000], counts: histogram(allPauses.map((v) => v + m), [1000, 1500, 2000, 3000, 5000, 8000]) },
      burstMedian: round(burstMedian, 0),
      corrections: {
        episodes: eps.length,
        slips: slipEpisodes,
        per100Chars: round(pooled.typedChars ? (slipEpisodes / pooled.typedChars) * 100 : 0, 2),
        rate: pooled.typedChars ? slipEpisodes / pooled.typedChars : null,
        backspaces,
        backspaceShare: round(pooled.keystrokes ? backspaces / pooled.keystrokes : 0, 3),
        detect,
        late,
        lateMin: lateSizes.length ? Math.round(quantile(lateSizes, 0.2)) : null,
        lateMax: lateSizes.length ? Math.round(quantile(lateSizes, 0.9)) : null,
        react: fitLogNormal(reacts),
        backspace: bsFit,
        resume: fitLogNormal(resumes),
        holdRepeat: !!(bsFit && bsFit.n >= 10 && bsFit.median < 60),
        wordDeleteShare: round(eps.length ? eps.filter((e) => e.wordDelete).length / eps.length : 0, 3),
        types,
        runLengths: histogram(
          eps.map((e) => e.count),
          [2, 3, 4, 6, 10]
        ),
      },
      revisions: {
        count: pooled.revisions + rewordings,
        inTextEdits: pooled.inTextEdits,
        rewordings,
        per100Words: round(pooled.finalWords ? ((pooled.revisions + rewordings) / pooled.finalWords) * 100 : 0, 2),
        sentenceShare: round(clamp((pooled.revisions + rewordings) / Math.max(1, pooled.finalSentences), 0, 1), 3),
      },
      accuracy: round(pooled.keystrokes ? 1 - backspaces / pooled.keystrokes : 1, 3),
    };
  }

  /* ------------------------------------------------------------------ *
   * Model building
   * ------------------------------------------------------------------ */

  function clone(o) {
    return JSON.parse(JSON.stringify(o));
  }

  /**
   * Builds the typing-engine model from style (text samples) and timing
   * (recordings). Every learned value is shrunk toward the baseline in
   * proportion to how much evidence supports it.
   */
  function buildModel(style, timing) {
    const D = Engine.DEFAULT_MODEL;
    const model = clone(D);

    if (timing && timing.typedChars >= 30) {
      const n = timing.typedChars;
      model.wpm = round(clamp(blendLog(timing.wpm, D.wpm, n, 80), 5, 250), 1);
      model.sigma = round(clamp(blend(timing.sigma, D.sigma, timing.inWordCount, 60), 0.05, 1), 3);
      for (const key of ['upper', 'digit', 'punct', 'symbol', 'space', 'newline', 'wordStart']) {
        const c = timing.ctx[key];
        if (c && c.ratio > 0) model.ctx[key] = round(clamp(blendLog(c.ratio, D.ctx[key], c.n, 15), 0.4, 4), 3);
      }
      model.digraphs = Object.assign({}, timing.digraphs);
      // With learned letter pairs, rely less on the generic finger heuristic.
      model.digraphWeight = round(clamp(1 - Object.keys(model.digraphs).length / 300, 0.4, 1), 2);

      for (const kind of ['word', 'clause', 'sentence', 'paragraph', 'midword']) {
        const L = timing.pauses[kind];
        const d = D.pauses[kind];
        if (!L) continue;
        const target = model.pauses[kind];
        target.p = round(clamp(blend(L.p, d.p, L.n, kind === 'paragraph' ? 4 : 12), 0, 1), 4);
        if (L.median) target.median = Math.round(blendLog(L.median, d.median, L.count, 5));
        if (L.sigma) target.sigma = round(blend(L.sigma, d.sigma, L.count, 8), 3);
      }
      // Single line breaks behave like small paragraph breaks when there are no blank lines to learn from.
      const T = timing.pauses.think;
      if (T && T.median) {
        model.pauses.think.median = Math.round(blendLog(T.median, D.pauses.think.median, T.count, 4));
        model.pauses.think.sigma = round(blend(T.sigma, D.pauses.think.sigma, T.count, 6), 3);
      }
      model.burst.median = Math.round(clamp(blendLog(timing.burstMedian, D.burst.median, (T ? T.count : 0) + 1, 3), 15, 1500));

      const C = timing.corrections;
      const E = model.errors;
      if (C.rate != null) E.rate = round(clamp(blend(C.rate, D.errors.rate, n, 300), 0, 0.25), 4);
      const totalDetect = C.detect.reduce((a, b) => a + b, 0) + C.late;
      if (totalDetect > 0) {
        const learned = C.detect.map((v) => v / totalDetect);
        E.detect = D.errors.detect.map((d, i) => round(blend(learned[i], d, totalDetect, 8), 4));
        E.late.p = round(clamp(blend(C.late / totalDetect, D.errors.late.p, totalDetect, 8), 0, 0.6), 4);
        if (C.lateMin != null) E.late.minChars = Math.max(6, C.lateMin);
        if (C.lateMax != null) E.late.maxChars = Math.max(E.late.minChars, Math.min(40, C.lateMax));
      }
      for (const key of ['react', 'backspace', 'resume']) {
        const fit = C[key];
        if (!fit) continue;
        E[key].median = Math.round(blendLog(fit.median, D.errors[key].median, fit.n, 6));
        E[key].sigma = round(blend(fit.sigma, D.errors[key].sigma, fit.n, 8), 3);
      }
      E.holdRepeat = !!C.holdRepeat;
      E.wordDelete = round(blend(C.wordDeleteShare, D.errors.wordDelete, C.episodes, 6), 3);
      const typeTotal = ['adjacent', 'transpose', 'double', 'omission', 'case', 'space'].reduce((a, k) => a + C.types[k], 0) + C.types.other;
      if (typeTotal > 0) {
        for (const k of ['adjacent', 'transpose', 'double', 'omission', 'case', 'space']) {
          const learned = (C.types[k] + (k === 'adjacent' ? C.types.other : 0)) / typeTotal;
          E.types[k] = round(blend(learned, D.errors.types[k], typeTotal, 10), 4);
        }
      }
      // Rewording habits show up as more frequent late, long corrections.
      if (timing.revisions && timing.revisions.per100Words > 0) {
        const perChar = timing.revisions.count / Math.max(1, n);
        E.late.p = round(clamp(E.late.p + blend(perChar * 12, 0, n, 400), 0, 0.6), 4);
      }
    }

    if (style && style.counts && style.counts.words > 0) {
      const vocab = {};
      for (const [w, c] of Object.entries(style.vocabulary || {})) if (c >= 1) vocab[w] = c;
      model.vocabulary = vocab;
      const words = style.counts.words;
      const fam = {};
      for (const [ch, base] of Object.entries(BASELINE_PER_1000)) {
        const rate = style.charRates ? style.charRates[ch] : null;
        if (rate == null) continue;
        const ratio = (rate + 0.2) / (base + 0.2);
        const f = clamp(1 - 0.06 * Math.log2(ratio), 0.9, 1.15);
        const shrunk = blend(f, 1, words, 400);
        if (Math.abs(shrunk - 1) >= 0.01) fam[ch] = round(shrunk, 3);
      }
      model.charFamiliarity = fam;
    }

    if (timing && timing.typedChars >= 30) calibrateModel(model, timing);

    model.meta = {
      builtAt: Date.now(),
      typedChars: timing ? timing.typedChars : 0,
      sampleWords: style && style.counts ? style.counts.words : 0,
      burstWpm: timing ? timing.wpm : null,
      overallWpm: model.overallWpm || null,
    };
    return model;
  }

  /**
   * Replays the recorded texts with the model and nudges the burst speed until
   * the replay takes as long as you actually took (within ±35%), so the
   * profile reproduces your real overall pace, pauses included.
   */
  function calibrateModel(model, timing) {
    const cal = (timing.calibration || []).filter((c) => c.text && c.ms > 0);
    if (!cal.length) return model;
    let chars = 0;
    let actualMs = 0;
    for (const c of cal) {
      chars += graphemes(c.text).length;
      actualMs += c.ms;
    }
    const actualWpm = chars / 5 / (actualMs / 60000);
    const learned = model.wpm;
    for (let it = 0; it < 5; it++) {
      let predicted = 0;
      for (const c of cal) predicted += Engine.estimate(c.text, model, {}, { solve: false }).ms;
      if (!(predicted > 0)) break;
      const factor = clamp(predicted / actualMs, 0.8, 1.25);
      model.wpm = round(clamp(model.wpm * factor, learned * 0.65, learned * 1.35), 1);
      if (Math.abs(factor - 1) < 0.01) break;
    }
    model.overallWpm = round(actualWpm, 1);
    return model;
  }

  /** How much the profile has to learn from, on a 0–1 scale, with suggestions. */
  function profileQuality(style, timing) {
    const sampleWords = style && style.counts ? style.counts.words : 0;
    const typedChars = timing ? timing.typedChars : 0;
    const styleScore = clamp(sampleWords / 2500, 0, 1);
    const timingScore = clamp(typedChars / 1500, 0, 1);
    const overall = Math.round((0.35 * styleScore + 0.65 * timingScore) * 100) / 100;
    const tips = [];
    if (typedChars < 300) tips.push('Record a typing session (2–3 minutes) so your speed, pauses and corrections can be learned.');
    else if (typedChars < 1500) tips.push(`Record about ${Math.ceil((1500 - typedChars) / 250) * 250} more typed characters for a stronger rhythm model.`);
    if (sampleWords < 500) tips.push('Add a few writing samples (emails, notes, essays) for style and vocabulary.');
    else if (sampleWords < 2500) tips.push(`Add about ${Math.ceil((2500 - sampleWords) / 250) * 250} more words of your writing for better vocabulary coverage.`);
    const label = overall >= 0.8 ? 'Strong' : overall >= 0.5 ? 'Good' : overall >= 0.15 ? 'Basic' : 'Untrained';
    return { styleScore: round(styleScore, 2), timingScore: round(timingScore, 2), overall, label, tips, sampleWords, typedChars };
  }

  const paceCache = new Map();
  /** Overall pace (pauses and corrections included) of a model on everyday prose. */
  function naturalPace(m) {
    if (m.overallWpm) return m.overallWpm;
    const key = JSON.stringify([m.wpm, m.sigma, m.pauses, m.errors.rate, m.burst]);
    if (!paceCache.has(key)) {
      let wpm = 0;
      try {
        const text = Array(4).fill(Engine.REFERENCE_TEXT).join(' ');
        wpm = Engine.estimate(text, m, { speedMode: 'profile' }, { multiline: true }).wpm;
      } catch (e) {
        wpm = m.wpm * 0.72;
      }
      if (paceCache.size > 20) paceCache.clear();
      paceCache.set(key, wpm);
    }
    return paceCache.get(key);
  }

  /** Short human-readable figures for a model (used by the popup and the studio). */
  function describeModel(model) {
    const m = Engine.normalizeModel(model);
    return {
      overallWpm: Math.round(naturalPace(m)),
      burstWpm: Math.round(m.wpm),
      wpm: Math.round(m.wpm),
      variationPct: Math.round(m.sigma * 100),
      pausesPer100Words: round(
        (m.pauses.word.p * 100 + m.pauses.clause.p * 8 + m.pauses.sentence.p * 6) + (100 * 5.5) / Math.max(15, m.burst.median),
        1
      ),
      correctionsPer100Chars: round(m.errors.rate * 100, 1),
      sentencePauseMs: Math.round(m.pauses.sentence.median),
      paragraphPauseMs: Math.round(m.pauses.paragraph.median),
    };
  }

  return {
    analyzeText,
    analyzeSamples,
    KeystrokeRecorder,
    analyzeRecordings,
    collectRecording,
    classifyEpisode,
    buildModel,
    calibrateModel,
    profileQuality,
    describeModel,
    diffValues,
    util: { mean, median, quantile, sd, fitLogNormal, histogram, blend, blendLog },
  };
});
