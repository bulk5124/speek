/**
 * Room join must succeed even when getUserMedia is blocked (iOS-style),
 * then unlock via gesture API path.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 8769;
const ROOM = 'DEFR' + Math.floor(Math.random() * 900 + 100);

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
  const browser = await chromium.launch({
    headless: true,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  });

  try {
    const pageA = await (await browser.newContext()).newPage();
    const pageB = await (await browser.newContext()).newPage();

    await pageB.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const dest = ctx.createMediaStreamDestination();
        const osc = ctx.createOscillator();
        osc.frequency.value = 440;
        osc.connect(dest);
        osc.start();
        const track = dest.stream.getAudioTracks()[0];
        track.enabled = false;
        return dest.stream;
      };
    });

    async function joinBob() {
      await pageB.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
      await pageB.fill('#nameInput', 'Bob');
      await pageB.locator('#roomJoinDetails').evaluate((el) => {
        el.open = true;
      });
      await pageB.fill('#roomInput', ROOM);
      await pageB.check('input[name="mode"][value="group"]');
      await pageB.click('#joinBtn');
      await pageB.waitForFunction(() => window.__speek?.getState()?.connected === true, null, {
        timeout: 25000,
      });
    }

    async function joinAliceBlocked() {
      await pageA.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
      // Install after navigation so it wins over browser fakes / module boot.
      await pageA.evaluate(() => {
        window.__speekMicBlocked = true;
        const realGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          if (window.__speekMicBlocked) {
            const err = new Error('NotAllowedError (simulated iOS)');
            err.name = 'NotAllowedError';
            throw err;
          }
          const ctx = new (window.AudioContext || window.webkitAudioContext)();
          const dest = ctx.createMediaStreamDestination();
          const osc = ctx.createOscillator();
          osc.frequency.value = 520;
          osc.connect(dest);
          osc.start();
          const track = dest.stream.getAudioTracks()[0];
          track.enabled = false;
          return dest.stream;
        };
        void realGum;
      });
      await pageA.fill('#nameInput', 'Alice');
      await pageA.locator('#roomJoinDetails').evaluate((el) => {
        el.open = true;
      });
      await pageA.fill('#roomInput', ROOM);
      await pageA.check('input[name="mode"][value="group"]');
      await pageA.click('#joinBtn');
      // connected flips before ensureMicOptional finishes — wait for mic outcome.
      await pageA.waitForFunction(
        () => {
          const s = window.__speek?.getState?.();
          if (!s?.connected) return false;
          if (s.hasLocalStream) return true;
          if (s.micPending) return true;
          const unlock = document.getElementById('audioUnlock');
          return !!(unlock && !unlock.classList.contains('hidden'));
        },
        null,
        { timeout: 25000 }
      );
    }

    await joinBob();
    await joinAliceBlocked();

    const midA = await pageA.evaluate(() => window.__speek.getState());
    if (!midA.connected) throw new Error('Alice should be in room without mic');
    if (midA.hasLocalStream) throw new Error('Alice should not have local stream yet');
    if (!midA.micPending) {
      throw new Error(`Alice should report micPending while blocked, state=${JSON.stringify(midA)}`);
    }

    await pageA.waitForSelector('#audioUnlock:not(.hidden)', { timeout: 5000 });

    await pageA.evaluate(() => {
      window.__speekMicBlocked = false;
    });
    await pageA.click('#audioUnlockBtn');

    await pageA.waitForFunction(
      () => {
        const s = window.__speek.getState();
        return s.hasLocalStream === true && s.micPending === false;
      },
      null,
      { timeout: 15000 }
    );

    await pageA.waitForFunction(
      () => (window.__speek.getState().peers || []).some((p) => p.name === 'Bob'),
      null,
      { timeout: 20000 }
    );

    console.log('PASS: deferred mic — room join without getUserMedia, unlock later', {
      room: ROOM,
      A: await pageA.evaluate(() => window.__speek.getState()),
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
