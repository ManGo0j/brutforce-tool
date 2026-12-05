'use strict';
/*
 * ДЕМО-АДМИНКА — учебный стенд для проверки инструмента Rate-Limit Brute.
 * НЕ является реальной системой. Пароль и лимиты задаются явно и известны.
 *
 * Запуск:
 *   node server.js                     # лимит 20 попыток / 5 сек
 *   RL_OFF=1 node server.js            # без рейт-лимита (для проверки перебора)
 *   PORT=8080 DEMO_PASSWORD=AA12 node server.js
 *
 * Переключатель лимита на лету:
 *   GET /__rl?off=1   — выключить
 *   GET /__rl?off=0   — включить
 *   GET /__config     — текущие настройки
 */

const http = require('http');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';

const LOGIN = process.env.DEMO_LOGIN || 'admin';
const PASSWORD = process.env.DEMO_PASSWORD || 'AA12'; // 4 символа A-Z 0-9
const CSRF_TOKEN = process.env.DEMO_CSRF || 'demo-csrf-token';
const CSRF_REQUIRED = process.env.CSRF_REQUIRED !== '0';

const RL_LIMIT = Number(process.env.RL_LIMIT || 20);
const RL_WINDOW_MS = Number(process.env.RL_WINDOW_MS || 5000);
let RL_OFF = process.env.RL_OFF === '1';

let hits = [];

function loginPage() {
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<title>DEMO Admin</title>
<style>
  :root{--bg:#14130f;--panel:#191814;--bg2:#1a1915;--line:#3d392f;--text:#e9e5da;--muted:#948f82;--accent:#d08a3a}
  body{margin:0;min-height:100vh;background:var(--bg);color:var(--text);
       font-family:"Segoe UI","Helvetica Neue",Arial,sans-serif;font-size:13px;padding:8vh 24px;box-sizing:border-box}
  .card{width:340px;background:var(--panel);border:1px solid var(--line);border-radius:4px;padding:22px 20px}
  .badge{display:inline-block;font-family:"Cascadia Mono",Consolas,monospace;font-size:9px;letter-spacing:.12em;
         text-transform:uppercase;color:var(--accent);border:1px solid var(--line);padding:2px 7px;margin-bottom:14px}
  h1{font-size:17px;font-weight:600;margin:0 0 4px}
  p.sub{margin:0 0 16px;font-size:11.5px;color:var(--muted)}
  label{display:block;font-family:"Cascadia Mono",Consolas,monospace;font-size:9px;text-transform:uppercase;
        letter-spacing:.1em;color:var(--muted);margin:12px 0 4px}
  input{width:100%;box-sizing:border-box;background:var(--bg2);border:1px solid var(--line);color:var(--text);
        border-radius:2px;padding:8px 10px;font-size:13px;outline:none}
  input:focus{border-color:var(--accent)}
  button{width:100%;margin-top:18px;background:var(--accent);border:1px solid var(--accent);color:#17130c;
         font-weight:700;padding:9px;border-radius:2px;font-size:13px;cursor:pointer}
  .note{margin-top:16px;font-size:10.5px;color:var(--muted);line-height:1.5;border-top:1px solid var(--line);padding-top:10px}
</style></head>
<body>
  <div class="card">
    <span class="badge">demo · учебный стенд</span>
    <h1>Admin panel</h1>
    <p class="sub">локальная форма, не реальная система</p>
    <form method="post" action="/login">
      <input type="hidden" name="csrf_token" value="${CSRF_TOKEN}">
      <label for="u">Логин</label>
      <input id="u" type="text" name="username" autocomplete="off" value="">
      <label for="p">Пароль</label>
      <input id="p" type="password" name="password" autocomplete="off">
      <button type="submit">Войти</button>
    </form>
    <div class="note">Пароль — 4 символа из набора A-Z 0-9. Стенд для проверки рейт-лимитов.</div>
  </div>
</body></html>`;
}

function parseBody(body, contentType) {
  const out = {};
  if (!body) return out;
  if ((contentType || '').includes('application/json')) {
    try {
      const j = JSON.parse(body);
      return j && typeof j === 'object' ? j : out;
    } catch (e) {
      return out;
    }
  }
  for (const pair of body.split('&')) {
    if (!pair) continue;
    const i = pair.indexOf('=');
    const k = decodeURIComponent((i < 0 ? pair : pair.slice(0, i)).replace(/\+/g, ' '));
    const v = i < 0 ? '' : decodeURIComponent(pair.slice(i + 1).replace(/\+/g, ' '));
    out[k] = v;
  }
  return out;
}

function json(res, code, obj, extraHeaders) {
  res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8' }, extraHeaders || {}));
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  // --- служебные переключатели (только для демо) ---
  if (req.method === 'GET' && url.pathname === '/__rl') {
    RL_OFF = url.searchParams.get('off') === '1';
    return json(res, 200, { rl_off: RL_OFF });
  }
  if (req.method === 'GET' && url.pathname === '/__config') {
    return json(res, 200, {
      login: LOGIN, password: PASSWORD, csrf_required: CSRF_REQUIRED,
      rl_off: RL_OFF, rl_limit: RL_LIMIT, rl_window_ms: RL_WINDOW_MS,
    });
  }

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/login')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(loginPage());
  }

  if (req.method === 'POST' && (url.pathname === '/login' || url.pathname === '/api/login')) {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      // --- рейт-лимит (только на попытки входа) ---
      if (!RL_OFF) {
        const now = Date.now();
        hits = hits.filter((t) => now - t < RL_WINDOW_MS);
        const remaining = Math.max(0, RL_LIMIT - hits.length);
        if (hits.length >= RL_LIMIT) {
          return json(res, 429, { error: 'rate_limited', retry_after: Math.ceil(RL_WINDOW_MS / 1000) }, {
            'retry-after': String(Math.ceil(RL_WINDOW_MS / 1000)),
            'x-ratelimit-remaining': '0',
          });
        }
        hits.push(now);
        return handleLogin(res, body, req, remaining - 1);
      }
      return handleLogin(res, body, req, null);
    });
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

function handleLogin(res, body, req, remaining) {
  const data = parseBody(body, req.headers['content-type']);

  if (CSRF_REQUIRED && data.csrf_token !== CSRF_TOKEN) {
    return json(res, 403, { error: 'csrf_invalid' }, hdr(remaining));
  }
  if (data.username === LOGIN && data.password === PASSWORD) {
    return json(res, 200, { ok: true, message: 'welcome, admin' }, hdr(remaining));
  }
  return json(res, 401, { error: 'invalid_credentials' }, hdr(remaining));
}

function hdr(remaining) {
  return remaining == null ? {} : { 'x-ratelimit-remaining': String(Math.max(0, remaining)) };
}

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  ┌─────────────────────────────────────────────┐');
  console.log('  │  DEMO Admin — учебный стенд (не реальная)    │');
  console.log('  └─────────────────────────────────────────────┘');
  console.log(`  URL:        http://${HOST}:${PORT}`);
  console.log(`  Логин:      ${LOGIN}`);
  console.log(`  Пароль:     ${PASSWORD}   (4 символа A-Z 0-9)`);
  console.log(`  CSRF:       ${CSRF_REQUIRED ? 'требуется (' + CSRF_TOKEN + ')' : 'выключен'}`);
  console.log(`  Рейт-лимит: ${RL_OFF ? 'ВЫКЛЮЧЕН' : RL_LIMIT + ' попыток / ' + RL_WINDOW_MS + ' мс'}`);
  console.log('');
});
