'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Engine, Learning: L, planToRecording, PROSE } = require('./helpers');

test('analyzeText counts words, sentences and paragraphs', () => {
  const r = L.analyzeText('One two three. Four five six seven? Eight nine!\n\nTen eleven twelve.');
  assert.deepEqual(r.counts, { characters: 67, words: 12, sentences: 4, paragraphs: 2, uniqueWords: 12 });
  assert.equal(r.sentences.avgWords, 3);
  assert.equal(r.sentences.questionRate, 0.25);
  assert.equal(r.sentences.exclamationRate, 0.25);
  assert.equal(r.capitalization.sentenceStartRate, 1);
});

test('analyzeText recognizes quote, dash and ellipsis styles', () => {
  const curly = L.analyzeText('“Yes,” she said — quietly… Then “no,” he said — loudly… It’s fine — really.');
  assert.equal(curly.punctuation.quoteStyle, 'curly');
  assert.equal(curly.punctuation.dashStyle, 'em');
  assert.equal(curly.punctuation.ellipsisStyle, 'character');
  const plain = L.analyzeText('"Yes," she said -- quietly... Then "no," he said -- loudly... It\'s fine -- really.');
  assert.equal(plain.punctuation.quoteStyle, 'straight');
  assert.equal(plain.punctuation.dashStyle, 'double-hyphen');
  assert.equal(plain.punctuation.ellipsisStyle, 'three-dots');
  assert.ok(plain.style.contractionsPer100Words > 0);
});

test('analyzeText detects the Oxford comma, lowercase i and double spacing', () => {
  assert.equal(L.analyzeText('We bought apples, pears, and plums. We saw red, green, and blue. They like tea, coffee, and juice.').punctuation.oxfordComma, 1);
  assert.equal(L.analyzeText('We bought apples, pears and plums. We saw red, green and blue. They like tea, coffee and juice.').punctuation.oxfordComma, 0);
  const casual = L.analyzeText('i think i can do it. i will try. but i might fail. and that is ok.');
  assert.equal(casual.capitalization.lowercaseIRate, 1);
  assert.equal(casual.capitalization.sentenceStartRate, 0);
  assert.equal(casual.sentences.conjunctionStartRate, 0.5);
  assert.equal(L.analyzeText('One here.  Two there.  Three now.  Four later.').punctuation.spacesAfterSentence, 2);
  assert.equal(L.analyzeText('One here. Two there. Three now.').punctuation.spacesAfterSentence, 1);
});

test('analyzeSamples joins samples and ignores empty ones', () => {
  assert.equal(L.analyzeSamples([]), null);
  assert.equal(L.analyzeSamples(['   ', '']), null);
  const r = L.analyzeSamples([{ text: 'Hello world.' }, 'Another sample here.']);
  assert.equal(r.counts.words, 5);
  assert.equal(r.counts.paragraphs, 2);
});

test('diffValues finds the edited span', () => {
  assert.deepEqual(L.diffValues('Hell', 'Hello'), { pos: 4, del: '', ins: 'o' });
  assert.deepEqual(L.diffValues('Hello', 'Hell'), { pos: 4, del: 'o', ins: '' });
  assert.deepEqual(L.diffValues('The cat sat', 'The dog sat'), { pos: 4, del: 'cat', ins: 'dog' });
  const emoji = L.diffValues('a👍', 'a👎');
  assert.equal(emoji.pos, 1, 'never splits a surrogate pair');
  assert.equal(emoji.ins, '👎');
});

class FakeField extends EventTarget {
  constructor() {
    super();
    this.value = '';
  }
}

function fire(el, type, props) {
  const ev = new Event(type);
  for (const [k, v] of Object.entries(props || {})) Object.defineProperty(ev, k, { value: v });
  el.dispatchEvent(ev);
}

test('KeystrokeRecorder records typing, backspaces and paste from input events', () => {
  const el = new FakeField();
  let updates = 0;
  const rec = new L.KeystrokeRecorder(el, { onEvent: () => updates++ });
  rec.start();
  const type = (value, inputType, t) => {
    el.value = value;
    fire(el, 'input', { inputType, timeStamp: t });
  };
  type('H', 'insertText', 1000);
  type('He', 'insertText', 1100);
  type('Hex', 'insertText', 1250);
  type('He', 'deleteContentBackward', 1500);
  type('Hel', 'insertText', 1650);
  type('Hello', 'insertFromPaste', 1800);
  assert.deepEqual(rec.events, [
    [0, 'i', 0, 'H', ''],
    [100, 'i', 1, 'e', ''],
    [250, 'i', 2, 'x', ''],
    [500, 'd', 2, '', 'x'],
    [650, 'i', 2, 'l', ''],
    [800, 'p', 3, 'lo', ''],
  ]);
  const live = rec.liveStats();
  assert.equal(live.typed, 4);
  assert.equal(live.backspaces, 1);
  assert.equal(live.pasted, 2);
  assert.equal(live.chars, 5);
  assert.equal(updates, 6);
  const out = rec.stop();
  assert.equal(out.durationMs, 800);
  assert.equal(out.finalText, 'Hello');
  type('Hello!', 'insertText', 2000);
  assert.equal(rec.events.length, 6, 'nothing is recorded after stop');
});

test('KeystrokeRecorder waits for IME composition to finish', () => {
  const el = new FakeField();
  const rec = new L.KeystrokeRecorder(el);
  rec.start();
  fire(el, 'compositionstart', { timeStamp: 100 });
  el.value = 'か';
  fire(el, 'input', { inputType: 'insertCompositionText', timeStamp: 120 });
  el.value = '漢';
  fire(el, 'input', { inputType: 'insertCompositionText', timeStamp: 300 });
  assert.equal(rec.events.length, 0);
  fire(el, 'compositionend', { timeStamp: 400 });
  assert.equal(rec.events.length, 1);
  assert.equal(rec.events[0][3], '漢');
});

test('classifyEpisode names the kind of typo', () => {
  const ep = (deleted, retyped, charBefore) => L.classifyEpisode({ deleted, retyped, charBefore: charBefore || 'x' });
  assert.equal(ep('s', 'a'), 'adjacent');
  assert.equal(ep('p', 'a'), 'other');
  assert.equal(ep('ht', 'th'), 'transpose');
  assert.equal(ep('l', 'o', 'l'), 'double');
  assert.equal(ep('l', 'el', 'h'), 'omission');
  assert.equal(ep('T', 't'), 'case');
  assert.equal(ep(' ', 'a'), 'space');
  assert.equal(ep('quickly', 'slowly'), 'revision');
  assert.equal(ep('', 'a'), 'other');
});

const TRUTH = Engine.normalizeModel({
  wpm: 72,
  sigma: 0.3,
  errors: { rate: 0.04 },
  pauses: { sentence: { p: 0.9, median: 900, sigma: 0.4 }, word: { p: 0.05, median: 500, sigma: 0.5 } },
});
const RECORDINGS = [1, 2, 3, 4].map((seed) => planToRecording(PROSE, TRUTH, {}, seed));

test('analyzeRecordings learns speed, rhythm, pauses and corrections', () => {
  const t = L.analyzeRecordings(RECORDINGS);
  assert.ok(t, 'enough typing to learn from');
  assert.equal(t.recordings, 4);
  assert.ok(Math.abs(t.wpm - 72) / 72 < 0.2, `burst speed ${t.wpm} vs 72`);
  const recordedPace = RECORDINGS.reduce((a, r) => a + Engine.graphemes(r.finalText).length, 0) / 5 / (RECORDINGS.reduce((a, r) => a + r.durationMs, 0) / 60000);
  assert.ok(Math.abs(t.overallWpm - recordedPace) < 1, `overall pace ${t.overallWpm} vs ${recordedPace.toFixed(1)}`);
  assert.ok(t.corrections.slips > 0 && t.corrections.per100Chars > 1, 'typos were found');
  assert.ok(t.pauses.sentence.p > 0.6, 'most sentence ends had a pause');
  assert.ok(t.accuracy > 0.8 && t.accuracy < 1);
  assert.equal(t.ikiHistogram.counts.length, t.ikiHistogram.edges.length + 1);
  assert.equal(t.corrections.detect.length, 6);
});

test('analyzeRecordings needs a minimum of typing', () => {
  assert.equal(L.analyzeRecordings([]), null);
  assert.equal(L.analyzeRecordings([planToRecording('Hi there.', TRUTH, {}, 1)]), null);
});

test('buildModel starts from the baseline and moves toward what was learned', () => {
  const base = L.buildModel(null, null);
  assert.equal(base.wpm, Engine.DEFAULT_MODEL.wpm);
  const style = L.analyzeText(PROSE);
  const timing = L.analyzeRecordings(RECORDINGS);
  const model = L.buildModel(style, timing);
  assert.ok(Math.abs(model.wpm - 72) < Math.abs(base.wpm - 72), 'learned speed is closer to the truth');
  assert.ok(Object.keys(model.digraphs).length > 0, 'letter-pair timing is learned');
  // Calibrated: replaying the recorded texts at the learned model gives the recorded pace.
  const d = L.describeModel(model);
  assert.ok(Math.abs(d.overallWpm - timing.overallWpm) / timing.overallWpm < 0.12, `pace ${d.overallWpm} vs recorded ${timing.overallWpm}`);
});

test('profileQuality grades the training data and suggests next steps', () => {
  const none = L.profileQuality(null, null);
  assert.equal(none.label, 'Untrained');
  assert.equal(none.overall, 0);
  assert.equal(none.tips.length, 2);
  const strong = L.profileQuality({ counts: { words: 2500 } }, { typedChars: 1500 });
  assert.equal(strong.label, 'Strong');
  assert.equal(strong.overall, 1);
  assert.deepEqual(strong.tips, []);
  const partial = L.profileQuality({ counts: { words: 900 } }, { typedChars: 800 });
  assert.ok(['Basic', 'Good'].includes(partial.label));
  assert.equal(partial.tips.length, 2);
});

test('describeModel gives display figures', () => {
  const d = L.describeModel(null);
  for (const k of ['overallWpm', 'burstWpm', 'variationPct', 'pausesPer100Words', 'correctionsPer100Chars', 'sentencePauseMs', 'paragraphPauseMs']) {
    assert.ok(Number.isFinite(d[k]), `${k} is a number`);
  }
  assert.ok(d.overallWpm < d.burstWpm, 'pauses make the overall pace slower than bursts');
});
