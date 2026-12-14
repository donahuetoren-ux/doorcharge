'use strict';
// The Training Studio, step by step as a new user would go through it: add writing samples,
// record real typing, read the analysis, try the profile, manage profiles, then export and wipe.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, makeDocx, makeOdt, sleep } = require('./harness');

const SAMPLE = [
  'Morning everyone. A quick note before the planning meeting: I moved the review to Thursday, because two of us are out on Wednesday.',
  'If that clashes with anything, tell me today and I will find another slot. I would rather move it again than run it half empty.',
  'On the budget, nothing has changed since last week. We are still waiting on the final numbers from finance, which should land by Friday.',
  'Once they do, I will put together a short summary (one page, no more) so we can decide quickly. Thanks for your patience, as always.',
].join(' ');

const RECORD_TEXT =
  'I usually start the day with coffee and a quick look at my email. Then I make a list of the three things I really need to finish, ' +
  'and I try to do the hardest one first, before lunch. Most days that works.';

function rngFrom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Types with real key presses, human-ish timing, and a few typos fixed with Backspace. */
async function humanType(page, text, rng) {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (/[a-z]/.test(ch) && rng() < 0.035) {
      await page.keyboard.type(String.fromCharCode(97 + Math.floor(rng() * 26)));
      await page.waitForTimeout(150 + rng() * 150);
      await page.keyboard.press('Backspace');
      await page.waitForTimeout(60 + rng() * 40);
    }
    if (ch === '\n') await page.keyboard.press('Enter');
    else await page.keyboard.type(ch);
    let d = 40 + rng() * 60;
    if (ch === ' ' && rng() < 0.1) d += 200 + rng() * 300;
    if (/[.!?]/.test(ch)) d += 250 + rng() * 400;
    await page.waitForTimeout(d);
  }
}

describe('Training Studio', () => {
  let b;
  let page;
  let tmp;
  let base;

  before(async () => {
    b = await launch({ viewport: { width: 1280, height: 900 } });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pat-studio-'));
    base = `chrome-extension://${b.id}/training.html`;
    page = await b.ctx.newPage();
    page.on('pageerror', (e) => b.errors.push(`studio: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && b.errors.push(`studio console: ${m.text()}`));
  });

  after(async () => {
    const outside = b.requests.filter((r) => r.from.startsWith('chrome-extension://') && !/^(chrome-extension|data|blob):/.test(r.url));
    await b.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    assert.deepEqual(outside, [], 'the studio made no network requests');
    assert.deepEqual(b.errors, [], 'no page errors');
  });

  const toasts = () => page.locator('#toasts .toast').allTextContents();

  it('welcomes a new user with an empty profile', async () => {
    await page.goto(`${base}?welcome=1`);
    await page.locator('#welcome').waitFor();
    assert.equal(await page.locator('#welcomeTitle').textContent(), 'Welcome to Personal Autotyper');
    assert.equal(await page.locator('#ovTimingEmpty').isVisible(), true, 'explains there is no typing data yet');
  });

  it('switches between dark and light themes', async () => {
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    await page.locator('#sideTheme button[data-v="light"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    assert.equal((await b.bg(() => PATStorage.getSettings())).theme, 'light');
    await page.locator('#sideTheme button[data-v="dark"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  });

  it('adds a pasted writing sample', async () => {
    await page.goto(`${base}#samples`);
    await page.locator('#sampleTitle').fill('Team update');
    await page.locator('#sampleText').fill(SAMPLE);
    assert.match(await page.locator('#sampleCount').textContent(), /\d+ words/);
    await page.locator('#sampleAdd').click();
    await page.waitForFunction(() => document.querySelectorAll('#samplesList .list-row').length === 1);
    assert.match(await page.locator('#samplesList .list-row .lr-title').first().textContent(), /Team update/);
    assert.equal(await page.locator('#sampleText').inputValue(), '', 'the box is cleared');
  });

  it('imports .txt, .docx, .odt and .html files, and explains files it cannot read', async () => {
    const files = {
      'notes.txt': 'Plain text notes. Short, but they count.\n\nA second paragraph here.',
      'letter.docx': makeDocx(['Dear Alex,', 'Thanks for the quick reply. Tuesday works for me.', 'Best, Sam']),
      'essay.odt': makeOdt(['An essay in OpenDocument format.', 'It has two paragraphs.']),
      'post.html': '<!doctype html><html><body><h1>Blog post</h1><p>Written in HTML, <b>with</b> some markup.</p><script>ignored()</script></body></html>',
      'scan.pdf': '%PDF-1.4 not really',
    };
    const paths = Object.entries(files).map(([name, data]) => {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, data);
      return p;
    });
    await page.locator('#sampleFiles').setInputFiles(paths);
    await page.waitForFunction(() => document.querySelectorAll('#samplesList .list-row').length === 5, null, { timeout: 10000 });
    const t = (await toasts()).join(' | ');
    assert.match(t, /PDF files cannot be read/);

    const profile = await b.bg(() => PATStorage.getActiveProfile());
    const samples = await b.bg((id) => PATStorage.getSamples(id), profile.id);
    const byTitle = Object.fromEntries(samples.map((s) => [s.title, s.text]));
    assert.equal(byTitle.letter, 'Dear Alex,\n\nThanks for the quick reply. Tuesday works for me.\n\nBest, Sam');
    assert.equal(byTitle.essay, 'An essay in OpenDocument format.\n\nIt has two paragraphs.');
    assert.match(byTitle.post, /Blog post/);
    assert.match(byTitle.post, /Written in HTML, with some markup\./);
    assert.doesNotMatch(byTitle.post, /ignored/);
    assert.equal(byTitle.notes, files['notes.txt']);
    assert.equal(profile.counts.samples, 5);
  });

  it('shows and deletes a sample (after asking)', async () => {
    const row = page.locator('#samplesList .list-row', { hasText: 'notes' });
    await row.locator('button', { hasText: 'View' }).click();
    await row.locator('.lr-preview').waitFor();
    assert.match(await row.locator('.lr-preview').textContent(), /Plain text notes/);
    await row.locator('button[aria-label^="Delete"], button:has-text("Delete")').first().click();
    await page.locator('#confirmDialog[open]').waitFor();
    await page.locator('#confirmOk').click();
    await page.waitForFunction(() => document.querySelectorAll('#samplesList .list-row').length === 4);
  });

  it('records real typing in the studio and learns from it', async () => {
    await page.goto(`${base}#record`);
    await page.locator('#recArea').click();
    await humanType(page, RECORD_TEXT, rngFrom(7));
    await sleep(300);
    assert.equal(await page.locator('#recArea').inputValue(), RECORD_TEXT);
    assert.match(await page.locator('#recChars').textContent(), /\d/);
    assert.notEqual(await page.locator('#recBs').textContent(), '0', 'backspaces were counted');
    await page.locator('#recSave').click();
    await page.waitForFunction(() => document.querySelectorAll('#recList .list-row').length === 1, null, { timeout: 15000 });
    assert.equal(await page.locator('#recArea').inputValue(), '', 'ready for another recording');

    const recs = await b.bg(async () => PATStorage.getRecordings((await PATStorage.getActiveProfile()).id));
    assert.equal(recs.length, 1);
    assert.equal(recs[0].finalText, RECORD_TEXT);
    assert.ok(recs[0].events.length >= RECORD_TEXT.length, 'every keystroke was recorded');
    const profile = await b.bg(() => PATStorage.getActiveProfile());
    assert.ok(profile.timing && profile.timing.typedChars > 100, 'typing rhythm was analysed');
    assert.ok(profile.model.overallWpm > 20, `learned a pace: ${profile.model.overallWpm} WPM`);
  });

  it('shows the analysis: headline pace, numbers and charts with tooltips and tables', async () => {
    await page.goto(`${base}#overview`);
    await page.waitForFunction(() => document.querySelectorAll('.chart-card').length >= 10);
    const hero = Number(await page.locator('#heroWpm').textContent());
    assert.ok(hero > 20, `hero shows the pace: ${hero}`);
    assert.equal(await page.locator('#ovKpis .kpi').count(), 8);
    assert.equal(await page.locator('#ovStyleKpis .kpi').count(), 6);
    assert.equal(await page.locator('#welcome').isVisible(), false, 'the welcome card goes away once trained');

    const hit = page.locator('.chart-card .hit').first();
    await hit.hover();
    await page.locator('#tooltip').waitFor({ state: 'visible' });
    assert.ok((await page.locator('#tooltip').textContent()).length > 0);
    await page.locator('.chart-card .hit').nth(1).focus();
    assert.ok(await page.locator('#tooltip').isVisible(), 'tooltips also work from the keyboard');

    const card = page.locator('.chart-card').first();
    await card.locator('button', { hasText: 'Table' }).click();
    assert.ok((await card.locator('tbody tr').count()) > 0, 'every chart has a table view');
    await card.locator('button', { hasText: 'Chart' }).click();
    assert.equal(await card.locator('svg').count() > 0, true);
  });

  it('test drive types the profile into a plain and a rich box, exactly', async () => {
    await b.bg(() => PATStorage.saveSettings({ speedMode: 'custom', customWpm: 220 }));
    await page.goto(`${base}#testdrive`);
    const text = 'Hello there. This is a quick test drive!\nSecond line, with a comma.';
    await page.locator('#tdText').fill(text);
    await page.locator('#tdStart').click();
    await page.waitForFunction(() => /^Done/.test(document.querySelector('#tdState').textContent), null, { timeout: 60000 });
    assert.equal(await page.locator('#tdOut').inputValue(), text);

    await page.locator('#tdKind button[data-v="rich"]').click();
    await page.locator('#tdStart').click();
    await page.waitForFunction(() => /^Done/.test(document.querySelector('#tdState').textContent), null, { timeout: 60000 });
    const rich = await page.locator('#tdRich').evaluate((n) => n.innerText);
    assert.equal(rich.replace(/\n+$/, ''), text);
  });

  it('test drive pauses when you type, and Esc stops it', async () => {
    await page.locator('#tdText').fill('A longer line for the pause test, so it is still typing when a key is pressed. '.repeat(2));
    await page.locator('#tdStart').click();
    await sleep(500);
    await page.keyboard.press('a');
    await page.waitForFunction(() => /Paused/.test(document.querySelector('#tdState').textContent));
    await page.locator('#tdPause').click();
    await page.waitForFunction(() => /Typing/.test(document.querySelector('#tdState').textContent));
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => /Stopped/.test(document.querySelector('#tdState').textContent));
    assert.equal(await page.locator('#tdStart').isEnabled(), true);
    await b.bg(() => PATStorage.saveSettings({ speedMode: 'profile' }));
  });

  it('creates, renames, exports, imports and deletes profiles', async () => {
    await page.goto(`${base}#profiles`);
    await page.locator('#profNew').click();
    await page.locator('.pc-title-input').fill('Work email');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.pcard .pc-title')).some((n) => n.textContent === 'Work email'));
    assert.equal(await page.locator('.pcard.active .pc-title').textContent(), 'Work email', 'a new profile becomes the active one');

    const first = page.locator('.pcard').first();
    const firstName = await first.locator('.pc-title').textContent();
    const download = page.waitForEvent('download');
    await first.locator('button', { hasText: 'Export' }).click();
    const file = path.join(tmp, (await download).suggestedFilename());
    await (await download).saveAs(file);
    const exported = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(exported.profile.name, firstName);
    assert.equal(exported.samples.length, 4);
    assert.equal(exported.recordings.length, 1);

    await page.locator('#profImportFile').setInputFiles(file);
    await page.waitForFunction(() => document.querySelectorAll('.pcard').length === 3, null, { timeout: 10000 });
    const names = await page.locator('.pcard .pc-title').allTextContents();
    assert.ok(names.includes(`${firstName} (imported)`), `imported copy is named apart: ${names}`);

    const imported = page.locator('.pcard', { hasText: '(imported)' });
    await imported.locator('button', { hasText: 'Delete' }).click();
    await page.locator('#confirmOk').click();
    await page.waitForFunction(() => document.querySelectorAll('.pcard').length === 2);
  });

  it('privacy page: shows what is stored, exports everything, and wipes it', async () => {
    await page.goto(`${base}#privacy`);
    await page.waitForFunction(() => /\d/.test(document.querySelector('#pvBytes').textContent));
    const counts = await page.locator('#pvCounts').innerText();
    assert.match(counts, /Profiles\s+2/);
    assert.match(counts, /Writing samples\s+4/);
    assert.match(counts, /Typing recordings\s+1/);

    const download = page.waitForEvent('download');
    await page.locator('#pvExport').click();
    const file = path.join(tmp, (await download).suggestedFilename());
    await (await download).saveAs(file);
    assert.match(path.basename(file), /^personal-autotyper-backup-\d{4}-\d{2}-\d{2}\.json$/);
    const bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(bundle.format, 'personal-autotyper-backup');
    assert.equal(bundle.profiles.length, 2);

    await page.locator('#pvWipe').click();
    await page.locator('#confirmOk').click();
    // (waitForFunction does not await async predicates, so poll from here.)
    let left = null;
    for (let i = 0; i < 50; i++) {
      left = await b.bg(async () => {
        const profiles = await PATStorage.listProfiles();
        return { profiles: profiles.length, samples: (await PATStorage.getSamples(profiles[0].id)).length };
      });
      if (left.profiles === 1) break;
      await sleep(100);
    }
    assert.deepEqual(left, { profiles: 1, samples: 0 });
    await page.waitForFunction(() => /Profiles\s+1/.test(document.querySelector('#pvCounts').innerText));
  });
});
