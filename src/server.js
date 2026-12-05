/*
 * Rate-Limit Brute v2 — локальный инструмент для проверки рейт-лимитов
 * и устойчивости эндпоинтов к перебору. Без внешних зависимостей (Node 18+).
 *
 * v2:
 *  - источники значений поля: алфавит (с длиной) или список (wordlist)
 *  - кодирование значения: none / url / base64 / hex
 *  - подстановка {{поле}} в URL, заголовках и теле (form / json / raw)
 *  - контроль скорости: фиксированный RPS, burst, либо режим разгона (ramp)
 *  - классификация ответов: рейт-лимит, «хит» (успех), «блокировка» (captcha/lock)
 *  - обход лимита: ротация X-Forwarded-For и User-Agent
 *  - стоп-условия: N лимитов подряд, первый хит, первая блокировка, лимит запросов
 *  - живой стрим (SSE), статистика, сохранение последних результатов
 */

'use strict';

const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { URL } = require('url');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = Number(process.env.PORT) || 8791;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

/* ------------------------------------------------------------------ */
/* Утилиты                                                              */
/* ------------------------------------------------------------------ */

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function rndInt(a, b) {
  return a + Math.floor(Math.random() * (b - a + 1));
}
function nowMs() {
  return Date.now();
}

const UA_LIST = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  'curl/8.6.0',
  'python-requests/2.31.0',
];

/* ------------------------------------------------------------------ */
/* HTTP-клиент                                                          */
/* ------------------------------------------------------------------ */

/* ------------------------- прокси / транспорт ------------------------- */

function hasHeader(headers, name) {
  return Object.keys(headers).some((k) => k.toLowerCase() === name);
}

function finalizeResponse(res, chunks, started) {
  let buf = Buffer.concat(chunks);
  const enc = String(res.headers['content-encoding'] || '').toLowerCase();
  try {
    if (enc.includes('gzip')) buf = zlib.gunzipSync(buf);
    else if (enc.includes('deflate')) buf = zlib.inflateSync(buf);
    else if (enc.includes('br')) buf = zlib.brotliDecompressSync(buf);
  } catch (e) {
    /* как есть */
  }
  return { status: res.statusCode, headers: res.headers, body: buf.toString('utf8'), ms: nowMs() - started, size: buf.length };
}

function doRequest(lib, reqOpts, body) {
  return new Promise((resolve, reject) => {
    const started = nowMs();
    const req = lib.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(finalizeResponse(res, chunks, started)));
    });
    req.on('timeout', () => req.destroy(new Error('Timeout')));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

/**
 * Форматы: host:port | host:port:user:pass | http://user:pass@host:port | socks5://...
 */
function parseProxyLine(line) {
  const raw = String(line || '').trim();
  if (!raw || raw.startsWith('#')) return null;
  let protocol = 'http';
  let rest = raw;
  const m = raw.match(/^([a-z0-9]+):\/\/(.+)$/i);
  if (m) {
    protocol = m[1].toLowerCase();
    rest = m[2];
  }
  let username = null;
  let password = null;
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    const auth = rest.slice(0, at);
    rest = rest.slice(at + 1);
    const i = auth.indexOf(':');
    username = decodeURIComponent(i < 0 ? auth : auth.slice(0, i));
    password = decodeURIComponent(i < 0 ? '' : auth.slice(i + 1));
  }
  const parts = rest.split(':');
  let host = '';
  let port = 0;
  if (parts.length === 2 || parts.length === 3 || parts.length === 4) {
    host = parts[0];
    port = Number(parts[1]);
    if (username == null && parts.length >= 3) {
      username = parts[2];
      password = parts[3] || '';
    }
  } else {
    return null;
  }
  if (!host || !port) return null;
  if (protocol === 'socks5h') protocol = 'socks5';
  if (protocol === 'https') protocol = 'http';
  if (protocol !== 'socks5') protocol = 'http';
  return { protocol, host, port, username: username || null, password: password || null, raw };
}

function proxyAuth(proxy) {
  if (!proxy.username) return null;
  return 'Basic ' + Buffer.from(proxy.username + ':' + (proxy.password || '')).toString('base64');
}

function connectTunnel(proxy, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const headers = { host: host + ':' + port };
    const auth = proxyAuth(proxy);
    if (auth) headers['proxy-authorization'] = auth;
    const req = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: host + ':' + port,
      headers,
      timeout: timeoutMs || 10000,
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode === 200) resolve(socket);
      else reject(new Error('Прокси: CONNECT ' + res.statusCode));
    });
    req.on('timeout', () => req.destroy(new Error('Прокси: таймаут CONNECT')));
    req.on('error', reject);
    req.end();
  });
}

function tlsWrap(socket, servername, rejectUnauthorized) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ socket, servername, rejectUnauthorized }, () => resolve(s));
    s.on('error', reject);
  });
}

function socketRequest(opts, socket, target, isTls, headers) {
  const lib = isTls ? https : http;
  const Agent = isTls ? https.Agent : http.Agent;
  const agent = new Agent({ keepAlive: false, maxSockets: 1 });
  agent.createConnection = () => socket;
  const reqOpts = {
    method: (opts.method || 'GET').toUpperCase(),
    hostname: target.hostname,
    port: Number(target.port) || (isTls ? 443 : 80),
    path: target.pathname + target.search,
    headers: Object.assign({}, headers, { host: target.host }),
    agent,
    timeout: opts.timeoutMs || 10000,
  };
  if (isTls && opts.rejectUnauthorized === false) reqOpts.rejectUnauthorized = false;
  return doRequest(lib, reqOpts, opts.body);
}

function socks5Connect(proxy, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    socket.setTimeout(timeoutMs || 10000);
    let stage = 0;
    let buf = Buffer.alloc(0);
    const fail = (e) => {
      try {
        socket.destroy();
      } catch (x) {}
      reject(e);
    };
    socket.on('connect', () => {
      const methods = proxy.username ? [0x00, 0x02] : [0x00];
      socket.write(Buffer.from([0x05, methods.length].concat(methods)));
    });
    socket.on('timeout', () => fail(new Error('Прокси SOCKS5: таймаут')));
    socket.on('error', fail);
    socket.on('data', onData);

    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        const method = buf[1];
        buf = buf.slice(2);
        if (method === 0xff) return fail(new Error('Прокси SOCKS5: нет подходящего метода'));
        if (method === 0x02) {
          const u = Buffer.from(proxy.username || '');
          const p = Buffer.from(proxy.password || '');
          socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
          stage = 1;
          return;
        }
        sendConnect();
      } else if (stage === 1) {
        if (buf.length < 2) return;
        if (buf[1] !== 0x00) return fail(new Error('Прокси SOCKS5: неверный логин/пароль'));
        buf = buf.slice(2);
        sendConnect();
      } else {
        if (buf.length < 5) return;
        if (buf[1] !== 0x00) return fail(new Error('Прокси SOCKS5: отказ ' + buf[1]));
        const atyp = buf[3];
        let need = 4 + 2;
        if (atyp === 1) need += 4;
        else if (atyp === 3) need += 1 + buf[4];
        else if (atyp === 4) need += 16;
        if (buf.length < need) return;
        socket.removeListener('data', onData);
        socket.setTimeout(0);
        socket.pause();
        resolve(socket);
      }
    }
    function sendConnect() {
      const hb = Buffer.from(host);
      const pb = Buffer.alloc(2);
      pb.writeUInt16BE(port);
      socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hb.length]), hb, pb]));
      stage = 2;
    }
  });
}

async function proxyRequest(opts, proxy) {
  const target = new URL(opts.url);
  const isHttps = target.protocol === 'https:';
  const host = target.hostname;
  const port = target.port ? Number(target.port) : isHttps ? 443 : 80;
  const headers = Object.assign({}, opts.headers || {});
  if (opts.body != null && !hasHeader(headers, 'content-length')) headers['content-length'] = Buffer.byteLength(opts.body);

  if (proxy.protocol === 'socks5') {
    const sock = await socks5Connect(proxy, host, port, opts.timeoutMs);
    if (isHttps) {
      const tlsSock = await tlsWrap(sock, host, opts.rejectUnauthorized !== false);
      return socketRequest(opts, tlsSock, target, true, headers);
    }
    return socketRequest(opts, sock, target, false, headers);
  }

  if (!isHttps) {
    const reqOpts = {
      method: (opts.method || 'GET').toUpperCase(),
      host: proxy.host,
      port: proxy.port,
      path: opts.url,
      headers: Object.assign({}, headers, { host: target.host }),
      timeout: opts.timeoutMs || 10000,
    };
    const auth = proxyAuth(proxy);
    if (auth) reqOpts.headers['proxy-authorization'] = auth;
    return doRequest(http, reqOpts, opts.body);
  }

  const tunnel = await connectTunnel(proxy, host, port, opts.timeoutMs);
  const tlsSock = await tlsWrap(tunnel, host, opts.rejectUnauthorized !== false);
  return socketRequest(opts, tlsSock, target, true, headers);
}

function rawRequest(opts) {
  let url;
  try {
    url = new URL(opts.url);
  } catch (e) {
    return Promise.reject(new Error('Невалидный URL: ' + opts.url));
  }
  if (opts.proxy) return proxyRequest(opts, opts.proxy);

  const isHttps = url.protocol === 'https:';
  const lib = isHttps ? https : http;
  const headers = Object.assign({}, opts.headers || {});
  if (opts.body != null && !hasHeader(headers, 'content-length')) headers['content-length'] = Buffer.byteLength(opts.body);

  const reqOpts = {
    method: (opts.method || 'GET').toUpperCase(),
    hostname: url.hostname,
    port: url.port || (isHttps ? 443 : 80),
    path: url.pathname + url.search,
    headers,
    timeout: opts.timeoutMs || 10000,
  };
  if (isHttps && opts.rejectUnauthorized === false) reqOpts.rejectUnauthorized = false;
  return doRequest(lib, reqOpts, opts.body);
}

async function httpRequest(opts, redirectsLeft = 5) {
  const res = await rawRequest(opts);
  if ([301, 302, 303, 307, 308].includes(res.status) && redirectsLeft > 0) {
    const loc = res.headers['location'];
    if (loc) {
      const nextUrl = new URL(loc, opts.url).toString();
      const nextMethod = res.status === 303 ? 'GET' : res.status === 307 || res.status === 308 ? opts.method : 'GET';
      const nextBody = nextMethod === 'GET' ? null : opts.body;
      return httpRequest(Object.assign({}, opts, { url: nextUrl, method: nextMethod, body: nextBody }), redirectsLeft - 1);
    }
  }
  return res;
}

/* ------------------------------------------------------------------ */
/* Cookie jar                                                            */
/* ------------------------------------------------------------------ */

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }
  setFromHeaders(setCookieHeaders, url) {
    if (!setCookieHeaders) return;
    const host = new URL(url).hostname;
    const arr = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
    for (const h of arr) {
      const pair = String(h).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      this.cookies.set(`${host}|${pair.slice(0, eq).trim()}`, {
        name: pair.slice(0, eq).trim(),
        value: pair.slice(eq + 1).trim(),
        domain: host,
      });
    }
  }
  set(name, value, url) {
    const host = url ? new URL(url).hostname : '';
    this.cookies.set(`${host}|${name}`, { name, value, domain: host });
  }
  headerFor(url) {
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch (e) {
      return '';
    }
    const parts = [];
    for (const c of this.cookies.values()) if (c.domain === host) parts.push(`${c.name}=${c.value}`);
    return parts.join('; ');
  }
}

/* ------------------------------------------------------------------ */
/* HTML-парсер (поля формы + CSRF)                                      */
/* ------------------------------------------------------------------ */

function attr(tag, name) {
  const re = new RegExp(name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  const m = tag.match(re);
  if (!m) return null;
  return (m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4]) || '';
}

function parseForm(html) {
  const fields = [];
  const inputRe = /<input\b[^>]*>/gi;
  let m;
  while ((m = inputRe.exec(html)) !== null) {
    const tag = m[0];
    const type = (attr(tag, 'type') || 'text').toLowerCase();
    if (['submit', 'button', 'image', 'reset', 'file'].includes(type)) continue;
    const name = attr(tag, 'name');
    if (!name) continue;
    fields.push({ name, type, value: attr(tag, 'value') || '', selector: attr(tag, 'id') ? '#' + attr(tag, 'id') : name });
  }
  let csrf = null;
  for (const f of fields) {
    if (/token|csrf|xsrf/i.test(f.name) && f.type === 'hidden') {
      csrf = { name: f.name, value: f.value };
      break;
    }
  }
  if (!csrf) {
    const metaRe = /<meta\b[^>]*>/gi;
    while ((m = metaRe.exec(html)) !== null) {
      const tag = m[0];
      const nm = attr(tag, 'name') || attr(tag, 'http-equiv');
      if (nm && /csrf|xsrf|token/i.test(nm)) {
        csrf = { name: nm, value: attr(tag, 'content') || '', meta: true };
        break;
      }
    }
  }
  return { fields, csrf };
}

/* ------------------------------------------------------------------ */
/* Генерация кандидатов                                                 */
/* ------------------------------------------------------------------ */

function encodeValue(v, enc) {
  const s = v == null ? '' : String(v);
  switch (enc) {
    case 'url':
      return encodeURIComponent(s);
    case 'base64':
      return Buffer.from(s, 'utf8').toString('base64');
    case 'hex':
      return Buffer.from(s, 'utf8').toString('hex');
    default:
      return s;
  }
}

/**
 * Возвращает массив «сырых» значений поля (с префиксом/суффиксом, но без кодирования).
 * source: 'alphabet' (по умолчанию) | 'list' (список строк)
 */
function buildFieldValues(field) {
  const prefix = field.prefix || '';
  const suffix = field.suffix || '';
  const wrap = (v) => prefix + v + suffix;

  if (field.mode === 'fixed') return [wrap(field.value == null ? '' : String(field.value))];

  if (field.source === 'list') {
    const lines = String(field.values || '')
      .split(/\r?\n/)
      .map((s) => s.replace(/\r$/, ''))
      .filter((s) => s.length > 0);
    if (!lines.length) return [wrap('')];
    if (lines.length > 5_000_000) {
      throw new Error(`Поле «${field.name}»: слишком длинный список (${lines.length.toLocaleString('ru-RU')})`);
    }
    return lines.map(wrap);
  }

  const alphabet = String(field.alphabet || '').split('');
  if (alphabet.length === 0) return [wrap('')];
  const min = Math.max(0, Number(field.minLen) || 1);
  const max = Math.max(min, Number(field.maxLen) || min);
  const out = [];
  for (let len = min; len <= max; len++) {
    const total = Math.pow(alphabet.length, len);
    if (total > 5_000_000) {
      throw new Error(
        `Поле «${field.name}»: длина ${len} даёт ${total.toLocaleString('ru-RU')} значений — слишком много. Сократите алфавит или длину.`
      );
    }
    const idx = new Array(len).fill(0);
    for (let c = 0; c < total; c++) {
      out.push(wrap(idx.map((i) => alphabet[i]).join('')));
      let p = len - 1;
      while (p >= 0) {
        idx[p]++;
        if (idx[p] < alphabet.length) break;
        idx[p] = 0;
        p--;
      }
    }
  }
  return out;
}

function* comboGenerator(sets, fields, mode) {
  const n = fields.length;
  if (n === 0) {
    yield [];
    return;
  }
  if (mode === 'perfield') {
    const base = sets.map((s) => s[0]);
    for (let f = 0; f < n; f++) {
      if (fields[f].mode !== 'brute') continue;
      for (const v of sets[f]) {
        const combo = base.slice();
        combo[f] = v;
        yield combo;
      }
    }
    return;
  }
  const idx = new Array(n).fill(0);
  while (true) {
    yield idx.map((i, f) => sets[f][i]);
    let p = n - 1;
    while (p >= 0) {
      idx[p]++;
      if (idx[p] < sets[p].length) break;
      idx[p] = 0;
      p--;
    }
    if (p < 0) return;
  }
}

/* ------------------------------------------------------------------ */
/* Шаблоны и тело запроса                                               */
/* ------------------------------------------------------------------ */

function applyTpl(tpl, values, jsonEscape) {
  if (!tpl) return tpl;
  let s = String(tpl);
  for (const k of Object.keys(values)) {
    const raw = values[k] == null ? '' : String(values[k]);
    const rep = jsonEscape ? JSON.stringify(raw).slice(1, -1) : raw;
    s = s.split('{{' + k + '}}').join(rep);
  }
  return s;
}

function buildBody(config, values) {
  const contentType = config.contentType || 'form';

  if (contentType === 'form') {
    const params = new URLSearchParams();
    for (const k of Object.keys(values)) params.append(k, values[k]);
    return params.toString();
  }

  if (contentType === 'json') {
    if (config.bodyTemplate && config.bodyTemplate.trim()) {
      return applyTpl(config.bodyTemplate, values, true);
    }
    return JSON.stringify(values);
  }

  // raw
  return applyTpl(config.bodyTemplate || '', values, false);
}

/* ------------------------------------------------------------------ */
/* Детекция и классификация                                             */
/* ------------------------------------------------------------------ */

function matchesAny(text, patterns) {
  for (const p of patterns || []) {
    if (!p) continue;
    try {
      if (new RegExp(p, 'i').test(text)) return true;
    } catch (e) {
      if (text.includes(p)) return true;
    }
  }
  return false;
}

function detectRateLimit(res, body, det) {
  if (!det) return false;
  if ((det.rateLimitStatuses || []).includes(res.status)) return true;

  for (const h of det.rateLimitHeaders || []) {
    const key = Object.keys(res.headers).find((k) => k.toLowerCase() === h.toLowerCase());
    if (!key) continue;
    const v = String(res.headers[key]).trim();
    const l = h.toLowerCase();
    if (l.includes('remaining') || l.includes('quota') || l.includes('left')) {
      if (v !== '' && Number(v) <= 0) return true;
    } else if (l.includes('retry-after')) {
      if (v !== '') return true;
    } else if (v === '0' || v.toLowerCase() === 'false') {
      return true;
    }
  }

  return matchesAny(body, det.bodyMarkers || []);
}

/* ------------------------------------------------------------------ */
/* Движок                                                               */
/* ------------------------------------------------------------------ */

const state = {
  running: false,
  paused: false,
  stopped: false,
  jobId: null,
  stats: null,
  session: null,
  clients: new Set(),
  lastResults: [],
  lastConfig: null,
  rateMode: 'fixed',
  targetRps: 0,
  currentRps: 0,
  proxiesUsed: new Set(),
};

function broadcast(type, payload) {
  const msg = `data: ${JSON.stringify({ type, payload })}\n\n`;
  for (const c of state.clients) {
    try {
      c.write(msg);
    } catch (e) {
      state.clients.delete(c);
    }
  }
}

function resetStats() {
  return {
    startedAt: nowMs(),
    finishedAt: null,
    total: 0,
    seq: 0,
    sent: 0,
    success: 0,
    rateLimited: 0,
    error: 0,
    hits: 0,
    blocked: 0,
    consecutiveLimited: 0,
    stoppedBy: null,
  };
}

function publicStats() {
  const s = state.stats;
  if (!s) return null;
  const end = s.finishedAt || nowMs();
  const elapsed = Math.max(1, end - s.startedAt);
  return {
    sent: s.sent,
    success: s.success,
    rateLimited: s.rateLimited,
    error: s.error,
    hits: s.hits,
    blocked: s.blocked,
    consecutiveLimited: s.consecutiveLimited,
    stoppedBy: s.stoppedBy,
    running: state.running,
    paused: state.paused,
    elapsedMs: end - s.startedAt,
    rps: s.sent / (elapsed / 1000),
    currentRps: state.rateMode === 'ramp' ? state.currentRps : state.targetRps,
    proxiesUsed: state.proxiesUsed ? state.proxiesUsed.size : 0,
  };
}

async function runJob(config) {
  const jobId = 'job-' + Date.now().toString(36);
  state.jobId = jobId;
  state.stopped = false;
  state.paused = false;
  state.running = true;
  state.stats = resetStats();
  state.lastResults = [];
  state.lastConfig = config;
  state.session = new CookieJar();

  const stats = state.stats;
  const det = config.detection || {};

  const rate = config.rate || {};
  const rateMode = rate.mode === 'ramp' ? 'ramp' : 'fixed';
  const targetRps = Math.max(0, Number(rate.targetRps) || 0);
  const burst = Math.max(1, Number(rate.burst) || 1);
  state.rateMode = rateMode;
  state.targetRps = targetRps;
  state.currentRps = rateMode === 'ramp' ? Math.max(1, Number(rate.startRps) || 1) : targetRps;

  // пул прокси
  const proxyCfg = config.proxy || {};
  const proxyLines = Array.isArray(proxyCfg.list) ? proxyCfg.list : String(proxyCfg.list || '').split(/\r?\n/);
  const proxies = proxyLines.map(parseProxyLine).filter(Boolean);
  const proxyMode = proxyCfg.mode === 'random' ? 'random' : 'round-robin';
  let proxyIdx = 0;
  state.proxiesUsed = new Set();
  function pickProxy() {
    if (!proxies.length) return null;
    const p = proxyMode === 'random' ? proxies[Math.floor(Math.random() * proxies.length)] : proxies[proxyIdx++ % proxies.length];
    if (p) state.proxiesUsed.add(p.raw);
    return p;
  }

  // базовые заголовки
  const baseHeaders = {};
  for (const h of config.headers || []) if (h.k) baseHeaders[h.k] = h.v || '';
  if (config.contentType === 'form') baseHeaders['content-type'] = 'application/x-www-form-urlencoded';
  else if (config.contentType === 'json') baseHeaders['content-type'] = 'application/json';
  else if (config.contentType === 'raw' && config.rawContentType) baseHeaders['content-type'] = config.rawContentType;

  // cookies
  for (const c of config.cookies || []) if (c.k) state.session.set(c.k, c.v || '', config.url);

  // предзагрузка: cookies + CSRF
  if (config.sessionFetch) {
    try {
      const res = await httpRequest({
        url: config.url,
        method: 'GET',
        headers: Object.assign({}, baseHeaders),
        rejectUnauthorized: config.rejectUnauthorized === false,
        timeoutMs: config.timeoutMs,
        proxy: pickProxy(),
      });
      state.session.setFromHeaders(res.headers['set-cookie'], config.url);
      if (res.body && config.csrfEnabled) {
        const parsed = parseForm(res.body);
        if (parsed.csrf) config.csrfToken = { name: parsed.csrf.name, value: parsed.csrf.value };
      }
    } catch (e) {
      /* не критично */
    }
  }

  // генератор
  let iterator;
  try {
    const fields = config.fields || [];
    const sets = fields.map((f) => buildFieldValues(f));
    iterator = comboGenerator(sets, fields, config.mode);
  } catch (e) {
    stats.stoppedBy = 'config-error';
    state.running = false;
    stats.finishedAt = nowMs();
    broadcast('error', { message: e.message });
    broadcast('done', { jobId, reason: 'config-error', message: e.message });
    return;
  }

  const fields = config.fields || [];
  const fieldEnc = {};
  for (const f of fields) fieldEnc[f.name] = f.source === 'list' ? f.encoding || 'none' : f.encoding || 'none';

  const concurrency = Math.max(1, Number(config.concurrency) || 1);
  const delayMs = Math.max(0, Number(config.delayMs) || 0);
  const jitterMs = Math.max(0, Number(config.jitterMs) || 0);
  const maxRequests = Number(config.maxRequests) || 0;
  const stopAfter = Number(det.stopAfter) || 0;
  const stopOnHit = !!det.stopOnHit;
  const stopOnBlocked = !!det.stopOnBlocked;

  // обход
  const bypass = config.bypass || {};
  const xffOn = !!bypass.xffEnabled;
  const xffHeader = bypass.xffHeader || 'X-Forwarded-For';
  const xffValues = String(bypass.xffValues || '')
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const uaOn = !!bypass.uaEnabled;
  let xffIdx = 0;
  let uaIdx = 0;

  // токен-бакет
  let tokens = burst;
  let lastRefill = nowMs();
  let lastStart = 0;

  function activeRate() {
    return state.rateMode === 'ramp' ? state.currentRps : state.targetRps;
  }

  async function gate() {
    const r = activeRate();
    if (r > 0) {
      while (!state.stopped) {
        const now = nowMs();
        tokens = Math.min(burst, tokens + ((now - lastRefill) / 1000) * r);
        lastRefill = now;
        if (tokens >= 1) {
          tokens -= 1;
          break;
        }
        await sleep(Math.max(2, ((1 - tokens) / r) * 1000));
      }
    } else if (delayMs > 0 || jitterMs > 0) {
      const jitter = jitterMs > 0 ? rndInt(0, jitterMs) : 0;
      const waitFor = lastStart + delayMs + jitter - nowMs();
      if (waitFor > 0) await sleep(waitFor);
      lastStart = nowMs();
    }
    while (state.paused && !state.stopped) await sleep(100);
  }

  let rampTimer = null;
  if (rateMode === 'ramp') {
    const stepRps = Math.max(1, Number(rate.stepRps) || 1);
    const maxRps = Math.max(state.currentRps, Number(rate.maxRps) || 100);
    const stepMs = Math.max(250, Number(rate.stepDurationMs) || 1000);
    rampTimer = setInterval(() => {
      if (!state.running || state.stopped) return;
      if (state.currentRps < maxRps) {
        state.currentRps = Math.min(maxRps, state.currentRps + stepRps);
        broadcast('stats', publicStats());
      }
    }, stepMs);
    if (rampTimer.unref) rampTimer.unref();
  }

  async function worker() {
    while (state.running && !state.stopped) {
      if (maxRequests > 0 && stats.sent >= maxRequests) break;
      if (stopAfter > 0 && stats.consecutiveLimited >= stopAfter) break;
      if (stopOnHit && stats.hits > 0) break;
      if (stopOnBlocked && stats.blocked > 0) break;

      const next = iterator.next();
      if (next.done) break;

      await gate();
      if (state.stopped) break;

      const combo = next.value;
      const raw = {};
      fields.forEach((f, i) => (raw[f.name] = combo[i]));
      if (config.csrfEnabled && config.csrfToken && config.csrfToken.name && !(config.csrfToken.name in raw)) {
        raw[config.csrfToken.name] = config.csrfToken.value || '';
      }
      const vals = {};
      for (const k of Object.keys(raw)) vals[k] = encodeValue(raw[k], fieldEnc[k] || 'none');

      const effUrl = applyTpl(config.url, vals, false);
      const reqHeaders = {};
      for (const k of Object.keys(baseHeaders)) reqHeaders[k] = applyTpl(baseHeaders[k], vals, false);
      if (xffOn && xffValues.length) {
        reqHeaders[xffHeader] = xffValues[xffIdx++ % xffValues.length];
      }
      if (uaOn) {
        reqHeaders['user-agent'] = UA_LIST[uaIdx++ % UA_LIST.length];
      }
      const cookieHeader = state.session.headerFor(effUrl);
      if (cookieHeader) reqHeaders['cookie'] = cookieHeader;

      const method = (config.method || 'GET').toUpperCase();
      let body = null;
      if (!['GET', 'HEAD'].includes(method)) {
        if (config.contentType === 'form') {
          // url-кодирование уже делает URLSearchParams; остальные кодировки применяем сами
          const formVals = {};
          for (const k of Object.keys(raw)) {
            const enc = fieldEnc[k] || 'none';
            formVals[k] = enc === 'url' ? raw[k] : encodeValue(raw[k], enc);
          }
          body = buildBody(config, formVals);
        } else {
          body = buildBody(config, vals);
        }
      }

      const proxy = pickProxy();

      const item = {
        seq: ++stats.seq,
        values: raw,
        proxy: proxy ? proxy.raw : null,
        startedAt: nowMs(),
        status: null,
        ms: null,
        size: null,
        rateLimited: false,
        hit: false,
        blocked: false,
        snippet: null,
        headers: null,
        request: {
          method,
          url: effUrl,
          headers: Object.assign({}, reqHeaders),
          body: body ? body.slice(0, 2000) : null,
        },
        error: null,
      };

      try {
        const res = await httpRequest({
          url: effUrl,
          method,
          headers: reqHeaders,
          body,
          rejectUnauthorized: config.rejectUnauthorized === false,
          timeoutMs: config.timeoutMs || 10000,
          proxy,
        });
        state.session.setFromHeaders(res.headers['set-cookie'], effUrl);

        item.status = res.status;
        item.ms = res.ms;
        item.size = res.size;
        item.snippet = res.body.slice(0, 300);
        item.headers = res.headers;
        item.rateLimited = detectRateLimit(res, res.body, det);
        item.hit = matchesAny(res.body, det.successMarkers || []);
        item.blocked = matchesAny(res.body, det.blockedMarkers || []);

        stats.total++;
        stats.sent++;
        if (item.rateLimited) {
          stats.rateLimited++;
          stats.consecutiveLimited++;
        } else {
          stats.consecutiveLimited = 0;
          if (item.hit) stats.hits++;
          if (item.blocked) stats.blocked++;
          if (res.status >= 200 && res.status < 400) stats.success++;
          else stats.error++;
        }
      } catch (e) {
        item.error = e.message || String(e);
        item.status = 0;
        stats.total++;
        stats.sent++;
        stats.error++;
        stats.consecutiveLimited = 0;
      }

      state.lastResults.push(item);
      if (state.lastResults.length > 20000) state.lastResults.shift();

      broadcast('request', item);
      broadcast('stats', publicStats());

      if (stopAfter > 0 && stats.consecutiveLimited >= stopAfter) break;
      if (stopOnHit && stats.hits > 0) break;
      if (stopOnBlocked && stats.blocked > 0) break;
    }
  }

  try {
    const workers = [];
    for (let i = 0; i < concurrency; i++) workers.push(worker());
    try {
      await Promise.all(workers);
    } catch (e) {
      stats.stoppedBy = 'error';
      broadcast('error', { message: e.message || String(e) });
    }
  } finally {
    if (rampTimer) clearInterval(rampTimer);

    if (state.stopped) stats.stoppedBy = stats.stoppedBy || 'stopped';
    else if (stats.stoppedBy === 'error') {
      /* как есть */
    } else if (stopOnHit && stats.hits > 0) stats.stoppedBy = 'hit';
    else if (stopOnBlocked && stats.blocked > 0) stats.stoppedBy = 'blocked';
    else if (stopAfter > 0 && stats.consecutiveLimited >= stopAfter) stats.stoppedBy = 'rate-limit';
    else if (maxRequests > 0 && stats.sent >= maxRequests) stats.stoppedBy = 'max-requests';
    else stats.stoppedBy = 'finished';

    state.running = false;
    stats.finishedAt = nowMs();
    broadcast('stats', publicStats());
    broadcast('done', { jobId, reason: stats.stoppedBy });
  }
}

/* ------------------------------------------------------------------ */
/* HTTP-сервер                                                          */
/* ------------------------------------------------------------------ */

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 20 * 1024 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res) {
  let p = req.url.split('?')[0];
  if (p === '/' || p === '') p = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(p).replace(/^(\.\.[\/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const route = url.pathname;

  try {
    if (route === '/api/start') {
      const body = await readBody(req);
      let config;
      try {
        config = JSON.parse(body || '{}');
      } catch (e) {
        return sendJson(res, 400, { error: 'Invalid JSON' });
      }
      if (state.running) return sendJson(res, 409, { error: 'Задача уже выполняется. Остановите её перед запуском новой.' });
      if (!config.url) return sendJson(res, 400, { error: 'URL не указан' });
      runJob(config).catch((e) => broadcast('error', { message: e.message }));
      return sendJson(res, 200, { ok: true, jobId: state.jobId });
    }

    if (route === '/api/stop') {
      state.stopped = true;
      if (state.stats) state.stats.stoppedBy = 'stopped';
      return sendJson(res, 200, { ok: true });
    }

    if (route === '/api/pause') {
      state.paused = true;
      return sendJson(res, 200, { ok: true, paused: true });
    }

    if (route === '/api/resume') {
      state.paused = false;
      return sendJson(res, 200, { ok: true, paused: false });
    }

    if (route === '/api/status') {
      const s = publicStats();
      return sendJson(
        res,
        200,
        s || {
          sent: 0, success: 0, rateLimited: 0, error: 0, hits: 0, blocked: 0, consecutiveLimited: 0,
          stoppedBy: null, running: false, paused: false, elapsedMs: 0, rps: 0, currentRps: 0, proxiesUsed: 0,
        }
      );
    }

    if (route === '/api/results') {
      const results = (state.lastResults || []).slice().sort((a, b) => a.seq - b.seq);
      return sendJson(res, 200, { jobId: state.jobId, stats: publicStats(), results });
    }

    if (route === '/api/fetch') {
      const body = await readBody(req);
      let cfg = {};
      try {
        cfg = JSON.parse(body || '{}');
      } catch (e) {
        return sendJson(res, 400, { error: 'Invalid JSON' });
      }
      if (!cfg.url) return sendJson(res, 400, { error: 'URL не указан' });
      try {
        const r = await httpRequest({
          url: cfg.url,
          method: 'GET',
          headers: cfg.headers || {},
          rejectUnauthorized: cfg.rejectUnauthorized === false,
          timeoutMs: cfg.timeoutMs || 10000,
        });
        const parsed = r.body ? parseForm(r.body) : { fields: [], csrf: null };
        const setCookies = r.headers['set-cookie'];
        const cookies = (Array.isArray(setCookies) ? setCookies : setCookies ? [setCookies] : []).map((h) => String(h).split(';')[0]);
        return sendJson(res, 200, {
          status: r.status,
          fields: parsed.fields,
          csrf: parsed.csrf,
          cookies,
          bodySnippet: (r.body || '').slice(0, 500),
        });
      } catch (e) {
        return sendJson(res, 502, { error: e.message });
      }
    }

    if (route === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'access-control-allow-origin': '*',
      });
      res.write(': connected\n\n');
      state.clients.add(res);
      req.on('close', () => state.clients.delete(res));
      return;
    }

    if (route.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found' });
    return serveStatic(req, res);
  } catch (e) {
    return sendJson(res, 500, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  ╔════════════════════════════════════════════════════════╗');
  console.log('  ║   RATE-LIMIT BRUTE  v2 — перебор и проверка лимитов     ║');
  console.log('  ╚════════════════════════════════════════════════════════╝');
  console.log('');
  console.log(`  Открой в браузере:  http://${HOST}:${PORT}`);
  console.log('  Остановить: Ctrl+C');
  console.log('');
});
