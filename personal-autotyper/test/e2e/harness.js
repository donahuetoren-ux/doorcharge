'use strict';
// Shared helpers for the browser tests: loads the real unpacked extension into Chromium
// and serves the test pages from fixtures/ at http://pat.test and http://other.test.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..', '..');
const EXT_SRC = path.join(ROOT, 'extension');
const FIXTURES = path.join(__dirname, 'fixtures');
const EDITORS_BUNDLE = path.join(FIXTURES, 'editors.bundle.js');
const FINAL = ['done', 'stopped', 'error'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Copies the extension to a temp folder. A test cannot click the toolbar button (that click is
 * what grants activeTab), so by default the copy is given site access up front.
 * hostAccess: true (all sites), false (none, as shipped) or an array of match patterns.
 */
function copyExtension(hostAccess, extraPermissions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pat-ext-'));
  fs.cpSync(EXT_SRC, dir, { recursive: true });
  const file = path.join(dir, 'manifest.json');
  const mf = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (hostAccess === true) mf.host_permissions = ['<all_urls>'];
  else if (Array.isArray(hostAccess)) mf.host_permissions = hostAccess;
  if (extraPermissions) mf.permissions = mf.permissions.concat(extraPermissions);
  fs.writeFileSync(file, JSON.stringify(mf, null, 2));
  return dir;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css' };

async function serveFixtures(ctx) {
  const handler = (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname === '/' ? 'basic.html' : decodeURIComponent(url.pathname.slice(1));
    const file = path.join(FIXTURES, path.normalize(name));
    if (!file.startsWith(FIXTURES + path.sep) || !fs.existsSync(file)) {
      return route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' });
    }
    return route.fulfill({ contentType: TYPES[path.extname(file)] || 'application/octet-stream', body: fs.readFileSync(file) });
  };
  await ctx.route('http://pat.test/**', handler);
  await ctx.route('http://other.test/**', handler);
}

/** Starts Chromium with the extension. Returns helpers bound to that browser. */
async function launch(options = {}) {
  const hostAccess = options.hostAccess === undefined ? true : options.hostAccess;
  const extDir = copyExtension(hostAccess, options.permissions);
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pat-user-'));
  const ctx = await chromium.launchPersistentContext(userDir, {
    channel: 'chromium',
    headless: true,
    viewport: options.viewport || { width: 1200, height: 860 },
    deviceScaleFactor: options.deviceScaleFactor || 1,
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });

  // Everything any page or the extension asks the network for.
  const requests = [];
  ctx.on('request', (req) => {
    let from = '';
    try {
      from = req.frame().url();
    } catch (e) {
      from = '(worker)';
    }
    requests.push({ url: req.url(), from });
  });

  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const id = new URL(sw.url()).host;
  await serveFixtures(ctx);

  // A fresh install opens the welcome page. Close it so tests start from a clean slate.
  const isWelcome = (p) => p.url().includes('training.html?welcome=1');
  let welcome = ctx.pages().find(isWelcome);
  if (!welcome) welcome = await ctx.waitForEvent('page', { predicate: isWelcome, timeout: 5000 }).catch(() => null);
  if (welcome) await welcome.close();

  const errors = [];

  /** The current service worker (Chrome may restart it). */
  async function worker() {
    const live = ctx.serviceWorkers().find((w) => w.url().startsWith(`chrome-extension://${id}/`));
    if (live) return live;
    return ctx.waitForEvent('serviceworker', { timeout: 10000 });
  }

  /** Runs a function inside the service worker (PATBackground and PATStorage are there). */
  async function bg(fn, arg) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await (await worker()).evaluate(fn, arg);
      } catch (e) {
        if (attempt >= 2 || !/Target closed|destroyed|detached/i.test(String(e && e.message))) throw e;
        await sleep(200);
      }
    }
  }

  let pageCounter = 0;
  /** Opens a test page with a unique URL, so its tab can be found again. */
  async function openPage(pathname = '/', opts = {}) {
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`));
    pageCounter += 1;
    const sep = pathname.includes('?') ? '&' : '?';
    await page.goto(`http://pat.test${pathname}${sep}n=${pageCounter}`, { waitUntil: opts.waitUntil || 'load' });
    await page.bringToFront();
    return page;
  }

  /** Opens any URL in a new tab and returns its tab id (the newest tab: ids only grow). */
  async function openTab(url) {
    const page = await ctx.newPage();
    await page.goto(url).catch(() => {});
    await page.bringToFront();
    const tabId = await bg(async () => {
      const tabs = await chrome.tabs.query({});
      return Math.max(...tabs.map((t) => t.id));
    });
    return { page, tabId };
  }

  async function tabIdOf(page) {
    const url = page.url();
    const tabId = await bg(async (u) => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => x.url === u);
      return t ? t.id : null;
    }, url);
    if (tabId == null) throw new Error(`No tab found for ${url}`);
    return tabId;
  }

  /** Settings that keep tests quick: no countdown, a fixed fast pace. */
  async function setSettings(patch) {
    return bg(
      (p) => PATStorage.saveSettings(p),
      Object.assign({ countdown: 0, speedMode: 'custom', customWpm: 240, pauseOnHidden: false, corrections: true, correctionRate: 1, typingMode: 'char' }, patch || {})
    );
  }

  async function session() {
    return bg(() => PATBackground.getSession());
  }

  /** Waits until the run reaches one of the given states. */
  async function waitForStatus(statuses, timeout = 20000) {
    const want = [].concat(statuses);
    const end = Date.now() + timeout;
    let s = null;
    for (;;) {
      s = await session();
      if (s && want.includes(s.status)) return s;
      if (Date.now() > end) throw new Error(`Expected status ${want.join('/')}, still ${JSON.stringify(s && { status: s.status, committed: s.committed, error: s.error })}`);
      await sleep(100);
    }
  }

  /** Waits until the run has finished (done, stopped or error). */
  async function waitForRun(timeout = 90000) {
    return waitForStatus(FINAL, timeout);
  }

  /** Waits until the run has typed at least n characters. */
  async function waitForCommitted(n, timeout = 20000) {
    const end = Date.now() + timeout;
    for (;;) {
      const s = await session();
      if (s && s.committed >= n) return s;
      if (s && FINAL.includes(s.status)) throw new Error(`Run ended (${s.status}) before ${n} characters`);
      if (Date.now() > end) throw new Error(`Run did not reach ${n} characters: ${JSON.stringify(s && { status: s.status, committed: s.committed })}`);
      await sleep(80);
    }
  }

  /** Starts a run from the background, as the popup does. */
  async function start(page, text, extra) {
    const tabId = await tabIdOf(page);
    return bg((o) => PATBackground.startRun(o), Object.assign({ tabId, text }, extra || {}));
  }

  async function close() {
    await ctx.close().catch(() => {});
    for (const d of [extDir, userDir]) fs.rmSync(d, { recursive: true, force: true });
  }

  return { ctx, id, extDir, requests, errors, bg, worker, openPage, openTab, tabIdOf, setSettings, session, waitForStatus, waitForRun, waitForCommitted, start, close };
}

/** The text of any field: value for inputs, innerText for editable elements. */
async function fieldText(locator) {
  return locator.evaluate((el) => (el.value != null && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') ? el.value : el.innerText));
}

/** innerText adds a trailing newline after a final block or <br>; ignore it. */
function trimEnd(s) {
  return String(s).replace(/\n+$/, '');
}

/** Builds a .zip file (deflated entries) in memory: enough for .docx/.odt fixtures. */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const names = Object.keys(entries);
  for (const name of names) {
    const data = Buffer.from(entries[name]);
    const packed = zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5a21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5a21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, packed);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

/** A minimal Word document with the given paragraphs. */
function makeDocx(paragraphs) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body = paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${esc(p)}</w:t></w:r></w:p>`).join('');
  return makeZip({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body>${body}</w:body></w:document>`,
  });
}

/** A minimal OpenDocument text file with the given paragraphs. */
function makeOdt(paragraphs) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body = paragraphs.map((p) => `<text:p>${esc(p)}</text:p>`).join('');
  return makeZip({
    mimetype: 'application/vnd.oasis.opendocument.text',
    'content.xml':
      '<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
      'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2">' +
      `<office:body><office:text>${body}</office:text></office:body></office:document-content>`,
  });
}

module.exports = { launch, fieldText, trimEnd, makeZip, makeDocx, makeOdt, sleep, FIXTURES, EDITORS_BUNDLE, ROOT, EXT_SRC, FINAL };
