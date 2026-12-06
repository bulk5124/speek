/**
 * 3 browser contexts enter the shared global lobby and assert mutual Online presence.
 * Covers multi-phone join via mesh slots (no exclusive speeklobbydefault hub).
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 8767;
const EXPECTED_LOBBY_ID = 'speeklobbydefault';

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

async function enterLobbyAs(page, name) {
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
  // Shared lobby: only display name — no Space / Firma field.
  if (await page.$('#spaceInput')) {
    throw new Error('spaceInput must not exist in shared-lobby UI');
  }
  await page.fill('#nameInput', name);
  await page.click('#enterLobbyBtn');
  // Wait for finished join (mesh slot or guest link) + UI left Verbinde….
  await page.waitForFunction(
    () => {
      const connected = window.__speek?.lobby?.isConnected?.() === true;
      const btn = document.getElementById('enterLobbyBtn');
      const joining = window.__speek?.getState?.()?.lobbyJoining === true;
      const connecting = /verbinde/i.test(btn?.textContent || '');
      const panelOpen = !document.getElementById('lobbyPanel')?.classList.contains('hidden');
      return connected && !joining && !connecting && panelOpen;
    },
    null,
    { timeout: 45000 }
  );
}

async function waitForPeerNames(page, names, timeout = 35000) {
  await page.waitForFunction(
    (want) => {
      const peers = window.__speek.lobby.getPeers() || [];
      return want.every((n) => peers.some((p) => p.name === n));
    },
    names,
    { timeout }
  );
}

async function main() {
  const server = await serve();
  const browser = await chromium.launch({ headless: true });

  try {
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const ctxC = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    const pageC = await ctxC.newPage();

    console.log(`Shared lobby mesh: logical id ${EXPECTED_LOBBY_ID} (3 contexts)`);
    await enterLobbyAs(pageA, 'Alice');
    const stateA1 = await pageA.evaluate(() => {
      const s = window.__speek.getState();
      const btn = document.getElementById('enterLobbyBtn');
      const self = window.__speek.lobby.getSelf();
      return {
        lobbyId: s.lobbyId,
        spaceId: s.spaceId,
        lobbyConnected: s.lobbyConnected,
        selfId: self?.id,
        slotId: s.lobbySlotId,
        isSlot: window.__speek.isLobbySlotId?.(self?.id) === true,
        enterBtnDisabled: btn?.disabled === true,
        enterBtnText: btn?.textContent || '',
        status: document.getElementById('lobbyStatus')?.textContent || '',
      };
    });
    console.log('A lobby', stateA1);
    if (stateA1.lobbyId !== EXPECTED_LOBBY_ID) {
      throw new Error(`Expected lobbyId ${EXPECTED_LOBBY_ID}, got ${stateA1.lobbyId}`);
    }
    if (!stateA1.isSlot) {
      throw new Error(`Expected first joiner to claim a mesh slot, got id=${stateA1.selfId}`);
    }
    // Regression: successful join must not leave Lobby betreten stuck disabled at „Verbinde…“.
    if (stateA1.enterBtnDisabled) {
      throw new Error(`enterLobbyBtn stayed disabled after join (label=${stateA1.enterBtnText})`);
    }
    if (/verbinde/i.test(stateA1.enterBtnText)) {
      throw new Error(`enterLobbyBtn label stuck at connecting: ${stateA1.enterBtnText}`);
    }
    if (/host/i.test(stateA1.status)) {
      throw new Error(`Status should not advertise exclusive host, got: ${stateA1.status}`);
    }

    // Second + third devices must each claim their own slot (not steal / not PeerJS-timeout on hub).
    await Promise.all([enterLobbyAs(pageB, 'Bob'), enterLobbyAs(pageC, 'Carol')]);

    const roles = await Promise.all(
      [pageA, pageB, pageC].map((p) =>
        p.evaluate(() => {
          const self = window.__speek.lobby.getSelf();
          return {
            id: self?.id,
            name: self?.name,
            isSlot: window.__speek.isLobbySlotId?.(self?.id) === true,
          };
        })
      )
    );
    console.log('roles', roles);
    const slotHolders = roles.filter((r) => r.isSlot);
    if (slotHolders.length < 2) {
      throw new Error(`Expected ≥2 mesh slot holders among 3 contexts, got ${slotHolders.length}`);
    }
    const uniqueIds = new Set(roles.map((r) => r.id).filter(Boolean));
    if (uniqueIds.size < 2) {
      throw new Error(`Expected distinct PeerJS ids for concurrent phones, got ${uniqueIds.size}`);
    }
    // Hard requirement: no single exclusive hub id shared by everyone.
    if (uniqueIds.size === 1 && [...uniqueIds][0] === EXPECTED_LOBBY_ID) {
      throw new Error('Exclusive hub speeklobbydefault must not be the only PeerJS id');
    }

    await waitForPeerNames(pageA, ['Bob', 'Carol']);
    await waitForPeerNames(pageB, ['Alice', 'Carol']);
    await waitForPeerNames(pageC, ['Alice', 'Bob']);

    const heading = await pageA.textContent('#lobbyHeading');
    const subtitle = await pageA.textContent('#lobbySub');
    const actionsSlots = await pageA.$$eval('.peer-actions', (els) => els.length);

    const finalA = await pageA.evaluate(() => ({
      peers: window.__speek.lobby.getPeers(),
      lobbyId: window.__speek.lobby.getLobbyId(),
      space: window.__speek.lobby.getSpaceId(),
      self: window.__speek.lobby.getSelf(),
    }));
    const finalB = await pageB.evaluate(() => ({
      peers: window.__speek.lobby.getPeers(),
      lobbyId: window.__speek.lobby.getLobbyId(),
      space: window.__speek.lobby.getSpaceId(),
    }));
    const finalC = await pageC.evaluate(() => ({
      peers: window.__speek.lobby.getPeers(),
      lobbyId: window.__speek.lobby.getLobbyId(),
      space: window.__speek.lobby.getSpaceId(),
    }));

    if (heading?.trim() !== 'Lobby') throw new Error(`Expected Lobby heading, got ${heading}`);
    if (!subtitle?.includes('online')) {
      throw new Error(`Expected lobby subtitle about online, got ${subtitle}`);
    }
    if (actionsSlots < 2) {
      throw new Error(`Expected ≥2 .peer-actions hook slots for pairing, got ${actionsSlots}`);
    }
    if (
      finalA.lobbyId !== EXPECTED_LOBBY_ID ||
      finalB.lobbyId !== EXPECTED_LOBBY_ID ||
      finalC.lobbyId !== EXPECTED_LOBBY_ID
    ) {
      throw new Error(
        `Lobby id mismatch A=${finalA.lobbyId} B=${finalB.lobbyId} C=${finalC.lobbyId}`
      );
    }
    if (finalA.peers.length < 2 || finalB.peers.length < 2 || finalC.peers.length < 2) {
      throw new Error(
        `Expected each context to see ≥2 peers; A=${finalA.peers.length} B=${finalB.peers.length} C=${finalC.peers.length}`
      );
    }

    // Raumcode form → Zurück zur Lobby must work (native click; button must be enabled).
    await pageA.evaluate(() => {
      document.getElementById('lobbyRoomDetails').open = true;
    });
    await pageA.locator('#openRoomFromLobbyBtn').click({ force: true });
    const roomForm = await pageA.evaluate(() => {
      const btn = document.getElementById('enterLobbyBtn');
      return {
        disabled: btn?.disabled === true,
        text: btn?.textContent || '',
        joinHidden: document.getElementById('lobbyJoinPanel')?.classList.contains('hidden'),
      };
    });
    if (roomForm.joinHidden) throw new Error('Expected join panel after Raumcode eingeben');
    if (roomForm.disabled) {
      throw new Error(`Zurück zur Lobby disabled (label=${roomForm.text}) — clicks do nothing`);
    }
    await pageA.click('#enterLobbyBtn');
    await pageA.waitForFunction(
      () => !document.getElementById('lobbyPanel')?.classList.contains('hidden'),
      null,
      { timeout: 5000 }
    );
    const backPeers = await pageA.evaluate(() => window.__speek.lobby.getPeers());
    if (!backPeers.some((p) => p.name === 'Bob') || !backPeers.some((p) => p.name === 'Carol')) {
      throw new Error('Expected Bob+Carol still online after Zurück zur Lobby');
    }

    console.log('PASS: shared lobby multi-join mesh (3 contexts)', {
      A_peers: finalA.peers,
      B_peers: finalB.peers,
      C_peers: finalC.peers,
      lobbyId: finalA.lobbyId,
      actionsSlots,
      roles,
      uniqueIds: [...uniqueIds],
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
