'use strict';
// The toolbar popup, opened as a page for the tab under test (popup.html?tab=<id>).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, fieldText, sleep } = require('./harness');

const TEXT = 'Typed from the popup.\nWith a second line, too.';
const LONG =
  'A longer message that keeps the run going while the popup buttons are tried out. ' +
  'It goes on for a little while longer, sentence after sentence, so nothing finishes too soon.';

describe('popup', () => {
  let b;

  before(async () => {
    b = await launch();
    await b.setSettings({ customWpm: 200 });
  });

  after(async () => {
    assert.deepEqual(b.errors, [], 'no page errors');
    const outside = b.requests.filter((r) => r.from.startsWith('chrome-extension://') && !/^(chrome-extension|data|blob):/.test(r.url));
    assert.deepEqual(outside, [], 'extension pages made no network requests');
    await b.close();
  });

  async function openPopup(tabId) {
    const popup = await b.ctx.newPage();
    popup.on('pageerror', (e) => b.errors.push(`popup: ${e.message}`));
    await popup.setViewportSize({ width: 400, height: 620 });
    await popup.goto(`chrome-extension://${b.id}/popup.html?tab=${tabId}`);
    return popup;
  }

  it('shows the focused field, types the text and reports the run', async () => {
    const page = await b.openPage('/');
    await page.locator('#ta').click();
    const popup = await openPopup(await b.tabIdOf(page));
    await popup.locator('#target[data-state="ready"]').waitFor();
    assert.match(await popup.locator('#targetTitle').textContent(), /Message/);

    await popup.locator('#text').fill(TEXT);
    await popup.waitForFunction(() => /≈/.test(document.querySelector('#estimate').textContent));
    assert.equal(await popup.locator('#counts').textContent(), `${TEXT.length} characters · 9 words`);
    assert.equal(await popup.locator('#startBtn').isEnabled(), true);

    await popup.locator('#startBtn').click();
    await popup.waitForFunction(() => document.querySelector('#runTitle').textContent === 'Done', null, { timeout: 60000 });
    assert.equal(await popup.locator('#runPct').textContent(), '100%');
    assert.match(await popup.locator('#runNote').textContent(), new RegExp(`Typed ${TEXT.length} characters`));
    assert.equal(await fieldText(page.locator('#ta')), TEXT);

    // The text is kept as a draft for next time.
    assert.equal((await b.bg(() => PATStorage.getDraft())).text, TEXT);
    const reopened = await openPopup(await b.tabIdOf(page));
    assert.equal(await reopened.locator('#text').inputValue(), TEXT);
    await reopened.close();
    await popup.close();
    await page.close();
  });

  it('pause, resume and stop buttons control the run', async () => {
    await b.setSettings({ customWpm: 80, corrections: false });
    const page = await b.openPage('/');
    await page.locator('#ta').click();
    const popup = await openPopup(await b.tabIdOf(page));
    await popup.locator('#target[data-state="ready"]').waitFor();
    await popup.locator('#text').fill(LONG);
    await popup.locator('#startBtn').click();
    await b.waitForCommitted(6);
    await popup.locator('#pauseBtn').click();
    await b.waitForStatus('paused');
    await popup.waitForFunction(() => document.querySelector('#pauseBtn').textContent.includes('Resume'));
    assert.match(await popup.locator('#runNote').textContent(), /Paused/);
    await popup.locator('#pauseBtn').click();
    await b.waitForStatus('typing');
    await popup.locator('#stopBtn').click();
    const s = await b.waitForStatus('stopped');
    await popup.waitForFunction(() => document.querySelector('#runTitle').textContent === 'Stopped');
    assert.match(await popup.locator('#runNote').textContent(), new RegExp(`Stopped after ${s.committed} of ${s.total} characters`));
    assert.ok(LONG.startsWith(await fieldText(page.locator('#ta'))));
    await popup.close();
    await page.close();
    await b.setSettings({ customWpm: 200 });
  });

  it('with nothing focused, Start waits for a click into a field', async () => {
    const page = await b.openPage('/');
    const popup = await openPopup(await b.tabIdOf(page));
    await popup.locator('#target[data-state="none"]').waitFor();
    await popup.locator('#text').fill('Chosen by clicking.');
    await popup.locator('#startBtn').click();
    await b.waitForStatus('armed');
    await popup.waitForFunction(() => document.querySelector('#runTitle').textContent === 'Waiting for your click');
    await page.bringToFront();
    await page.locator('#inp').click();
    assert.equal((await b.waitForRun()).status, 'done');
    assert.equal(await fieldText(page.locator('#inp')), 'Chosen by clicking.');
    await popup.close();
    await page.close();
  });

  it('explains why it cannot type on Chrome’s own pages', async () => {
    const { page, tabId } = await b.openTab('chrome://version/');
    const popup = await openPopup(tabId);
    await popup.locator('#target[data-state="blocked"]').waitFor();
    assert.match(await popup.locator('#targetSub').textContent(), /Chrome does not let extensions/);
    await popup.locator('#text').fill('Hello');
    assert.equal(await popup.locator('#startBtn').isEnabled(), false);
    await popup.close();
    await page.close();
  });

  it('settings are saved as you change them', async () => {
    const page = await b.openPage('/');
    const popup = await openPopup(await b.tabIdOf(page));
    await popup.locator('#tabbtn-settings').click();
    await popup.locator('#tab-settings').waitFor();

    await popup.locator('#customWpm').evaluate((el) => {
      el.value = '95';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await popup.locator('#pauseIntensity').evaluate((el) => {
      el.value = '150';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(await popup.locator('#pauseIntensityOut').textContent(), '150%');
    await popup.locator('label:has(#corrections)').click();
    await popup.locator('#countdown').selectOption('5');
    await popup.locator('#themeSeg button[data-v="light"]').click();
    await sleep(400);

    const s = await b.bg(() => PATStorage.getSettings());
    assert.equal(s.speedMode, 'custom');
    assert.equal(s.customWpm, 95);
    assert.equal(s.pauseIntensity, 1.5);
    assert.equal(s.corrections, false);
    assert.equal(s.countdown, 5);
    assert.equal(s.theme, 'light');
    assert.equal(await popup.evaluate(() => document.documentElement.dataset.theme), 'light');
    assert.equal(await popup.locator('#correctionRateField').getAttribute('class'), 'field disabled');

    await popup.locator('#resetSettings').click();
    await sleep(400);
    const reset = await b.bg(() => PATStorage.getSettings());
    assert.equal(reset.corrections, true);
    assert.equal(reset.speedMode, 'profile');
    await popup.close();
    await page.close();
    await b.setSettings({ customWpm: 200 });
  });

  it('switches profiles and adds a writing sample', async () => {
    await b.bg(() => PATStorage.createProfile('Work email'));
    const page = await b.openPage('/');
    const popup = await openPopup(await b.tabIdOf(page));
    await popup.locator('#profileChip').click();
    await popup.locator('#profileMenu .menu-item', { hasText: 'Work email' }).click();
    await popup.waitForFunction(() => document.querySelector('#profileName').textContent === 'Work email');
    const active = await b.bg(() => PATStorage.getActiveProfile());
    assert.equal(active.name, 'Work email');

    await popup.locator('#tabbtn-training').click();
    await popup.locator('#pasteSampleBtn').click();
    const sample =
      'Hi team, quick update on the launch. We are on track for Thursday, and the last two bugs are fixed. ' +
      'I will send the release notes tomorrow morning; shout if anything looks off. Thanks, everyone!';
    await popup.locator('#pasteText').fill(sample);
    await popup.locator('#pasteAdd').click();
    await popup.waitForFunction(() => document.querySelector('#pasteBox').hidden);
    await sleep(300);
    const samples = await b.bg((id) => PATStorage.getSamples(id), active.id);
    assert.equal(samples.length, 1);
    assert.equal(samples[0].text, sample);
    const profile = await b.bg(() => PATStorage.getActiveProfile());
    assert.equal(profile.counts.samples, 1);
    assert.ok(profile.style && profile.style.counts.words > 30, 'the writing style was analysed');
    await popup.close();
    await page.close();
  });
});
