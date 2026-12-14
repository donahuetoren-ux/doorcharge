'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { UI } = require('./helpers');

test('time and size formatting', () => {
  const f = UI.fmt;
  assert.equal(f.duration(45000), '45 s');
  assert.equal(f.duration(200000), '3 min 20 s');
  assert.equal(f.duration(180000), '3 min');
  assert.equal(f.duration(3900000), '1 h 5 min');
  assert.equal(f.clock(65000), '1:05');
  assert.equal(f.clock(3725000), '1:02:05');
  assert.equal(f.seconds(1500), '1.5 s');
  assert.equal(f.bytes(512), '512 B');
  assert.equal(f.bytes(2048), '2 KB');
  assert.equal(f.bytes(3 * 1024 * 1024), '3 MB');
  assert.equal(f.plural(1, 'sample'), '1 sample');
  assert.equal(f.plural(3, 'sample'), '3 samples');
  assert.equal(f.plural(2, 'child', 'children'), '2 children');
  assert.equal(f.int(1234.6), new Intl.NumberFormat().format(1235));
  assert.equal(f.timeAgo(0), 'never');
  assert.equal(f.timeAgo(Date.now() - 1000), 'just now');
  assert.equal(f.timeAgo(Date.now() - 5 * 60000), '5 min ago');
});

test('rtfToText keeps the text and drops formatting', () => {
  const rtf = [
    '{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}{\\colortbl;\\red0\\green0\\blue0;}{\\*\\generator Test;}',
    "\\f0\\fs24 Caf\\'e9 au lait \\u8212? tr\\'e8s bien.\\par ",
    'Second paragraph with \\b bold\\b0  text.\\par\\par ',
    "Third\\tab line \\'93quoted\\'94 and braces \\{ok\\}.}",
  ].join('');
  assert.equal(UI.rtfToText(rtf), 'Café au lait — très bien.\n\nSecond paragraph with bold text.\n\nThird\tline “quoted” and braces {ok}.');
});

test('rtfToText skips the replacement character after \\u', () => {
  assert.equal(UI.rtfToText('{\\rtf1 A\\u8217?s and \\uc2\\u8220??quoted\\u8221??}'), 'A’s and “quoted”');
});
