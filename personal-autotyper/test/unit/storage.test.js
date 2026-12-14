'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Store, Engine, memoryArea, planToRecording, PROSE } = require('./helpers');

function fresh() {
  const area = memoryArea();
  Store._useArea(area);
  return area;
}

test('init creates one profile and default settings, once', async () => {
  const area = fresh();
  await Store.init();
  await Store.init();
  const profiles = await Store.listProfiles();
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0].name, 'My typing');
  assert.equal((await Store.getActiveProfile()).id, profiles[0].id);
  const settings = await Store.getSettings();
  assert.equal(settings.theme, 'dark');
  assert.equal(settings.countdown, 3);
  assert.ok(Object.keys(area.data).every((k) => k.startsWith('pat.')), 'every key is namespaced');
});

test('settings are merged and sanitized', async () => {
  fresh();
  const s = await Store.saveSettings({ customWpm: 999, theme: 'neon', countdown: 99, typingMode: 'word', pauseOnHidden: 0 });
  assert.equal(s.customWpm, 300);
  assert.equal(s.theme, 'dark');
  assert.equal(s.countdown, 10);
  assert.equal(s.typingMode, 'word');
  assert.equal(s.pauseOnHidden, false);
  assert.equal((await Store.getSettings()).typingMode, 'word');
  const reset = await Store.resetSettings();
  assert.equal(reset.typingMode, 'char');
});

test('profiles can be created, renamed, duplicated, switched and deleted', async () => {
  fresh();
  const first = await Store.getActiveProfile();
  const work = await Store.createProfile('Work');
  assert.equal((await Store.listProfiles()).length, 2);
  await Store.renameProfile(work.id, '  Work email  ');
  assert.equal((await Store.getProfile(work.id)).name, 'Work email');
  await Store.addSamples(work.id, [{ text: 'Dear team, thanks for your patience.' }]);
  const copy = await Store.duplicateProfile(work.id);
  assert.equal(copy.name, 'Work email copy');
  assert.equal((await Store.getSamples(copy.id)).length, 1, 'samples are copied');
  await Store.setActiveProfile(work.id);
  assert.equal((await Store.getActiveProfile()).id, work.id);
  const nowActive = await Store.deleteProfile(work.id);
  assert.notEqual(nowActive, work.id, 'another profile becomes active');
  assert.equal(await Store.getProfile(work.id), null);
  assert.deepEqual(await Store.getSamples(work.id), [], 'its samples are removed too');
  await Store.deleteProfile(copy.id);
  await assert.rejects(() => Store.deleteProfile(first.id), /at least one profile/);
});

test('samples are counted and empty ones skipped', async () => {
  fresh();
  const p = await Store.getActiveProfile();
  const added = await Store.addSamples(p.id, [{ text: 'Hello world. This is me.', title: 'Hi' }, { text: '   ' }, { text: 'Line one\r\nLine two' }]);
  assert.equal(added.length, 2);
  assert.equal(added[0].words, 5);
  assert.equal(added[0].title, 'Hi');
  assert.equal(added[1].text, 'Line one\nLine two', 'line endings are normalized');
  assert.equal(added[1].title, 'Line one', 'untitled samples take their first line');
  const left = await Store.deleteSample(p.id, added[0].id);
  assert.equal(left.length, 1);
});

test('rebuildProfile learns from samples and recordings', async () => {
  fresh();
  const p = await Store.getActiveProfile();
  await Store.addSamples(p.id, [{ text: PROSE }]);
  const truth = Engine.normalizeModel({ wpm: 70, errors: { rate: 0.03 } });
  for (const seed of [1, 2, 3]) {
    const rec = planToRecording(PROSE, truth, {}, seed);
    await Store.addRecording(p.id, Object.assign(rec, { title: `Run ${seed}`, mode: seed === 3 ? 'copy' : 'free' }));
  }
  const built = await Store.rebuildProfile(p.id);
  assert.ok(built.style && built.timing, 'style and timing are analyzed');
  assert.equal(built.counts.samples, 1);
  assert.equal(built.counts.recordings, 3);
  assert.ok(built.counts.typedChars > 900);
  assert.ok(built.trainedAt > 0);
  assert.notEqual(built.quality.label, 'Untrained');
  assert.notEqual(built.model.wpm, Engine.DEFAULT_MODEL.wpm);
  // Free-writing recordings count as writing samples; copied passages do not.
  assert.ok(built.style.counts.paragraphs >= 3);
  assert.equal(built.style.vocabulary, undefined, 'large rebuildable parts are not stored');
  const reset = await Store.resetProfile(p.id);
  assert.equal(reset.style, null);
  assert.equal(reset.timing, null);
  assert.equal(reset.quality.label, 'Untrained');
  assert.deepEqual(await Store.getSamples(p.id), []);
  assert.deepEqual(await Store.getRecordings(p.id), []);
});

test('export and import round-trip a profile with its data', async () => {
  fresh();
  const p = await Store.getActiveProfile();
  await Store.addSamples(p.id, [{ text: PROSE }]);
  await Store.addRecording(p.id, planToRecording(PROSE, null, {}, 4));
  await Store.rebuildProfile(p.id);
  const data = await Store.exportProfile(p.id);
  assert.equal(data.format, Store.EXPORT_FORMAT);
  const json = JSON.stringify(data);
  const imported = await Store.importProfile(json);
  assert.notEqual(imported.id, p.id);
  assert.equal(imported.name, 'My typing (imported)');
  assert.equal((await Store.getSamples(imported.id)).length, 1);
  assert.equal((await Store.getRecordings(imported.id)).length, 1);
  assert.equal((await Store.importProfile(json)).name, 'My typing (imported 2)');
  await assert.rejects(() => Store.importProfile({ format: 'something-else' }), /not a Personal Autotyper profile/);
});

test('wipeAll removes everything and starts fresh', async () => {
  const area = fresh();
  const p = await Store.getActiveProfile();
  await Store.addSamples(p.id, [{ text: PROSE }]);
  await Store.saveDraft('draft text');
  await Store.saveSettings({ theme: 'light' });
  await Store.wipeAll();
  const profiles = await Store.listProfiles();
  assert.equal(profiles.length, 1);
  assert.notEqual(profiles[0].id, p.id);
  assert.equal((await Store.getSettings()).theme, 'dark');
  assert.equal((await Store.getDraft()).text, '');
  assert.ok(!Object.keys(area.data).some((k) => k.includes(p.id)));
});

test('draft, last run and storage size', async () => {
  fresh();
  assert.deepEqual(await Store.getDraft(), { text: '', updatedAt: 0 });
  await Store.saveDraft('Hello');
  assert.equal((await Store.getDraft()).text, 'Hello');
  assert.equal(await Store.getLastRun(), null);
  await Store.saveLastRun({ status: 'done', chars: 10 });
  const last = await Store.getLastRun();
  assert.equal(last.status, 'done');
  assert.ok(last.at > 0);
  assert.ok((await Store.bytesInUse()) > 0);
  assert.equal(typeof Store.onChange(() => {}), 'function', 'safe without chrome.storage');
});

test('keeps working when another page has just deleted everything', async () => {
  const area = fresh();
  await Store.init();
  await Store.createProfile('Second');
  // What "Delete everything" in the Training Studio does, seen from the popup or the background.
  for (const k of Object.keys(area.data)) delete area.data[k];
  const active = await Store.getActiveProfile();
  assert.equal(active.name, 'My typing');
  assert.equal((await Store.listProfiles()).length, 1);
  await Store.createProfile('After the wipe');
  assert.deepEqual((await Store.listProfiles()).map((p) => p.name), ['My typing', 'After the wipe']);
});
