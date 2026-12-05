'use strict';

// Analytics dashboard: model latency, team traffic, and concurrency correlation.
// Uses pure SVG and DOM APIs with CSS classes (strict CSP, zero inline styles).
(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const PROVIDER_NAMES = {codex: 'Codex', claude: 'Claude', antigravity: 'Gemini', xai: 'Grok', other: 'Other', legacy: 'Historical'};
  const PROVIDER_ORDER = ['codex', 'claude', 'antigravity', 'xai', 'other', 'legacy'];
  const providerName = id => PROVIDER_NAMES[id] || id;

  const state = {
    range: '24h',
    provider: 'all',
    model: 'all',
    latencyMetric: 'ttft',     // 'ttft' | 'duration'
    userChoseMetric: false,
    showTrafficOverlay: true,
    trafficSplit: 'provider',  // 'provider' | 'source'
    concurrencyMode: 'requests', // 'requests' | 'users'
    sortKey: 'requests',
    sortDir: -1,
    data: null,
  };

  const el = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const svgEl = (tag, attrs = {}) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  };

  const fmtNum = v => new Intl.NumberFormat(undefined, {maximumFractionDigits: 0}).format(v || 0);
  const fmtDec = v => new Intl.NumberFormat(undefined, {maximumFractionDigits: 1}).format(v || 0);
  const fmtMs = ms => {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
    if (ms < 1000) return `${Math.round(ms)} ms`;
    if (ms < 10000) return `${(ms / 1000).toFixed(2)} s`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
    const mins = Math.floor(ms / 60000), secs = Math.round((ms % 60000) / 1000);
    return `${mins}m ${secs}s`;
  };
  const fmtBytes = value => {
    if (!Number.isFinite(value) || value <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let idx = 0, n = value;
    while (n >= 1024 && idx < units.length - 1) { n /= 1024; idx++; }
    return `${n >= 10 || idx === 0 ? n.toFixed(0) : n.toFixed(1)} ${units[idx]}`;
  };
  const fmtTimeShort = (iso, range) => {
    const d = new Date(iso);
    if (Number.isNaN(d.valueOf())) return '';
    if (range === '1h' || range === '6h' || range === '24h') {
      return new Intl.DateTimeFormat(undefined, {hour: 'numeric', minute: '2-digit'}).format(d);
    }
    return new Intl.DateTimeFormat(undefined, {month: 'short', day: 'numeric', hour: 'numeric'}).format(d);
  };
  const fmtTimeFull = iso => {
    const d = new Date(iso);
    return Number.isNaN(d.valueOf()) ? '' : new Intl.DateTimeFormat(undefined, {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    }).format(d);
  };
  const fmtHourLocal = hour => {
    const d = new Date(2026, 0, 1, hour, 0, 0);
    return new Intl.DateTimeFormat(undefined, {hour: 'numeric'}).format(d);
  };

  function deltaBadge(pct, lowerIsBetter) {
    if (pct === null || pct === undefined || !Number.isFinite(pct)) return null;
    const sign = pct > 0 ? '+' : '';
    const text = `${sign}${pct}%`;
    let tone = '';
    if (Math.abs(pct) >= 10) {
      const bad = lowerIsBetter ? pct > 0 : pct < 0;
      tone = bad ? 'warn' : 'good';
    }
    return el('span', text, `kpi-delta ${tone}`.trim());
  }

  // DOM references
  const updatedNode = document.getElementById('analytics-updated');
  const refreshBtn = document.getElementById('analytics-refresh');
  const rangeGroup = document.getElementById('analytics-ranges');
  const providerPills = document.getElementById('analytics-providers');
  const modelSelect = document.getElementById('analytics-model');
  const bannerNode = document.getElementById('analytics-banner');
  const kpisNode = document.getElementById('analytics-kpis');
  const insightsNode = document.getElementById('analytics-insights');
  const errorNode = document.getElementById('analytics-error');
  const clearFilterBtn = document.getElementById('analytics-clear-filter');

  const latencyToggle = document.getElementById('latency-metric-toggle');
  const trafficOverlayCheck = document.getElementById('toggle-traffic-overlay');
  const latencyReadout = document.getElementById('latency-readout');
  const latencyChart = document.getElementById('latency-chart');
  const latencyLegend = document.getElementById('latency-legend');
  const latencySub = document.getElementById('latency-chart-sub');

  const trafficSplitToggle = document.getElementById('traffic-split-toggle');
  const trafficReadout = document.getElementById('traffic-readout');
  const trafficChart = document.getElementById('traffic-chart');
  const trafficLegend = document.getElementById('traffic-legend');

  const concToggle = document.getElementById('concurrency-mode-toggle');
  const concChart = document.getElementById('concurrency-chart');
  const concSub = document.getElementById('concurrency-chart-sub');

  const hourlyReadout = document.getElementById('hourly-readout');
  const hourlyChart = document.getElementById('hourly-chart');
  const hourlyLegend = document.getElementById('hourly-legend');

  const providerCardsNode = document.getElementById('provider-cards');
  const modelTableWrap = document.getElementById('model-table-wrap');

  function makeLegendItem(label, cls, line = false, dashed = false) {
    const item = el('span', undefined, 'legend-item');
    item.append(el('span', undefined, `${line ? 'legend-line' : 'legend-swatch'}${dashed ? ' dashed' : ''} ${cls}`));
    item.append(el('span', label));
    return item;
  }

  function renderFilters(data) {
    for (const btn of rangeGroup.querySelectorAll('button')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.range === state.range));
    }
    const available = ['all', ...PROVIDER_ORDER.filter(p => p !== 'legacy' && (data.filters.providers.includes(p) || state.provider === p))];
    providerPills.replaceChildren(...available.map(id => {
      const btn = el('button', id === 'all' ? 'All providers' : providerName(id));
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(state.provider === id));
      btn.addEventListener('click', () => {
        if (state.provider === id) return;
        state.provider = id;
        state.model = 'all';
        load();
      });
      return btn;
    }));

    const models = data.filters.models || [];
    const options = [el('option', 'All models')];
    options[0].value = 'all';
    for (const m of models) {
      const opt = el('option', m);
      opt.value = m;
      options.push(opt);
    }
    if (state.model !== 'all' && !models.includes(state.model)) {
      const opt = el('option', state.model);
      opt.value = state.model;
      options.push(opt);
    }
    modelSelect.replaceChildren(...options);
    modelSelect.value = state.model;
    clearFilterBtn.hidden = state.provider === 'all' && state.model === 'all';
  }

  function renderBanner(data) {
    const s = data.summary;
    if (s.legacyRequests > 0 && s.liveRequests === 0) {
      bannerNode.textContent = 'Showing historical team traffic and average duration from the 10-minute member ledger. Per-model latency, TTFT percentiles, and exact request concurrency populate automatically as new requests arrive.';
      bannerNode.hidden = false;
    } else if (s.legacyRequests > 0 && data.metricsStartedAt) {
      bannerNode.textContent = `Detailed per-model & TTFT telemetry started ${fmtTimeFull(data.metricsStartedAt)}. Earlier intervals in this range are filled from the 10-minute member ledger.`;
      bannerNode.hidden = false;
    } else {
      bannerNode.hidden = true;
    }
  }

  function renderKpis(data) {
    const s = data.summary;
    const cards = [];

    // 1. First response (TTFT)
    const c1 = el('article', undefined, 'kpi-card');
    const l1 = el('div', undefined, 'kpi-label');
    l1.append(el('span', 'First response (TTFT)'));
    const d1 = deltaBadge(s.ttftP50DeltaPct, true);
    if (d1) l1.append(d1);
    c1.append(
      l1,
      el('div', s.ttftP50Ms !== null ? fmtMs(s.ttftP50Ms) : '—', 'kpi-value'),
      el('div', s.ttftP95Ms !== null ? `p50 · p95 ${fmtMs(s.ttftP95Ms)}` : 'Waiting for live samples', 'kpi-sub'),
    );
    cards.push(c1);

    // 2. Total duration
    const c2 = el('article', undefined, 'kpi-card');
    const l2 = el('div', undefined, 'kpi-label');
    l2.append(el('span', s.durationP50Ms !== null ? 'Total duration' : 'Avg duration'));
    const d2 = deltaBadge(s.durationP50Ms !== null ? s.durationP50DeltaPct : s.durationAvgDeltaPct, true);
    if (d2) l2.append(d2);
    c2.append(
      l2,
      el('div', s.durationP50Ms !== null ? fmtMs(s.durationP50Ms) : fmtMs(s.durationAvgMs), 'kpi-value'),
      el('div', s.durationP95Ms !== null
        ? `p50 · p95 ${fmtMs(s.durationP95Ms)}`
        : (s.durationAvgMs !== null ? 'Average from member ledger' : 'No samples yet'), 'kpi-sub'),
    );
    cards.push(c2);

    // 3. Traffic
    const c3 = el('article', undefined, 'kpi-card');
    const l3 = el('div', undefined, 'kpi-label');
    l3.append(el('span', 'Traffic'));
    const d3 = deltaBadge(s.requestsDeltaPct, false);
    if (d3) l3.append(d3);
    c3.append(
      l3,
      el('div', `${fmtNum(s.requests)} req`, 'kpi-value'),
      el('div', `${fmtDec(s.requestsPerHour)}/hr · ↑ ${fmtBytes(s.requestBytes)} · ↓ ${fmtBytes(s.responseBytes)}`, 'kpi-sub'),
    );
    cards.push(c3);

    // 4. Concurrency & errors
    const c4 = el('article', undefined, 'kpi-card');
    const l4 = el('div', undefined, 'kpi-label');
    l4.append(el('span', 'Peak load & health'));
    if (s.liveRequests > 0) {
      const errTone = s.errorRatePct >= 5 ? 'danger' : s.errorRatePct >= 1 ? 'warn' : 'good';
      l4.append(el('span', s.errors ? `${s.errorRatePct}% err` : '0% err', `kpi-delta ${errTone}`));
    }
    const peakLabel = s.peakConcurrency > 0
      ? `${fmtNum(s.peakConcurrency)} concurrent`
      : (s.peakActiveUsers > 0 ? `${fmtNum(s.peakActiveUsers)} active` : '—');
    const sub4 = s.liveRequests > 0
      ? `Avg ${fmtDec(s.avgConcurrency)} in-flight · ${s.rateLimits} rate limits`
      : (s.peakActiveUsers > 0 ? 'Peak simultaneous members (10m)' : 'Waiting for traffic');
    c4.append(l4, el('div', peakLabel, 'kpi-value'), el('div', sub4, 'kpi-sub'));
    cards.push(c4);

    kpisNode.replaceChildren(...cards);
  }

  function renderInsights(data) {
    const list = data.insights || [];
    insightsNode.replaceChildren(...list.map(item => {
      const card = el('article', undefined, `insight-card ${item.tone || 'info'}`);
      card.append(el('p', item.title, 'insight-title'), el('p', item.detail, 'insight-detail'));
      return card;
    }));
  }

  function buildPath(points) {
    let d = '';
    let open = false;
    for (const pt of points) {
      if (pt === null) { open = false; continue; }
      d += `${open ? 'L' : 'M'}${pt[0].toFixed(1)},${pt[1].toFixed(1)} `;
      open = true;
    }
    return d.trim();
  }

  function buildBandPath(upper, lower) {
    let d = '';
    let i = 0;
    while (i < upper.length) {
      if (!upper[i] || !lower[i]) { i++; continue; }
      const segU = [], segL = [];
      while (i < upper.length && upper[i] && lower[i]) {
        segU.push(upper[i]); segL.push(lower[i]); i++;
      }
      if (segU.length < 2) continue;
      d += `M${segU[0][0].toFixed(1)},${segU[0][1].toFixed(1)} `;
      for (let k = 1; k < segU.length; k++) d += `L${segU[k][0].toFixed(1)},${segU[k][1].toFixed(1)} `;
      for (let k = segL.length - 1; k >= 0; k--) d += `L${segL[k][0].toFixed(1)},${segL[k][1].toFixed(1)} `;
      d += 'Z ';
    }
    return d.trim();
  }

  function renderLatencyChart(data) {
    for (const btn of latencyToggle.querySelectorAll('button')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.metric === state.latencyMetric));
    }
    const timeline = data.timeline || [];
    const metric = state.latencyMetric;
    const isTtft = metric === 'ttft';
    latencySub.textContent = isTtft
      ? 'Median (p50) and tail (p95) time-to-first-response, overlaid with request volume.'
      : 'Median (p50) and tail (p95) full request duration (dashed gray shows historical avg duration).';

    const hasLiveMetric = timeline.some(p => (isTtft ? p.ttftP50Ms : p.durationP50Ms) !== null);
    const hasLegacyDur = !isTtft && timeline.some(p => p.legacy && p.durationAvgMs !== null);
    const hasAnyTraffic = timeline.some(p => p.requests > 0);

    if (!hasLiveMetric && !hasLegacyDur) {
      latencyReadout.replaceChildren(el('span', isTtft && hasAnyTraffic
        ? 'Live TTFT data will appear as new requests complete. Switch to Total duration to view historical averages.'
        : 'No latency observations in this window yet.'));
      latencyChart.replaceChildren(el('p', isTtft && hasAnyTraffic
        ? 'Per-request TTFT telemetry just started — switch to "Total duration" to inspect historical duration alongside traffic.'
        : 'No model requests recorded in this time range yet.', 'chart-empty'));
      latencyLegend.replaceChildren();
      return;
    }

    const W = 880, H = 250, padL = 56, padR = 46, padT = 16, padB = 30;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const n = timeline.length;
    const xAt = i => padL + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
    const colW = Math.max(3, Math.min(22, plotW / Math.max(1, n) * 0.72));

    let maxLat = 0, maxReq = 0;
    for (const p of timeline) {
      const p50 = isTtft ? p.ttftP50Ms : p.durationP50Ms;
      const p95 = isTtft ? p.ttftP95Ms : p.durationP95Ms;
      const leg = !isTtft && p.legacy ? p.durationAvgMs : null;
      if (p50 !== null && p50 > maxLat) maxLat = p50;
      if (p95 !== null && p95 > maxLat) maxLat = p95;
      if (leg !== null && leg > maxLat) maxLat = leg;
      if (p.requests > maxReq) maxReq = p.requests;
    }
    maxLat = Math.max(200, maxLat * 1.12);
    maxReq = Math.max(1, maxReq);

    const yLat = ms => padT + plotH - (ms / maxLat) * plotH;
    const yReq = req => padT + plotH - (req / maxReq) * (plotH * 0.7);

    const svg = svgEl('svg', {class: 'chart-svg', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Model latency over time'});

    // Grid & Y labels
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const frac = i / ticks;
      const y = padT + plotH - frac * plotH;
      svg.append(svgEl('line', {class: 'svg-grid', x1: padL, y1: y, x2: W - padR, y2: y}));
      const lbl = svgEl('text', {class: 'svg-axis-label svg-axis-right', x: padL - 8, y: y + 4});
      lbl.textContent = fmtMs(maxLat * frac);
      svg.append(lbl);
      if (state.showTrafficOverlay && i > 0) {
        const rLbl = svgEl('text', {class: 'svg-axis-label', x: W - padR + 6, y: y + 4});
        rLbl.textContent = `${fmtNum(Math.round(maxReq * frac / 0.7))}`;
        svg.append(rLbl);
      }
    }

    // X axis ticks
    const xTickCount = Math.min(6, n);
    for (let i = 0; i < xTickCount; i++) {
      const idx = xTickCount === 1 ? 0 : Math.round((i / (xTickCount - 1)) * (n - 1));
      const lbl = svgEl('text', {class: 'svg-axis-label svg-axis-center', x: xAt(idx), y: H - 8});
      lbl.textContent = fmtTimeShort(timeline[idx].at, data.range);
      svg.append(lbl);
    }

    // Background traffic bars
    const bgBars = [];
    if (state.showTrafficOverlay) {
      for (let i = 0; i < n; i++) {
        const req = timeline[i].requests;
        if (!req) { bgBars.push(null); continue; }
        const y = yReq(req);
        const rect = svgEl('rect', {
          class: 'svg-traffic-bg',
          x: (xAt(i) - colW / 2).toFixed(1),
          y: y.toFixed(1),
          width: colW.toFixed(1),
          height: Math.max(1, padT + plotH - y).toFixed(1),
          rx: 2,
        });
        svg.append(rect);
        bgBars.push(rect);
      }
    }

    // Latency series
    const pts50 = [], pts95 = [], ptsLegacy = [];
    for (let i = 0; i < n; i++) {
      const p = timeline[i];
      const v50 = isTtft ? p.ttftP50Ms : p.durationP50Ms;
      const v95 = isTtft ? p.ttftP95Ms : p.durationP95Ms;
      const vLeg = !isTtft && p.legacy ? p.durationAvgMs : null;
      pts50.push(v50 !== null ? [xAt(i), yLat(v50)] : null);
      pts95.push(v95 !== null ? [xAt(i), yLat(v95)] : null);
      ptsLegacy.push(vLeg !== null ? [xAt(i), yLat(vLeg)] : null);
    }

    const bandD = buildBandPath(pts95, pts50);
    if (bandD) svg.append(svgEl('path', {class: 'svg-band', d: bandD}));
    const legD = buildPath(ptsLegacy);
    if (legD) svg.append(svgEl('path', {class: 'svg-line-legacy', d: legD}));
    const d95 = buildPath(pts95);
    if (d95) svg.append(svgEl('path', {class: 'svg-line-p95', d: d95}));
    const d50 = buildPath(pts50);
    if (d50) svg.append(svgEl('path', {class: 'svg-line-p50', d: d50}));

    // Isolated single-point dots + error markers
    for (let i = 0; i < n; i++) {
      if (pts50[i] && !pts50[i - 1] && !pts50[i + 1]) {
        svg.append(svgEl('circle', {class: 'svg-dot-p50', cx: pts50[i][0], cy: pts50[i][1], r: 3.5}));
      }
      if (timeline[i].errors > 0) {
        svg.append(svgEl('circle', {class: 'svg-dot-err', cx: xAt(i), cy: padT + 5, r: 3}));
      }
    }

    // Interactive hover guide & active dots
    const guide = svgEl('line', {class: 'svg-guide', x1: -10, y1: padT, x2: -10, y2: padT + plotH});
    const dot50 = svgEl('circle', {class: 'svg-dot-p50', cx: -10, cy: -10, r: 4});
    const dot95 = svgEl('circle', {class: 'svg-dot-p95', cx: -10, cy: -10, r: 3.5});
    svg.append(guide, dot95, dot50);

    const setReadout = idx => {
      for (let i = 0; i < bgBars.length; i++) {
        if (bgBars[i]) bgBars[i].setAttribute('class', i === idx ? 'svg-traffic-bg active' : 'svg-traffic-bg');
      }
      if (idx === null || !timeline[idx]) {
        guide.setAttribute('x1', '-10'); guide.setAttribute('x2', '-10');
        dot50.setAttribute('cx', '-10'); dot95.setAttribute('cx', '-10');
        const s = data.summary;
        latencyReadout.replaceChildren(
          el('span', 'Hover chart for bucket details · Window '),
          el('strong', isTtft ? `p50 ${fmtMs(s.ttftP50Ms)} / p95 ${fmtMs(s.ttftP95Ms)}` : `p50 ${fmtMs(s.durationP50Ms)} / p95 ${fmtMs(s.durationP95Ms)}`),
        );
        return;
      }
      const p = timeline[idx];
      guide.setAttribute('x1', xAt(idx).toFixed(1));
      guide.setAttribute('x2', xAt(idx).toFixed(1));
      if (pts50[idx]) { dot50.setAttribute('cx', pts50[idx][0].toFixed(1)); dot50.setAttribute('cy', pts50[idx][1].toFixed(1)); }
      else dot50.setAttribute('cx', '-10');
      if (pts95[idx]) { dot95.setAttribute('cx', pts95[idx][0].toFixed(1)); dot95.setAttribute('cy', pts95[idx][1].toFixed(1)); }
      else dot95.setAttribute('cx', '-10');

      const items = [el('strong', fmtTimeFull(p.at))];
      if (p.legacy && !isTtft) {
        items.push(el('span', `Avg duration ${fmtMs(p.durationAvgMs)} (member ledger)`));
      } else {
        const v50 = isTtft ? p.ttftP50Ms : p.durationP50Ms;
        const v95 = isTtft ? p.ttftP95Ms : p.durationP95Ms;
        items.push(el('span', `p50 ${fmtMs(v50)}`), el('span', `p95 ${fmtMs(v95)}`));
      }
      items.push(el('span', `${fmtNum(p.requests)} req`));
      if (p.peakConcurrency > 0) items.push(el('span', `peak ${p.peakConcurrency} concurrent`));
      else if (p.activeUsers > 0) items.push(el('span', `${p.activeUsers} active`));
      if (p.errors > 0) items.push(el('span', `${p.errors} err${p.rateLimits ? ` (${p.rateLimits} 429)` : ''}`, 'err-badge'));
      latencyReadout.replaceChildren(...items);
    };

    const hitW = plotW / Math.max(1, n);
    for (let i = 0; i < n; i++) {
      const hit = svgEl('rect', {
        class: 'svg-hit',
        x: Math.max(padL, xAt(i) - hitW / 2).toFixed(1),
        y: padT,
        width: Math.max(2, hitW).toFixed(1),
        height: plotH,
      });
      hit.addEventListener('pointerenter', () => setReadout(i));
      svg.append(hit);
    }
    svg.addEventListener('pointerleave', () => setReadout(null));

    latencyChart.replaceChildren(svg);
    setReadout(null);

    const legendItems = [
      makeLegendItem('p50 median', 'sw-p50', true),
      makeLegendItem('p95 tail', 'sw-p95', true, true),
    ];
    if (hasLegacyDur) legendItems.push(makeLegendItem('Historical avg', 'sw-legacy', true, true));
    if (state.showTrafficOverlay) legendItems.push(makeLegendItem('Requests (right axis)', 'sw-vol'));
    if (timeline.some(p => p.errors > 0)) legendItems.push(makeLegendItem('Errors / 429', 'sw-err'));
    latencyLegend.replaceChildren(...legendItems);
  }

  function renderTrafficChart(data) {
    for (const btn of trafficSplitToggle.querySelectorAll('button')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.split === state.trafficSplit));
    }
    const timeline = data.timeline || [];
    const hasTraffic = timeline.some(p => p.requests > 0);
    if (!hasTraffic) {
      trafficReadout.replaceChildren(el('span', 'No traffic recorded in this time window yet.'));
      trafficChart.replaceChildren(el('p', 'No requests in this range.', 'chart-empty'));
      trafficLegend.replaceChildren();
      return;
    }

    const W = 880, H = 230, padL = 52, padR = 44, padT = 16, padB = 30;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const n = timeline.length;
    const xAt = i => padL + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
    const barW = Math.max(3, Math.min(20, (plotW / Math.max(1, n)) * 0.72));

    const useConcLine = timeline.some(p => p.peakConcurrency > 0);
    let maxReq = 1, maxLoad = 1;
    for (const p of timeline) {
      if (p.requests > maxReq) maxReq = p.requests;
      const load = useConcLine ? p.peakConcurrency : p.activeUsers;
      if (load > maxLoad) maxLoad = load;
    }
    maxReq = Math.ceil(maxReq * 1.12);
    maxLoad = Math.max(2, Math.ceil(maxLoad * 1.15));

    const yReq = v => padT + plotH - (v / maxReq) * plotH;
    const yLoad = v => padT + plotH - (v / maxLoad) * plotH;

    const svg = svgEl('svg', {class: 'chart-svg', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Team traffic and concurrent load'});

    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const frac = i / ticks;
      const y = padT + plotH - frac * plotH;
      svg.append(svgEl('line', {class: 'svg-grid', x1: padL, y1: y, x2: W - padR, y2: y}));
      const l = svgEl('text', {class: 'svg-axis-label svg-axis-right', x: padL - 8, y: y + 4});
      l.textContent = fmtNum(Math.round(maxReq * frac));
      svg.append(l);
      if (i > 0) {
        const r = svgEl('text', {class: 'svg-axis-label', x: W - padR + 6, y: y + 4});
        r.textContent = fmtNum(Math.round(maxLoad * frac));
        svg.append(r);
      }
    }

    const xTickCount = Math.min(6, n);
    for (let i = 0; i < xTickCount; i++) {
      const idx = xTickCount === 1 ? 0 : Math.round((i / (xTickCount - 1)) * (n - 1));
      const lbl = svgEl('text', {class: 'svg-axis-label svg-axis-center', x: xAt(idx), y: H - 8});
      lbl.textContent = fmtTimeShort(timeline[idx].at, data.range);
      svg.append(lbl);
    }

    const keys = state.trafficSplit === 'source'
      ? ['member', 'worker']
      : PROVIDER_ORDER.filter(p => timeline.some(slot => (slot.providers?.[p] || 0) > 0));

    for (let i = 0; i < n; i++) {
      const slot = timeline[i];
      if (!slot.requests) continue;
      let acc = 0;
      for (const k of keys) {
        const val = state.trafficSplit === 'source'
          ? (k === 'member' ? slot.memberRequests : slot.workerRequests)
          : (slot.providers?.[k] || 0);
        if (!val) continue;
        const yTop = yReq(acc + val), yBot = yReq(acc);
        svg.append(svgEl('rect', {
          class: `fill-${k}`,
          x: (xAt(i) - barW / 2).toFixed(1),
          y: yTop.toFixed(1),
          width: barW.toFixed(1),
          height: Math.max(1, yBot - yTop).toFixed(1),
          rx: 1.5,
        }));
        acc += val;
      }
    }

    const loadPts = timeline.map((p, i) => {
      const v = useConcLine ? p.peakConcurrency : p.activeUsers;
      return v > 0 ? [xAt(i), yLoad(v)] : null;
    });
    const loadD = buildPath(loadPts);
    if (loadD) svg.append(svgEl('path', {class: 'svg-line-conc', d: loadD}));

    const guide = svgEl('line', {class: 'svg-guide', x1: -10, y1: padT, x2: -10, y2: padT + plotH});
    const dot = svgEl('circle', {class: 'svg-dot-conc', cx: -10, cy: -10, r: 3.5});
    svg.append(guide, dot);

    const setReadout = idx => {
      if (idx === null || !timeline[idx]) {
        guide.setAttribute('x1', '-10'); guide.setAttribute('x2', '-10'); dot.setAttribute('cx', '-10');
        const s = data.summary;
        trafficReadout.replaceChildren(
          el('span', 'Hover chart for breakdown · Total '),
          el('strong', `${fmtNum(s.requests)} requests`),
          el('span', `(${fmtNum(s.memberRequests)} member · ${fmtNum(s.workerRequests)} worker)`),
        );
        return;
      }
      const p = timeline[idx];
      guide.setAttribute('x1', xAt(idx).toFixed(1)); guide.setAttribute('x2', xAt(idx).toFixed(1));
      if (loadPts[idx]) { dot.setAttribute('cx', loadPts[idx][0].toFixed(1)); dot.setAttribute('cy', loadPts[idx][1].toFixed(1)); }
      else dot.setAttribute('cx', '-10');

      const items = [el('strong', fmtTimeFull(p.at)), el('span', `${fmtNum(p.requests)} req`)];
      if (state.trafficSplit === 'source') {
        items.push(el('span', `Members ${fmtNum(p.memberRequests)}`), el('span', `Workers ${fmtNum(p.workerRequests)}`));
      } else {
        for (const k of keys) {
          const val = p.providers?.[k] || 0;
          if (val) items.push(el('span', `${providerName(k)} ${fmtNum(val)}`));
        }
      }
      if (useConcLine && p.peakConcurrency) items.push(el('span', `Peak ${p.peakConcurrency} concurrent`));
      if (p.activeUsers) items.push(el('span', `${p.activeUsers} active`));
      trafficReadout.replaceChildren(...items);
    };

    const hitW = plotW / Math.max(1, n);
    for (let i = 0; i < n; i++) {
      const hit = svgEl('rect', {
        class: 'svg-hit',
        x: Math.max(padL, xAt(i) - hitW / 2).toFixed(1),
        y: padT,
        width: Math.max(2, hitW).toFixed(1),
        height: plotH,
      });
      hit.addEventListener('pointerenter', () => setReadout(i));
      svg.append(hit);
    }
    svg.addEventListener('pointerleave', () => setReadout(null));

    trafficChart.replaceChildren(svg);
    setReadout(null);

    const legendItems = keys.map(k => makeLegendItem(
      state.trafficSplit === 'source' ? (k === 'member' ? 'Members' : 'Workers') : providerName(k),
      `sw-${k}`,
    ));
    legendItems.push(makeLegendItem(useConcLine ? 'Peak concurrent requests (right axis)' : 'Active members (right axis)', 'sw-conc', true));
    trafficLegend.replaceChildren(...legendItems);
  }

  function renderConcurrencyCard(data) {
    for (const btn of concToggle.querySelectorAll('button')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.mode === state.concurrencyMode));
    }
    const mode = state.concurrencyMode;
    const liveRows = mode === 'requests' ? data.concurrency.byRequests : data.concurrency.byActiveUsers;
    const hasLive = liveRows.some(r => r.requests > 0);
    const legacyRows = data.concurrency.legacyByActiveUsers || [];
    const hasLegacy = legacyRows.some(r => r.requests > 0);

    if (state.model !== 'all') {
      concSub.textContent = 'Concurrency correlation is aggregated per provider (clear the model filter to inspect).';
      concChart.replaceChildren(el('p', 'Select "All models" to view provider-level concurrency vs. latency.', 'chart-empty'));
      return;
    }

    if (!hasLive && hasLegacy) {
      concSub.textContent = 'Historical 10-min member overlap (live per-request TTFT concurrency populates as requests arrive).';
      const maxDur = Math.max(100, ...legacyRows.map(r => r.durationAvgMs || 0));
      const labels = {'1': '1 member active', '2': '2 members active', '3+': '3+ members active'};
      const list = el('div', undefined, 'conc-list');
      for (const r of legacyRows) {
        const row = el('div', undefined, 'conc-row');
        const head = el('div', undefined, 'conc-row-head');
        head.append(el('strong', labels[r.band] || r.band), el('span', `${fmtNum(r.requests)} req · ${fmtNum(r.slots)} slots`, 'conc-row-meta'));
        const bars = el('div', undefined, 'conc-bars');
        const line = el('div', undefined, 'conc-meter-line');
        const prog = el('progress', undefined, 'conc-meter avg');
        prog.max = maxDur; prog.value = r.durationAvgMs || 0;
        line.append(el('span', 'avg'), prog, el('span', fmtMs(r.durationAvgMs), 'conc-meter-val'));
        bars.append(line);
        row.append(head, bars);
        list.append(row);
      }
      list.append(el('p', 'Source: 10-minute member usage history (average full request duration).', 'conc-footnote'));
      concChart.replaceChildren(list);
      return;
    }

    if (!hasLive) {
      concSub.textContent = 'Does overlapping team usage slow providers down?';
      concChart.replaceChildren(el('p', 'No concurrent request data recorded in this window yet.', 'chart-empty'));
      return;
    }

    const isTtft = state.latencyMetric === 'ttft';
    concSub.textContent = mode === 'requests'
      ? `${isTtft ? 'TTFT' : 'Total duration'} grouped by simultaneous in-flight hub requests.`
      : `${isTtft ? 'TTFT' : 'Total duration'} grouped by simultaneous active members/workers.`;
    const labels = mode === 'requests'
      ? {'1': '1 request (solo)', '2': '2 concurrent', '3-4': '3–4 concurrent', '5+': '5+ concurrent'}
      : {'1': '1 active user', '2': '2 active users', '3+': '3+ active users'};
    const maxVal = Math.max(200, ...liveRows.flatMap(r => isTtft ? [r.ttftP50Ms || 0, r.ttftP95Ms || 0] : [r.durationP50Ms || 0, r.durationP95Ms || 0]));

    const list = el('div', undefined, 'conc-list');
    for (const r of liveRows) {
      const p50 = isTtft ? r.ttftP50Ms : r.durationP50Ms;
      const p95 = isTtft ? r.ttftP95Ms : r.durationP95Ms;
      const row = el('div', undefined, 'conc-row');
      const head = el('div', undefined, 'conc-row-head');
      const meta = `${fmtNum(r.requests)} req${r.rateLimits ? ` · ${r.rateLimits} 429` : ''}${r.errors ? ` · ${r.errorRatePct}% err` : ''}`;
      head.append(el('strong', labels[r.band] || r.band), el('span', meta, 'conc-row-meta'));
      const bars = el('div', undefined, 'conc-bars');
      for (const [tag, val, cls] of [['p50', p50, 'p50'], ['p95', p95, 'p95']]) {
        const line = el('div', undefined, 'conc-meter-line');
        const prog = el('progress', undefined, `conc-meter ${cls}`);
        prog.max = maxVal; prog.value = val || 0;
        line.append(el('span', tag), prog, el('span', fmtMs(val), 'conc-meter-val'));
        bars.append(line);
      }
      row.append(head, bars);
      list.append(row);
    }
    concChart.replaceChildren(list);
  }

  function renderHourlyChart(data) {
    // Re-index UTC hour buckets into viewer's local timezone hour (0..23).
    const offsetHours = -Math.round(new Date().getTimezoneOffset() / 60);
    const localHours = Array.from({length: 24}, (_, h) => ({
      hour: h, requests: 0, errors: 0, rateLimits: 0,
      ttftP50Ms: null, durationP50Ms: null, durationAvgMs: null,
    }));
    for (const entry of data.byHourUtc || []) {
      const localH = ((entry.hourUtc + offsetHours) % 24 + 24) % 24;
      localHours[localH] = {
        hour: localH,
        requests: entry.requests,
        errors: entry.errors,
        rateLimits: entry.rateLimits,
        ttftP50Ms: entry.ttftP50Ms,
        durationP50Ms: entry.durationP50Ms,
        durationAvgMs: entry.durationAvgMs,
      };
    }

    const hasData = localHours.some(h => h.requests > 0);
    if (!hasData) {
      hourlyReadout.replaceChildren(el('span', 'No hourly pattern data in this window yet.'));
      hourlyChart.replaceChildren(el('p', 'Waiting for traffic across hours of the day.', 'chart-empty'));
      hourlyLegend.replaceChildren();
      return;
    }

    const isTtft = state.latencyMetric === 'ttft';
    const latFor = h => isTtft
      ? (h.ttftP50Ms ?? null)
      : (h.durationP50Ms ?? h.durationAvgMs ?? null);
    const hasLat = localHours.some(h => latFor(h) !== null);
    const latVals = localHours.map(latFor).filter(v => v !== null);
    const maxReq = Math.max(1, ...localHours.map(h => h.requests));
    const maxLat = Math.max(200, ...(latVals.length ? latVals : [200])) * 1.15;
    const sortedLat = [...latVals].sort((a, b) => a - b);
    const q33 = sortedLat[Math.floor(sortedLat.length * 0.33)] || 0;
    const q75 = sortedLat[Math.floor(sortedLat.length * 0.75)] || 0;

    const W = 430, H = 215, padL = 38, padR = 42, padT = 16, padB = 28;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const step = plotW / 24;
    const barW = Math.max(6, step * 0.7);
    const xAt = i => padL + i * step + step / 2;
    const yReq = v => padT + plotH - (v / maxReq) * plotH;
    const yLat = v => padT + plotH - (v / maxLat) * plotH;

    const svg = svgEl('svg', {class: 'chart-svg', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Traffic and latency by local hour'});
    for (let i = 0; i <= 3; i++) {
      const frac = i / 3;
      const y = padT + plotH - frac * plotH;
      svg.append(svgEl('line', {class: 'svg-grid', x1: padL, y1: y, x2: W - padR, y2: y}));
      const l = svgEl('text', {class: 'svg-axis-label svg-axis-right', x: padL - 6, y: y + 4});
      l.textContent = fmtNum(Math.round(maxReq * frac));
      svg.append(l);
      if (hasLat && i > 0) {
        const r = svgEl('text', {class: 'svg-axis-label', x: W - padR + 5, y: y + 4});
        r.textContent = fmtMs(maxLat * frac);
        svg.append(r);
      }
    }
    for (const h of [0, 6, 12, 18, 23]) {
      const lbl = svgEl('text', {class: 'svg-axis-label svg-axis-center', x: xAt(h), y: H - 8});
      lbl.textContent = fmtHourLocal(h);
      svg.append(lbl);
    }

    const barNodes = [];
    const latPts = [];
    for (let i = 0; i < 24; i++) {
      const h = localHours[i];
      const lv = latFor(h);
      latPts.push(lv !== null ? [xAt(i), yLat(lv)] : null);
      let cls = 'svg-bar-muted';
      if (h.requests > 0) {
        if (lv === null) cls = 'svg-bar-mid';
        else if (lv <= q33) cls = 'svg-bar-fast';
        else if (lv <= q75) cls = 'svg-bar-mid';
        else cls = 'svg-bar-slow';
      }
      const y = yReq(h.requests);
      const rect = svgEl('rect', {
        class: cls,
        x: (xAt(i) - barW / 2).toFixed(1),
        y: y.toFixed(1),
        width: barW.toFixed(1),
        height: Math.max(h.requests ? 2 : 0, padT + plotH - y).toFixed(1),
        rx: 2,
      });
      svg.append(rect);
      barNodes.push({rect, baseClass: cls});
    }
    const latD = buildPath(latPts);
    if (latD) svg.append(svgEl('path', {class: 'svg-line-p95', d: latD}));

    const busiest = [...localHours].sort((a, b) => b.requests - a.requests)[0];
    const setReadout = idx => {
      for (let i = 0; i < barNodes.length; i++) {
        barNodes[i].rect.setAttribute('class', i === idx ? `${barNodes[i].baseClass} svg-bar-active` : barNodes[i].baseClass);
      }
      if (idx === null) {
        hourlyReadout.replaceChildren(
          el('span', 'Busiest hour: '),
          el('strong', `${fmtHourLocal(busiest.hour)} (${fmtNum(busiest.requests)} req)`),
          ...(latFor(busiest) !== null ? [el('span', `· ${fmtMs(latFor(busiest))}`)] : []),
        );
        return;
      }
      const h = localHours[idx];
      const lv = latFor(h);
      hourlyReadout.replaceChildren(
        el('strong', fmtHourLocal(h.hour)),
        el('span', `${fmtNum(h.requests)} req`),
        ...(lv !== null ? [el('span', `${isTtft ? 'TTFT p50' : 'Duration'} ${fmtMs(lv)}`)] : []),
        ...(h.errors ? [el('span', `${h.errors} err`, 'err-badge')] : []),
      );
    };

    for (let i = 0; i < 24; i++) {
      const hit = svgEl('rect', {
        class: 'svg-hit',
        x: (padL + i * step).toFixed(1),
        y: padT,
        width: step.toFixed(1),
        height: plotH,
      });
      hit.addEventListener('pointerenter', () => setReadout(i));
      svg.append(hit);
    }
    svg.addEventListener('pointerleave', () => setReadout(null));

    hourlyChart.replaceChildren(svg);
    setReadout(null);
    hourlyLegend.replaceChildren(
      makeLegendItem('Faster hour', 'sw-antigravity'),
      makeLegendItem('Typical', 'sw-member'),
      makeLegendItem('Slower hour', 'sw-p95'),
      ...(hasLat ? [makeLegendItem(`${isTtft ? 'TTFT p50' : 'Duration'} (right axis)`, 'sw-p95', true, true)] : []),
    );
  }

  function renderBreakdown(data) {
    const providers = data.providers || [];
    providerCardsNode.replaceChildren(...providers.map(p => {
      const btn = el('button', undefined, `provider-tile${state.provider === p.provider ? ' selected' : ''}`);
      btn.type = 'button';
      const head = el('div', undefined, 'provider-tile-head');
      const name = el('span', undefined, 'provider-tile-name');
      name.append(el('span', undefined, `legend-swatch sw-${p.provider}`), el('span', providerName(p.provider)));
      head.append(name, el('span', `${fmtNum(p.requests)} req (${p.sharePct}%)`, 'provider-tile-share'));
      const metrics = el('div', undefined, 'provider-tile-metrics');
      const m1 = el('div'); m1.append(el('span', 'TTFT p50 / p95'), el('strong', `${fmtMs(p.ttftP50Ms)} / ${fmtMs(p.ttftP95Ms)}`));
      const m2 = el('div'); m2.append(el('span', 'Duration p50'), el('strong', fmtMs(p.durationP50Ms)));
      const m3 = el('div'); m3.append(el('span', 'Peak conc.'), el('strong', `${p.peakConcurrency}×`));
      const m4 = el('div'); m4.append(el('span', 'Errors / 429'), el('strong', p.errors ? `${p.errorRatePct}% (${p.rateLimits})` : '0%'));
      metrics.append(m1, m2, m3, m4);
      btn.append(head, metrics);
      btn.addEventListener('click', () => {
        state.provider = state.provider === p.provider ? 'all' : p.provider;
        state.model = 'all';
        load();
      });
      return btn;
    }));

    const models = [...(data.models || [])];
    if (!models.length) {
      modelTableWrap.replaceChildren(el('p', data.summary.legacyRequests > 0
        ? 'Per-model breakdown populates automatically as new model requests flow through the hub.'
        : 'No per-model requests recorded in this time range yet.', 'muted'));
      return;
    }

    const valForSort = (row, key) => {
      const v = row[key];
      return v === null || v === undefined ? -1 : v;
    };
    models.sort((a, b) => {
      if (state.sortKey === 'model') return state.sortDir * a.model.localeCompare(b.model);
      return state.sortDir * (valForSort(a, state.sortKey) - valForSort(b, state.sortKey)) || b.requests - a.requests;
    });

    const cols = [
      ['model', 'Model', false],
      ['requests', 'Requests', true],
      ['ttftP50Ms', 'TTFT p50', true],
      ['ttftP95Ms', 'TTFT p95', true],
      ['durationP50Ms', 'Dur p50', true],
      ['durationP95Ms', 'Dur p95', true],
      ['avgConcurrency', 'Avg load', true],
      ['errorRatePct', 'Errors', true],
      ['ttftP50DeltaPct', 'TTFT shift', true],
    ];
    const table = el('table', undefined, 'model-table');
    const thead = el('thead'), headRow = el('tr');
    for (const [key, label, numeric] of cols) {
      const th = el('th', undefined, numeric ? 'num' : undefined);
      const arrow = state.sortKey === key ? (state.sortDir < 0 ? ' ↓' : ' ↑') : '';
      const btn = el('button', `${label}${arrow}`);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        if (state.sortKey === key) state.sortDir *= -1;
        else { state.sortKey = key; state.sortDir = key === 'model' ? 1 : -1; }
        renderBreakdown(state.data);
      });
      th.append(btn);
      headRow.append(th);
    }
    thead.append(headRow);
    const tbody = el('tbody');
    for (const row of models) {
      const tr = el('tr', undefined, state.model === row.model ? 'selected' : undefined);
      tr.tabIndex = 0;
      const selectModel = () => {
        if (state.model === row.model) state.model = 'all';
        else { state.provider = row.provider; state.model = row.model; }
        load();
      };
      tr.addEventListener('click', selectModel);
      tr.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectModel(); } });

      const tdModel = el('td');
      const wrap = el('span', undefined, 'model-cell');
      wrap.append(el('span', undefined, `legend-swatch sw-${row.provider}`), el('span', row.model), el('span', providerName(row.provider), 'model-sub'));
      tdModel.append(wrap);

      const tdReq = el('td', `${fmtNum(row.requests)} (${row.sharePct}%)`, 'num');
      const tdT50 = el('td', fmtMs(row.ttftP50Ms), 'num');
      const tdT95 = el('td', fmtMs(row.ttftP95Ms), 'num');
      const tdD50 = el('td', fmtMs(row.durationP50Ms), 'num');
      const tdD95 = el('td', fmtMs(row.durationP95Ms), 'num');
      const tdConc = el('td', `${fmtDec(row.avgConcurrency)}×`, 'num');
      const tdErr = el('td', undefined, 'num');
      if (row.errors > 0) {
        tdErr.append(el('span', `${row.errorRatePct}%${row.rateLimits ? ` (${row.rateLimits} 429)` : ''}`, row.errorRatePct >= 5 ? 'err-badge' : 'warn-badge'));
      } else {
        tdErr.textContent = '0%';
      }
      const tdShift = el('td', undefined, 'num');
      const badge = deltaBadge(row.ttftP50DeltaPct, true);
      if (badge) tdShift.append(badge); else tdShift.textContent = '—';

      tr.append(tdModel, tdReq, tdT50, tdT95, tdD50, tdD95, tdConc, tdErr, tdShift);
      tbody.append(tr);
    }
    table.append(thead, tbody);
    modelTableWrap.replaceChildren(table);
  }

  function renderAll(data) {
    state.data = data;
    if (!state.userChoseMetric) {
      state.latencyMetric = data.summary.liveRequests === 0 && data.summary.legacyRequests > 0 ? 'duration' : 'ttft';
    }
    updatedNode.textContent = `Updated ${fmtTimeShort(data.generatedAt, '24h')}`;
    renderFilters(data);
    renderBanner(data);
    renderKpis(data);
    renderInsights(data);
    renderLatencyChart(data);
    renderTrafficChart(data);
    renderConcurrencyCard(data);
    renderHourlyChart(data);
    renderBreakdown(data);
  }

  let loading = false;
  async function load() {
    if (loading) return;
    loading = true;
    refreshBtn.disabled = true;
    errorNode.textContent = '';
    try {
      const qs = new URLSearchParams({range: state.range, provider: state.provider, model: state.model});
      const response = await fetch(`/portal/analytics?${qs.toString()}`, {credentials: 'same-origin', cache: 'no-store'});
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Analytics are temporarily unavailable.');
      renderAll(data);
    } catch (error) {
      errorNode.textContent = error.message || 'Analytics could not be loaded.';
    } finally {
      loading = false;
      refreshBtn.disabled = false;
    }
  }

  rangeGroup.addEventListener('click', e => {
    const btn = e.target.closest('button[data-range]');
    if (!btn || btn.dataset.range === state.range) return;
    state.range = btn.dataset.range;
    load();
  });
  modelSelect.addEventListener('change', () => {
    state.model = modelSelect.value || 'all';
    load();
  });
  clearFilterBtn.addEventListener('click', () => {
    state.provider = 'all';
    state.model = 'all';
    load();
  });
  latencyToggle.addEventListener('click', e => {
    const btn = e.target.closest('button[data-metric]');
    if (!btn || btn.dataset.metric === state.latencyMetric) return;
    state.userChoseMetric = true;
    state.latencyMetric = btn.dataset.metric;
    if (state.data) { renderLatencyChart(state.data); renderConcurrencyCard(state.data); renderHourlyChart(state.data); }
  });
  trafficOverlayCheck.addEventListener('change', () => {
    state.showTrafficOverlay = trafficOverlayCheck.checked;
    if (state.data) renderLatencyChart(state.data);
  });
  trafficSplitToggle.addEventListener('click', e => {
    const btn = e.target.closest('button[data-split]');
    if (!btn || btn.dataset.split === state.trafficSplit) return;
    state.trafficSplit = btn.dataset.split;
    if (state.data) renderTrafficChart(state.data);
  });
  concToggle.addEventListener('click', e => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn || btn.dataset.mode === state.concurrencyMode) return;
    state.concurrencyMode = btn.dataset.mode;
    if (state.data) renderConcurrencyCard(state.data);
  });
  refreshBtn.addEventListener('click', () => load());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });

  load();
  setInterval(() => { if (!document.hidden) load(); }, 30 * 1000);
})();
