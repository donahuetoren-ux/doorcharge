'use strict';
// Types through the real extension into the editors that most sites build on.
// The page reads each editor's own document model, not just the DOM, so a run only passes
// when the editor itself accepted every keystroke and correction.

const fs = require('fs');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, EDITORS_BUNDLE } = require('./harness');

const TEXT = 'Hello world, from Personal Autotyper.\nA second paragraph with typos fixed along the way!';
const EDITORS = [
  { name: 'Lexical', key: 'lexical', sel: '#lexical', sep: '\n\n' },
  { name: 'Slate', key: 'slate', sel: '#slate-editable', sep: '\n' },
  { name: 'ProseMirror', key: 'pm', sel: '#pm .ProseMirror', sep: '\n' },
  { name: 'Quill', key: 'quill', sel: '#quill .ql-editor', sep: '\n' },
  { name: 'Draft.js', key: 'draft', sel: '#draft [contenteditable]', sep: '\n' },
  { name: 'React controlled textarea', key: 'reactta', sel: '#reactta-el', sep: '\n' },
];

const skip = fs.existsSync(EDITORS_BUNDLE) ? false : 'editor bundle missing: run "npm run build:editors"';

describe('typing into rich text editors', { skip }, () => {
  let b;
  let page;

  before(async () => {
    b = await launch();
    await b.setSettings({ correctionRate: 3 });
    page = await b.openPage('/editors.html');
    await page.waitForFunction(() => window.getters && Object.keys(window.getters).length >= 6);
  });

  after(async () => {
    if (!b) return;
    assert.deepEqual(b.errors, [], 'no page errors');
    await b.close();
  });

  for (const ed of EDITORS) {
    it(`${ed.name}: exact text in the editor's own model, corrections included`, async () => {
      await page.locator(ed.sel).click();
      const res = await b.start(page, TEXT);
      assert.equal(res.ok, true, JSON.stringify(res));
      const s = await b.waitForRun();
      assert.equal(s.status, 'done', s.error || '');
      // Editors update their model asynchronously after the last event.
      await page.waitForTimeout(150);
      const got = await page.evaluate((k) => window.getters[k](), ed.key);
      assert.equal(got, TEXT.replace('\n', ed.sep));
      assert.ok(s.corrections > 0, 'made and fixed at least one typo');
    });
  }
});
