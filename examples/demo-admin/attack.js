'use strict';
/*
 * ДЕМО-ПРОГОН: проверяем инструмент Rate-Limit Brute против демо-админки.
 *
 * Требует запущенными:
 *   - демо-админку  (http://127.0.0.1:8080)
 *   - сам инструмент (http://127.0.0.1:8791)
 *
 * Запуск: node attack.js
 *
 * Сценарий 1 (лимит включён): перебор должен упереться в 429 и остановиться.
 * Сценарий 2 (лимит выключен): перебор доходит до верного пароля (статус 200).
 */

const http = require('http');

const TOOL = process.env.TOOL_URL || 'http://127.0.0.1:8791';
const DEMO = process.env.DEMO_URL || 'http://127.0.0.1:8099';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'; // A-Z 0-9
const PASSWORD = process.env.DEMO_PASSWORD || 'AA12';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------- SSE-клиент ------------------------- */
function openSSE() {
  return new Promise((resolve, reject) => {
    const req = http.get(TOOL + '/api/events', (res) => {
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

async function postJson(path, obj) {
  const r = await fetch(TOOL + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(obj || {}),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

async function demoGet(path) {
  const r = await fetch(DEMO + path);
  return { status: r.status, body: await r.text() };
}

/* ------------------------- конфиг перебора ------------------------- */
function baseConfig(overrides) {
  return Object.assign(
    {
      url: DEMO + '/login',
      method: 'POST',
      contentType: 'form',
      sessionFetch: true,
      csrfEnabled: true,
      headers: [],
      cookies: [],
      fields: [
        { name: 'username', mode: 'fixed', value: 'admin' },
        { name: 'password', mode: 'brute', alphabet: ALPHABET, minLen: 4, maxLen: 4 },
      ],
      mode: 'perfield',
      concurrency: 5,
      delayMs: 0,
      jitterMs: 0,
      timeoutMs: 5000,
      maxRequests: 300,
      detection: {
        rateLimitStatuses: [429],
        rateLimitHeaders: ['retry-after'],
        bodyMarkers: [],
        stopAfter: 3,
      },
    },
    overrides || {}
  );
}

async function run(cfg, label, timeoutMs = 180000) {
  const api = await openSSE();
  const start = await postJson('/api/start', cfg);
  if (start.status !== 200) {
    api.close();
    throw new Error(label + ': /api/start -> ' + JSON.stringify(start.body));
  }
  const t0 = Date.now();
  while (!api.done && Date.now() - t0 < timeoutMs) await sleep(100);
  await sleep(300);
  api.close();
  return api;
}

/* ------------------------- вывод ------------------------- */
function line(s) { console.log(s); }
function ok(name, cond, extra) {
  line((cond ? '  ✓ ' : '  ✗ ') + name + (cond ? '' : '   ' + (extra == null ? '' : extra)));
  return cond ? 0 : 1;
}

async function main() {
  let fails = 0;

  // Проверим, что оба сервера живы
  const cfgInfo = await demoGet('/__config');
  line('Демо-админка: ' + cfgInfo.body);
  const toolStatus = await fetch(TOOL + '/api/status').then((r) => r.json());
  line('Инструмент: ' + JSON.stringify(toolStatus));
  line('');

  /* ============ СЦЕНАРИЙ 1: рейт-лимит включён ============ */
  line('── Сценарий 1: рейт-лимит ВКЛЮЧЁН ──');
  await demoGet('/__rl?off=0');
  const s1 = await run(baseConfig({ maxRequests: 300, concurrency: 5, detection: {
    rateLimitStatuses: [429], rateLimitHeaders: ['retry-after'], bodyMarkers: [], stopAfter: 3,
  } }), 'scenario1');

  const limited = s1.requests.filter((r) => r.rateLimited);
  const rl429 = s1.requests.filter((r) => r.status === 429);
  const csrfFail = s1.requests.filter((r) => r.status === 403);

  line('  отправлено: ' + s1.requests.length + ', 429: ' + rl429.length + ', причина остановки: ' + (s1.done && s1.done.reason));
  fails += ok('обнаружен рейт-лимит (429)', rl429.length > 0, rl429.length);
  fails += ok('задача остановлена по лимиту', s1.done && s1.done.reason === 'rate-limit', s1.done && s1.done.reason);
  fails += ok('CSRF-токен принимается (нет 403)', csrfFail.length === 0, csrfFail.length);
  fails += ok('отправлено немного (лимит сработал рано)', s1.requests.length < 200, s1.requests.length);

  // пример «плохого» ответа
  const first429 = rl429[0];
  if (first429) {
    line('  пример 429: значения=' + JSON.stringify(first429.values) + '  ms=' + first429.ms);
  }
  line('');

  /* ============ СЦЕНАРИЙ 2: рейт-лимит выключен ============ */
  line('── Сценарий 2: рейт-лимит ВЫКЛЮЧЕН ──');
  await demoGet('/__rl?off=1');
  const s2 = await run(baseConfig({ maxRequests: 1200, concurrency: 60, detection: {
    rateLimitStatuses: [429], rateLimitHeaders: ['retry-after'], bodyMarkers: [], stopAfter: 0,
  } }), 'scenario2');

  const success = s2.requests.find((r) => r.status === 200 && r.values && r.values.password === PASSWORD);
  const any429 = s2.requests.filter((r) => r.status === 429);
  const any403 = s2.requests.filter((r) => r.status === 403);

  line('  отправлено: ' + s2.requests.length + ', причина остановки: ' + (s2.done && s2.done.reason));
  if (success) {
    line('  НАЙДЕН пароль: ' + JSON.stringify(success.values) + '  (запрос #' + success.seq + ')');
  }
  fails += ok('пароль найден (статус 200)', !!success, success ? '' : 'не найден');
  fails += ok('лимитов не было (429 = 0)', any429.length === 0, any429.length);
  fails += ok('CSRF принимается (403 = 0)', any403.length === 0, any403.length);
  line('');

  // вернуть лимит
  await demoGet('/__rl?off=0');

  line(fails === 0 ? 'ДЕМО-ПРОГОН: PASS' : `ДЕМО-ПРОГОН: FAIL (${fails})`);
  return fails === 0;
}

main()
  .then((okAll) => process.exit(okAll ? 0 : 1))
  .catch((e) => {
    console.error('ДЕМО-ПРОГОН: ERROR:', e);
    process.exit(2);
  });
