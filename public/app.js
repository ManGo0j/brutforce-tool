/* Rate-Limit Brute v2 — фронтенд (без зависимостей) */
'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const state = {
  rows: [],
  filter: 'all',
  search: '',
  sortKey: 'seq',
  sortDir: 'asc',
  running: false,
  paused: false,
  maxDom: 3000,
  es: null,
  total: 0,
  chart: { samples: [], lastPush: 0, lastCount: 0 },
  rateMode: 'fixed',
  modalItem: null,
};

/* ============================ KV-редакторы ============================ */

function addKv(listEl, k = '', v = '') {
  const wrap = document.createElement('div');
  wrap.className = 'kv';
  wrap.innerHTML =
    `<input class="kv-k" placeholder="ключ" value="${esc(k)}">
     <input class="kv-v" placeholder="значение" value="${esc(v)}">
     <button class="del" title="удалить">✕</button>`;
  wrap.querySelector('.del').onclick = () => wrap.remove();
  listEl.appendChild(wrap);
}
function readKv(listEl) {
  return $$('.kv', listEl).map((r) => ({ k: r.querySelector('.kv-k').value.trim(), v: r.querySelector('.kv-v').value })).filter((x) => x.k);
}

/* ============================ Поля ============================ */

function makeField(data = {}) {
  const d = document.createElement('div');
  d.className = 'field';
  d.innerHTML = `
    <div class="field-head">
      <input class="name" placeholder="имя поля (password)" value="${esc(data.name || '')}">
      <select class="mode"><option value="brute">перебор</option><option value="fixed">фикс</option></select>
      <button class="del" title="удалить">✕</button>
    </div>
    <div class="field-opts">
      <label class="col source-col"><span>Источник</span>
        <select class="source"><option value="alphabet">алфавит</option><option value="list">список</option></select>
      </label>
      <label class="col"><span>Кодирование</span>
        <select class="encoding">
          <option value="none">none</option><option value="url">url</option>
          <option value="base64">base64</option><option value="hex">hex</option>
        </select>
      </label>
    </div>
    <div class="fixed-wrap" style="display:none">
      <label class="col"><span>Фиксированное значение</span>
        <input class="fixed-val" type="text" value="${esc(data.value || '')}" placeholder="admin">
      </label>
    </div>
    <div class="brute-wrap">
      <div class="alpha-wrap">
        <label class="col"><span>Алфавит</span>
          <textarea class="alphabet" rows="2" placeholder="abcdefghijklmnopqrstuvwxyz0123456789">${esc(data.alphabet || '')}</textarea>
        </label>
        <div class="chips">
          <span class="chip-p" data-alpha="abcdefghijklmnopqrstuvwxyz">a-z</span>
          <span class="chip-p" data-alpha="ABCDEFGHIJKLMNOPQRSTUVWXYZ">A-Z</span>
          <span class="chip-p" data-alpha="0123456789">0-9</span>
          <span class="chip-p" data-alpha="!@#$%^&*()-_=+[]{};:,.<>/?">спец</span>
        </div>
        <div class="grid2">
          <label class="col"><span>Мин. длина</span><input class="minLen" type="number" min="0" value="${data.minLen != null ? data.minLen : 1}"></label>
          <label class="col"><span>Макс. длина</span><input class="maxLen" type="number" min="1" value="${data.maxLen != null ? data.maxLen : 1}"></label>
        </div>
      </div>
      <div class="list-wrap" style="display:none">
        <label class="col"><span>Значения — по одному в строке</span>
          <textarea class="values" rows="5" placeholder="admin&#10;root&#10;test">${esc(data.values || '')}</textarea>
        </label>
      </div>
      <div class="grid2">
        <label class="col"><span>Префикс</span><input class="prefix" type="text" value="${esc(data.prefix || '')}"></label>
        <label class="col"><span>Суффикс</span><input class="suffix" type="text" value="${esc(data.suffix || '')}"></label>
      </div>
    </div>`;

  const modeSel = d.querySelector('.mode');
  const srcSel = d.querySelector('.source');
  const encSel = d.querySelector('.encoding');
  modeSel.value = data.mode || 'brute';
  srcSel.value = data.source || 'alphabet';
  encSel.value = data.encoding || 'none';

  function sync() {
    const brute = modeSel.value === 'brute';
    const list = srcSel.value === 'list';
    d.querySelector('.brute-wrap').style.display = brute ? '' : 'none';
    d.querySelector('.fixed-wrap').style.display = brute ? 'none' : '';
    d.querySelector('.alpha-wrap').style.display = brute && !list ? '' : 'none';
    d.querySelector('.list-wrap').style.display = brute && list ? '' : 'none';
    d.querySelector('.source-col').style.display = brute ? '' : 'none';
    updateEstimate();
  }
  modeSel.onchange = sync;
  srcSel.onchange = sync;
  sync();

  d.querySelector('.del').onclick = () => { d.remove(); updateEstimate(); };
  d.querySelectorAll('.chip-p').forEach((ch) => {
    ch.onclick = () => {
      const ta = d.querySelector('.alphabet');
      ta.value += ch.dataset.alpha;
      updateEstimate();
    };
  });
  d.addEventListener('input', updateEstimate);
  d.addEventListener('change', updateEstimate);
  return d;
}

function readFields() {
  return $$('#fieldsList .field').map((d) => {
    const mode = d.querySelector('.mode').value;
    const f = {
      name: d.querySelector('.name').value.trim(),
      mode,
      source: d.querySelector('.source').value,
      encoding: d.querySelector('.encoding').value,
      prefix: d.querySelector('.prefix').value,
      suffix: d.querySelector('.suffix').value,
    };
    if (mode === 'fixed') {
      f.value = d.querySelector('.fixed-val').value;
    } else {
      f.alphabet = d.querySelector('.alphabet').value;
      f.values = d.querySelector('.values').value;
      f.minLen = Math.max(0, Number(d.querySelector('.minLen').value) || 0);
      f.maxLen = Math.max(f.minLen, Number(d.querySelector('.maxLen').value) || f.minLen);
    }
    return f;
  }).filter((f) => f.name);
}

/* ============================ Оценка ============================ */

function fieldCount(f) {
  if (f.mode === 'fixed') return 1;
  if (f.source === 'list') {
    const n = (f.values || '').split(/\r?\n/).filter((s) => s.length > 0).length;
    return Math.max(1, n);
  }
  const n = (f.alphabet || '').length;
  if (!n) return 1;
  const min = Math.max(0, f.minLen || 0);
  const max = Math.max(min, f.maxLen || min);
  let total = 0;
  for (let l = min; l <= max; l++) total += Math.pow(n, l);
  return total;
}

function computeTotal() {
  const fields = readFields();
  if (!fields.length) return 0;
  const mode = document.querySelector('input[name="mode"]:checked').value;
  if (mode === 'perfield') {
    return fields.filter((f) => f.mode === 'brute').reduce((a, f) => a + fieldCount(f), 0);
  }
  return fields.reduce((a, f) => a * Math.max(1, fieldCount(f)), 1);
}

function updateEstimate() {
  const el = $('#estimate');
  if (!el) return;
  state.total = computeTotal();
  if (!readFields().length) {
    el.textContent = '';
    el.className = 'estimate';
    updateProgress(0);
    return;
  }
  const big = state.total > 1e6;
  el.textContent = state.total.toLocaleString('ru-RU') + ' комбинаций';
  el.className = 'estimate' + (big ? ' bad' : '');
  updateProgress(0);
}

/* ============================ Конфиг ============================ */

function patterns(v) {
  return String(v || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}
function num(v) {
  return Number(v) || 0;
}

function buildConfig() {
  const csrfName = $('#csrfName').value.trim();
  const rateMode = document.querySelector('input[name="rateMode"]:checked').value;
  return {
    url: $('#url').value.trim(),
    method: $('#method').value,
    contentType: $('#contentType').value,
    rawContentType: $('#rawContentType').value,
    bodyTemplate: $('#bodyTemplate').value,
    rejectUnauthorized: $('#rejectUnauthorized').checked,
    sessionFetch: $('#sessionFetch').checked,
    csrfEnabled: $('#csrfEnabled').checked,
    csrfToken: csrfName ? { name: csrfName, value: $('#csrfValue').value } : null,
    headers: readKv($('#headersList')),
    cookies: readKv($('#cookiesList')),
    fields: readFields(),
    mode: document.querySelector('input[name="mode"]:checked').value,
    rate: {
      mode: rateMode,
      targetRps: num($('#targetRps').value),
      burst: Math.max(1, num($('#burst').value)),
      startRps: Math.max(1, num($('#startRps').value)),
      stepRps: Math.max(1, num($('#stepRps').value)),
      stepDurationMs: Math.max(250, num($('#stepDurationMs').value)),
      maxRps: Math.max(1, num($('#maxRps').value)),
    },
    concurrency: Math.max(1, num($('#concurrency').value)),
    delayMs: num($('#delayMs').value),
    jitterMs: num($('#jitterMs').value),
    timeoutMs: num($('#timeoutMs').value) || 10000,
    maxRequests: num($('#maxRequests').value),
    detection: {
      rateLimitStatuses: $('#rlStatuses').value.split(',').map((s) => Number(s.trim())).filter((n) => n > 0),
      rateLimitHeaders: $('#rlHeaders').value.split(',').map((s) => s.trim()).filter(Boolean),
      bodyMarkers: patterns($('#rlMarkers').value),
      successMarkers: patterns($('#successMarkers').value),
      blockedMarkers: patterns($('#blockedMarkers').value),
      stopAfter: num($('#stopAfter').value),
      stopOnHit: $('#stopOnHit').checked,
      stopOnBlocked: $('#stopOnBlocked').checked,
    },
    bypass: {
      xffEnabled: $('#xffEnabled').checked,
      xffHeader: $('#xffHeader').value.trim() || 'X-Forwarded-For',
      xffValues: $('#xffValues').value,
      uaEnabled: $('#uaEnabled').checked,
    },
    proxy: {
      list: $('#proxyList').value,
      mode: $('#proxyMode').value,
    },
  };
}

function setVal(id, v) {
  const el = $('#' + id);
  if (!el) return;
  el.value = v == null ? '' : v;
}
function setChecked(id, v) {
  const el = $('#' + id);
  if (el) el.checked = !!v;
}

function applyConfig(cfg) {
  if (!cfg) return;
  setVal('url', cfg.url);
  setVal('method', cfg.method || 'POST');
  setVal('contentType', cfg.contentType || 'form');
  setVal('rawContentType', cfg.rawContentType || '');
  setVal('bodyTemplate', cfg.bodyTemplate || '');
  setChecked('rejectUnauthorized', cfg.rejectUnauthorized !== false);
  setChecked('sessionFetch', cfg.sessionFetch !== false);
  setChecked('csrfEnabled', cfg.csrfEnabled !== false);
  setVal('csrfName', cfg.csrfToken ? cfg.csrfToken.name : '');
  setVal('csrfValue', cfg.csrfToken ? cfg.csrfToken.value : '');

  const hdr = $('#headersList'); hdr.innerHTML = '';
  (cfg.headers || []).forEach((h) => addKv(hdr, h.k, h.v));
  const ck = $('#cookiesList'); ck.innerHTML = '';
  (cfg.cookies || []).forEach((c) => addKv(ck, c.k, c.v));

  const fl = $('#fieldsList'); fl.innerHTML = '';
  (cfg.fields || []).forEach((f) => fl.appendChild(makeField(f)));
  if (!fl.children.length) fl.appendChild(makeField({}));

  const mode = cfg.mode || 'cartesian';
  $$('input[name="mode"]').forEach((r) => (r.checked = r.value === mode));

  const rate = cfg.rate || {};
  const rateMode = rate.mode === 'ramp' ? 'ramp' : 'fixed';
  $$('input[name="rateMode"]').forEach((r) => (r.checked = r.value === rateMode));
  state.rateMode = rateMode;
  setVal('targetRps', rate.targetRps || 0);
  setVal('burst', rate.burst || 1);
  setVal('startRps', rate.startRps || 5);
  setVal('stepRps', rate.stepRps || 5);
  setVal('stepDurationMs', rate.stepDurationMs || 1000);
  setVal('maxRps', rate.maxRps || 200);
  toggleRateWraps();

  setVal('concurrency', cfg.concurrency || 5);
  setVal('delayMs', cfg.delayMs || 0);
  setVal('jitterMs', cfg.jitterMs || 0);
  setVal('timeoutMs', cfg.timeoutMs || 10000);
  setVal('maxRequests', cfg.maxRequests || 0);

  const d = cfg.detection || {};
  setVal('rlStatuses', (d.rateLimitStatuses || [429]).join(', '));
  setVal('rlHeaders', (d.rateLimitHeaders || []).join(', '));
  setVal('rlMarkers', (d.bodyMarkers || []).join('\n'));
  setVal('successMarkers', (d.successMarkers || []).join('\n'));
  setVal('blockedMarkers', (d.blockedMarkers || []).join('\n'));
  setVal('stopAfter', d.stopAfter || 0);
  setChecked('stopOnHit', d.stopOnHit);
  setChecked('stopOnBlocked', d.stopOnBlocked);

  const b = cfg.bypass || {};
  setChecked('xffEnabled', b.xffEnabled);
  setVal('xffHeader', b.xffHeader || 'X-Forwarded-For');
  setVal('xffValues', b.xffValues || '');
  setChecked('uaEnabled', b.uaEnabled);

  const px = cfg.proxy || {};
  setVal('proxyList', Array.isArray(px.list) ? px.list.join('\n') : (px.list || ''));
  setVal('proxyMode', px.mode === 'random' ? 'random' : 'round-robin');

  $('#contentType').dispatchEvent(new Event('change'));
  updateEstimate();
}

/* ============================ Профили ============================ */

const PKEY = 'rlbrute.profiles.v2';

function loadProfiles() {
  try { return JSON.parse(localStorage.getItem(PKEY) || '{}') || {}; } catch (e) { return {}; }
}
function saveProfiles(obj) {
  try { localStorage.setItem(PKEY, JSON.stringify(obj)); } catch (e) {}
}

function renderProfiles() {
  const box = $('#profilesList');
  const data = loadProfiles();
  box.innerHTML = '';
  const names = Object.keys(data);
  if (!names.length) {
    box.innerHTML = '<span class="dim">нет сохранённых профилей</span>';
    return;
  }
  for (const name of names) {
    const chip = document.createElement('span');
    chip.className = 'profile-chip';
    chip.innerHTML = `<span class="pname" style="cursor:pointer">${esc(name)}</span><button class="x" title="удалить">✕</button>`;
    chip.querySelector('.pname').onclick = () => { applyConfig(data[name]); };
    chip.querySelector('.x').onclick = () => {
      const d = loadProfiles(); delete d[name]; saveProfiles(d); renderProfiles();
    };
    box.appendChild(chip);
  }
}

function saveCurrentProfile() {
  const name = $('#profileName').value.trim() || ('профиль ' + new Date().toLocaleTimeString('ru-RU'));
  const d = loadProfiles();
  d[name] = buildConfig();
  saveProfiles(d);
  $('#profileName').value = '';
  renderProfiles();
}

function download(name, mime, text) {
  const blob = new Blob([text], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

/* ============================ Тема / вкладки ============================ */

function initTheme() {
  const attr = document.documentElement.getAttribute('data-theme');
  let t = attr === 'light' || attr === 'dark' ? attr : 'dark';
  if (!attr) {
    try { t = localStorage.getItem('rlbrute.theme') || 'dark'; } catch (e) {}
    const q = new URLSearchParams(location.search).get('theme');
    if (q === 'light' || q === 'dark') t = q;
    document.documentElement.setAttribute('data-theme', t);
  }
  $('#btnTheme').textContent = '◐';
  $('#btnTheme').title = 'Тема: ' + (t === 'dark' ? 'тёмная' : 'светлая');
}
function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', cur);
  try { localStorage.setItem('rlbrute.theme', cur); } catch (e) {}
  $('#btnTheme').title = 'Тема: ' + (cur === 'dark' ? 'тёмная' : 'светлая');
}

function switchTab(name) {
  $$('#tabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('.pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === name));
}

function toggleRateWraps() {
  const mode = document.querySelector('input[name="rateMode"]:checked').value;
  state.rateMode = mode;
  $('#rateFixedWrap').style.display = mode === 'fixed' ? '' : 'none';
  $('#rateRampWrap').style.display = mode === 'ramp' ? '' : 'none';
}

/* ============================ Таблица ============================ */

function classify(it) {
  if (it.rateLimited) return 'limited';
  if (it.hit) return 'hit';
  if (it.error) return 'error';
  if (it.status >= 200 && it.status < 400) return 'success';
  return 'other';
}

function statusBadge(status, error) {
  if (error) return '<span class="badge b0">ERR</span>';
  if (status === 429) return '<span class="badge b429">429</span>';
  if (status >= 500) return `<span class="badge b5xx">${status}</span>`;
  if (status >= 400) return `<span class="badge b4xx">${status}</span>`;
  if (status >= 300) return `<span class="badge b3xx">${status}</span>`;
  return `<span class="badge b2xx">${status}</span>`;
}

function valsHtml(values) {
  return Object.keys(values || {}).map((k) => `${esc(k)}=<b>${esc(values[k])}</b>`).join('  ');
}

function matchesFilter(cls, filter) {
  return filter === 'all' || cls === filter;
}
function matchesSearch(it, q) {
  if (!q) return true;
  const hay = (JSON.stringify(it.values || {}) + ' ' + (it.status == null ? '' : it.status) + ' ' + (it.snippet || '') + ' ' + (it.error || '')).toLowerCase();
  return hay.includes(q);
}

function buildRow(it) {
  const tr = document.createElement('tr');
  tr.className = it._cls === 'limited' ? 'row-limited' : it._cls === 'hit' ? 'row-hit' : it._cls === 'error' ? 'row-error' : '';
  tr.innerHTML = `
    <td class="mono">${it.seq}</td>
    <td class="vals">${valsHtml(it.values)}</td>
    <td>${statusBadge(it.status, it.error)}</td>
    <td class="mono">${it.ms != null ? it.ms : ''}</td>
    <td class="mono">${it.size != null ? it.size : ''}</td>
    <td>${it.rateLimited ? '<span class="rl-yes">ДА</span>' : '<span class="dim">—</span>'}</td>
    <td>${it.hit ? '<span class="hit-yes">ХИТ</span>' : '<span class="dim">—</span>'}</td>
    <td class="snip">${esc((it.snippet || it.error || '').replace(/\s+/g, ' ').slice(0, 160))}</td>`;
  tr.onclick = () => openModal(it);
  return tr;
}

function appendRow(it) {
  it._cls = classify(it);
  state.rows.push(it);
  if (!matchesFilter(it._cls, state.filter) || !matchesSearch(it, state.search)) return;
  const tbody = $('#tbody');
  tbody.appendChild(buildRow(it));
  while (tbody.children.length > state.maxDom) tbody.removeChild(tbody.firstChild);
  $('#empty').style.display = 'none';
}

function renderTable() {
  const tbody = $('#tbody');
  tbody.innerHTML = '';
  const q = state.search;
  let list = state.rows.filter((it) => matchesFilter(it._cls || classify(it), state.filter) && matchesSearch(it, q));
  const key = state.sortKey;
  const dir = state.sortDir === 'asc' ? 1 : -1;
  list.sort((a, b) => {
    let av = a[key], bv = b[key];
    if (av == null) av = -Infinity;
    if (bv == null) bv = -Infinity;
    if (typeof av === 'string') return av.localeCompare(bv) * dir;
    return (av - bv) * dir;
  });
  if (list.length > state.maxDom) list = list.slice(0, state.maxDom);
  const frag = document.createDocumentFragment();
  for (const it of list) frag.appendChild(buildRow(it));
  tbody.appendChild(frag);
  $('#empty').style.display = list.length ? 'none' : '';
}

function applyFilter(f) {
  state.filter = f;
  $$('#filters .chip').forEach((c) => c.classList.toggle('active', c.dataset.filter === f));
  renderTable();
}

/* ============================ Статистика / график ============================ */

function updateStats(s) {
  if (!s) return;
  $('#stSent').textContent = s.sent;
  $('#stSuccess').textContent = s.success;
  $('#stLimited').textContent = s.rateLimited;
  $('#stHits').textContent = s.hits;
  $('#stError').textContent = s.error;
  $('#stRps').textContent = (s.rps || 0).toFixed(1);
  $('#stTime').textContent = ((s.elapsedMs || 0) / 1000).toFixed(1) + 's';
  $('#curRate').textContent = s.currentRps > 0 ? String(Math.round(s.currentRps)) : '∞';
  const pu = $('#proxyUsed');
  if (pu) pu.textContent = s.proxiesUsed || 0;

  updateProgress(s.sent);

  const now = Date.now();
  if (now - state.chart.lastPush > 400) {
    state.chart.lastPush = now;
    const dLimited = Math.max(0, s.rateLimited - state.chart.lastCount);
    state.chart.lastCount = s.rateLimited;
    state.chart.samples.push({ rps: s.rps || 0, dLimited });
    if (state.chart.samples.length > 240) state.chart.samples.shift();
    drawChart();
  }
  updatePercentiles();
}

function updateProgress(sent) {
  const total = state.total;
  const fill = $('#progressFill');
  const txt = $('#progressText');
  if (!fill) return;
  if (!total) {
    fill.style.width = '0%';
    txt.textContent = sent ? sent + ' отправлено' : '—';
    return;
  }
  const pct = Math.min(100, (sent / total) * 100);
  fill.style.width = pct + '%';
  txt.textContent = sent + ' / ' + total.toLocaleString('ru-RU') + '  (' + pct.toFixed(1) + '%)';
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function drawChart() {
  const c = $('#chart');
  if (!c) return;
  const dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth || 600;
  const h = 90;
  if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const accent = cssVar('--accent') || '#d08a3a';
  const warn = cssVar('--warn') || '#c76a45';
  const line = cssVar('--line') || '#302d26';

  ctx.strokeStyle = line;
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, h - 22); ctx.lineTo(w, h - 22); ctx.stroke();

  const s = state.chart.samples;
  if (s.length < 2) {
    ctx.fillStyle = cssVar('--muted') || '#948f82';
    ctx.font = '11px Consolas, monospace';
    ctx.fillText('RPS / лимиты по времени', 10, 16);
    return;
  }

  const maxRps = Math.max(1, ...s.map((x) => x.rps));
  const x0 = 6, x1 = w - 6;
  const yTop = 8, yBot = h - 26;
  const step = (x1 - x0) / (s.length - 1);

  // лимиты (столбики)
  const maxDL = Math.max(1, ...s.map((x) => x.dLimited));
  ctx.fillStyle = warn;
  for (let i = 0; i < s.length; i++) {
    if (!s[i].dLimited) continue;
    const bh = Math.max(2, (s[i].dLimited / maxDL) * (yBot - yTop));
    ctx.globalAlpha = 0.35;
    ctx.fillRect(x0 + i * step - 1, yBot - bh, Math.max(2, step * 0.8), bh);
    ctx.globalAlpha = 1;
  }

  // RPS линия
  ctx.strokeStyle = accent;
  ctx.lineWidth = 2;
  ctx.beginPath();
  s.forEach((x, i) => {
    const px = x0 + i * step;
    const py = yBot - (x.rps / maxRps) * (yBot - yTop);
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  });
  ctx.stroke();

  ctx.fillStyle = cssVar('--muted') || '#948f82';
  ctx.font = '10px Consolas, monospace';
  ctx.fillText('max ' + Math.round(maxRps) + ' rps', 8, 12);
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const i = Math.min(arr.length - 1, Math.floor((p / 100) * arr.length));
  return arr[i];
}

// построить график RPS/лимитов по сохранённым результатам (после перезагрузки)
function buildChartFromRows() {
  const rows = state.rows.filter((r) => r.startedAt);
  if (rows.length < 2) { state.chart.samples = []; drawChart(); return; }
  const t0 = Math.min(...rows.map((r) => r.startedAt));
  const t1 = Math.max(...rows.map((r) => r.startedAt));
  const span = Math.max(1, t1 - t0);
  const N = Math.min(60, Math.max(2, Math.round(span / 250)));
  const bucketMs = span / N;
  const buckets = Array.from({ length: N }, () => ({ count: 0, limited: 0 }));
  for (const r of rows) {
    let i = Math.floor((r.startedAt - t0) / bucketMs);
    if (i >= N) i = N - 1;
    if (i < 0) i = 0;
    buckets[i].count++;
    if (r.rateLimited) buckets[i].limited++;
  }
  state.chart.samples = buckets.map((b) => ({ rps: b.count / (bucketMs / 1000), dLimited: b.limited }));
  drawChart();
}
function updatePercentiles(force) {
  if (!force && Date.now() - (state.chart.lastPct || 0) < 700) return;
  state.chart.lastPct = Date.now();
  const ms = state.rows.filter((r) => r.ms != null).map((r) => r.ms).sort((a, b) => a - b);
  $('#p50').textContent = ms.length ? pct(ms, 50) + ' ms' : '—';
  $('#p95').textContent = ms.length ? pct(ms, 95) + ' ms' : '—';
  $('#p99').textContent = ms.length ? pct(ms, 99) + ' ms' : '—';
}

/* ============================ Модалка / cURL ============================ */

function openModal(it) {
  state.modalItem = it;
  $('#modalTitle').textContent = 'Запрос #' + it.seq + (it.rateLimited ? ' · лимит' : '') + (it.hit ? ' · ХИТ' : '');
  const L = [];
  L.push('Значения полей:');
  Object.keys(it.values || {}).forEach((k) => L.push('  ' + k + ' = ' + it.values[k]));
  L.push('');
  if (it.proxy) L.push('Прокси: ' + it.proxy);
  if (it.request) {
    L.push('Запрос:');
    L.push('  ' + it.request.method + ' ' + it.request.url);
    Object.keys(it.request.headers || {}).forEach((k) => L.push('  ' + k + ': ' + it.request.headers[k]));
    if (it.request.body) { L.push('  --- тело ---'); L.push('  ' + it.request.body); }
    L.push('');
  }
  L.push('Ответ: ' + (it.error ? 'ошибка — ' + it.error : it.status));
  if (it.ms != null) L.push('  время: ' + it.ms + ' мс');
  if (it.size != null) L.push('  размер: ' + it.size + ' байт');
  L.push('  рейт-лимит: ' + (it.rateLimited ? 'ДА' : 'нет'));
  L.push('  хит: ' + (it.hit ? 'ДА' : 'нет'));
  L.push('  блокировка: ' + (it.blocked ? 'ДА' : 'нет'));
  if (it.headers) {
    L.push('');
    L.push('Заголовки ответа:');
    Object.keys(it.headers).forEach((k) => L.push('  ' + k + ': ' + it.headers[k]));
  }
  if (it.snippet) { L.push(''); L.push('Фрагмент тела:'); L.push(it.snippet); }
  $('#modalBody').textContent = L.join('\n');
  $('#modal').style.display = 'flex';
}

function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function buildCurl(it) {
  if (!it.request) return '';
  const r = it.request;
  const parts = ['curl -i -sS -X ' + r.method + ' ' + shellQuote(r.url)];
  Object.keys(r.headers || {}).forEach((k) => {
    if (k.toLowerCase() === 'content-length') return;
    parts.push('  -H ' + shellQuote(k + ': ' + r.headers[k]));
  });
  if (r.body) parts.push('  --data-raw ' + shellQuote(r.body));
  return parts.join(' \\\n');
}

async function copyCurl() {
  const it = state.modalItem;
  if (!it) return;
  const txt = buildCurl(it);
  try {
    await navigator.clipboard.writeText(txt);
    $('#btnCurl').textContent = 'Скопировано ✓';
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = txt; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); ta.remove();
    $('#btnCurl').textContent = 'Скопировано ✓';
  }
  setTimeout(() => { $('#btnCurl').textContent = 'Копировать cURL'; }, 1500);
}

/* ============================ Экспорт ============================ */

function csvCell(v) {
  return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
}
function exportCsv() {
  if (!state.rows.length) return alert('Нет данных');
  const head = ['seq', 'values', 'status', 'ms', 'size', 'rate_limited', 'hit', 'blocked', 'error', 'snippet'];
  const lines = [head.join(',')];
  for (const it of state.rows) {
    const vals = Object.keys(it.values || {}).map((k) => k + '=' + it.values[k]).join(' ');
    lines.push([
      it.seq, csvCell(vals), it.status == null ? '' : it.status, it.ms == null ? '' : it.ms,
      it.size == null ? '' : it.size, it.rateLimited ? 1 : 0, it.hit ? 1 : 0, it.blocked ? 1 : 0,
      csvCell(it.error || ''), csvCell(it.snippet || ''),
    ].join(','));
  }
  download('rate-limit-results.csv', 'text/csv;charset=utf-8', '\uFEFF' + lines.join('\r\n'));
}
function exportJson() {
  if (!state.rows.length) return alert('Нет данных');
  const clean = state.rows.map((it) => ({
    seq: it.seq, values: it.values, status: it.status, ms: it.ms, size: it.size,
    rateLimited: !!it.rateLimited, hit: !!it.hit, blocked: !!it.blocked,
    error: it.error || null, request: it.request || null, snippet: it.snippet || null,
  }));
  download('rate-limit-results.json', 'application/json;charset=utf-8', JSON.stringify(clean, null, 2));
}

/* ============================ Запуск ============================ */

function clearResults() {
  state.rows = [];
  state.chart.samples = [];
  state.chart.lastCount = 0;
  state.chart.lastPush = 0;
  $('#tbody').innerHTML = '';
  $('#empty').style.display = '';
  updateStats({ sent: 0, success: 0, rateLimited: 0, hits: 0, error: 0, rps: 0, elapsedMs: 0, currentRps: 0 });
  drawChart();
}

function setRunStatus(text, cls) {
  const el = $('#runStatus');
  el.textContent = text;
  el.className = 'run-status ' + cls;
}

function setRunning(on) {
  state.running = on;
  $('#btnStart').disabled = on;
  $('#btnPause').disabled = !on;
  $('#btnStop').disabled = !on;
  if (!on) { state.paused = false; $('#btnPause').textContent = '⏸ Пауза'; }
  if (on) setRunStatus('выполняется…', 'run');
}

const REASONS = {
  'rate-limit': 'остановлено: рейт-лимит',
  'max-requests': 'остановлено: лимит запросов',
  hit: 'остановлено: найден хит',
  blocked: 'остановлено: блокировка',
  finished: 'завершено',
  stopped: 'остановлено вручную',
  'config-error': 'ошибка конфигурации',
  error: 'ошибка выполнения',
};

async function start() {
  const cfg = buildConfig();
  if (!cfg.url) return alert('Укажите URL');
  if (!cfg.fields.length) return alert('Добавьте хотя бы одно поле (или одно фиксированное — для пробы)');
  if (cfg.mode === 'perfield' && !cfg.fields.some((f) => f.mode === 'brute')) {
    return alert('В режиме «по одному полю» нужно хотя бы одно поле в режиме перебора');
  }
  clearResults();
  updateEstimate();
  setRunStatus('запуск…', 'run');
  $('#btnStart').disabled = true;

  let res;
  try {
    res = await fetch('/api/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(cfg),
    });
  } catch (e) {
    $('#btnStart').disabled = false;
    setRunStatus('ошибка сети', 'idle');
    return alert('Не удалось связаться с сервером: ' + e.message);
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    $('#btnStart').disabled = false;
    setRunStatus('готов', 'idle');
    return alert(j.error || 'Не удалось запустить');
  }
  setRunning(true);
}

async function stop() {
  try { await fetch('/api/stop', { method: 'POST' }); } catch (e) {}
}
async function togglePause() {
  if (!state.running) return;
  state.paused = !state.paused;
  $('#btnPause').textContent = state.paused ? '▶ Продолжить' : '⏸ Пауза';
  try { await fetch(state.paused ? '/api/pause' : '/api/resume', { method: 'POST' }); } catch (e) {}
  setRunStatus(state.paused ? 'пауза' : 'выполняется…', state.paused ? 'paused' : 'run');
}

/* ============================ Загрузка страницы ============================ */

async function fetchPage() {
  const url = $('#url').value.trim();
  if (!url) return alert('Укажите URL');
  const headers = {};
  readKv($('#headersList')).forEach((h) => (headers[h.k] = h.v));
  const info = $('#fetchInfo');
  info.textContent = 'Загрузка…';
  let res;
  try {
    res = await fetch('/api/fetch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, headers, rejectUnauthorized: $('#rejectUnauthorized').checked, timeoutMs: num($('#timeoutMs').value) || 10000 }),
    });
  } catch (e) {
    info.textContent = 'Ошибка сети: ' + e.message;
    return;
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { info.textContent = 'Ошибка: ' + (j.error || 'не удалось загрузить'); return; }

  info.innerHTML = '';
  const line = document.createElement('div');
  line.innerHTML = `Статус: <b>${esc(j.status)}</b> · полей: <b>${(j.fields || []).length}</b>` + (j.csrf ? ` · CSRF: <b>${esc(j.csrf.name)}</b>` : '');
  info.appendChild(line);

  if (j.csrf) { $('#csrfName').value = j.csrf.name; $('#csrfValue').value = j.csrf.value; }
  for (const c of j.cookies || []) {
    const i = c.indexOf('=');
    if (i > 0) addKv($('#cookiesList'), c.slice(0, i), c.slice(i + 1));
  }
  if ((j.fields || []).length) {
    const found = document.createElement('div');
    found.className = 'found';
    const lbl = document.createElement('span');
    lbl.className = 'lbl'; lbl.textContent = 'Найдены поля (нажмите):';
    found.appendChild(lbl);
    for (const f of j.fields) {
      const t = document.createElement('span');
      t.className = 'tag';
      t.textContent = f.name + ' (' + f.type + ')';
      t.onclick = () => { $('#fieldsList').appendChild(makeField({ name: f.name })); updateEstimate(); };
      found.appendChild(t);
    }
    info.appendChild(found);
  }
}

/* ============================ SSE ============================ */

function connectEvents() {
  if (state.es) state.es.close();
  const es = new EventSource('/api/events');
  state.es = es;
  es.onopen = () => setConn(true);
  es.onerror = () => setConn(false);
  es.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    const { type, payload } = msg;
    if (type === 'request') appendRow(payload);
    else if (type === 'stats') updateStats(payload);
    else if (type === 'error') onError(payload);
    else if (type === 'done') onDone(payload);
  };
}

function setConn(on) {
  const el = $('#conn');
  el.className = 'conn ' + (on ? 'on' : 'off');
  el.textContent = on ? 'online' : 'offline';
}

function onError(p) {
  setRunning(false);
  setRunStatus('ошибка', 'idle');
  alert('Ошибка: ' + (p && p.message ? p.message : 'неизвестная'));
}
function onDone(p) {
  setRunning(false);
  setRunStatus(REASONS[p && p.reason] || 'завершено', 'done');
  renderTable();
  drawChart();
  updatePercentiles(true);
}

/* ============================ Результаты прошлого прогона ============================ */

function loadLastResults() {
  return fetch('/api/results').then((r) => (r.ok ? r.json() : null)).then((data) => {
    if (!data || !Array.isArray(data.results) || !data.results.length) return;
    state.rows = [];
    for (const it of data.results) { it._cls = classify(it); state.rows.push(it); }
    if (data.stats) updateStats(data.stats);
    renderTable();
    buildChartFromRows();
    updatePercentiles(true);
  }).catch(() => {});
}

/* ============================ Bind / init ============================ */

function bind() {
  $('#tabs').addEventListener('click', (e) => {
    const t = e.target.closest('.tab');
    if (t) switchTab(t.dataset.tab);
  });

  $('#contentType').onchange = () => {
    const ct = $('#contentType').value;
    $('#rawCtWrap').style.display = ct === 'raw' ? '' : 'none';
    $('#bodyTplWrap').style.display = ct === 'form' ? 'none' : '';
  };

  $$('input[name="mode"]').forEach((r) => (r.onchange = updateEstimate));
  $$('input[name="rateMode"]').forEach((r) => (r.onchange = toggleRateWraps));

  $('#btnAddField').onclick = () => { $('#fieldsList').appendChild(makeField({})); updateEstimate(); };
  $$('[data-add]').forEach((btn) => {
    btn.onclick = () => addKv(btn.dataset.add === 'headers' ? $('#headersList') : $('#cookiesList'));
  });

  $('#btnStart').onclick = start;
  $('#btnStop').onclick = stop;
  $('#btnPause').onclick = togglePause;
  $('#btnFetch').onclick = fetchPage;

  $('#btnCsv').onclick = exportCsv;
  $('#btnJson').onclick = exportJson;
  $('#btnClear').onclick = clearResults;

  $$('#filters .chip').forEach((c) => (c.onclick = () => applyFilter(c.dataset.filter)));

  $('#searchInput').addEventListener('input', (e) => { state.search = e.target.value.trim().toLowerCase(); renderTable(); });

  $$('th.sortable').forEach((th) => {
    th.onclick = () => {
      const key = th.dataset.sort;
      if (state.sortKey === key) state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      else { state.sortKey = key; state.sortDir = 'asc'; }
      $$('th.sortable').forEach((x) => x.removeAttribute('data-dir'));
      th.setAttribute('data-dir', state.sortDir);
      renderTable();
    };
  });

  $('#modalClose').onclick = () => ($('#modal').style.display = 'none');
  $('#modal').onclick = (e) => { if (e.target.id === 'modal') $('#modal').style.display = 'none'; };
  $('#btnCurl').onclick = copyCurl;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $('#modal').style.display = 'none';
  });

  $('#btnTheme').onclick = toggleTheme;

  $('#btnProfiles').onclick = () => {
    const p = $('#profilePanel');
    p.hidden = !p.hidden;
    if (!p.hidden) renderProfiles();
  };
  $('#btnSaveProfile').onclick = saveCurrentProfile;
  $('#profileName').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveCurrentProfile(); });
  $('#btnExportCfg').onclick = () => download('rlbrute-config.json', 'application/json;charset=utf-8', JSON.stringify(buildConfig(), null, 2));
  $('#btnImportCfg').onclick = () => $('#fileImport').click();
  $('#fileImport').onchange = (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      try { applyConfig(JSON.parse(reader.result)); }
      catch (err) { alert('Не удалось прочитать JSON: ' + err.message); }
    };
    reader.readAsText(f);
  };

  window.addEventListener('beforeunload', () => { if (state.running) fetch('/api/stop', { method: 'POST' }); });
}

function init() {
  initTheme();
  bind();
  toggleRateWraps();
  $('#fieldsList').appendChild(makeField({}));
  updateEstimate();
  updateStats({ sent: 0, success: 0, rateLimited: 0, hits: 0, error: 0, rps: 0, elapsedMs: 0, currentRps: 0 });
  setRunStatus('готов', 'idle');
  setConn(true);
  connectEvents();
  drawChart();

  fetch('/api/status').then((r) => (r.ok ? r.json() : null)).then((s) => {
    if (!s) return;
    updateStats(s);
    if (s.running) { setRunning(true); setRunStatus('выполняется…', 'run'); }
    return s;
  }).then((s) => {
    if (s && s.running) return;
    return loadLastResults();
  }).catch(() => {});

  const tabParam = new URLSearchParams(location.search).get('tab');
  if (tabParam && document.querySelector('.tab[data-tab="' + tabParam + '"]')) switchTab(tabParam);

  const h = location.hash.slice(1);
  if (['all', 'limited', 'hit', 'error', 'success'].includes(h)) applyFilter(h);
}

document.addEventListener('DOMContentLoaded', init);
