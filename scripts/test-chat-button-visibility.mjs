/**
 * Mobile viewport regression: „Code anfragen“ must be fully visible & tappable
 * inside the lobby peer row (not clipped by session/backdrop-filter overflow).
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 8771;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json',
};

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      if (urlPath === '/') urlPath = '/index.html';
      const filePath = path.normalize(path.join(ROOT, urlPath));
      if (!filePath.startsWith(ROOT)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      fs.readFile(filePath, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
        });
        res.end(data);
      });
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

/** Render a lobby peer row the same way app.js does and fire pairing hooks. */
async function mountLobbyPeer(page) {
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.__speek?.lobby?.on === 'function', null, {
    timeout: 10000,
  });

  await page.evaluate(() => {
    document.getElementById('lobbyJoinPanel').classList.add('hidden');
    document.getElementById('lobbyPanel').classList.remove('hidden');
    document.getElementById('emptyLobby').classList.add('hidden');
    document.getElementById('lobbyPeerCount').textContent = '1';

    const list = document.getElementById('lobbyPeerList');
    list.innerHTML = '';

    const peer = {
      id: 'peer-bob-android',
      name: 'Bob Sehrlanger Nachname',
      device: 'Android',
      status: 'online',
    };

    const li = document.createElement('li');
    li.classList.add('readonly');
    li.dataset.peerId = peer.id;

    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.style.background = '#0b6e6e';
    avatar.textContent = 'BO';

    const meta = document.createElement('div');
    meta.className = 'peer-meta';
    meta.innerHTML = `<strong>${peer.name}</strong><span>${peer.device}</span>`;

    const statusEl = document.createElement('span');
    statusEl.className = 'peer-status';
    statusEl.textContent = 'Online';

    const actions = document.createElement('div');
    actions.className = 'peer-actions';
    actions.dataset.peerId = peer.id;

    li.append(avatar, meta, statusEl, actions);
    list.append(li);

    const detail = { peer, actionsEl: actions, spaceId: 'firm' };
    // Mirror app.js: direct inject if available + event for pairing.bindUi
    window.__speek?.requestPair; // touch api
    document.dispatchEvent(new CustomEvent('speek:lobby-peer-actions', { detail }));
  });

  await page.waitForSelector('[data-speek-ask-code]', { timeout: 5000 });
}

async function assertVisibleTapTarget(page, label) {
  const info = await page.evaluate(() => {
    const btn = document.querySelector('[data-speek-ask-code]');
    const session = document.getElementById('lobbyPanel');
    const li = document.querySelector('.lobby-list li');
    if (!btn || !session || !li) {
      return { ok: false, reason: 'missing-dom' };
    }
    const br = btn.getBoundingClientRect();
    const sr = session.getBoundingClientRect();
    const lr = li.getBoundingClientRect();
    const style = getComputedStyle(btn);
    const pad = 1; // subpixel tolerance
    const insideSession =
      br.left >= sr.left - pad &&
      br.right <= sr.right + pad &&
      br.top >= sr.top - pad &&
      br.bottom <= sr.bottom + pad;
    const insideLi =
      br.left >= lr.left - pad &&
      br.right <= lr.right + pad &&
      br.top >= lr.top - pad &&
      br.bottom <= lr.bottom + pad;
    return {
      ok: true,
      text: (btn.textContent || '').trim(),
      w: br.width,
      h: br.height,
      display: style.display,
      visibility: style.visibility,
      opacity: style.opacity,
      insideSession,
      insideLi,
      flexWrap: getComputedStyle(li).flexWrap,
      btnRight: br.right,
      sessionRight: sr.right,
      viewportW: window.innerWidth,
    };
  });

  if (!info.ok) throw new Error(`${label}: ${info.reason}`);
  if (info.text !== 'Code anfragen') {
    throw new Error(`${label}: unexpected label "${info.text}"`);
  }
  if (info.display === 'none' || info.visibility === 'hidden' || Number(info.opacity) === 0) {
    throw new Error(`${label}: button hidden via CSS`);
  }
  if (info.w < 44 || info.h < 44) {
    throw new Error(`${label}: tap target too small ${info.w.toFixed(1)}×${info.h.toFixed(1)}`);
  }
  if (!info.insideSession) {
    throw new Error(
      `${label}: button clipped outside session (btnRight=${info.btnRight}, sessionRight=${info.sessionRight}, vw=${info.viewportW})`
    );
  }
  if (!info.insideLi) {
    throw new Error(`${label}: button clipped outside peer row`);
  }
  if (info.flexWrap !== 'wrap') {
    throw new Error(`${label}: expected lobby row flex-wrap:wrap, got ${info.flexWrap}`);
  }
  return info;
}

async function main() {
  const server = await serve();
  const browser = await chromium.launch({ headless: true });
  const viewports = [
    { name: 'iPhoneSE', width: 320, height: 568 },
    { name: 'iPhone14', width: 390, height: 844 },
    { name: 'iPhone14ProMax', width: 430, height: 932 },
    { name: 'Pixel5', width: 393, height: 851 },
    { name: 'GalaxyS8', width: 360, height: 740 },
  ];

  try {
    const results = [];
    for (const vp of viewports) {
      const ctx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        hasTouch: true,
        isMobile: true,
        // Keep CSS pixels = viewport width (avoid deviceScaleFactor inflation)
        deviceScaleFactor: 1,
      });
      const page = await ctx.newPage();
      await mountLobbyPeer(page);
      const info = await assertVisibleTapTarget(page, vp.name);
      results.push({ viewport: vp.name, w: info.w, h: info.h, flexWrap: info.flexWrap });
      await ctx.close();
    }
    console.log('PASS: Code anfragen visible on mobile viewports', results);
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error('FAIL', err);
  process.exit(1);
});
