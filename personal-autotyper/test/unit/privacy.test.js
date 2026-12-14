'use strict';
// Static checks that back the privacy promise: nothing in the extension can send data anywhere,
// and it asks Chrome for no more access than it needs.

const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { EXT } = require('./helpers');

const files = fs.readdirSync(EXT).filter((f) => /\.(js|html|css|json)$/.test(f));
const source = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(EXT, f), 'utf8')]));

test('no code that can reach the network', () => {
  const banned = /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|RTCPeerConnection|\.src\s*=\s*['"`]https?:|new\s+Image\s*\(/;
  for (const [name, text] of Object.entries(source)) {
    const hit = text.match(banned);
    assert.equal(hit, null, `${name} contains ${hit && hit[0]}`);
  }
});

test('the only web addresses are XML namespace names, never loaded', () => {
  const allowed = new Set(['http://www.w3.org/2000/svg', 'http://schemas.openxmlformats.org/wordprocessingml/2006/main']);
  for (const [name, text] of Object.entries(source)) {
    for (const url of text.match(/https?:\/\/[^'"\s)<>`]+/g) || []) {
      assert.ok(allowed.has(url), `${name} mentions ${url}`);
    }
  }
});

test('pages load only their own scripts and styles', () => {
  for (const name of files.filter((f) => f.endsWith('.html'))) {
    const html = source[name];
    for (const [, src] of html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)) assert.ok(fs.existsSync(path.join(EXT, src)), `${name}: ${src}`);
    for (const [, href] of html.matchAll(/<link[^>]*\shref="([^"]+)"/g)) assert.ok(fs.existsSync(path.join(EXT, href)), `${name}: ${href}`);
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>\s*\S/, `${name} has no inline scripts`);
  }
});

test('manifest asks for the minimum', () => {
  const mf = JSON.parse(source['manifest.json']);
  assert.equal(mf.manifest_version, 3);
  assert.deepEqual(mf.permissions.slice().sort(), ['activeTab', 'contextMenus', 'scripting', 'storage', 'unlimitedStorage']);
  assert.equal(mf.host_permissions, undefined, 'no site access until you allow it');
  assert.deepEqual(mf.optional_host_permissions, ['<all_urls>']);
  assert.equal(mf.content_scripts, undefined, 'nothing runs on pages until you use it');
  assert.match(mf.content_security_policy.extension_pages, /script-src 'self'/);
  for (const p of ['tabs', 'history', 'cookies', 'webRequest', 'debugger', 'clipboardRead', 'identity']) {
    assert.ok(!mf.permissions.includes(p), p);
  }
});

test('every file the manifest and pages refer to exists', () => {
  const mf = JSON.parse(source['manifest.json']);
  const refs = [mf.background.service_worker, mf.action.default_popup, mf.options_ui.page]
    .concat(Object.values(mf.icons), Object.values(mf.action.default_icon));
  for (const ref of refs) assert.ok(fs.existsSync(path.join(EXT, ref)), ref);
  const bg = source['background.js'];
  for (const [, list] of bg.matchAll(/importScripts\(([^)]+)\)/g)) {
    for (const [, f] of list.matchAll(/'([^']+)'/g)) assert.ok(fs.existsSync(path.join(EXT, f)), f);
  }
  const content = bg.match(/CONTENT_FILES = \[([^\]]+)\]/)[1];
  for (const [, f] of content.matchAll(/'([^']+)'/g)) assert.ok(fs.existsSync(path.join(EXT, f)), f);
});
