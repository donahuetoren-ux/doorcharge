// Loads the extension's scripts in Node the same way its pages do (as globals),
// plus small fakes shared by the unit tests.
'use strict';

const path = require('path');

const EXT = path.join(__dirname, '..', '..', 'extension');
const Engine = require(path.join(EXT, 'typing-engine.js'));
const Learning = require(path.join(EXT, 'learning-engine.js'));
const Store = require(path.join(EXT, 'storage.js'));
require(path.join(EXT, 'ui-common.js'));
const UI = globalThis.PATUI;

/** An in-memory stand-in for chrome.storage.local. */
function memoryArea() {
  const data = {};
  const copy = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  return {
    data,
    async get(keys) {
      if (keys == null) return copy(data);
      const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys);
      const out = {};
      for (const k of list) if (k in data) out[k] = copy(data[k]);
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) data[k] = copy(v);
    },
    async remove(keys) {
      for (const k of [].concat(keys)) delete data[k];
    },
    async getBytesInUse() {
      return JSON.stringify(data).length;
    },
  };
}

/**
 * Turns a typing plan into a recording, as if a person with `model` had typed
 * `text` in the recorder box: [t, op, pos, inserted, deleted] events.
 */
function planToRecording(text, model, settings, seed) {
  const plan = Engine.createPlan(Engine.prepareText(text), model, settings || {}, { seed });
  let t = 0;
  let value = '';
  const events = [];
  for (const a of plan.iterator) {
    t += a.delay;
    const at = Math.round(t * 10) / 10;
    if (a.kind === 'type') {
      events.push([at, 'i', value.length, a.text, '']);
      value += a.text;
    } else {
      for (let c = 0; c < a.count; c++) {
        const g = Engine.graphemes(value);
        const last = g.pop();
        value = g.join('');
        events.push([at, 'd', value.length, '', last]);
      }
    }
  }
  return { events, finalText: value, durationMs: t, mode: 'free' };
}

/** A fake text field for TypingSession: keeps the text it is given. */
function fakeAdapter(options) {
  const opts = options || {};
  const a = {
    multiline: opts.multiline !== false,
    buffer: [],
    connected: true,
    focused: 0,
    options: null,
    typeText(text) {
      for (const g of Engine.graphemes(text)) a.buffer.push(g);
    },
    deleteBackward(count) {
      a.buffer.length = Math.max(0, a.buffer.length - (count || 1));
    },
    isConnected: () => a.connected,
    focus() {
      a.focused++;
    },
    saveCaret() {},
    setOptions(o) {
      a.options = o;
    },
    get value() {
      return a.buffer.join('');
    },
  };
  return a;
}

/** A manual clock for TypingSession so tests run instantly. */
function fakeClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = ++seq;
      timers.set(id, { fn, at: now + Math.max(0, ms) });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    pending: () => timers.size,
    /** Fires the next timer; returns false when none is left. */
    step() {
      let next = null;
      for (const [id, t] of timers) if (!next || t.at < next[1].at || (t.at === next[1].at && id < next[0])) next = [id, t];
      if (!next) return false;
      timers.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].fn();
      return true;
    },
    runAll(limit) {
      let n = 0;
      while (n < (limit || 1e6) && this.step()) n++;
      return n;
    },
    advance(ms) {
      now += ms;
    },
  };
}

const PROSE = `When I sit down to write, I usually start with a rough idea and let the sentences find their own shape. Some days the words come quickly; other days I pause, reread what I have, and change a phrase or two before moving on.

Most of what I type is ordinary prose: emails, notes, short reports, and the occasional longer piece. I try to keep it plain and clear, and I fix typos as I go.`;

module.exports = { Engine, Learning, Store, UI, memoryArea, planToRecording, fakeAdapter, fakeClock, PROSE, EXT };
