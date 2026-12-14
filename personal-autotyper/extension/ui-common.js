/*
 * Personal Autotyper · ui-common.js
 * Helpers shared by the popup and the Training Studio: theme, toasts,
 * number and time formatting, safe DOM building and reading text files
 * (.txt, .md, .html, .rtf, .docx, .odt) on this computer.
 */
(function (root) {
  'use strict';

  /* Theme ------------------------------------------------------------------ */

  let mediaListener = null;
  function applyTheme(theme) {
    const docEl = document.documentElement;
    const mq = root.matchMedia ? root.matchMedia('(prefers-color-scheme: light)') : null;
    const resolve = () => (theme === 'light' || (theme === 'system' && mq && mq.matches) ? 'light' : 'dark');
    docEl.dataset.theme = resolve();
    if (mq && mediaListener) mq.removeEventListener('change', mediaListener);
    mediaListener = null;
    if (mq && theme === 'system') {
      mediaListener = () => {
        docEl.dataset.theme = resolve();
      };
      mq.addEventListener('change', mediaListener);
    }
  }

  /* DOM --------------------------------------------------------------------- */

  /** el('div', { class: 'x', text: 'hi', onclick }, [children]) — text always goes in as text. */
  function el(tag, attrs, children) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k === 'html') n.innerHTML = v; // only ever used with static markup from this file
      else if (k === 'style' && typeof v === 'object') Object.assign(n.style, v);
      else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
      else if (k === 'dataset') Object.assign(n.dataset, v);
      else n.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of [].concat(children || [])) {
      if (c == null || c === false) continue;
      n.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return n;
  }

  const $ = (sel, scope) => (scope || document).querySelector(sel);
  const $$ = (sel, scope) => Array.from((scope || document).querySelectorAll(sel));

  /* Toasts ------------------------------------------------------------------ */

  function toast(message, tone, ms) {
    let host = document.getElementById('toasts');
    if (!host) {
      host = el('div', { id: 'toasts', class: 'toasts', 'aria-live': 'polite' });
      document.body.appendChild(host);
    }
    const t = el('div', { class: `toast ${tone || ''}`, role: tone === 'error' ? 'alert' : 'status', text: message });
    host.appendChild(t);
    setTimeout(() => {
      t.classList.add('out');
      setTimeout(() => t.remove(), 220);
    }, ms || (tone === 'error' ? 5200 : 3200));
    return t;
  }

  /* Formatting -------------------------------------------------------------- */

  const nf = new Intl.NumberFormat();
  function int(n) {
    return nf.format(Math.round(Number(n) || 0));
  }

  function dec(n, digits) {
    const v = Number(n) || 0;
    return v.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: digits == null ? 1 : digits });
  }

  /** 1284 → "1,284", 12900 → "12.9K" */
  function compact(n) {
    const v = Number(n) || 0;
    if (Math.abs(v) < 10000) return int(v);
    return new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(v);
  }

  /** Milliseconds → "45 s", "3 min 20 s", "1 h 5 min" */
  function duration(ms) {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    if (s < 60) return `${s} s`;
    const m = Math.floor(s / 60);
    if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
    const h = Math.floor(m / 60);
    return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  }

  /** Milliseconds → "0:45", "3:20", "1:05:00" */
  function clock(ms) {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  }

  function seconds(ms) {
    const v = (ms || 0) / 1000;
    return `${v < 10 ? dec(v, 1) : int(v)} s`;
  }

  function timeAgo(ts) {
    if (!ts) return 'never';
    const d = Date.now() - ts;
    if (d < 45000) return 'just now';
    const m = Math.round(d / 60000);
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} h ago`;
    const days = Math.round(h / 24);
    if (days < 7) return `${days} day${days === 1 ? '' : 's'} ago`;
    return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function bytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return `${int(v)} B`;
    if (v < 1024 * 1024) return `${dec(v / 1024, 1)} KB`;
    return `${dec(v / (1024 * 1024), 1)} MB`;
  }

  function plural(n, one, many) {
    return `${int(n)} ${Math.round(n) === 1 ? one : many || `${one}s`}`;
  }

  /* Messaging ----------------------------------------------------------------- */

  async function send(msg) {
    try {
      const res = await chrome.runtime.sendMessage(msg);
      return res || { ok: false, message: 'No answer from the extension. Try again.' };
    } catch (e) {
      return { ok: false, message: 'The extension is restarting. Try again in a moment.' };
    }
  }

  /* Reading files ----------------------------------------------------------- */

  const TEXT_EXT = new Set(['txt', 'text', 'md', 'markdown', 'mdown', 'csv', 'tsv', 'log', 'tex', 'rst', 'org', 'eml']);

  function extOf(name) {
    const m = /\.([a-z0-9]+)$/i.exec(name || '');
    return m ? m[1].toLowerCase() : '';
  }

  function tidy(text) {
    return String(text || '')
      .replace(/\r\n?/g, '\n')
      .replace(/ /g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function htmlToText(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('script, style, noscript, template, head, svg, iframe').forEach((n) => n.remove());
    const BLOCK = /^(P|DIV|LI|H[1-6]|TR|BLOCKQUOTE|PRE|SECTION|ARTICLE|HEADER|FOOTER|UL|OL|TABLE|HR|DT|DD|FIGCAPTION)$/;
    let out = '';
    const walk = (node, pre) => {
      for (const c of node.childNodes) {
        if (c.nodeType === 3) out += pre ? c.nodeValue : c.nodeValue.replace(/\s+/g, ' ');
        else if (c.nodeType === 1) {
          if (c.tagName === 'BR') {
            out += '\n';
            continue;
          }
          const block = BLOCK.test(c.tagName);
          if (block) out += '\n\n';
          walk(c, pre || c.tagName === 'PRE');
          if (block) out += '\n\n';
        }
      }
    };
    walk(doc.body || doc.documentElement, false);
    return tidy(out.replace(/\n[ \t]+/g, '\n'));
  }

  // Windows-1252 characters 0x80–0x9f (RTF files use this code page by default).
  const CP1252 = {
    0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡', 0x88: 'ˆ', 0x89: '‰', 0x8a: 'Š',
    0x8b: '‹', 0x8c: 'Œ', 0x8e: 'Ž', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—',
    0x98: '˜', 0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9e: 'ž', 0x9f: 'Ÿ',
  };

  function rtfToText(rtf) {
    const SKIP = new Set([
      'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'headerl', 'headerr', 'headerf',
      'footerl', 'footerr', 'footerf', 'fldinst', 'themedata', 'colorschememapping', 'datastore', 'latentstyles',
      'listtable', 'listoverridetable', 'rsidtbl', 'generator', 'xmlnstbl', 'mmathPr', 'filetbl', 'revtbl', 'pgdsctbl',
      'expandedcolortbl', 'listtext', 'pntext', 'pntxtb', 'pntxta', 'footnote', 'annotation', 'atnid', 'atnauthor',
    ]);
    let out = '';
    let group = { skip: false, uc: 1 };
    const stack = [];
    let pendingSkip = 0;
    let i = 0;
    const emit = (s) => {
      if (group.skip) return;
      if (pendingSkip > 0) {
        pendingSkip--;
        return;
      }
      out += s;
    };
    while (i < rtf.length) {
      const ch = rtf[i];
      if (ch === '{') {
        stack.push(group);
        group = { skip: group.skip, uc: group.uc };
        i++;
        continue;
      }
      if (ch === '}') {
        group = stack.pop() || { skip: false, uc: 1 };
        i++;
        continue;
      }
      if (ch === '\\') {
        const next = rtf[i + 1];
        if (next === '\\' || next === '{' || next === '}') {
          emit(next);
          i += 2;
          continue;
        }
        if (next === '*') {
          group.skip = true;
          i += 2;
          continue;
        }
        if (next === "'") {
          const code = parseInt(rtf.substr(i + 2, 2), 16);
          if (!Number.isNaN(code)) emit(CP1252[code] || String.fromCharCode(code));
          i += 4;
          continue;
        }
        if (next === '~') {
          emit(' ');
          i += 2;
          continue;
        }
        if (next === '_') {
          emit('-');
          i += 2;
          continue;
        }
        if (next === '-') {
          i += 2;
          continue;
        }
        if (next === '\n' || next === '\r') {
          emit('\n\n');
          i += 2;
          continue;
        }
        const m = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(rtf.slice(i, i + 48));
        if (!m) {
          i++;
          continue;
        }
        i += m[0].length;
        const word = m[1];
        const param = m[2] != null ? parseInt(m[2], 10) : null;
        if (SKIP.has(word)) {
          group.skip = true;
          continue;
        }
        if (group.skip) continue;
        switch (word) {
          case 'par':
          case 'sect':
          case 'page':
            out += '\n\n';
            break;
          case 'line':
            out += '\n';
            break;
          case 'tab':
            out += '\t';
            break;
          case 'emdash':
            out += '—';
            break;
          case 'endash':
            out += '–';
            break;
          case 'lquote':
            out += '‘';
            break;
          case 'rquote':
            out += '’';
            break;
          case 'ldblquote':
            out += '“';
            break;
          case 'rdblquote':
            out += '”';
            break;
          case 'bullet':
            out += '•';
            break;
          case 'uc':
            group.uc = param == null ? 1 : param;
            break;
          case 'u': {
            let code = param || 0;
            if (code < 0) code += 65536;
            out += String.fromCharCode(code);
            pendingSkip = group.uc;
            break;
          }
          default:
            break;
        }
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        i++;
        continue;
      }
      emit(ch);
      i++;
    }
    return tidy(out);
  }

  /** Reads one file out of a .zip container (.docx, .odt), using the browser's own decompressor. */
  async function unzipEntry(buffer, wanted) {
    const dv = new DataView(buffer);
    let eocd = -1;
    for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('This file is damaged or not a document.');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const utf8 = new TextDecoder();
    for (let n = 0; n < count && p + 46 <= buffer.byteLength; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true);
      const size = dv.getUint32(p + 20, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const local = dv.getUint32(p + 42, true);
      const name = utf8.decode(new Uint8Array(buffer, p + 46, nameLen));
      p += 46 + nameLen + extraLen + commentLen;
      if (name !== wanted) continue;
      const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      const data = new Uint8Array(buffer, start, size);
      if (method === 0) return utf8.decode(data);
      if (method === 8) {
        const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return new Response(stream).text();
      }
      throw new Error('This document uses a compression method that cannot be read.');
    }
    return null;
  }

  async function docxToText(buffer) {
    const xml = await unzipEntry(buffer, 'word/document.xml');
    if (xml == null) throw new Error('No document text found in this .docx file.');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const paras = [];
    for (const p of doc.getElementsByTagNameNS(W, 'p')) {
      if (p.parentNode && p.parentNode.localName === 'txbxContent') continue;
      let line = '';
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (c.nodeType !== 1) continue;
          const ln = c.localName;
          if (ln === 't') line += c.textContent;
          else if (ln === 'tab') line += '\t';
          else if (ln === 'br' || ln === 'cr') line += '\n';
          else if (ln === 'noBreakHyphen') line += '-';
          else if (ln === 'delText' || ln === 'instrText' || ln === 'txbxContent' || ln === 'footnoteReference') continue;
          else walk(c);
        }
      };
      walk(p);
      if (line.trim()) paras.push(line);
    }
    return tidy(paras.join('\n\n'));
  }

  async function odtToText(buffer) {
    const xml = await unzipEntry(buffer, 'content.xml');
    if (xml == null) throw new Error('No document text found in this .odt file.');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const T = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0';
    const paras = [];
    const blocks = Array.from(doc.getElementsByTagNameNS(T, 'p')).concat(Array.from(doc.getElementsByTagNameNS(T, 'h')));
    blocks.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    for (const p of blocks) {
      let line = '';
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (c.nodeType === 3) line += c.nodeValue;
          else if (c.nodeType === 1) {
            if (c.localName === 's') line += ' '.repeat(Number(c.getAttributeNS(T, 'c')) || 1);
            else if (c.localName === 'tab') line += '\t';
            else if (c.localName === 'line-break') line += '\n';
            else if (c.localName === 'note' || c.localName === 'p' || c.localName === 'h') continue;
            else walk(c);
          }
        }
      };
      walk(p);
      if (line.trim()) paras.push(line);
    }
    return tidy(paras.join('\n\n'));
  }

  /** Turns a File into { title, text, source }; throws with a friendly message when it cannot be read. */
  async function readFile(file) {
    const ext = extOf(file.name);
    const title = (file.name || 'Imported file').replace(/\.[a-z0-9]+$/i, '');
    if (file.size > 20 * 1024 * 1024) throw new Error(`${file.name} is larger than 20 MB.`);
    if (ext === 'pdf') throw new Error(`${file.name}: PDF files cannot be read. Copy the text out and paste it instead.`);
    if (ext === 'doc') throw new Error(`${file.name}: old .doc files cannot be read. Save it as .docx or .txt first.`);
    if (ext === 'pages') throw new Error(`${file.name}: Pages files cannot be read. Export it as .docx or .txt first.`);
    let text;
    if (ext === 'docx') text = await docxToText(await file.arrayBuffer());
    else if (ext === 'odt') text = await odtToText(await file.arrayBuffer());
    else {
      const raw = await file.text();
      if (ext === 'rtf' || raw.startsWith('{\\rtf')) text = rtfToText(raw);
      else if (ext === 'html' || ext === 'htm' || /^\s*<(!doctype html|html[\s>])/i.test(raw)) text = htmlToText(raw);
      else if (TEXT_EXT.has(ext) || !ext || /^[\x09\x0a\x0d\x20-\x7e -￿]*$/.test(raw.slice(0, 2000))) text = tidy(raw);
      else throw new Error(`${file.name}: this kind of file cannot be read.`);
    }
    if (!text || !/[\p{L}\p{N}]/u.test(text)) throw new Error(`${file.name} has no readable text.`);
    return { title, text, source: ext ? `file (.${ext})` : 'file' };
  }

  /** Reads several files; returns { items, errors }. */
  async function readFiles(fileList) {
    const items = [];
    const errors = [];
    for (const f of Array.from(fileList || [])) {
      try {
        items.push(await readFile(f));
      } catch (e) {
        errors.push((e && e.message) || `${f.name} could not be read.`);
      }
    }
    return { items, errors };
  }

  function download(filename, data, type) {
    const blob = new Blob([typeof data === 'string' ? data : JSON.stringify(data, null, 2)], { type: type || 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: filename });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  /* Icons (static markup) -------------------------------------------------------- */

  const ICONS = {
    play: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4.5 2.8v10.4a.8.8 0 0 0 1.2.7l8.3-5.2a.8.8 0 0 0 0-1.4L5.7 2.1a.8.8 0 0 0-1.2.7z" fill="currentColor"/></svg>',
    pause: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="3.5" y="2.5" width="3" height="11" rx="1" fill="currentColor"/><rect x="9.5" y="2.5" width="3" height="11" rx="1" fill="currentColor"/></svg>',
    stop: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="2" fill="currentColor"/></svg>',
    refresh: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M13.2 6.2A5.5 5.5 0 1 0 13.5 9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M13.6 2.6v3.8H9.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    chevron: '<svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    cursor: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M6 2.5h4M6 13.5h4M8 2.5v11" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
    lock: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
    target: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="5.3" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="1.8" fill="currentColor"/></svg>',
    warn: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 2.2l6.2 11H1.8z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6.5v3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.4" r=".9" fill="currentColor"/></svg>',
    check: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    plus: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
    upload: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 10.5V2.8M4.8 5.8L8 2.6l3.2 3.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M2.8 10.5v1.7c0 .7.6 1.3 1.3 1.3h7.8c.7 0 1.3-.6 1.3-1.3v-1.7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
    record: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="2.6" fill="currentColor"/></svg>',
    spark: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 1.8l1.5 4.2 4.3 1.5-4.3 1.5L8 13.2 6.5 9 2.2 7.5 6.5 6z" fill="currentColor"/></svg>',
    open: '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M9.5 2.5h4v4M13.3 2.7L7.5 8.5M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    trash: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.2c.1.7.6 1.3 1.3 1.3h3.2c.7 0 1.2-.6 1.3-1.3l.6-8.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  root.PATUI = {
    applyTheme,
    el,
    $,
    $$,
    toast,
    fmt: { int, dec, compact, duration, clock, seconds, timeAgo, bytes, plural },
    send,
    readFile,
    readFiles,
    htmlToText,
    rtfToText,
    docxToText,
    odtToText,
    download,
    ICONS,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
