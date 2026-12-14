'use strict';
// Starting, pausing, resuming and stopping runs, and the ways a run can end on its own.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { launch, fieldText, sleep } = require('./harness');

const LONG =
  'This is a longer piece of text that takes a while to type, so there is time to pause it, resume it and stop it. ' +
  'It keeps going for a few more sentences. Nothing here is special; it only needs to be long enough.';
const SHORT = 'Short and sweet.';

describe('run controls', () => {
  let b;
  let page;

  before(async () => {
    b = await launch();
  });

  after(async () => {
    assert.deepEqual(b.errors, [], 'no page errors');
    await b.close();
  });

  beforeEach(async () => {
    // Slower and without typos, so a stopped run leaves an exact prefix of the text.
    await b.setSettings({ customWpm: 90, corrections: false });
    if (page && !page.isClosed()) await page.close();
    page = await b.openPage('/');
  });

  it('pauses, resumes and stops on command', async () => {
    const ta = page.locator('#ta');
    await ta.click();
    await b.start(page, LONG);
    await b.waitForCommitted(10);

    assert.equal((await b.bg(() => PATBackground.control('pause'))).ok, true);
    let s = await b.waitForStatus('paused');
    assert.equal(s.pauseReason, 'user');
    const atPause = await fieldText(ta);
    await sleep(700);
    assert.equal(await fieldText(ta), atPause, 'nothing is typed while paused');

    assert.equal((await b.bg(() => PATBackground.control('resume'))).ok, true);
    await b.waitForStatus('typing');
    await b.waitForCommitted(atPause.length + 8);

    assert.equal((await b.bg(() => PATBackground.control('stop'))).ok, true);
    s = await b.waitForStatus('stopped');
    const value = await fieldText(ta);
    assert.ok(LONG.startsWith(value), `an exact prefix of the text: ${JSON.stringify(value)}`);
    assert.ok(value.length > atPause.length && value.length < LONG.length);
    await sleep(500);
    assert.equal(await fieldText(ta), value, 'nothing is typed after stopping');

    const last = await b.bg(() => PATStorage.getLastRun());
    assert.equal(last.state, 'stopped');
    assert.equal(last.committed, s.committed);
  });

  it('your own key press pauses it, Esc stops it', async () => {
    const ta = page.locator('#ta');
    await ta.click();
    await b.start(page, LONG);
    await b.waitForCommitted(8);
    await page.keyboard.press('x');
    const s = await b.waitForStatus('paused');
    assert.equal(s.pauseReason, 'you-typed');
    await page.keyboard.press('Escape');
    await b.waitForStatus('stopped');
  });

  it('clicking elsewhere pauses it; resume returns to the field and finishes', async () => {
    const ta = page.locator('#ta');
    await ta.click();
    await b.start(page, SHORT + ' ' + SHORT);
    await b.waitForCommitted(4);
    await page.locator('h1').click();
    const s = await b.waitForStatus('paused');
    assert.equal(s.pauseReason, 'you-clicked');
    await b.bg(() => PATBackground.control('resume'));
    const end = await b.waitForRun();
    assert.equal(end.status, 'done');
    assert.equal(await fieldText(ta), SHORT + ' ' + SHORT);
  });

  it('shows its panel on the page and a badge on the toolbar button', async () => {
    await page.locator('#ta').click();
    await b.start(page, LONG);
    await b.waitForCommitted(5);
    assert.equal(await page.locator('[data-personal-autotyper]').count(), 1, 'on-page panel host exists');
    const tabId = await b.tabIdOf(page);
    const badge = await b.bg((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    assert.match(badge, /^\d+%$/, `badge shows progress: ${badge}`);
    await b.bg(() => PATBackground.control('stop'));
    await b.waitForStatus('stopped');
  });

  it('armed mode: waits for your click and ignores focus moved by page scripts', async () => {
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    const res = await b.start(page, SHORT);
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'armed');
    await b.waitForStatus('armed');
    await page.locator('#inp').evaluate((el) => el.focus());
    await sleep(500);
    assert.equal((await b.session()).status, 'armed', 'a script moving focus does not count as your choice');
    await page.locator('#ta').click();
    const s = await b.waitForRun();
    assert.equal(s.status, 'done', s.error || '');
    assert.equal(await fieldText(page.locator('#ta')), SHORT);
    assert.equal(await fieldText(page.locator('#inp')), '');
  });

  it('armed mode: a field that appears later can be chosen', async () => {
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    assert.equal((await b.start(page, SHORT)).mode, 'armed');
    await page.locator('#addField').click();
    await page.locator('#dyn').waitFor();
    await sleep(300);
    assert.equal((await b.session()).status, 'armed', 'clicking a button does not start it');
    await page.locator('#dyn').click();
    const s = await b.waitForRun();
    assert.equal(s.status, 'done', s.error || '');
    assert.equal(await fieldText(page.locator('#dyn')), SHORT);
  });

  it('armed mode: idle editor frames on the page are not mistaken for your choice', async () => {
    // The page has TinyMCE-style and designMode frames, whose editable <body> is always "active".
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    const tabId = await b.tabIdOf(page);
    const target = await b.bg((id) => PATBackground.describeTarget(id), tabId);
    assert.equal(target.focused, false, `no field is chosen yet: ${JSON.stringify(target.field)}`);
    assert.equal((await b.start(page, SHORT)).mode, 'armed');
    const body = page.frameLocator('#blank').locator('body');
    await body.click();
    const s = await b.waitForRun();
    assert.equal(s.status, 'done', s.error || '');
    const paras = await body.evaluate((el) => Array.from(el.querySelectorAll('p')).map((p) => p.textContent));
    assert.deepEqual(paras, [SHORT]);
  });

  it('armed mode: Esc cancels the wait', async () => {
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    assert.equal((await b.start(page, SHORT)).mode, 'armed');
    await b.waitForStatus('armed');
    await page.keyboard.press('Escape');
    await b.waitForStatus('stopped');
    await page.locator('#ta').click();
    await sleep(400);
    assert.equal(await fieldText(page.locator('#ta')), '', 'nothing typed after cancelling');
  });

  it('countdown: can be cancelled before typing starts', async () => {
    await b.setSettings({ countdown: 3, corrections: false });
    await page.locator('#ta').click();
    await b.start(page, SHORT);
    const s = await b.waitForStatus('countdown');
    assert.ok(s.countdown >= 2, `counts down from 3: ${s.countdown}`);
    await b.bg(() => PATBackground.control('stop'));
    await b.waitForStatus('stopped');
    await sleep(3200);
    assert.equal(await fieldText(page.locator('#ta')), '', 'nothing typed after cancelling');
  });

  it('countdown: types once it reaches zero', async () => {
    await b.setSettings({ countdown: 1, corrections: false });
    await page.locator('#ta').click();
    const t0 = Date.now();
    await b.start(page, SHORT);
    await b.waitForStatus('countdown');
    const s = await b.waitForRun();
    assert.equal(s.status, 'done');
    assert.ok(Date.now() - t0 >= 1000, 'waited for the countdown');
    assert.equal(await fieldText(page.locator('#ta')), SHORT);
  });

  it('starting a new run replaces the one in progress', async () => {
    await page.locator('#ta').click();
    await b.start(page, LONG);
    await b.waitForCommitted(6);
    await page.locator('#inp').click(); // pauses the first run (you clicked)
    const res = await b.start(page, SHORT);
    assert.equal(res.ok, true);
    const s = await b.waitForRun();
    assert.equal(s.status, 'done');
    assert.equal(await fieldText(page.locator('#inp')), SHORT);
    const first = await fieldText(page.locator('#ta'));
    await sleep(500);
    assert.equal(await fieldText(page.locator('#ta')), first, 'the first run stopped');
    assert.ok(LONG.startsWith(first) && first.length < LONG.length);
  });

  it('reloading the page ends the run', async () => {
    await page.locator('#ta').click();
    await b.start(page, LONG);
    await b.waitForCommitted(5);
    await page.reload();
    const s = await b.waitForStatus(['stopped', 'error'], 8000);
    assert.equal(s.status, 'stopped');
    assert.match(s.error || '', /reloaded|closed/);
  });

  it('closing the tab ends the run', async () => {
    await page.locator('#ta').click();
    await b.start(page, LONG);
    await b.waitForCommitted(5);
    await page.close();
    const s = await b.waitForStatus(['stopped', 'error'], 8000);
    assert.equal(s.status, 'stopped');
    assert.match(s.error || '', /closed/);
  });

  it('keyboard shortcut: starts the saved text, then pauses and resumes', async () => {
    await b.bg((t) => PATStorage.saveDraft(t), SHORT + ' ' + SHORT);
    await page.locator('#ta').click();
    const tabId = await b.tabIdOf(page);
    const res = await b.bg((id) => PATBackground.toggleFromShortcut({ id }), tabId);
    assert.equal(res.ok, true, JSON.stringify(res));
    await b.waitForCommitted(3);
    await b.bg((id) => PATBackground.toggleFromShortcut({ id }), tabId);
    await b.waitForStatus('paused');
    await b.bg((id) => PATBackground.toggleFromShortcut({ id }), tabId);
    const s = await b.waitForRun();
    assert.equal(s.status, 'done');
    assert.equal(s.source, 'shortcut');
    assert.equal(await fieldText(page.locator('#ta')), SHORT + ' ' + SHORT);
  });

  it('context menu: types into the frame that was right-clicked', async () => {
    const inner = page.frameLocator('#cross').locator('#inner');
    await inner.click();
    const tabId = await b.tabIdOf(page);
    const target = await b.bg((id) => PATBackground.describeTarget(id), tabId);
    assert.equal(target.ok, true);
    assert.notEqual(target.frameId, 0, 'the focused field is in the child frame');
    const res = await b.start(page, SHORT, { frameId: target.frameId, source: 'menu' });
    assert.equal(res.ok, true, JSON.stringify(res));
    const s = await b.waitForRun();
    assert.equal(s.status, 'done');
    assert.equal(await fieldText(inner), SHORT);
  });

  it('pauses while the tab is in the background, and carries on when you return', async (t) => {
    await b.setSettings({ customWpm: 90, corrections: false, pauseOnHidden: true });
    await page.locator('#ta').click();
    await b.start(page, LONG);
    await b.waitForCommitted(5);
    const other = await b.ctx.newPage();
    await other.goto('about:blank');
    await other.bringToFront();
    await sleep(300);
    if ((await page.evaluate(() => document.visibilityState)) !== 'hidden') {
      await other.close();
      await b.bg(() => PATBackground.control('stop'));
      t.skip('this browser build does not hide background tabs');
      return;
    }
    const s = await b.waitForStatus('paused');
    assert.equal(s.pauseReason, 'tab-hidden');
    await other.close();
    await page.bringToFront();
    await b.waitForStatus('typing', 5000);
    await b.bg(() => PATBackground.control('stop'));
    await b.waitForStatus('stopped');
  });
});
