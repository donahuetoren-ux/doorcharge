/*
 * Personal Autotyper · storage.js
 *
 * Local persistence on top of chrome.storage.local. Nothing here leaves the
 * browser: profiles, writing samples, typing recordings, settings and the
 * popup draft are stored on this computer only.
 *
 * Layout
 *   pat.meta                 { schema, activeProfileId, profileOrder: [ids] }
 *   pat.settings             settings (engine + interface)
 *   pat.profile.<id>         profile: name, learned style/timing, model, quality
 *   pat.samples.<id>         [{ id, title, text, source, addedAt, words, chars }]
 *   pat.recordings.<id>      [{ id, title, mode, createdAt, durationMs, events, finalText, summary }]
 *   pat.draft                { text, updatedAt }
 *   pat.lastRun              summary of the last typing run
 */
(function (root, factory) {
  'use strict';
  const api = factory(root);
  root.PATStorage = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const SCHEMA = 1;
  const KEYS = {
    meta: 'pat.meta',
    settings: 'pat.settings',
    draft: 'pat.draft',
    lastRun: 'pat.lastRun',
    profile: (id) => `pat.profile.${id}`,
    samples: (id) => `pat.samples.${id}`,
    recordings: (id) => `pat.recordings.${id}`,
  };
  const EXPORT_FORMAT = 'personal-autotyper-profile';
  const PROFILE_COLORS = ['#8b7cff', '#4fb3ff', '#3dd68c', '#f5b454', '#ff7a9a', '#5ee0d1', '#c58bff', '#ff9f5a'];

  const Engine = () => root.PATEngine;
  const Learning = () => root.PATLearning;

  /** Settings shared by the engine, content script and interface. */
  const DEFAULT_SETTINGS = Object.assign(
    {},
    root.PATEngine
      ? root.PATEngine.DEFAULT_SETTINGS
      : {
          speedMode: 'profile',
          customWpm: 60,
          variation: 1,
          pauseIntensity: 1,
          sentencePause: 1,
          paragraphPause: 1,
          corrections: true,
          correctionRate: 1,
          typingMode: 'char',
          keyEvents: true,
          newlineMode: 'paragraph',
        },
    {
      countdown: 3, // seconds before typing starts
      showOverlay: true, // on-page progress panel
      pauseOnInteract: true, // your own typing or clicking pauses the run
      pauseOnHidden: true, // pause while the tab is in the background
      closePopupOnStart: true,
      theme: 'dark', // 'dark' | 'light' | 'system'
    }
  );
  delete DEFAULT_SETTINGS.burstRatio;

  /* ------------------------------------------------------------------ *
   * chrome.storage wrappers (promise based; injectable for tests)
   * ------------------------------------------------------------------ */

  let area = null;
  function storageArea() {
    if (area) return area;
    if (root.chrome && root.chrome.storage && root.chrome.storage.local) return root.chrome.storage.local;
    throw new Error('chrome.storage is not available');
  }

  async function get(keys) {
    return (await storageArea().get(keys)) || {};
  }

  async function set(items) {
    await storageArea().set(items);
  }

  async function remove(keys) {
    await storageArea().remove(keys);
  }

  function uid() {
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function countWords(text) {
    const m = String(text || '').match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu);
    return m ? m.length : 0;
  }

  function charLength(text) {
    return Engine() ? Engine().graphemes(String(text || '')).length : Array.from(String(text || '')).length;
  }

  /* ------------------------------------------------------------------ *
   * Meta, settings, draft
   * ------------------------------------------------------------------ */

  async function getMeta() {
    const { [KEYS.meta]: meta } = await get(KEYS.meta);
    return meta && meta.schema ? meta : null;
  }

  async function saveMeta(meta) {
    await set({ [KEYS.meta]: meta });
  }

  function blankProfile(name, index) {
    const now = Date.now();
    return {
      id: uid(),
      name: String(name || 'My profile').slice(0, 60),
      color: PROFILE_COLORS[(index || 0) % PROFILE_COLORS.length],
      createdAt: now,
      updatedAt: now,
      trainedAt: null,
      counts: { samples: 0, sampleWords: 0, recordings: 0, typedChars: 0 },
      style: null,
      timing: null,
      model: Engine() ? Engine().normalizeModel(null) : null,
      quality: Learning() ? Learning().profileQuality(null, null) : { overall: 0, label: 'Untrained', tips: [] },
    };
  }

  let initPromise = null;
  /** Creates the first profile and default settings on first run; safe to call often. */
  function init() {
    if (!initPromise) {
      initPromise = (async () => {
        let meta = await getMeta();
        if (!meta) {
          const profile = blankProfile('My typing', 0);
          meta = { schema: SCHEMA, activeProfileId: profile.id, profileOrder: [profile.id], createdAt: Date.now() };
          await set({ [KEYS.profile(profile.id)]: profile, [KEYS.meta]: meta });
        }
        const { [KEYS.settings]: settings } = await get(KEYS.settings);
        if (!settings) await set({ [KEYS.settings]: Object.assign({}, DEFAULT_SETTINGS) });
        return meta;
      })().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    return initPromise;
  }

  /** The profile index; rebuilt if another page (the studio's "Delete everything") just cleared it. */
  async function ensureMeta() {
    await init();
    let meta = await getMeta();
    if (!meta) {
      initPromise = null;
      await init();
      meta = await getMeta();
    }
    return meta;
  }

  function sanitizeSettings(s) {
    const out = Object.assign({}, DEFAULT_SETTINGS, s || {});
    if (Engine()) {
      const e = Engine().normalizeSettings(out);
      for (const k of Object.keys(Engine().DEFAULT_SETTINGS)) if (k !== 'burstRatio') out[k] = e[k];
    }
    out.countdown = Math.max(0, Math.min(10, Math.round(Number(out.countdown) || 0)));
    for (const k of ['showOverlay', 'pauseOnInteract', 'pauseOnHidden', 'closePopupOnStart']) out[k] = !!out[k];
    if (!['dark', 'light', 'system'].includes(out.theme)) out.theme = 'dark';
    return out;
  }

  async function getSettings() {
    await init();
    const { [KEYS.settings]: s } = await get(KEYS.settings);
    return sanitizeSettings(s);
  }

  async function saveSettings(patch) {
    const next = sanitizeSettings(Object.assign(await getSettings(), patch || {}));
    await set({ [KEYS.settings]: next });
    return next;
  }

  async function resetSettings() {
    const theme = (await getSettings()).theme;
    const next = sanitizeSettings(Object.assign({}, DEFAULT_SETTINGS, { theme }));
    await set({ [KEYS.settings]: next });
    return next;
  }

  async function getDraft() {
    const { [KEYS.draft]: d } = await get(KEYS.draft);
    return d && typeof d.text === 'string' ? d : { text: '', updatedAt: 0 };
  }

  async function saveDraft(text) {
    const d = { text: String(text || ''), updatedAt: Date.now() };
    await set({ [KEYS.draft]: d });
    return d;
  }

  async function getLastRun() {
    const { [KEYS.lastRun]: r } = await get(KEYS.lastRun);
    return r || null;
  }

  async function saveLastRun(run) {
    await set({ [KEYS.lastRun]: Object.assign({}, run, { at: Date.now() }) });
  }

  /* ------------------------------------------------------------------ *
   * Profiles
   * ------------------------------------------------------------------ */

  async function listProfiles() {
    const current = await ensureMeta();
    const keys = current.profileOrder.map(KEYS.profile);
    const data = await get(keys);
    return current.profileOrder.map((id) => data[KEYS.profile(id)]).filter(Boolean);
  }

  async function getProfile(id) {
    if (!id) return null;
    const { [KEYS.profile(id)]: p } = await get(KEYS.profile(id));
    return p || null;
  }

  async function getActiveProfile() {
    const meta = await ensureMeta();
    let profile = await getProfile(meta.activeProfileId);
    if (!profile) {
      const all = await listProfiles();
      profile = all[0];
      if (!profile) {
        profile = blankProfile('My typing', 0);
        meta.profileOrder = [profile.id];
        await set({ [KEYS.profile(profile.id)]: profile });
      }
      meta.activeProfileId = profile.id;
      await saveMeta(meta);
    }
    return profile;
  }

  async function setActiveProfile(id) {
    const meta = await ensureMeta();
    if (!meta.profileOrder.includes(id)) throw new Error('Profile not found');
    meta.activeProfileId = id;
    await saveMeta(meta);
    return getProfile(id);
  }

  async function saveProfile(profile) {
    profile.updatedAt = Date.now();
    await set({ [KEYS.profile(profile.id)]: profile });
    return profile;
  }

  async function createProfile(name) {
    const meta = await ensureMeta();
    const profile = blankProfile(name || `Profile ${meta.profileOrder.length + 1}`, meta.profileOrder.length);
    meta.profileOrder.push(profile.id);
    await set({ [KEYS.profile(profile.id)]: profile, [KEYS.meta]: meta });
    return profile;
  }

  async function renameProfile(id, name) {
    const profile = await getProfile(id);
    if (!profile) throw new Error('Profile not found');
    profile.name = String(name || '').trim().slice(0, 60) || profile.name;
    return saveProfile(profile);
  }

  async function duplicateProfile(id) {
    const source = await getProfile(id);
    if (!source) throw new Error('Profile not found');
    const meta = await ensureMeta();
    const copy = JSON.parse(JSON.stringify(source));
    copy.id = uid();
    copy.name = `${source.name} copy`.slice(0, 60);
    copy.color = PROFILE_COLORS[meta.profileOrder.length % PROFILE_COLORS.length];
    copy.createdAt = copy.updatedAt = Date.now();
    const [samples, recordings] = await Promise.all([getSamples(id), getRecordings(id)]);
    meta.profileOrder.push(copy.id);
    await set({
      [KEYS.profile(copy.id)]: copy,
      [KEYS.samples(copy.id)]: samples,
      [KEYS.recordings(copy.id)]: recordings,
      [KEYS.meta]: meta,
    });
    return copy;
  }

  async function deleteProfile(id) {
    const meta = await ensureMeta();
    if (meta.profileOrder.length <= 1) throw new Error('You need at least one profile. Reset it instead.');
    meta.profileOrder = meta.profileOrder.filter((p) => p !== id);
    if (meta.activeProfileId === id) meta.activeProfileId = meta.profileOrder[0];
    await saveMeta(meta);
    await remove([KEYS.profile(id), KEYS.samples(id), KEYS.recordings(id)]);
    return meta.activeProfileId;
  }

  /** Clears samples, recordings and everything learned; the profile returns to the baseline typist. */
  async function resetProfile(id) {
    const profile = await getProfile(id);
    if (!profile) throw new Error('Profile not found');
    const fresh = blankProfile(profile.name);
    Object.assign(profile, {
      trainedAt: null,
      counts: fresh.counts,
      style: null,
      timing: null,
      model: fresh.model,
      quality: fresh.quality,
    });
    await remove([KEYS.samples(id), KEYS.recordings(id)]);
    return saveProfile(profile);
  }

  /* ------------------------------------------------------------------ *
   * Writing samples and recordings
   * ------------------------------------------------------------------ */

  async function getSamples(profileId) {
    const { [KEYS.samples(profileId)]: s } = await get(KEYS.samples(profileId));
    return Array.isArray(s) ? s : [];
  }

  async function addSamples(profileId, items) {
    const list = await getSamples(profileId);
    const added = [];
    for (const item of items || []) {
      const text = String(item.text || '').replace(/\r\n?/g, '\n');
      if (!text.trim()) continue;
      const sample = {
        id: uid(),
        title: String(item.title || text.trim().split('\n')[0].slice(0, 48) || 'Untitled').slice(0, 80),
        text,
        source: item.source || 'paste',
        addedAt: Date.now(),
        words: countWords(text),
        chars: charLength(text),
      };
      list.push(sample);
      added.push(sample);
    }
    await set({ [KEYS.samples(profileId)]: list });
    return added;
  }

  async function deleteSample(profileId, sampleId) {
    const list = (await getSamples(profileId)).filter((s) => s.id !== sampleId);
    await set({ [KEYS.samples(profileId)]: list });
    return list;
  }

  async function getRecordings(profileId) {
    const { [KEYS.recordings(profileId)]: r } = await get(KEYS.recordings(profileId));
    return Array.isArray(r) ? r : [];
  }

  async function addRecording(profileId, rec) {
    const list = await getRecordings(profileId);
    const recording = {
      id: uid(),
      title: String(rec.title || 'Typing session').slice(0, 80),
      mode: rec.mode === 'copy' ? 'copy' : 'free',
      prompt: rec.prompt ? String(rec.prompt).slice(0, 2000) : null,
      createdAt: Date.now(),
      durationMs: Math.round(rec.durationMs || 0),
      events: rec.events || [],
      finalText: String(rec.finalText || ''),
      summary: rec.summary || null,
    };
    list.push(recording);
    await set({ [KEYS.recordings(profileId)]: list });
    return recording;
  }

  async function deleteRecording(profileId, recordingId) {
    const list = (await getRecordings(profileId)).filter((r) => r.id !== recordingId);
    await set({ [KEYS.recordings(profileId)]: list });
    return list;
  }

  /**
   * Re-analyses everything stored for a profile and rebuilds its model.
   * Free-writing recordings also count as writing samples.
   */
  async function rebuildProfile(profileId) {
    const L = Learning();
    if (!L) throw new Error('learning-engine.js is not loaded');
    const profile = await getProfile(profileId);
    if (!profile) throw new Error('Profile not found');
    const [samples, recordings] = await Promise.all([getSamples(profileId), getRecordings(profileId)]);
    const styleSources = samples.map((s) => s.text).concat(recordings.filter((r) => r.mode === 'free').map((r) => r.finalText));
    const style = L.analyzeSamples(styleSources);
    const timing = L.analyzeRecordings(recordings);
    const model = L.buildModel(style, timing);
    const quality = L.profileQuality(style, timing);
    // Large or rebuildable parts are kept out of the stored analysis.
    const storedStyle = style ? Object.assign({}, style, { vocabulary: undefined }) : null;
    const storedTiming = timing ? Object.assign({}, timing, { calibration: undefined }) : null;
    Object.assign(profile, {
      style: storedStyle ? JSON.parse(JSON.stringify(storedStyle)) : null,
      timing: storedTiming ? JSON.parse(JSON.stringify(storedTiming)) : null,
      model,
      quality,
      trainedAt: samples.length || recordings.length ? Date.now() : null,
      counts: {
        samples: samples.length,
        sampleWords: samples.reduce((a, s) => a + (s.words || 0), 0),
        recordings: recordings.length,
        typedChars: timing ? timing.typedChars : 0,
      },
    });
    return saveProfile(profile);
  }

  /* ------------------------------------------------------------------ *
   * Import / export
   * ------------------------------------------------------------------ */

  async function exportProfile(profileId) {
    const profile = await getProfile(profileId);
    if (!profile) throw new Error('Profile not found');
    const [samples, recordings] = await Promise.all([getSamples(profileId), getRecordings(profileId)]);
    return { format: EXPORT_FORMAT, version: SCHEMA, exportedAt: new Date().toISOString(), profile, samples, recordings };
  }

  async function importProfile(data) {
    const obj = typeof data === 'string' ? JSON.parse(data) : data;
    if (!obj || obj.format !== EXPORT_FORMAT || !obj.profile) throw new Error('This file is not a Personal Autotyper profile export.');
    const meta = await ensureMeta();
    const profile = Object.assign(blankProfile(obj.profile.name, meta.profileOrder.length), obj.profile);
    profile.id = uid();
    profile.name = String(obj.profile.name || 'Imported profile').slice(0, 60);
    const taken = new Set((await listProfiles()).map((p) => p.name));
    if (taken.has(profile.name)) {
      let n = 1;
      let name = `${profile.name.slice(0, 48)} (imported)`;
      while (taken.has(name)) name = `${profile.name.slice(0, 44)} (imported ${++n})`;
      profile.name = name;
    }
    profile.model = Engine() ? Engine().normalizeModel(profile.model) : profile.model;
    profile.updatedAt = Date.now();
    const samples = Array.isArray(obj.samples) ? obj.samples.filter((s) => s && typeof s.text === 'string') : [];
    const recordings = Array.isArray(obj.recordings) ? obj.recordings.filter((r) => r && Array.isArray(r.events)) : [];
    meta.profileOrder.push(profile.id);
    await set({
      [KEYS.profile(profile.id)]: profile,
      [KEYS.samples(profile.id)]: samples,
      [KEYS.recordings(profile.id)]: recordings,
      [KEYS.meta]: meta,
    });
    return profile;
  }

  /** Removes every piece of data the extension stores. */
  async function wipeAll() {
    const all = await get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith('pat.'));
    if (keys.length) await remove(keys);
    initPromise = null;
    await init();
  }

  async function bytesInUse() {
    const a = storageArea();
    if (typeof a.getBytesInUse === 'function') return a.getBytesInUse(null);
    return JSON.stringify(await get(null)).length;
  }

  /** Calls back on changes to extension data: callback({ settings?, profiles?, draft?, lastRun? }). */
  function onChange(callback) {
    if (!(root.chrome && root.chrome.storage && root.chrome.storage.onChanged)) return () => {};
    const listener = (changes, areaName) => {
      if (areaName !== 'local') return;
      const out = {};
      for (const [key, change] of Object.entries(changes)) {
        if (key === KEYS.settings) out.settings = sanitizeSettings(change.newValue);
        else if (key === KEYS.draft) out.draft = change.newValue;
        else if (key === KEYS.lastRun) out.lastRun = change.newValue;
        else if (key === KEYS.meta || key.startsWith('pat.profile.')) out.profiles = true;
        else if (key.startsWith('pat.samples.') || key.startsWith('pat.recordings.')) out.training = true;
      }
      if (Object.keys(out).length) callback(out);
    };
    root.chrome.storage.onChanged.addListener(listener);
    return () => root.chrome.storage.onChanged.removeListener(listener);
  }

  return {
    SCHEMA,
    KEYS,
    DEFAULT_SETTINGS,
    EXPORT_FORMAT,
    /** Tests can supply an object with get/set/remove/getBytesInUse. */
    _useArea(a) {
      area = a;
      initPromise = null;
    },
    init,
    getSettings,
    saveSettings,
    resetSettings,
    sanitizeSettings,
    getDraft,
    saveDraft,
    getLastRun,
    saveLastRun,
    listProfiles,
    getProfile,
    getActiveProfile,
    setActiveProfile,
    saveProfile,
    createProfile,
    renameProfile,
    duplicateProfile,
    deleteProfile,
    resetProfile,
    getSamples,
    addSamples,
    deleteSample,
    getRecordings,
    addRecording,
    deleteRecording,
    rebuildProfile,
    exportProfile,
    importProfile,
    wipeAll,
    bytesInUse,
    onChange,
  };
});
