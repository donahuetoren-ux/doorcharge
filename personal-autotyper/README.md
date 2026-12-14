# Personal Autotyper

A Chrome extension that learns how you type, then types text into any field on a web page the way you would: your speed, your rhythm, your pauses between words, sentences and paragraphs, and the occasional typo fixed with Backspace.

It learns from your own writing and from typing you record in its Training Studio. Everything it learns stays on your computer.

## Install

1. Download this repository (Code → Download ZIP, then unzip it), or clone it.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the `personal-autotyper/extension` folder.
5. Pin it: click the puzzle-piece icon in the toolbar, then the pin next to Personal Autotyper.

The Training Studio opens on first install. The extension needs Chrome 110 or later.

## Quick start

1. **Train it (5 minutes).** In the Training Studio, paste or import a few things you wrote, then record yourself typing for 2–3 minutes. The more you give it, the closer it gets (the profile strength meter shows how far along you are).
2. **Click into a text field** on any web page.
3. **Open the popup**, paste the text you want typed, and press **Start typing**.

You can also press Start first and then click the field you want; the extension waits for your click. Press **Esc** at any time to stop.

## Using it

### The popup

- **Type tab:** shows which field it will type into, a box for your text with a word count and time estimate, the typing mode (character by character, or word by word), and the speed. While typing it shows progress, current WPM, time left and corrections made, with Pause/Resume and Stop.
- **Settings tab:** speed and behavior (see below).
- **Training tab:** profile strength, key numbers, and buttons to add a sample, record typing, or open the Training Studio.
- **Profile switcher** (top left): pick which typing profile to use.

### Other ways to start and stop

| Action | How |
|---|---|
| Start typing your saved text, or pause / resume | **Alt+Shift+K** |
| Stop | **Alt+Shift+X**, or **Esc** on the page |
| Type into a specific field | Right-click the field → **Type my saved text here** |

"Saved text" is whatever you last put in the popup's text box. You can change the shortcuts at `chrome://extensions/shortcuts`.

While it types, a small panel in the corner of the page shows progress, with pause and stop buttons. If you type or click on the page yourself, it pauses so you can take over (you can turn this off).

### Training Studio

Open it from the popup (Training tab → Open Training Studio), or from `chrome://extensions` → Personal Autotyper → Extension options.

- **Overview:** your learned speed, rhythm and pause habits, how often you make and fix typos, and your writing style (sentence and paragraph length, punctuation habits, tone, vocabulary). Every chart can be switched to a table.
- **Writing samples:** paste text or import files: `.txt`, `.md`, `.html`, `.rtf`, `.docx`, `.odt`, `.csv`, `.eml` and other plain-text formats. PDFs and old `.doc` files can't be read; copy the text out and paste it instead.
- **Record typing:** type freely (prompts are offered if you want an idea) or copy a passage. Only keystrokes typed into this box are recorded; the extension never records what you type on websites.
- **Test drive:** watch your profile type any text into a plain box or a rich-text box, with live speed and corrections.
- **Profiles:** keep separate profiles (for example "Work email" and "Casual"), rename, duplicate, reset, delete, and export or import them as files.
- **Privacy & data:** see exactly what is stored and how much space it takes, export everything as one backup file, or delete everything.

## Settings

| Setting | What it does |
|---|---|
| Typing speed | **My profile** uses the pace learned from your recordings. **Custom** sets an overall WPM (10–200); pauses and corrections are included in that pace, so a 60 WPM run really takes about as long as 60 WPM. |
| Natural variation | How much the rhythm varies from key to key (0–200% of what was learned). |
| Pause intensity | Hesitations within sentences: between words, after commas, mid-word (0–200%). |
| Sentence pause / Paragraph pause | Extra pause between sentences and between paragraphs (0–300%). |
| Make and fix typos | Turn corrections on or off. When on, it occasionally hits a wrong key, notices, and fixes it with Backspace, sometimes a few characters later. The final text is always exactly your text. |
| Correction frequency | How often typos happen (0–300% of your learned rate). |
| Countdown before typing | None, or 1–10 seconds to get ready. |
| Line breaks in rich editors | New paragraph (Enter) or line break (Shift+Enter). |
| Progress panel on the page | Show or hide the on-page panel. |
| Pause when I type or click | Pause if you take over. Esc always stops. |
| Pause while the tab is in the background | Chrome slows timers in background tabs, so pausing keeps the rhythm right. |
| Send key events | Sends keydown/keyup around each character for editors that listen for key presses. Turn off if a site reacts oddly. |
| Close this popup when typing starts | Gets the popup out of the way. |
| Fields inside embedded frames | Asks Chrome for access to all sites, needed only for fields inside frames from another website (some embedded editors and forms). |
| Theme | Dark (default), light, or follow the system. |

## How it learns

- **From writing samples:** sentence and paragraph length, punctuation and capitalization habits (curly or straight quotes, dashes, the Oxford comma, double spaces after periods), vocabulary, and tone. Words you use often are typed a little more fluently. The style analysis never changes your text: what you paste is what gets typed.
- **From recordings:** time between keystrokes and how it varies, which letter pairs are fast or slow for you, how often and how long you pause (between words, after commas, between sentences, at line breaks), bursts and hesitations, how often you make typos, how soon you notice them, and how you fix them (single backspaces or deleting whole words). It also tracks how much you revise.
- **Building the profile:** samples and recordings are combined into a timing model. With little data the model stays close to an average typist and moves toward your own numbers as you add more. It is then calibrated, so that replaying your recordings through it gives the pace you actually typed.
- **Typing:** each run is planned keystroke by keystroke from that model: variable timing between keys, slower capitals, punctuation and numbers, pauses at word, clause, sentence and paragraph boundaries, and occasional "thinking" pauses. Different kinds of text (prose, lists, numbers, code, technical text) are typed at different speeds.

## Privacy

- All samples, recordings, profiles and settings are kept in Chrome's local extension storage on this computer. Nothing is synced or uploaded.
- The extension contains no network code: no analytics, no tracking, no remote scripts. The automated tests check this.
- It does nothing on a page until you use it. Opening the popup, pressing the shortcut or using the right-click menu gives it access to that one tab (Chrome's `activeTab` permission). It does not ask for access to all sites unless you turn on **Fields inside embedded frames**.
- Keystrokes are recorded only in the Training Studio's recording box, never on websites.
- **Privacy & data** in the Training Studio exports everything to a file or deletes everything. Removing the extension also deletes its data.

## Known limitations

- **Google Docs, Google Sheets, Google Slides, Figma and other canvas-based editors are not supported.** They draw text themselves and read keystrokes in ways that extensions can only reach with Chrome's debugger API. That API shows a warning bar on every page and can control the whole browser, so this extension deliberately doesn't use it.
- **Pages Chrome keeps off limits:** `chrome://` pages, the Chrome Web Store, other extensions' pages, and the built-in PDF viewer.
- **Files opened from disk (`file://`):** work as long as "Allow access to file URLs" is on for the extension at `chrome://extensions`. It is on by default for unpacked extensions.
- **Fields inside frames from another website** need **Fields inside embedded frames** turned on in Settings. Without it the popup tells you the field is in an embedded frame.
- **Sites that check for real key presses** (some typing tests, games and anti-bot checks) can tell the key events apart from hardware keys and may ignore them. The text itself is inserted the way the browser inserts typed text, which ordinary text fields and editors accept.
- **Fields inside closed shadow roots** can't be seen by extensions. Open shadow roots work.
- **Input-method languages** (Chinese, Japanese and others typed through an IME) are inserted character by character, without the composition step.
- **One run at a time,** across all tabs. Starting a new run stops the current one.
- **Undo:** in some editors each typed character or word is its own undo step.
- **The text is typed exactly as you give it.** The extension imitates how you type; it does not rewrite text in your style.

## Tested with

These are covered by the automated browser tests, which load the real extension into Chromium:

- Plain textareas, text/email/search inputs, and `contenteditable` elements
- Same-site and cross-site iframes, TinyMCE-style `about:blank` editor frames, `designMode` documents
- Fields inside open shadow roots, fields added after the page loads, and `file://` pages
- Lexical, Slate, ProseMirror, Quill and Draft.js editors, and a React-controlled textarea, checked against each editor's own document model (corrections included)

## For developers

```
personal-autotyper/
  extension/            the extension (load this folder)
    manifest.json       Manifest V3
    background.js       service worker: runs, frames, permissions, shortcuts, menu
    content.js          injected on demand: finds the field, runs the typing, on-page panel
    typing-engine.js    keystroke planner, timing model, input adapters
    learning-engine.js  style analysis, keystroke recorder, rhythm analysis, model builder
    storage.js          local storage for profiles, samples, recordings, settings
    popup.*             toolbar popup
    training.*          Training Studio
    charts.js           SVG charts for the studio
    ui-common.js        shared UI helpers and file import (.docx, .odt, .rtf, .html)
    theme.css           shared design tokens
  test/unit/            node:test unit tests
  test/e2e/             Playwright tests that load the unpacked extension
  tools/make_icons.py   regenerates the icons (needs Pillow)
```

Run the tests (Node 22.2 or later):

```bash
cd personal-autotyper
```

```bash
npm install
```

```bash
npx playwright install chromium
```

```bash
npm test
```

```bash
npm run build:editors
```

```bash
npm run test:e2e
```

`npm run build:editors` bundles the Lexical, Slate, ProseMirror, Quill, Draft.js and React test page. Without it the editor tests are skipped and the rest still run. One test (pausing when the tab is in the background) is skipped in headless Chromium, which never hides tabs.
