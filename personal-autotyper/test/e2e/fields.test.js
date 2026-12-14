'use strict';
// Types through the real extension into every common kind of text field.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, fieldText, trimEnd } = require('./harness');

const MULTI = 'Hello there, this is a test.\nSecond line — with “quotes”, 3 numbers & an emoji 👍.';
const SINGLE = 'Quick note: meet at 10:30 in Room B — thanks!';

describe('typing into page fields', () => {
  let b;
  let page;

  before(async () => {
    b = await launch();
    await b.setSettings();
    page = await b.openPage('/');
  });

  after(async () => {
    assert.deepEqual(b.errors, [], 'no page errors');
    await b.close();
  });

  async function run(locator, text) {
    await locator.click();
    const res = await b.start(page, text);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.mode, 'direct', 'types straight into the focused field');
    const s = await b.waitForRun();
    assert.equal(s.status, 'done', s.error || '');
    assert.equal(s.committed, s.total);
    return s;
  }

  it('textarea: exact text, with typos fixed by backspacing', async () => {
    await b.setSettings({ correctionRate: 3 });
    await page.evaluate(() => (window.__inputLog.length = 0));
    const text = `${MULTI}\nA third line that is long enough to make a few typing mistakes along the way.`;
    const s = await run(page.locator('#ta'), text);
    assert.equal(await fieldText(page.locator('#ta')), text);
    assert.ok(s.corrections > 0, 'made and fixed at least one typo');
    const log = await page.evaluate(() => window.__inputLog.filter((e) => e.id === 'ta'));
    assert.ok(log.some((e) => e.type === 'insertText'), 'page saw insertText input events');
    assert.ok(log.some((e) => e.type === 'deleteContentBackward'), 'page saw backspace input events');
    assert.ok(s.avgWpm > 20, `reports a pace (${s.avgWpm} WPM)`);
    assert.equal(s.field.kind, 'Text area');
    assert.equal(s.field.label, 'Message');
    await b.setSettings();
  });

  it('text input: single line', async () => {
    const s = await run(page.locator('#inp'), SINGLE);
    assert.equal(await fieldText(page.locator('#inp')), SINGLE);
    assert.equal(s.field.kind, 'Text field');
  });

  it('text input: line breaks become spaces', async () => {
    await page.locator('#inp').fill('');
    await run(page.locator('#inp'), 'First part\nsecond part');
    assert.equal(await fieldText(page.locator('#inp')), 'First part second part');
  });

  it('email input (no selection API)', async () => {
    await run(page.locator('#email'), 'someone@example.com');
    assert.equal(await fieldText(page.locator('#email')), 'someone@example.com');
  });

  it('contenteditable: paragraphs preserved', async () => {
    const s = await run(page.locator('#ce'), MULTI);
    assert.equal(trimEnd(await fieldText(page.locator('#ce'))), MULTI);
    assert.equal(s.field.kind, 'Rich text editor');
    assert.equal(s.field.label, 'Notes');
  });

  it('same-site iframe', async () => {
    await run(page.frameLocator('#same').locator('#inner'), MULTI);
    assert.equal(await fieldText(page.frameLocator('#same').locator('#inner')), MULTI);
  });

  it('iframe from another site', async () => {
    const s = await run(page.frameLocator('#cross').locator('#inner'), MULTI);
    assert.equal(await fieldText(page.frameLocator('#cross').locator('#inner')), MULTI);
    assert.notEqual(s.frameId, 0, 'typed inside the child frame');
  });

  it('about:blank editor frame (TinyMCE style)', async () => {
    const body = page.frameLocator('#blank').locator('body');
    const s = await run(body, MULTI);
    // Each line becomes its own <p>, as when you press Enter in such an editor.
    const paras = await body.evaluate((el) => Array.from(el.querySelectorAll('p')).map((p) => p.textContent));
    assert.deepEqual(paras, MULTI.split('\n'));
    assert.equal(s.field.editor, 'TinyMCE');
  });

  it('designMode frame', async () => {
    const body = page.frameLocator('#design').locator('body');
    await run(body, MULTI);
    assert.equal(trimEnd(await fieldText(body)), MULTI);
  });

  it('input inside a shadow root', async () => {
    await run(page.locator('#shadowInput'), SINGLE);
    assert.equal(await fieldText(page.locator('#shadowInput')), SINGLE);
  });

  it('contenteditable inside a shadow root', async () => {
    await run(page.locator('#shadowCe'), MULTI);
    assert.equal(trimEnd(await fieldText(page.locator('#shadowCe'))), MULTI);
  });

  it('a field added after the page loaded', async () => {
    await page.locator('#addField').click();
    const dyn = page.locator('#dyn');
    await dyn.waitFor();
    await run(dyn, MULTI);
    assert.equal(await fieldText(dyn), MULTI);
  });

  it('a page opened from disk (file://)', async () => {
    // Chrome allows file pages for unpacked extensions unless you turn “Allow access to file URLs” off.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pat-file-'));
    const file = path.join(dir, 'note.html');
    fs.writeFileSync(file, '<!doctype html><meta charset="utf-8"><textarea id="t"></textarea>');
    const { page: filePage } = await b.openTab(`file://${file}`);
    await filePage.locator('#t').click();
    const res = await b.start(filePage, MULTI);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal((await b.waitForRun()).status, 'done');
    assert.equal(await fieldText(filePage.locator('#t')), MULTI);
    await filePage.close();
    await page.bringToFront();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('word-by-word mode inserts whole words', async () => {
    await b.setSettings({ typingMode: 'word', corrections: false });
    await page.locator('#ta').fill('');
    await page.evaluate(() => (window.__inputLog.length = 0));
    const text = 'Typing whole words at a time, then spaces.\nAnd a second line.';
    await run(page.locator('#ta'), text);
    assert.equal(await fieldText(page.locator('#ta')), text);
    const inserts = await page.evaluate(() => window.__inputLog.filter((e) => e.id === 'ta' && e.type === 'insertText').map((e) => e.data));
    // A word arrives in one input event, together with the space after it.
    assert.equal(inserts[0], 'Typing ', `whole words arrive in one input event: ${JSON.stringify(inserts.slice(0, 6))}`);
    assert.ok(inserts.length < text.length / 2, 'far fewer insertions than characters');
    await b.setSettings({ typingMode: 'char' });
  });

  it('keeps text that was already in the field and types at the caret', async () => {
    await b.setSettings({ corrections: false });
    const ta = page.locator('#ta');
    await ta.fill('Dear Sam,\n\nBest wishes');
    await ta.click();
    // Put the caret after the blank line, as you would by clicking there.
    await ta.evaluate((el) => el.setSelectionRange(11, 11));
    await b.start(page, 'Thanks for your help.\n\n');
    const s = await b.waitForRun();
    assert.equal(s.status, 'done');
    assert.equal(await fieldText(ta), 'Dear Sam,\n\nThanks for your help.\n\nBest wishes');
    await b.setSettings();
  });
});
