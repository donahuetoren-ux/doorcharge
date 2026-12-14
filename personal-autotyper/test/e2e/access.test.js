'use strict';
// Pages the extension may not or cannot type into, and the messages you get there.
// This browser grants site access to http://pat.test only, so other.test is off limits.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, fieldText } = require('./harness');

describe('pages it cannot type into', () => {
  let b;

  before(async () => {
    b = await launch({ hostAccess: ['http://pat.test/*'] });
    await b.setSettings();
  });

  after(async () => {
    await b.close();
  });

  it('Chrome’s own pages are refused with a clear message', async () => {
    // Without access the extension cannot even see this tab's URL: Chrome's own error says why.
    const { page, tabId } = await b.openTab('chrome://version/');
    assert.equal(page.url(), 'chrome://version/');
    const res = await b.bg((id) => PATBackground.startRun({ tabId: id, text: 'Hello' }), tabId);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'restricted');
    assert.match(res.message, /Chrome does not let extensions/);
    const target = await b.bg((id) => PATBackground.describeTarget(id), tabId);
    assert.equal(target.code, 'restricted');
    await page.close();
  });

  it('the extension’s own pages are refused', async () => {
    const { page, tabId } = await b.openTab(`chrome-extension://${b.id}/training.html`);
    const res = await b.bg((id) => PATBackground.startRun({ tabId: id, text: 'Hello' }), tabId);
    assert.equal(res.code, 'restricted');
    await page.close();
  });

  it('a site it has no access to asks for your go-ahead', async () => {
    const { page, tabId } = await b.openTab('http://other.test/frame.html');
    await page.locator('#inner').click();
    const res = await b.bg((id) => PATBackground.startRun({ tabId: id, text: 'Hello' }), tabId);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'no-access', JSON.stringify(res));
    assert.equal(await fieldText(page.locator('#inner')), '');
    assert.equal(await b.session(), null, 'no run was started');
    await page.close();
  });

  it('a field inside a frame from a site without access is reported, not typed into', async () => {
    const page = await b.openPage('/');
    await page.frameLocator('#cross').locator('#inner').click();
    const tabId = await b.tabIdOf(page);
    const target = await b.bg((id) => PATBackground.describeTarget(id), tabId);
    assert.equal(target.ok, true);
    assert.equal(target.frameBlocked, true);
    const res = await b.start(page, 'Hello');
    assert.equal(res.code, 'frame-blocked', JSON.stringify(res));
    // The rest of the page still works.
    await page.locator('#ta').click();
    const ok = await b.start(page, 'Still works here.');
    assert.equal(ok.ok, true);
    assert.equal((await b.waitForRun()).status, 'done');
    assert.equal(await fieldText(page.locator('#ta')), 'Still works here.');
    await page.close();
  });

  it('empty text and closed tabs are refused', async () => {
    const page = await b.openPage('/');
    await page.locator('#ta').click();
    assert.equal((await b.start(page, '  \n ')).code, 'empty');
    const gone = await b.bg(() => PATBackground.startRun({ tabId: 987654, text: 'Hello' }));
    assert.equal(gone.code, 'no-tab');
    await page.close();
  });
});

// Opening the popup or pressing the shortcut grants activeTab, which lets the extension see the
// tab's address. A test cannot press the toolbar button, so the "tabs" permission stands in for it.
describe('pages it cannot type into, as seen after you open the popup there', () => {
  let b;

  before(async () => {
    b = await launch({ hostAccess: ['http://pat.test/*'], permissions: ['tabs'] });
    await b.setSettings();
  });

  after(async () => {
    await b.close();
  });

  it('Chrome’s own pages are refused before anything is tried', async () => {
    const { page, tabId } = await b.openTab('chrome://version/');
    const res = await b.bg((id) => PATBackground.startRun({ tabId: id, text: 'Hello' }), tabId);
    assert.equal(res.code, 'restricted');
    await page.close();
  });
});
