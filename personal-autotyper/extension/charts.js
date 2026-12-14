/*
 * Personal Autotyper · charts.js
 * Small SVG charts for the Training Studio: columns for distributions and
 * ranked horizontal bars, with hover and keyboard tooltips and a table view
 * for every chart. Colors come from CSS (training.css), so both themes work.
 */
(function (root) {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';

  /* Tiny DOM helpers ------------------------------------------------------- */

  function s(tag, attrs, text) {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) n.setAttribute(k, String(v));
    if (text != null) n.textContent = String(text);
    return n;
  }

  function h(tag, attrs, children) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else n.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of [].concat(children || [])) if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    return n;
  }

  let measureCtx = null;
  let measureFamily = null;
  function textWidth(text, size, weight) {
    if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
    if (!measureFamily) measureFamily = getComputedStyle(document.body).fontFamily || 'system-ui, sans-serif';
    measureCtx.font = `${weight || 500} ${size || 11.5}px ${measureFamily}`;
    return measureCtx.measureText(String(text)).width;
  }

  /** Shortens a label with an ellipsis so that it fits in maxWidth. */
  function fitText(text, maxWidth, size) {
    const t = String(text);
    if (textWidth(t, size) <= maxWidth) return t;
    let lo = 0;
    let hi = t.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (textWidth(`${t.slice(0, mid)}…`, size) <= maxWidth) lo = mid;
      else hi = mid - 1;
    }
    return `${t.slice(0, Math.max(1, lo)).trimEnd()}…`;
  }

  /* Scales ----------------------------------------------------------------- */

  function niceTicks(max, count) {
    if (!(max > 0)) return [0, 1];
    const raw = max / Math.max(1, count || 4);
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / mag;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
    const top = Math.ceil(max / step - 1e-9) * step;
    const ticks = [];
    for (let i = 0; i * step <= top + step / 2; i++) ticks.push(Math.round(i * step * 1e6) / 1e6);
    return ticks;
  }

  /* Marks: rounded at the data end, square at the baseline ------------------- */

  function columnPath(x, w, yBase, yTop) {
    const height = yBase - yTop;
    if (!(height > 0.25)) return null;
    const r = Math.min(4, w / 2, height);
    return `M${x},${yBase}V${yTop + r}A${r},${r} 0 0 1 ${x + r},${yTop}H${x + w - r}A${r},${r} 0 0 1 ${x + w},${yTop + r}V${yBase}Z`;
  }

  function barPath(x0, x1, y, height) {
    const len = x1 - x0;
    if (!(len > 0.25)) return null;
    const r = Math.min(4, height / 2, len);
    return `M${x0},${y}H${x1 - r}A${r},${r} 0 0 1 ${x1},${y + r}V${y + height - r}A${r},${r} 0 0 1 ${x1 - r},${y + height}H${x0}Z`;
  }

  /* Tooltip: the value leads, the label follows ------------------------------- */

  const tip = {
    node() {
      let n = document.getElementById('tooltip');
      if (!n) {
        n = h('div', { id: 'tooltip', class: 'tooltip', role: 'tooltip', hidden: true });
        document.body.appendChild(n);
      }
      return n;
    },
    show(value, label, x, y) {
      const n = this.node();
      n.textContent = '';
      n.appendChild(h('div', { class: 'tt-value', text: value }));
      if (label) n.appendChild(h('div', { class: 'tt-label', text: label }));
      n.hidden = false;
      const w = n.offsetWidth;
      const ht = n.offsetHeight;
      let left = x - w / 2;
      let top = y - ht - 12;
      left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
      if (top < 8) top = y + 18;
      n.style.left = `${Math.round(left)}px`;
      n.style.top = `${Math.round(top)}px`;
    },
    hide() {
      const n = document.getElementById('tooltip');
      if (n) n.hidden = true;
    },
  };
  window.addEventListener('scroll', () => tip.hide(), { passive: true, capture: true });

  function hook(group, hit, mark, value, label) {
    // `group` holds the mark; the hit area may live in another layer.
    hit.setAttribute('tabindex', '0');
    hit.setAttribute('role', 'img');
    hit.setAttribute('aria-label', `${label}: ${value}`);
    const anchor = () => (mark || hit).getBoundingClientRect();
    hit.addEventListener('pointermove', (e) => {
      group.classList.add('on');
      tip.show(value, label, e.clientX, e.clientY - 4);
    });
    hit.addEventListener('pointerleave', () => {
      group.classList.remove('on');
      tip.hide();
    });
    hit.addEventListener('focus', () => {
      group.classList.add('on');
      const r = anchor();
      tip.show(value, label, r.left + r.width / 2, r.top);
    });
    hit.addEventListener('blur', () => {
      group.classList.remove('on');
      tip.hide();
    });
  }

  /* Sizing: charts are drawn at their real width and redrawn when it changes. */

  const mounted = new Set();

  function mount(host, draw) {
    let lastW = 0;
    let frame = 0;
    const run = (w) => {
      if (!w || w === lastW) return;
      lastW = w;
      host.textContent = '';
      draw(w);
    };
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0].contentRect.width);
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => run(w));
    });
    ro.observe(host);
    run(Math.round(host.clientWidth));
    const handle = {
      host,
      redraw() {
        lastW = 0;
        run(Math.round(host.clientWidth));
      },
      dispose() {
        ro.disconnect();
        cancelAnimationFrame(frame);
        mounted.delete(handle);
      },
    };
    mounted.add(handle);
    return handle;
  }

  /** Stops resize tracking for every chart inside `scope` (call before clearing it). */
  function disposeIn(scope) {
    for (const m of Array.from(mounted)) if (!m.host.isConnected || (scope && scope.contains(m.host))) m.dispose();
  }

  /* Columns ------------------------------------------------------------------- */

  /**
   * Vertical columns (a distribution over ordered bins).
   * opts: { data: [{ label, value, valueText, tipLabel }], tickFormat, height, label }
   */
  function columns(host, opts) {
    const data = opts.data || [];
    const tickFormat = opts.tickFormat || ((v) => String(v));
    const H = opts.height || 196;
    return mount(host, (W) => {
      const maxV = Math.max(0, ...data.map((d) => d.value || 0));
      const ticks = niceTicks(maxV, 4);
      const top = ticks[ticks.length - 1] || 1;
      const m = { t: 10, r: 2, b: 26, l: Math.ceil(Math.max(...ticks.map((t) => textWidth(tickFormat(t), 11))) + 10) };
      const pw = Math.max(40, W - m.l - m.r);
      const ph = H - m.t - m.b;
      const y = (v) => m.t + ph - (v / top) * ph;
      const band = pw / Math.max(1, data.length);
      const bw = Math.max(3, Math.min(24, band - 2));
      const svg = s('svg', { class: 'viz', width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'group', 'aria-label': opts.label || null });

      const grid = s('g', { class: 'grid' });
      for (const t of ticks) {
        if (t === 0) continue;
        const yy = Math.round(y(t)) + 0.5;
        grid.appendChild(s('line', { x1: m.l, x2: W - m.r, y1: yy, y2: yy }));
      }
      svg.appendChild(grid);
      for (const t of ticks) svg.appendChild(s('text', { class: 'tick', x: m.l - 8, y: y(t) + 4, 'text-anchor': 'end' }, tickFormat(t)));

      const widest = Math.max(1, ...data.map((d) => textWidth(d.label, 11.5)));
      const every = Math.max(1, Math.ceil((widest + 6) / band));
      data.forEach((d, i) => {
        const cx = m.l + band * i + band / 2;
        const g = s('g', { class: 'bar-g' });
        const p = columnPath(cx - bw / 2, bw, y(0), y(d.value || 0));
        const mark = p ? s('path', { class: 'mark', d: p }) : null;
        if (mark) g.appendChild(mark);
        const hit = s('rect', { class: 'hit', x: m.l + band * i, y: m.t, width: band, height: ph + m.b });
        g.appendChild(hit);
        hook(g, hit, mark, d.valueText != null ? d.valueText : String(d.value), d.tipLabel || d.label);
        svg.appendChild(g);
        if (i % every === 0) svg.appendChild(s('text', { class: 'cat', x: cx, y: H - 8, 'text-anchor': 'middle' }, d.label));
      });
      const base = Math.round(y(0)) + 0.5;
      svg.appendChild(s('line', { class: 'axis-line', x1: m.l, x2: W - m.r, y1: base, y2: base }));
      host.appendChild(svg);
    });
  }

  /* Ranked horizontal bars --------------------------------------------------------- */

  /**
   * Horizontal bars with the value at each bar's tip.
   * opts: { data: [{ label, value, valueText, tipLabel }], ref: { value, label }, label }
   */
  function bars(host, opts) {
    const data = opts.data || [];
    const ref = opts.ref || null;
    return mount(host, (W) => {
      const rowH = 30;
      const barH = 18;
      const labelW = Math.min(Math.ceil(Math.max(1, ...data.map((d) => textWidth(d.label, 11.5)))) + 14, Math.round(W * 0.42));
      const values = data.map((d) => (d.valueText != null ? d.valueText : String(d.value)));
      const valueW = Math.ceil(Math.max(1, ...values.map((v) => textWidth(v, 11.5, 600)))) + 12;
      const mT = ref ? 24 : 4;
      const H = mT + data.length * rowH + 4;
      const x0 = labelW;
      const pw = Math.max(40, W - labelW - valueW);
      const maxV = Math.max(ref ? ref.value : 0, ...data.map((d) => d.value || 0)) || 1;
      const x = (v) => x0 + (v / maxV) * pw;
      const svg = s('svg', { class: 'viz', width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'group', 'aria-label': opts.label || null });
      // Layers: bars, then the reference line, then text (with a surface halo), then hit areas.
      const marks = s('g');
      const refLayer = s('g');
      const texts = s('g');
      const hits = s('g');
      svg.append(marks, refLayer, texts, hits);

      data.forEach((d, i) => {
        const yRow = mT + i * rowH;
        const yBar = yRow + (rowH - barH) / 2;
        const g = s('g', { class: 'bar-g' });
        const xEnd = x(d.value || 0);
        const p = barPath(x0, xEnd, yBar, barH);
        const mark = p ? s('path', { class: 'mark', d: p }) : null;
        if (mark) g.appendChild(mark);
        marks.appendChild(g);
        texts.appendChild(s('text', { class: 'cat', x: labelW - 12, y: yRow + rowH / 2 + 4, 'text-anchor': 'end' }, fitText(d.label, labelW - 14, 11.5)));
        const vx = Math.max(x0, xEnd) + 6;
        // A surface-colored backing so a reference line passes behind the value, not through it.
        if (ref) texts.appendChild(s('rect', { class: 'val-bg', x: vx - 3, y: yRow + rowH / 2 - 8, width: Math.ceil(textWidth(values[i], 11.5, 600)) + 6, height: 16, rx: 3 }));
        texts.appendChild(s('text', { class: 'val', x: vx, y: yRow + rowH / 2 + 4 }, values[i]));
        const hit = s('rect', { class: 'hit', x: 0, y: yRow, width: W, height: rowH });
        hits.appendChild(hit);
        hook(g, hit, mark, values[i], d.tipLabel || d.label);
      });
      const bx = Math.round(x0) + 0.5;
      marks.appendChild(s('line', { class: 'axis-line', x1: bx, x2: bx, y1: mT - 2, y2: H - 4 }));

      if (ref) {
        const rx = Math.round(x(ref.value)) + 0.5;
        refLayer.appendChild(s('line', { class: 'ref-line', x1: rx, x2: rx, y1: mT - 6, y2: H - 2 }));
        const lw = textWidth(ref.label, 11);
        const anchor = rx + lw / 2 > W - 2 ? 'end' : rx - lw / 2 < 2 ? 'start' : 'middle';
        texts.appendChild(s('text', { class: 'ref-label', x: rx, y: 12, 'text-anchor': anchor }, ref.label));
      }
      host.appendChild(svg);
    });
  }

  /* Table view --------------------------------------------------------------------- */

  /** spec: { columns: [{ label, numeric }], rows: [[cell, ...]] } */
  function table(spec) {
    const cols = spec.columns || [];
    const thead = h('thead', null, h('tr', null, cols.map((c) => h('th', { class: c.numeric ? 'n' : null, scope: 'col', text: c.label }))));
    const tbody = h(
      'tbody',
      null,
      (spec.rows || []).map((row) => h('tr', null, row.map((cell, i) => h('td', { class: cols[i] && cols[i].numeric ? 'n' : null, text: String(cell) }))))
    );
    return h('table', { class: 'data-table' }, [thead, tbody]);
  }

  /* Chart card with a Chart / Table switch ---------------------------------------------- */

  /**
   * opts: { title, subtitle, note, draw(host) → handle, table: spec }
   */
  function card(opts) {
    const chartHost = h('div', { class: 'chart-body' });
    const tableHost = h('div', { class: 'chart-body', hidden: true });
    const head = h('div', { class: 'chart-head' }, [
      h('div', null, [h('div', { class: 'chart-title', text: opts.title }), opts.subtitle ? h('div', { class: 'chart-sub', text: opts.subtitle }) : null]),
    ]);
    const wrap = h('div', { class: 'chart-card', role: 'figure', 'aria-label': opts.title }, [head, chartHost, tableHost, opts.note ? h('div', { class: 'chart-note', text: opts.note }) : null]);
    let handle = null;
    if (opts.table) {
      tableHost.appendChild(table(opts.table));
      const bChart = h('button', { type: 'button', 'aria-pressed': 'true', text: 'Chart' });
      const bTable = h('button', { type: 'button', 'aria-pressed': 'false', text: 'Table' });
      const seg = h('div', { class: 'segmented small chart-toggle', role: 'group', 'aria-label': `${opts.title}: view` }, [bChart, bTable]);
      const show = (asTable) => {
        bChart.setAttribute('aria-pressed', String(!asTable));
        bTable.setAttribute('aria-pressed', String(asTable));
        chartHost.hidden = asTable;
        tableHost.hidden = !asTable;
        tip.hide();
        if (!asTable && handle) handle.redraw();
      };
      bChart.addEventListener('click', () => show(false));
      bTable.addEventListener('click', () => show(true));
      head.appendChild(seg);
    }
    handle = opts.draw ? opts.draw(chartHost) : null;
    return wrap;
  }

  root.PATCharts = { columns, bars, table, card, disposeIn, niceTicks, fitText, tooltip: tip };
})(typeof globalThis !== 'undefined' ? globalThis : this);
