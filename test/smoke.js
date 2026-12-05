'use strict';
/*
 * Смоук-тест v2. Поднимает mock-цель и сам инструмент, прогоняет сценарии.
 * Запуск: node test/smoke.js
 */

process.env.PORT = process.env.SMOKE_PORT || '8811';
process.env.HOST = '127.0.0.1';

const http = require('http');
const net = require('net');

const PORT = process.env.PORT;
const MOCK_PORT = process.env.SMOKE_MOCK_PORT || '8899';
const BASE = `http://127.0.0.1:${PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let rlCounter = 0;
let bodies = [];
let xffs = [];

const HTML = `<!doctype html><html><body>
<form method="post" action="/login">
  <input type="hidden" name="csrf_token" value="tok123">
  <input type="text" name="username">
  <input type="password" name="password">
  <button type="submit">go</button>
</form></body></html>`;

const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'sid=abc123; Path=/' });
    return res.end(HTML);
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    bodies.push(body);
    xffs.push(req.headers['x-forwarded-for'] || null);

    if (u.pathname === '/rl') {
      rlCounter++;
      const limited = rlCounter % 4 === 0;
      const headers = { 'content-type': 'application/json' };
      if (limited) headers['retry-after'] = '1';
      res.writeHead(limited ? 429 : 200, headers);
      return res.end(JSON.stringify({ n: rlCounter, limited }));
    }

    if (body.includes('welcome2')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"ok":true,"message":"welcome, admin"}');
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"error":"invalid_credentials"}');
  });
});

function resetMock() {
  rlCounter = 0;
  bodies = [];
  xffs = [];
}

/* --- локальные прокси для тестов --- */
function makeHttpProxy(port, hits) {
  const srv = http.createServer((req, res) => {
    hits.n++;
    let tgt;
    try {
      tgt = new URL(req.url);
    } catch (e) {
      res.writeHead(400);
      return res.end('bad proxy request');
    }
    const headers = Object.assign({}, req.headers);
    delete headers['proxy-authorization'];
    const p = http.request(
      { host: tgt.hostname, port: tgt.port, path: tgt.pathname + tgt.search, method: req.method, headers },
      (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      }
    );
    p.on('error', () => {
      res.writeHead(502);
      res.end('proxy error');
    });
    req.pipe(p);
  });
  return new Promise((r) => srv.listen(port, '127.0.0.1', () => r(srv)));
}

function makeSocksProxy(port, hits) {
  const srv = net.createServer((client) => {
    let stage = 0;
    let buf = Buffer.alloc(0);
    client.on('error', () => {});
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2) return;
        const n = buf[1];
        if (buf.length < 2 + n) return;
        const methods = [...buf.slice(2, 2 + n)];
        buf = buf.slice(2 + n);
        if (!methods.includes(0)) {
          client.destroy();
          return;
        }
        client.write(Buffer.from([5, 0]));
        stage = 1;
      }
      if (stage === 1) {
        if (buf.length < 5) return;
        const atyp = buf[3];
        let host;
        let tport;
        let len;
        if (atyp === 1) {
          if (buf.length < 10) return;
          host = [...buf.slice(4, 8)].join('.');
          tport = buf.readUInt16BE(8);
          len = 10;
        } else if (atyp === 3) {
          const hl = buf[4];
          if (buf.length < 5 + hl + 2) return;
          host = buf.slice(5, 5 + hl).toString('utf8');
          tport = buf.readUInt16BE(5 + hl);
          len = 5 + hl + 2;
        } else {
          client.destroy();
          return;
        }
        buf = buf.slice(len);
        hits.n++;
        stage = 2;
        const up = net.connect(tport, host, () => {
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          client.removeListener('data', onData);
          if (buf.length) up.write(buf);
          client.pipe(up);
          up.pipe(client);
        });
        up.on('error', () => client.destroy());
      }
    };
    client.on('data', onData);
  });
  return new Promise((r) => srv.listen(port, '127.0.0.1', () => r(srv)));
}

async function postJson(path, obj) {
  const r = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(obj || {}),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

function openSSE() {
  return new Promise((resolve, reject) => {
    const req = http.get(BASE + '/api/events', (res) => {
      const api = { requests: [], stats: null, done: null, close: () => req.destroy() };
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = raw.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line.slice(6)); } catch (e) { continue; }
          if (msg.type === 'request') api.requests.push(msg.payload);
          else if (msg.type === 'stats') api.stats = msg.payload;
          else if (msg.type === 'done') api.done = msg.payload;
        }
      });
      resolve(api);
    });
    req.on('error', reject);
  });
}

function base(over) {
  return Object.assign(
    {
      url: MOCK + '/login',
      method: 'POST',
      contentType: 'form',
      sessionFetch: false,
      csrfEnabled: false,
      headers: [],
      cookies: [],
      fields: [],
      mode: 'perfield',
      rate: { mode: 'fixed', targetRps: 0, burst: 1 },
      concurrency: 1,
      delayMs: 0,
      jitterMs: 0,
      timeoutMs: 5000,
      maxRequests: 0,
      detection: {
        rateLimitStatuses: [429],
        rateLimitHeaders: ['retry-after'],
        bodyMarkers: [],
        successMarkers: [],
        blockedMarkers: [],
        stopAfter: 0,
        stopOnHit: false,
        stopOnBlocked: false,
      },
      bypass: { xffEnabled: false, xffHeader: 'X-Forwarded-For', xffValues: '', uaEnabled: false },
    },
    over || {}
  );
}

async function run(cfg, timeoutMs = 30000) {
  const api = await openSSE();
  const start = await postJson('/api/start', cfg);
  if (start.status !== 200) {
    api.close();
    throw new Error('start -> ' + start.status + ' ' + JSON.stringify(start.body));
  }
  const t0 = Date.now();
  while (!api.done && Date.now() - t0 < timeoutMs) await sleep(50);
  await sleep(150);
  api.close();
  return api;
}

async function main() {
  await new Promise((r) => mock.listen(Number(MOCK_PORT), '127.0.0.1', r));
  require('../src/server.js');
  await sleep(400);

  const hitsA = { n: 0 };
  const hitsB = { n: 0 };
  const socksHits = { n: 0 };
  const proxyA = await makeHttpProxy(8898, hitsA);
  const proxyB = await makeHttpProxy(8897, hitsB);
  const socksSrv = await makeSocksProxy(8896, socksHits);

  let failed = 0;
  const check = (name, cond, extra) => {
    console.log((cond ? '  ✓ ' : '  ✗ ') + name + (cond ? '' : '   ' + (extra == null ? '' : extra)));
    if (!cond) failed++;
  };

  // 1. статика
  const page = await fetch(BASE + '/');
  check('GET / отдаёт HTML', page.status === 200 && (await page.text()).toLowerCase().includes('rate-limit'));

  // 2. fetch: поля/CSRF/cookie
  const f = await postJson('/api/fetch', { url: MOCK + '/login', headers: {} });
  check('/api/fetch: 3 поля', f.body.fields && f.body.fields.length === 3, JSON.stringify(f.body.fields));
  check('/api/fetch: CSRF', f.body.csrf && f.body.csrf.name === 'csrf_token');
  check('/api/fetch: cookie', Array.isArray(f.body.cookies) && f.body.cookies.length === 1);

  // 3. рейт-лимит: каждый 4-й ответ 429
  resetMock();
  let s = await run(base({
    url: MOCK + '/rl',
    fields: [{ name: 'p', mode: 'brute', alphabet: 'abcdefgh', minLen: 1, maxLen: 1 }],
    detection: Object.assign({}, base().detection, { stopAfter: 1 }),
  }));
  check('лимит: обнаружен 429', s.requests.some((r) => r.status === 429));
  check('лимит: остановка по rate-limit', s.done && s.done.reason === 'rate-limit', s.done && s.done.reason);
  check('лимит: остановился рано (<=8)', s.requests.length <= 8, s.requests.length);

  // 4. wordlist: 3 значения без хита
  resetMock();
  s = await run(base({
    fields: [{ name: 'password', mode: 'brute', source: 'list', values: 'nope\nnope2\nnope3', encoding: 'none' }],
  }));
  check('wordlist: 3 запроса', s.requests.length === 3, s.requests.length);

  // 5. wordlist + хит + stopOnHit
  resetMock();
  s = await run(base({
    fields: [{ name: 'password', mode: 'brute', source: 'list', values: 'welcome2\nnope', encoding: 'none' }],
    detection: Object.assign({}, base().detection, { successMarkers: ['welcome'], stopOnHit: true }),
  }));
  check('хит: найден', s.stats && s.stats.hits === 1, s.stats && s.stats.hits);
  check('хит: остановка по хиту', s.done && s.done.reason === 'hit', s.done && s.done.reason);
  check('хит: один запрос', s.requests.length === 1, s.requests.length);

  // 6. кодирование base64 + JSON
  resetMock();
  s = await run(base({
    contentType: 'json',
    fields: [{ name: 'password', mode: 'brute', alphabet: 'A', minLen: 1, maxLen: 1, encoding: 'base64' }],
  }));
  check('base64: тело содержит QQ==', bodies.some((b) => b.includes('"password":"QQ=="')), bodies[0]);

  // 7. кодирование hex
  resetMock();
  s = await run(base({
    fields: [{ name: 'password', mode: 'brute', alphabet: 'A', minLen: 1, maxLen: 1, encoding: 'hex' }],
  }));
  check('hex: тело содержит 41', bodies.some((b) => b.includes('password=41')), bodies[0]);

  // 8. обход: ротация X-Forwarded-For
  resetMock();
  s = await run(base({
    fields: [{ name: 'p', mode: 'brute', alphabet: 'abcdef', minLen: 1, maxLen: 1 }],
    bypass: { xffEnabled: true, xffHeader: 'X-Forwarded-For', xffValues: '1.1.1.1\n2.2.2.2\n3.3.3.3', uaEnabled: false },
  }));
  const xset = new Set(xffs.filter(Boolean));
  check('XFF: ротация 3 значений', xset.size === 3, Array.from(xset).join(','));

  // 9. RPS-лимитер
  resetMock();
  const t0 = Date.now();
  s = await run(base({
    fields: [{ name: 'p', mode: 'brute', alphabet: 'abcdefghij', minLen: 1, maxLen: 1 }],
    rate: { mode: 'fixed', targetRps: 40, burst: 1 },
  }));
  const elapsed = Date.now() - t0;
  check('RPS: 10 запросов', s.requests.length === 10, s.requests.length);
  check('RPS: темп ограничен (>=150 мс)', elapsed >= 150, elapsed + ' мс');

  // 10. пул прокси: ротация HTTP-прокси
  resetMock();
  hitsA.n = 0;
  hitsB.n = 0;
  s = await run(base({
    fields: [{ name: 'p', mode: 'brute', alphabet: 'abcd', minLen: 1, maxLen: 1 }],
    proxy: { list: '127.0.0.1:8898\n127.0.0.1:8897', mode: 'round-robin' },
  }));
  check('прокси: 4 запроса', s.requests.length === 4, s.requests.length);
  check('прокси: оба использованы', hitsA.n >= 1 && hitsB.n >= 1, JSON.stringify({ a: hitsA.n, b: hitsB.n }));
  const usedProxies = new Set(s.requests.map((r) => r.proxy).filter(Boolean));
  check('прокси: оба в результатах', usedProxies.size === 2, JSON.stringify([...usedProxies]));

  // 11. SOCKS5-прокси
  resetMock();
  socksHits.n = 0;
  s = await run(base({
    fields: [{ name: 'p', mode: 'brute', alphabet: 'ab', minLen: 1, maxLen: 1 }],
    proxy: { list: 'socks5://127.0.0.1:8896', mode: 'round-robin' },
  }));
  check('socks5: 2 запроса', s.requests.length === 2, s.requests.length);
  check('socks5: прокси использован', socksHits.n >= 2, socksHits.n);

  // 12. пустые поля допустимы (проба)
  resetMock();
  s = await run(base({ fields: [] }));
  check('проба без полей: 1 запрос', s.requests.length === 1, s.requests.length);

  // 11. config-error не подвешивает задачу
  resetMock();
  const badCfg = base({
    fields: [{ name: 'x', mode: 'brute', alphabet: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()', minLen: 10, maxLen: 10 }],
  });
  const startErr = await postJson('/api/start', badCfg);
  check('config-error: принят', startErr.status === 200, startErr.status);
  let stErr = null;
  for (let i = 0; i < 60; i++) {
    await sleep(50);
    stErr = (await fetch(BASE + '/api/status').then((r) => r.json()));
    if (!stErr.running) break;
  }
  check('config-error: не завис', stErr && stErr.running === false && stErr.stoppedBy === 'config-error', JSON.stringify(stErr));

  // 12. валидация URL
  const noUrl = await postJson('/api/start', { fields: [] });
  check('без URL отклонён', noUrl.status === 400, noUrl.status);

  console.log('');
  console.log(failed === 0 ? 'SMOKE TEST v2: PASS' : `SMOKE TEST v2: FAIL (${failed})`);
  return failed === 0;
}

main()
  .then((ok) => process.exit(ok ? 0 : 1))
  .catch((e) => {
    console.error('SMOKE TEST ERROR:', e);
    process.exit(2);
  });
