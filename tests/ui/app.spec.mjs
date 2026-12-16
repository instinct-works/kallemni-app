/* UI, UX, layout and performance checks against the real page in a real browser.
   The page is served from disk; its MQTT client is pointed at a local broker so nothing
   touches the public internet and two browser contexts can talk to each other. */
import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import aedes from 'aedes';
import { WebSocketServer, createWebSocketStream } from 'ws';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

const ROOT = new URL('../../kallemni/', import.meta.url).pathname;
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ttf': 'font/ttf', '.woff2': 'font/woff2' };
let server, base, broker, mqttServer, mqttPort;

test.beforeAll(async () => {
  // a real MQTT broker over WebSocket, so two browser contexts genuinely talk to each other
  broker = aedes();
  mqttServer = createServer();
  const wss = new WebSocketServer({ server: mqttServer });
  wss.on('connection', socket => broker.handle(createWebSocketStream(socket)));
  await new Promise(r => mqttServer.listen(0, '127.0.0.1', r));
  mqttPort = mqttServer.address().port;
  server = createServer(async (req, res) => {
    const path = req.url.split('?')[0] === '/' ? '/index.html' : req.url.split('?')[0];
    // /seeded is the build he ships: the room is baked in, so there is no code screen
    if (path === '/seeded' || path === '/seeded/') {
      const src = await readFile(join(ROOT, 'index.html'), 'utf8');
      const seeded = src
        .replace("var DEFAULT_ROOM = '';", "var DEFAULT_ROOM = 'SEEDED1';")
        .replace('var PRIVATE = false;', 'var PRIVATE = true;')
        .replace('<div id="debug"></div>', '');
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(seeded);
      return;
    }
    // the page asks for files the build copies out of site_assets/ and art/, so try those too
    for (const dir of [ROOT, join(ROOT, 'site_assets'), join(ROOT, '..', 'art')]) {
      try {
        const body = await readFile(join(dir, path));
        res.writeHead(200, { 'content-type': MIME[extname(path)] || 'application/octet-stream' });
        res.end(body);
        return;
      } catch { /* next */ }
    }
    res.writeHead(404); res.end('nope');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port + '/';
});
test.afterAll(async () => {
  await new Promise(r => server.close(r));
  await new Promise(r => broker.close(r));
  await new Promise(r => mqttServer.close(r));
});

async function open(page, opts = {}) {
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));
  await page.addInitScript(({ room, port }) => {
    // point the app's public broker URLs at the local broker; nothing else about the client changes
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      constructor(url, protocol) {
        super(String(url).replace(/^wss?:\/\/[^/]+/, 'ws://127.0.0.1:' + port), protocol);
      }
    };
    try { localStorage.setItem('kallemni.room', room); } catch (e) {}
  }, { room: opts.room || 'UITEST1', port: mqttPort });
  await page.goto(opts.seeded ? base + 'seeded' : base);
  return errors;
}

/* The app's own first-run flow: a name, then the room code, then the talk screen. */
async function enter(page, room) {
  if (await page.locator('#nameInput').isVisible()) {
    await page.locator('#nameInput').fill('محمود');
    await page.locator('#nameSave').click();
  }
  if (await page.locator('#code').isVisible()) {
    await page.locator('#code').fill(room);
    await page.locator('#join').click();
  }
  await expect(page.locator('#talk')).toBeVisible({ timeout: 15000 });
}

test('the page loads clean: no console errors, RTL, Cairo font, title in Arabic', async ({ page }) => {
  const errors = await open(page);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page).toHaveTitle('كلمني');
  const font = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
  expect(font).toContain('Cairo');
  expect(errors).toEqual([]);
});

for (const [name, width, height] of [['small phone', 360, 640], ['modern phone', 390, 844], ['large phone', 412, 915], ['tablet', 800, 1280], ['landscape', 800, 360]]) {
  test('layout holds at ' + name + ' (' + width + 'x' + height + ')', async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page);
    const m = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
      h: document.documentElement.scrollHeight
    }));
    expect(m.scrollW, 'no sideways scrolling').toBeLessThanOrEqual(m.clientW + 1);
    const talk = page.locator('#talk');
    if (await talk.count()) {
      const box = await talk.boundingBox();
      if (box) {
        expect(box.width, 'talk button stays a usable size').toBeGreaterThanOrEqual(88);
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
      }
    }
    await page.screenshot({ path: 'test-results/layout-' + width + 'x' + height + '.png', fullPage: true });
  });
}

test('the seeded build he ships goes name, then straight into the room: no code screen', async ({ page }) => {
  await open(page, { seeded: true });
  // first run still asks for a name, even with the room baked in
  await expect(page.locator('#nameScreen')).toBeVisible({ timeout: 15000 });
  await page.locator('#nameInput').fill('محمود');
  await page.locator('#nameSave').click();
  await expect(page.locator('#talk')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#setup')).toBeHidden();
  await expect(page.locator('#code')).toBeHidden();
});

test('name, then code, gets you to the talk screen', async ({ page }) => {
  await open(page);
  await expect(page.locator('#nameScreen')).toBeVisible();
  await page.locator('#nameInput').fill('محمود');
  await page.locator('#nameSave').click();
  await expect(page.locator('#code')).toBeVisible();
  await page.locator('#code').fill('UITEST1');
  await page.locator('#join').click();
  await expect(page.locator('#talk')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#nettext')).toBeVisible();
  await expect(page.locator('#mename')).toHaveText('محمود');
});

test('press and hold shows recording, release shows it was sent', async ({ page }) => {
  await open(page);
  await enter(page, 'UITEST1');
  const talk = page.locator('#talk');
  await expect(talk).toBeEnabled({ timeout: 10000 });
  const before = await page.locator('#talklabel').innerText();
  const box = await talk.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(400);
  const during = await page.locator('#talklabel').innerText();
  expect(during, 'the label reacts to the press').not.toBe(before);
  await page.mouse.up();
  await page.waitForTimeout(600);
  const after = await page.locator('#talklabel').innerText();
  expect(after.length).toBeGreaterThan(0);
});

test('two browsers in the same room see each other', async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  await open(a, { room: 'TWOWAY' });
  await open(b, { room: 'TWOWAY' });
  for (const p of [a, b]) await enter(p, 'TWOWAY');
  await a.waitForTimeout(17000);                    // one full hello interval (15s) plus slack
  const peerSeen = await b.evaluate(() => {
    const el = document.getElementById('peerwho');
    return el ? !el.classList.contains('hidden') : false;
  });
  expect(peerSeen, 'the second client shows the first as present').toBe(true);
  await ctxA.close();
  await ctxB.close();
});

test('the page becomes interactive quickly and stays smooth', async ({ page }) => {
  const t0 = Date.now();
  await open(page);
  await page.waitForLoadState('load');
  const loadMs = Date.now() - t0;
  const perf = await page.evaluate(async () => {
    const longTasks = [];
    const obs = new PerformanceObserver(l => longTasks.push(...l.getEntries().map(e => e.duration)));
    try { obs.observe({ entryTypes: ['longtask'] }); } catch (e) {}
    await new Promise(r => setTimeout(r, 1500));
    obs.disconnect();
    const nav = performance.getEntriesByType('navigation')[0] || {};
    return {
      domContentLoaded: nav.domContentLoadedEventEnd || 0,
      domNodes: document.getElementsByTagName('*').length,
      longTasks: longTasks.filter(d => d > 200).length,
      heapMB: performance.memory ? performance.memory.usedJSHeapSize / 1048576 : null
    };
  });
  console.log('# load ' + loadMs + 'ms, DOMContentLoaded ' + Math.round(perf.domContentLoaded) + 'ms, nodes ' + perf.domNodes + ', long tasks >200ms ' + perf.longTasks + (perf.heapMB ? ', heap ' + perf.heapMB.toFixed(1) + 'MB' : ''));
  expect(perf.domContentLoaded).toBeLessThan(2000);
  expect(perf.longTasks, 'no jank while idle').toBe(0);
  expect(perf.domNodes).toBeLessThan(1200);
});

test('text is legible: contrast and tap targets', async ({ page }) => {
  await open(page);
  const issues = await page.evaluate(() => {
    const out = [];
    const lum = c => { const [r, g, b] = c.match(/\d+/g).map(Number).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
    for (const el of document.querySelectorAll('button, #nettext, .lbl, .hint')) {
      const s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || !el.offsetParent) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      if (el.tagName === 'BUTTON' && (r.width < 40 || r.height < 40)) out.push('small tap target: ' + (el.id || el.className) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
      // measure against the element's own painted background, not the page behind it
      let node = el, bg = null, gradient = false;
      while (node && node !== document.documentElement) {
        const st = getComputedStyle(node);
        if (st.backgroundImage && st.backgroundImage !== 'none') { gradient = true; break; }
        const c = st.backgroundColor;
        if (c && c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') { bg = c; break; }
        node = node.parentElement;
      }
      if (gradient || !bg) continue;          // can't measure a gradient honestly
      const c = ratio(s.color, bg);
      if (c < 3) out.push('low contrast ' + c.toFixed(1) + ': ' + (el.id || el.className || el.tagName));
    }
    return out;
  });
  expect(issues, issues.join('; ')).toEqual([]);
});

/* The keyboard. A phone's on-screen keyboard leaves roughly 340-420 px of height, and that is
   where 0.7 broke: the layout overlapped and the wordmark ran into the talk circle. The viewport
   list above only ever tested full height, which is the gap that let it through. */
const KEYBOARD_SIZES = [
  ['keyboard on a small phone', 360, 340],
  ['keyboard on a modern phone', 390, 420],
  ['keyboard on a large phone', 412, 400],
];

function overlaps(a, b, tol = 1) {
  return a.x < b.x + b.width - tol && b.x < a.x + a.width - tol &&
         a.y < b.y + b.height - tol && b.y < a.y + a.height - tol;
}

for (const [name, width, height] of KEYBOARD_SIZES) {
  test('with the keyboard up, nothing overlaps: ' + name + ' (' + width + 'x' + height + ')', async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, { seeded: true });
    await expect(page.locator('#nameScreen')).toBeVisible({ timeout: 15000 });
    await page.locator('#nameInput').fill('محمود');
    await page.locator('#nameSave').click();
    await expect(page.locator('#talk')).toBeVisible({ timeout: 15000 });

    const rects = await page.evaluate(() => {
      const pick = s => {
        const el = document.querySelector(s);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        return { s, x: r.x, y: r.y, width: r.width, height: r.height };
      };
      return { parts: ['.top', '.brand .wordmark', '#talk', '#plateQuick'].map(pick).filter(Boolean),
               scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth };
    });

    expect(rects.scrollW, 'no sideways scrolling with the keyboard up').toBeLessThanOrEqual(rects.clientW + 1);
    const wordmark = rects.parts.find(p => p.s === '.brand .wordmark');
    const talk = rects.parts.find(p => p.s === '#talk');
    expect(wordmark, 'the wordmark is on the screen').toBeTruthy();
    expect(talk, 'the talk circle is on the screen').toBeTruthy();
    expect(overlaps(wordmark, talk), 'the wordmark must never collide with the talk circle').toBe(false);
    for (let i = 0; i < rects.parts.length; i++) {
      for (let j = i + 1; j < rects.parts.length; j++) {
        expect(overlaps(rects.parts[i], rects.parts[j]),
          rects.parts[i].s + ' overlaps ' + rects.parts[j].s).toBe(false);
      }
    }

    /* the plate field is what raises the keyboard, so it has to stay reachable when it is focused */
    await page.locator('#plateQuick').focus();
    await page.waitForTimeout(700);
    const after = await page.evaluate(() => {
      const el = document.querySelector('#plateQuick');
      const r = el.getBoundingClientRect();
      const t = document.querySelector('#talk').getBoundingClientRect();
      return { pq: { x: r.x, y: r.y, width: r.width, height: r.height },
               talk: { x: t.x, y: t.y, width: t.width, height: t.height },
               vh: window.innerHeight };
    });
    expect(after.pq.y, 'the focused plate field is inside the visible height').toBeGreaterThanOrEqual(-1);
    expect(after.pq.y + after.pq.height, 'the focused plate field is not below the keyboard line')
      .toBeLessThanOrEqual(after.vh + 1);
    expect(overlaps(after.pq, after.talk), 'the focused plate field does not sit on the talk circle').toBe(false);

    await page.screenshot({ path: 'test-results/keyboard-' + width + 'x' + height + '.png', fullPage: false });
  });
}
