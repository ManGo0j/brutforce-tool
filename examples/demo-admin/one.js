'use strict';
/*
 * Демонстрационные прогоны (наполняют /api/results для GUI).
 *   node one.js 1   — фикс: лимит включён (обнаружение)
 *   node one.js 2   — фикс: лимит выключен (перебор до пароля)
 *   node one.js 3   — режим РАЗГОН против лимита (для графика)
 */
const MODE = process.argv[2] || '1';
const TOOL = process.env.TOOL_URL || 'http://127.0.0.1:8791';
const DEMO = process.env.DEMO_URL || 'http://127.0.0.1:8099';
const AZ09 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildConfig() {
  const base = {
    url: DEMO + '/login',
    method: 'POST',
    contentType: 'form',
    sessionFetch: true,
    csrfEnabled: true,
    headers: [],
    cookies: [],
    fields: [
      { name: 'username', mode: 'fixed', value: 'admin' },
      { name: 'password', mode: 'brute', alphabet: AZ09, minLen: 4, maxLen: 4 },
    ],
    mode: 'perfield',
    concurrency: 5,
    delayMs: 0,
    jitterMs: 0,
    timeoutMs: 5000,
    maxRequests: 300,
    rate: { mode: 'fixed', targetRps: 0, burst: 1 },
    detection: {
      rateLimitStatuses: [429],
      rateLimitHeaders: ['retry-after'],
      bodyMarkers: [],
      successMarkers: ['welcome'],
      blockedMarkers: [],
      stopAfter: 3,
      stopOnHit: false,
      stopOnBlocked: false,
    },
    bypass: { xffEnabled: false, xffHeader: 'X-Forwarded-For', xffValues: '', uaEnabled: false },
  };
  if (MODE === '2') {
    base.maxRequests = 1200;
    base.concurrency = 60;
    base.detection.stopAfter = 0;
  }
  if (MODE === '3') {
    base.maxRequests = 0;
    base.concurrency = 10;
    base.rate = { mode: 'ramp', startRps: 5, stepRps: 5, stepDurationMs: 400, maxRps: 100, burst: 1 };
    base.detection.stopAfter = 3;
  }
  return base;
}

async function main() {
  await fetch(DEMO + '/__rl?off=' + (MODE === '2' ? '1' : '0'));
  const cfg = buildConfig();
  const r = await fetch(TOOL + '/api/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(cfg),
  });
  console.log('start ->', r.status, await r.text());

  for (let i = 0; i < 600; i++) {
    await sleep(100);
    const s = await fetch(TOOL + '/api/status').then((x) => x.json());
    if (!s.running) {
      console.log('done ->', JSON.stringify(s));
      break;
    }
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
