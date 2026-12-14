'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Engine, fakeAdapter, fakeClock, PROSE } = require('./helpers');

const TEXTS = [
  PROSE,
  'Short one.',
  'Line one\nLine two\n\nNew paragraph after a blank line.',
  'Numbers 1, 22 and 333; symbols {a: [b]} && c || d -> e.',
  'Ünïcödé façade — “quotes” and ‘single’ … ellipsis.',
  'Emoji 👍🏽 and family 👨‍👩‍👧 and flag 🇳🇿 stay whole.',
  'function add(a, b) {\n  return a + b;\n}',
  'ALL CAPS SHOUTING, then calm again. OK?',
];

function planActions(text, model, settings, seed) {
  const plan = Engine.createPlan(text, model, settings, { seed });
  const acts = Array.from(plan.iterator);
  return { plan, acts };
}

test('prepareText normalizes line endings, odd spaces and zero-width characters', () => {
  assert.equal(Engine.prepareText('a\r\nb\rc'), 'a\nb\nc');
  assert.equal(Engine.prepareText('a b c　d'), 'a b c d');
  assert.equal(Engine.prepareText('a​b﻿'), 'ab');
  assert.equal(Engine.prepareText('one\n\n  two\nthree', { multiline: false }), 'one two three');
  assert.equal(Engine.prepareText(null), '');
});

test('graphemes keeps emoji sequences and accents whole', () => {
  assert.equal(Engine.graphemes('a👍🏽b').length, 3);
  assert.equal(Engine.graphemes('👨‍👩‍👧').length, 1);
  assert.equal(Engine.graphemes('🇳🇿').length, 1);
  assert.equal(Engine.graphemes('é').length, 1);
});

test('every plan types exactly the given text (all modes, many seeds)', () => {
  const settingsList = [
    {},
    { correctionRate: 3 },
    { corrections: false },
    { typingMode: 'word' },
    { typingMode: 'word', correctionRate: 3 },
    { speedMode: 'custom', customWpm: 150, correctionRate: 2 },
    { pauseIntensity: 0, sentencePause: 0, paragraphPause: 0, variation: 0 },
  ];
  let checked = 0;
  for (const text of TEXTS) {
    const prepared = Engine.prepareText(text);
    for (const settings of settingsList) {
      for (let seed = 1; seed <= 6; seed++) {
        const { plan, acts } = planActions(prepared, null, settings, seed * 101);
        assert.equal(Engine.applyActions(acts), prepared, `text mismatch (seed ${seed}, ${JSON.stringify(settings)})`);
        assert.ok(acts.every((a) => a.delay >= 0 && Number.isFinite(a.delay)), 'delays must be finite and non-negative');
        assert.equal(acts[acts.length - 1].committed, plan.total);
        assert.equal(plan.total, Engine.graphemes(prepared).length);
        checked++;
      }
    }
  }
  assert.equal(checked, TEXTS.length * settingsList.length * 6);
});

test('plans are reproducible from their seed', () => {
  const a = planActions(PROSE, null, {}, 42).acts.map((x) => [x.kind, x.text || x.count, Math.round(x.delay)]);
  const b = planActions(PROSE, null, {}, 42).acts.map((x) => [x.kind, x.text || x.count, Math.round(x.delay)]);
  const c = planActions(PROSE, null, {}, 43).acts.map((x) => [x.kind, x.text || x.count, Math.round(x.delay)]);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test('corrections off means no backspacing; a high rate means more', () => {
  const none = planActions(PROSE, null, { corrections: false }, 5).acts;
  assert.equal(none.filter((a) => a.kind === 'delete').length, 0);
  let low = 0;
  let high = 0;
  for (let seed = 1; seed <= 8; seed++) {
    low += planActions(PROSE, null, { correctionRate: 0.5 }, seed).acts.filter((a) => a.episode).length;
    high += planActions(PROSE, null, { correctionRate: 3 }, seed).acts.filter((a) => a.episode).length;
  }
  assert.ok(high > low * 2, `expected many more corrections at 3× (${high}) than at 0.5× (${low})`);
});

test('word-by-word mode inserts whole words at a time', () => {
  const { acts } = planActions('The quick brown fox jumps over the lazy dog.', null, { typingMode: 'word', corrections: false }, 3);
  const multi = acts.filter((a) => a.kind === 'type' && Engine.graphemes(a.text).length > 1);
  assert.ok(multi.length >= 6, 'most words arrive as one insertion');
  assert.equal(Engine.applyActions(acts), 'The quick brown fox jumps over the lazy dog.');
});

test('a custom speed is the overall pace, pauses and corrections included', () => {
  const text = `${PROSE}\n\n${PROSE}`;
  for (const target of [30, 60, 120, 180]) {
    const s = Engine.normalizeSettings({ speedMode: 'custom', customWpm: target });
    s.burstRatio = Engine.solveBurstRatio(text, null, s);
    let chars = 0;
    let ms = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const plan = Engine.createPlan(text, null, s, { seed: seed * 7919 });
      for (const a of plan.iterator) ms += a.delay;
      chars += plan.total;
    }
    const wpm = chars / 5 / (ms / 60000);
    assert.ok(Math.abs(wpm - target) / target < 0.12, `target ${target} WPM, got ${wpm.toFixed(1)}`);
  }
});

test('estimates follow the speed and pause settings', () => {
  const slow = Engine.estimate(PROSE, null, { speedMode: 'custom', customWpm: 30 });
  const fast = Engine.estimate(PROSE, null, { speedMode: 'custom', customWpm: 120 });
  assert.ok(slow.ms > fast.ms * 3);
  assert.ok(Math.abs(fast.wpm - 120) < 6, `estimate shows the chosen pace (${fast.wpm.toFixed(1)})`);
  const short = Engine.estimate('Hello there. This is a quick test drive!\nSecond line, with a comma.', null, { speedMode: 'custom', customWpm: 90 });
  assert.ok(Math.abs(short.wpm - 90) < 5, `short texts too (${short.wpm.toFixed(1)})`);
  const calm = Engine.estimate(PROSE, null, { sentencePause: 0, paragraphPause: 0 });
  const slowPauses = Engine.estimate(PROSE, null, { sentencePause: 3, paragraphPause: 3 });
  assert.ok(slowPauses.ms > calm.ms + 2000, 'longer sentence and paragraph pauses take longer');
  const empty = Engine.estimate('', null, {});
  assert.equal(empty.ms, 0);
  assert.equal(empty.textType, 'empty');
});

test('the default typist types at a believable pace', () => {
  const est = Engine.estimate(`${PROSE}\n\n${PROSE}`, null, {});
  assert.ok(est.wpm > 32 && est.wpm < 55, `overall ${est.wpm.toFixed(1)} WPM`);
  assert.ok(est.corrections > 0, 'a few corrections are planned');
});

test('normalizeSettings clamps values and fills defaults', () => {
  const s = Engine.normalizeSettings({ customWpm: 1000, variation: -1, correctionRate: 9, typingMode: 'line', speedMode: 'x', newlineMode: 'y' });
  assert.equal(s.customWpm, 300);
  assert.equal(s.variation, 0);
  assert.equal(s.correctionRate, 5);
  assert.equal(s.typingMode, 'char');
  assert.equal(s.speedMode, 'profile');
  assert.equal(s.newlineMode, 'paragraph');
  assert.equal(Engine.normalizeSettings(null).customWpm, 60);
});

test('normalizeModel fills a partial model from the baseline', () => {
  const m = Engine.normalizeModel({ wpm: 999, errors: { rate: 2 } });
  assert.equal(m.wpm, 300);
  assert.equal(m.errors.rate, 0.3);
  assert.ok(m.pauses.sentence.median > 0);
  assert.deepEqual(Object.keys(Engine.normalizeModel(null)).sort(), Object.keys(Engine.DEFAULT_MODEL).sort());
});

test('classifyText recognizes the kind of text', () => {
  assert.equal(Engine.classifyText(PROSE), 'prose');
  assert.equal(Engine.classifyText('function f(x) { return x * 2; } // {[()]}'), 'code');
  assert.equal(Engine.classifyText('- milk\n- eggs\n- bread\n- butter'), 'list');
  assert.equal(Engine.classifyText('2024 1234 5678 9012 3456 7890'), 'numeric');
  assert.equal(Engine.classifyText('See https://example.com for details.'), 'technical');
  assert.equal(Engine.classifyText('   '), 'empty');
});

function runSession(text, settings, adapterOpts) {
  const clock = fakeClock();
  const adapter = fakeAdapter(adapterOpts);
  const updates = [];
  const finished = [];
  const session = new Engine.TypingSession({
    adapter,
    text,
    settings,
    seed: 11,
    onUpdate: (s) => updates.push(s),
    onFinish: (s) => finished.push(s),
    now: clock.now,
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    clearTimer: (id) => clock.clearTimer(id),
  });
  return { clock, adapter, session, updates, finished };
}

test('TypingSession types the text into its field and reports progress', () => {
  const text = 'Hello there, this is a test.\nSecond line!';
  const { clock, adapter, session, updates, finished } = runSession(text, { correctionRate: 2 });
  session.start();
  assert.equal(session.state, 'typing');
  clock.runAll();
  assert.equal(adapter.value, text);
  assert.equal(finished.length, 1);
  const last = finished[0];
  assert.equal(last.state, 'done');
  assert.equal(last.progress, 1);
  assert.equal(last.committed, last.total);
  assert.ok(last.keystrokes >= Engine.graphemes(text).length);
  assert.ok(last.elapsedMs > 0 && last.avgWpm > 0);
  assert.ok(updates.length > 3, 'progress is reported while typing');
  assert.ok(adapter.focused >= 1, 'the field is focused before typing');
});

test('single-line fields get newlines as spaces', () => {
  const { clock, adapter, session } = runSession('one\ntwo\n\nthree', {}, { multiline: false });
  session.start();
  clock.runAll();
  assert.equal(adapter.value, 'one two three');
});

test('pause, resume and stop behave like a person would expect', () => {
  const text = 'Pausing in the middle of a sentence should not lose anything at all.';
  const { clock, adapter, session, finished } = runSession(text, { corrections: false });
  session.start();
  for (let i = 0; i < 10; i++) clock.step();
  assert.ok(session.pause('user'));
  const typedSoFar = adapter.value;
  assert.equal(session.state, 'paused');
  assert.equal(session.snapshot().pauseReason, 'user');
  assert.equal(clock.pending(), 0, 'nothing is scheduled while paused');
  clock.advance(60000);
  assert.equal(adapter.value, typedSoFar);
  assert.ok(session.resume());
  for (let i = 0; i < 5; i++) clock.step();
  assert.ok(adapter.value.length > typedSoFar.length);
  assert.ok(session.stop('user'));
  assert.equal(session.state, 'stopped');
  assert.equal(finished.length, 1);
  assert.equal(session.stop('again'), false, 'stopping twice does nothing');
  assert.ok(text.startsWith(adapter.value), 'what was typed is a clean prefix of the text');
});

test('a field that disappears pauses the run instead of typing elsewhere', () => {
  const { clock, adapter, session } = runSession('The field goes away halfway through this.', {});
  session.start();
  for (let i = 0; i < 6; i++) clock.step();
  adapter.connected = false;
  clock.step();
  assert.equal(session.state, 'paused');
  assert.equal(session.snapshot().pauseReason, 'target-lost');
});

test('settings can change during a run; the typing mode stays fixed', () => {
  const { clock, adapter, session } = runSession(PROSE, { speedMode: 'custom', customWpm: 40 });
  session.start();
  for (let i = 0; i < 30; i++) clock.step();
  const before = session.settingsRef.current.burstRatio;
  session.updateSettings({ customWpm: 200, typingMode: 'word' });
  assert.equal(session.settingsRef.current.customWpm, 200);
  assert.equal(session.settingsRef.current.typingMode, 'char');
  assert.notEqual(session.settingsRef.current.burstRatio, before);
  clock.runAll();
  assert.equal(adapter.value, Engine.prepareText(PROSE));
});

test('an empty text finishes at once', () => {
  const { session, finished } = runSession('', {});
  session.start();
  assert.equal(session.state, 'done');
  assert.equal(finished.length, 1);
});
