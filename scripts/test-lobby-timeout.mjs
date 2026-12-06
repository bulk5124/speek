/**
 * Regression: hung / flaky PeerJS must not leave Lobby betreten stuck on „Verbinde…“.
 * Mocks Peer to never open; asserts clear „Erneut versuchen“ within ENTER_LOBBY_BUDGET_MS.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 8768;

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
        res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
        res.end(data);
      });
    });
    server.listen(PORT, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  const server = await serve();
  const browser = await chromium.launch({ headless: true });

  try {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
    await page.fill('#nameInput', 'Ofenkäse');

    // After boot (real PeerJS loaded), replace with a zombie that never opens/errors.
    // addInitScript is too early — vendor/peerjs.min.js overwrites window.Peer on load.
    await page.evaluate(() => {
      class HungPeer {
        constructor(id) {
          this.id = typeof id === 'string' ? id : null;
          this.open = false;
          this._h = Object.create(null);
        }
        on(ev, fn) {
          (this._h[ev] || (this._h[ev] = [])).push(fn);
          return this;
        }
        off() {
          return this;
        }
        once(ev, fn) {
          return this.on(ev, fn);
        }
        destroy() {
          this.open = false;
        }
        disconnect() {}
        reconnect() {}
        connect(peerId) {
          return {
            peer: peerId,
            open: false,
            on() {
              return this;
            },
            off() {
              return this;
            },
            close() {},
            send() {},
          };
        }
      }
      window.Peer = HungPeer;
    });

    const budget = await page.evaluate(() => window.__speek?.enterLobbyBudgetMs || 28000);
    console.log('enterLobbyBudgetMs', budget);

    const t0 = Date.now();
    await page.click('#enterLobbyBtn');

    // Must leave Verbinde… and re-enable with Erneut versuchen before budget + small slack.
    await page.waitForFunction(
      () => {
        const btn = document.getElementById('enterLobbyBtn');
        const hint = document.getElementById('lobbyJoinHint');
        if (!btn) return false;
        const text = (btn.textContent || '').trim();
        const disabled = btn.disabled === true;
        const connecting = /verbinde/i.test(text);
        const retry = /erneut/i.test(text);
        const warn = hint?.classList.contains('warn');
        return !disabled && !connecting && retry && warn;
      },
      null,
      { timeout: budget + 8000 }
    );

    const elapsed = Date.now() - t0;
    const state = await page.evaluate(() => {
      const btn = document.getElementById('enterLobbyBtn');
      return {
        text: btn?.textContent || '',
        disabled: btn?.disabled === true,
        hint: document.getElementById('lobbyJoinHint')?.textContent || '',
        connected: window.__speek?.lobby?.isConnected?.() === true,
        elapsedHint: window.__speek?.enterLobbyBudgetMs,
      };
    });

    console.log('after hang', { elapsed, state });

    if (elapsed > budget + 5000) {
      throw new Error(`Took too long to fail: ${elapsed}ms (budget ${budget}ms)`);
    }
    if (state.connected) throw new Error('Expected hang path not to connect');
    if (state.disabled) throw new Error('Button still disabled after hang');
    if (/verbinde/i.test(state.text)) throw new Error(`Still Verbinde: ${state.text}`);
    if (!/erneut/i.test(state.text)) throw new Error(`Expected Erneut versuchen, got: ${state.text}`);
    if (!/fehlgeschlagen|timeout|erneut/i.test(state.hint)) {
      throw new Error(`Expected clear failure hint, got: ${state.hint}`);
    }

    // Retry must be clickable (re-entry after fail).
    await page.click('#enterLobbyBtn');
    await page.waitForFunction(
      () => /verbinde/i.test(document.getElementById('enterLobbyBtn')?.textContent || ''),
      null,
      { timeout: 3000 }
    );
    await page.waitForFunction(
      () => {
        const btn = document.getElementById('enterLobbyBtn');
        return btn && !btn.disabled && /erneut/i.test(btn.textContent || '');
      },
      null,
      { timeout: budget + 8000 }
    );

    console.log('PASS: hung PeerJS fails with Erneut versuchen (no infinite Verbinde)', {
      elapsed,
      budget,
    });
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error('FAIL', err);
  process.exit(1);
});
