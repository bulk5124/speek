/**
 * Speek hosted — shared global lobby + room-code PTT over PeerJS + WebRTC media (DTLS-SRTP).
 * Lobby: multi-slot PeerJS mesh (`speeklb0`…`speeklbN`) — no exclusive hub id.
 *   Each phone claims a free slot (own PeerJS id), then DataConnects to other slots.
 *   Logical lobby id `speeklobbydefault` is API/UI only (not a claimed PeerJS id).
 * Voice: PeerJS DataConnections for presence; MediaConnections for P2P audio.
 * PeerJS room host-ID prefix `scv1` is protocol-stable — keep for room compatibility.
 * Signaling host: public PeerJS cloud by default; LAN PeerServer via query/localStorage (peer-config.js).
 *
 * Safe-code pairing (`pairing.js`):
 * - Injects „Code anfragen“ via `speek:lobby-peer-actions`
 * - PeerJS DataConnection protocol: pair-request / pair-approve / pair-deny
 * - 6-char room codes, ~10 min TTL, auto-join 1:1
 */

import { createPairingController, PAIR_TTL_MS } from './pairing.js';
import { generateRoomCode } from './room-code.js';
import {
  PEER_STORAGE_KEY,
  peerConfigLabel,
  resolvePeerConfig,
  toPeerJsOptions,
} from './peer-config.js';

const $ = (id) => document.getElementById(id);

const els = {
  lobbyJoinPanel: $('lobbyJoinPanel'),
  lobbyPanel: $('lobbyPanel'),
  joinPanel: $('joinPanel'),
  sessionPanel: $('sessionPanel'),
  nameInput: $('nameInput'),
  enterLobbyBtn: $('enterLobbyBtn'),
  lobbyJoinHint: $('lobbyJoinHint'),
  lobbyYouName: $('lobbyYouName'),
  lobbyStatus: $('lobbyStatus'),
  lobbyHeading: $('lobbyHeading'),
  lobbyPeerCount: $('lobbyPeerCount'),
  lobbyPeerList: $('lobbyPeerList'),
  emptyLobby: $('emptyLobby'),
  leaveLobbyBtn: $('leaveLobbyBtn'),
  roomJoinDetails: $('roomJoinDetails'),
  lobbyRoomDetails: $('lobbyRoomDetails'),
  openRoomFromLobbyBtn: $('openRoomFromLobbyBtn'),
  roomInput: $('roomInput'),
  genRoomBtn: $('genRoomBtn'),
  joinBtn: $('joinBtn'),
  joinHint: $('joinHint'),
  youName: $('youName'),
  roomLabel: $('roomLabel'),
  modeChip: $('modeChip'),
  connStatus: $('connStatus'),
  peerList: $('peerList'),
  peerCount: $('peerCount'),
  emptyPeers: $('emptyPeers'),
  peersHeading: $('peersHeading'),
  talkDock: $('talkDock'),
  talkTarget: $('talkTarget'),
  pttBtn: $('pttBtn'),
  leaveTalkBtn: $('leaveTalkBtn'),
  leaveRoomBtn: $('leaveRoomBtn'),
  talkHint: $('talkHint'),
  sessionGuide: $('sessionGuide'),
  audioUnlock: $('audioUnlock'),
  audioUnlockBtn: $('audioUnlockBtn'),
  pairHint: $('pairHint'),
  pairModal: $('pairModal'),
  pairModalBackdrop: $('pairModalBackdrop'),
  pairModalTitle: $('pairModalTitle'),
  pairModalBody: $('pairModalBody'),
  pairApproveBtn: $('pairApproveBtn'),
  pairDenyBtn: $('pairDenyBtn'),
};

const peerResolved = resolvePeerConfig({
  persist: (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* ignore quota / private mode */
    }
  },
  clearPersisted: (key) => {
    try {
      localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  },
});

/** PeerJS options — cloud default, or LAN PeerServer from query / localStorage / SPEEK_PEER_CONFIG. */
const PEER_OPTS = toPeerJsOptions(peerResolved.config);
const PEER_SOURCE = peerResolved.source;

const AVATAR_COLORS = ['#0b6e6e', '#2a5f8f', '#8a4b2a', '#5a4a8f', '#2f6b6b', '#6b3a4a'];
/**
 * Logical shared lobby id (API / UI). Not used as an exclusive PeerJS peer id —
 * phones claim mesh slots instead (avoids zombie-hub lockout on mobile).
 */
const SHARED_LOBBY_ID = 'speeklobbydefault';
/** Legacy exclusive hub — still probed for discovery so older tabs remain visible. */
const LEGACY_LOBBY_HUB_ID = 'speeklobbydefault';
const LOBBY_SLOT_PREFIX = 'speeklb';
const LOBBY_SLOT_COUNT = 8;
const LOBBY_HEARTBEAT_MS = 12000;

const state = {
  mode: 'one', // 'one' | 'group'
  roomCode: '',
  /** Optional expiry for paired safe-codes (ms epoch); null = no limit */
  roomExpiresAt: null,
  displayName: '',
  peer: null,
  selfId: null,
  isHost: false,
  hostId: '',
  /** @type {Map<string, {id:string,name:string,device:string,_remoteTalking?:boolean}>} */
  peers: new Map(),
  /** @type {Map<string, import('peerjs').DataConnection>} */
  dataCons: new Map(),
  /** @type {Map<string, import('peerjs').MediaConnection>} */
  mediaCalls: new Map(),
  /** @type {Map<string, HTMLAudioElement>} */
  audios: new Map(),
  localStream: null,
  localTrack: null,
  activePeerId: null,
  pttDown: false,
  destroyed: false,
  /** Mic/getUserMedia deferred until a user gesture (iOS Safari). */
  micPending: false,
};

/** @type {ReturnType<typeof createPairingController>|null} */
let pairing = null;

/** Shared global lobby presence (separate PeerJS session from voice rooms). */
const lobby = {
  spaceId: '',
  displayName: '',
  peer: null,
  selfId: null,
  isHost: false,
  hostId: '',
  /** @type {Map<string, {id:string,name:string,device:string,status:string,updatedAt:number}>} */
  peers: new Map(),
  /** @type {Map<string, import('peerjs').DataConnection>} */
  dataCons: new Map(),
  heartbeatTimer: null,
  destroyed: false,
  /** True while enterLobby is in flight (blocks re-entry / stuck Verbinde). */
  joining: false,
  /** @type {'online'|'busy'} */
  status: 'online',
};

/** Peer instance that already has lobby PeerJS listeners (avoid duplicates). */
let lobbyEventsPeer = null;

/** Bumps on each enterLobby / abort so late PeerJS callbacks cannot win the UI. */
let lobbyJoinEpoch = 0;

/** @type {Map<string, Set<Function>>} */
const lobbyListeners = new Map();

function normalizeRoom(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
}

function hostPeerId(roomCode) {
  // PeerJS IDs: keep alphanumeric; prefix avoids collisions with other apps.
  return `scv1${roomCode.toLowerCase()}`;
}

/** Logical lobby id (not an exclusive PeerJS hub). */
function lobbyPeerId() {
  return SHARED_LOBBY_ID;
}

/** Well-known PeerJS slot ids for mesh discovery (alphanumeric-safe). */
function lobbySlotIds() {
  return Array.from({ length: LOBBY_SLOT_COUNT }, (_, i) => `${LOBBY_SLOT_PREFIX}${i}`);
}

function isLobbySlotId(id) {
  if (typeof id !== 'string' || !id) return false;
  if (id === LEGACY_LOBBY_HUB_ID) return true;
  return new RegExp(`^${LOBBY_SLOT_PREFIX}\\d+$`).test(id);
}

/** Slot ids + legacy hub — everyone dials these to find the mesh. */
function lobbyDiscoveryTargets(exceptId = null) {
  const ids = [...lobbySlotIds()];
  if (!ids.includes(LEGACY_LOBBY_HUB_ID)) ids.push(LEGACY_LOBBY_HUB_ID);
  return exceptId ? ids.filter((id) => id !== exceptId) : ids;
}

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function deviceLabel() {
  const ua = navigator.userAgent;
  if (/iPhone|iPad/i.test(ua)) return 'iOS';
  if (/Android/i.test(ua)) return 'Android';
  if (/Mac/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Browser';
}

function initials(name) {
  return (name || '?')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0] || '')
    .join('')
    .toUpperCase();
}

function colorFor(id) {
  let n = 0;
  for (let i = 0; i < id.length; i++) n = (n + id.charCodeAt(i)) % AVATAR_COLORS.length;
  return AVATAR_COLORS[n];
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function setStatus(text, bad = false) {
  els.connStatus.textContent = text;
  els.connStatus.classList.toggle('bad', bad);
}

function setLobbyStatus(text, bad = false) {
  els.lobbyStatus.textContent = text;
  els.lobbyStatus.classList.toggle('bad', bad);
}

function savedName() {
  try {
    return localStorage.getItem('speek-name') || localStorage.getItem('speedchat-name') || '';
  } catch {
    return '';
  }
}

function saveName(name) {
  try {
    localStorage.setItem('speek-name', name);
  } catch {
    /* ignore */
  }
}

function savedRoom() {
  try {
    return localStorage.getItem('speek-room') || localStorage.getItem('speedchat-room') || '';
  } catch {
    return '';
  }
}

function saveRoom(code) {
  try {
    localStorage.setItem('speek-room', code);
  } catch {
    /* ignore */
  }
}

function saveRoomExpiry(code, expiresAt) {
  try {
    if (!expiresAt) {
      localStorage.removeItem('speek-room-expires');
      return;
    }
    localStorage.setItem(
      'speek-room-expires',
      JSON.stringify({ code: normalizeRoom(code), expiresAt: Number(expiresAt) })
    );
  } catch {
    /* ignore */
  }
}

function loadRoomExpiry(code) {
  try {
    const raw = localStorage.getItem('speek-room-expires');
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || normalizeRoom(data.code) !== normalizeRoom(code)) return null;
    return Number(data.expiresAt) || null;
  } catch {
    return null;
  }
}

function clearRoomExpiry() {
  state.roomExpiresAt = null;
  saveRoomExpiry('', null);
}

function selectedMode() {
  const el = document.querySelector('input[name="mode"]:checked');
  return el && el.value === 'group' ? 'group' : 'one';
}

function isSecureEnough() {
  return window.isSecureContext;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** @type {AudioContext|null} */
let audioCtx = null;
let audioUnlocked = false;
let visibilityBound = false;

function showAudioUnlock(reason = '') {
  if (!els.audioUnlock) return;
  els.audioUnlock.classList.remove('hidden');
  const label = els.audioUnlock.querySelector('.audio-unlock-copy');
  if (label) {
    label.textContent =
      reason ||
      'Einmal tippen, um Mikrofon und Lautsprecher freizugeben (nötig auf iPhone/iPad).';
  }
}

function hideAudioUnlock() {
  els.audioUnlock?.classList.add('hidden');
}

/**
 * Unlock autoplay + AudioContext on a user gesture (iOS/Safari).
 * Safe to call repeatedly.
 */
async function unlockAudioPlayback() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) {
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') await audioCtx.resume();
    }
  } catch {
    /* ignore */
  }
  for (const audio of state.audios.values()) {
    try {
      audio.muted = false;
      // eslint-disable-next-line no-await-in-loop
      await audio.play();
    } catch {
      /* still blocked — banner stays */
    }
  }
  audioUnlocked = true;
}

async function ensureMic() {
  if (state.localStream) {
    state.micPending = false;
    hideAudioUnlock();
    return state.localStream;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('getUserMedia nicht verfügbar');
  }
  await unlockAudioPlayback();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    video: false,
  });
  const track = stream.getAudioTracks()[0];
  track.enabled = false;
  state.localStream = stream;
  state.localTrack = track;
  state.micPending = false;
  hideAudioUnlock();
  if (!visibilityBound) {
    visibilityBound = true;
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  return stream;
}

/** Try mic; on failure mark pending and show unlock UI (do not fail room join). */
async function ensureMicOptional() {
  if (state.localStream) {
    state.micPending = false;
    return state.localStream;
  }
  // Mark pending before the async permission call so UI/tests don't race.
  state.micPending = true;
  try {
    return await ensureMic();
  } catch (err) {
    console.warn('Mic deferred until gesture', err);
    state.micPending = true;
    showAudioUnlock(
      'Raum verbunden — tippe hier (oder Partner/PTT), um Mikrofon und Audio freizugeben.'
    );
    return null;
  }
}

async function unlockMediaFromGesture() {
  await unlockAudioPlayback();
  try {
    await ensureMic();
  } catch (err) {
    showAudioUnlock(`Mikrofon: ${err.message || err}`);
    throw err;
  }
  // Rebuild media after late mic unlock (answered earlier with empty stream).
  const reopenIds =
    state.mode === 'one' && state.activePeerId
      ? [state.activePeerId]
      : state.mode === 'group'
        ? [...state.peers.keys()]
        : [...state.mediaCalls.keys()];
  for (const id of reopenIds) {
    teardownMedia(id);
  }
  if (state.mode === 'group') {
    for (const id of state.peers.keys()) {
      void maybeCall(id);
    }
  } else if (state.activePeerId && state.peer && state.localStream) {
    const call = state.peer.call(state.activePeerId, state.localStream, {
      metadata: { from: state.selfId, name: state.displayName },
    });
    wireCall(call, state.activePeerId);
  }
}

function onVisibilityChange() {
  if (document.hidden) {
    setPtt(false);
    return;
  }
  // Mobile: resume PeerJS + audio after app switch (do not destroy on background).
  void unlockAudioPlayback();
  try {
    if (lobby.peer?.disconnected) lobby.peer.reconnect();
  } catch {
    /* ignore */
  }
  try {
    if (state.peer?.disconnected) state.peer.reconnect();
  } catch {
    /* ignore */
  }
}

function selfMeta() {
  return {
    id: state.selfId,
    name: state.displayName,
    device: deviceLabel(),
  };
}

function lobbySelfMeta() {
  return {
    id: lobby.selfId,
    name: lobby.displayName,
    device: deviceLabel(),
    status: lobby.status,
  };
}

function statusLabel(status) {
  return status === 'busy' ? 'Im Gespräch' : 'Online';
}

function emitLobby(eventName, detail) {
  const handlers = lobbyListeners.get(eventName);
  if (handlers) {
    for (const fn of handlers) {
      try {
        fn(detail);
      } catch (err) {
        console.warn('lobby listener error', err);
      }
    }
  }
  document.dispatchEvent(new CustomEvent(`speek:${eventName}`, { detail }));
}

function onLobbyEvent(eventName, handler) {
  if (typeof handler !== 'function') return () => {};
  if (!lobbyListeners.has(eventName)) lobbyListeners.set(eventName, new Set());
  lobbyListeners.get(eventName).add(handler);
  return () => lobbyListeners.get(eventName)?.delete(handler);
}

function broadcast(msg, exceptId = null) {
  const raw = JSON.stringify(msg);
  for (const [id, conn] of state.dataCons) {
    if (exceptId && id === exceptId) continue;
    if (conn.open) conn.send(raw);
  }
}

function sendTo(peerId, msg) {
  const conn = state.dataCons.get(peerId);
  if (conn && conn.open) conn.send(JSON.stringify(msg));
}

function lobbyBroadcast(msg, exceptId = null) {
  const raw = JSON.stringify(msg);
  for (const [id, conn] of lobby.dataCons) {
    if (exceptId && id === exceptId) continue;
    if (conn.open) conn.send(raw);
  }
}

function lobbySendTo(peerId, msg) {
  const conn = lobby.dataCons.get(peerId);
  if (conn && conn.open) conn.send(JSON.stringify(msg));
}

function attachDataConn(conn, remoteHintId) {
  const peerId = conn.peer || remoteHintId;
  state.dataCons.set(peerId, conn);

  conn.on('open', () => {
    conn.send(JSON.stringify({ type: 'hello', peer: selfMeta() }));
    if (state.isHost) {
      pushPeerList();
    }
  });

  conn.on('data', (data) => {
    let msg = data;
    if (typeof data === 'string') {
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
    }
    onPresence(msg, conn.peer);
  });

  conn.on('close', () => {
    onPeerGone(conn.peer);
  });

  conn.on('error', () => {
    /* closed elsewhere */
  });
}

function attachLobbyDataConn(conn, remoteHintId) {
  const peerId = conn.peer || remoteHintId;
  lobby.dataCons.set(peerId, conn);

  conn.on('open', () => {
    conn.send(JSON.stringify({ type: 'lobby-hello', peer: lobbySelfMeta() }));
    // Mesh: every member publishes the Online list (no exclusive hub).
    pushLobbyPeerList();
    // Pairing listens on the same DataConnection for pair-* messages.
    pairing?.wireConn(conn);
  });

  conn.on('data', (data) => {
    let msg = data;
    if (typeof data === 'string') {
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
    }
    onLobbyPresence(msg, conn.peer);
  });

  conn.on('close', () => {
    onLobbyPeerGone(conn.peer);
  });

  conn.on('error', () => {
    /* closed elsewhere */
  });
}

/** Open or reuse a lobby DataConnection to a peer (for pairing signaling). */
async function connectLobbyPeer(peerId) {
  if (!lobby.peer) throw new Error('Lobby nicht verbunden');
  if (!peerId || peerId === lobby.selfId) throw new Error('Ungültiger Peer');

  const existing = lobby.dataCons.get(peerId);
  if (existing?.open) {
    pairing?.wireConn(existing);
    return existing;
  }

  if (existing) {
    // Half-open / dead DataConnection (common after iOS background) — drop and reopen.
    const dead = existing.open === false;
    if (dead) {
      try {
        existing.close();
      } catch {
        /* ignore */
      }
      lobby.dataCons.delete(peerId);
    } else {
      try {
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('Peer-Verbindung Timeout')), 10000);
          existing.on('open', () => {
            clearTimeout(t);
            resolve();
          });
          existing.on('error', (e) => {
            clearTimeout(t);
            reject(e);
          });
        });
        pairing?.wireConn(existing);
        return existing;
      } catch (err) {
        try {
          existing.close();
        } catch {
          /* ignore */
        }
        lobby.dataCons.delete(peerId);
        console.warn('Lobby DataConnection reopen failed, retrying', err);
      }
    }
  }

  const conn = lobby.peer.connect(peerId, { reliable: true });
  attachLobbyDataConn(conn, peerId);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Peer nicht erreichbar')), 12000);
    conn.on('open', () => {
      clearTimeout(t);
      resolve();
    });
    conn.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
  pairing?.wireConn(conn);
  return conn;
}

function onPresence(msg, fromId) {
  if (!msg || !msg.type) return;

  switch (msg.type) {
    case 'hello': {
      if (msg.peer && msg.peer.id) {
        state.peers.set(msg.peer.id, { ...msg.peer, _remoteTalking: false });
        renderPeers();
        if (state.isHost) pushPeerList();
        if (state.mode === 'group') maybeCall(msg.peer.id);
      }
      break;
    }
    case 'peers': {
      if (!Array.isArray(msg.peers)) break;
      const next = new Map();
      for (const p of msg.peers) {
        if (!p || !p.id || p.id === state.selfId) continue;
        const prev = state.peers.get(p.id);
        next.set(p.id, { ...p, _remoteTalking: prev?._remoteTalking || false });
        ensureDataTo(p.id);
        if (state.mode === 'group') maybeCall(p.id);
      }
      for (const id of state.peers.keys()) {
        if (!next.has(id)) teardownMedia(id);
      }
      state.peers = next;
      renderPeers();
      break;
    }
    case 'peer-left': {
      if (msg.id) onPeerGone(msg.id);
      break;
    }
    case 'ptt-state': {
      const peer = state.peers.get(fromId);
      if (!peer) break;
      const towardMe = !msg.to || msg.to === state.selfId;
      peer._remoteTalking = !!(msg.active && towardMe);
      renderPeers();
      if (state.mode === 'one' && state.activePeerId === fromId) {
        els.talkHint.textContent = peer._remoteTalking ? `${peer.name} spricht…` : '';
      } else if (state.mode === 'group' && peer._remoteTalking) {
        els.talkHint.textContent = `${peer.name} spricht…`;
      } else if (state.mode === 'group' && !peer._remoteTalking) {
        const anyone = [...state.peers.values()].some((p) => p._remoteTalking);
        if (!anyone && !state.pttDown) els.talkHint.textContent = '';
      }
      break;
    }
    case 'relay': {
      // Host relays presence to others
      if (state.isHost && msg.payload) {
        broadcast({ ...msg.payload, _via: fromId }, fromId);
        if (msg.payload.type === 'ptt-state') {
          onPresence(msg.payload, fromId);
        }
      }
      break;
    }
    default:
      break;
  }
}

function onLobbyPresence(msg, fromId) {
  if (!msg || !msg.type) return;

  switch (msg.type) {
    case 'lobby-hello':
    case 'lobby-ping': {
      if (msg.peer && msg.peer.id && msg.peer.id !== lobby.selfId) {
        lobby.peers.set(msg.peer.id, {
          id: msg.peer.id,
          name: msg.peer.name || 'Gast',
          device: msg.peer.device || 'Browser',
          status: msg.peer.status === 'busy' ? 'busy' : 'online',
          updatedAt: Date.now(),
        });
        ensureLobbyDataTo(msg.peer.id);
        renderLobbyPeers();
        pushLobbyPeerList();
      }
      break;
    }
    case 'lobby-peers': {
      if (!Array.isArray(msg.peers)) break;
      // Merge (do not replace) so partial lists from other mesh members do not wipe peers.
      for (const p of msg.peers) {
        if (!p || !p.id || p.id === lobby.selfId) continue;
        lobby.peers.set(p.id, {
          id: p.id,
          name: p.name || 'Gast',
          device: p.device || 'Browser',
          status: p.status === 'busy' ? 'busy' : 'online',
          updatedAt: Date.now(),
        });
        ensureLobbyDataTo(p.id);
      }
      renderLobbyPeers();
      break;
    }
    case 'lobby-peer-left': {
      if (msg.id) onLobbyPeerGone(msg.id);
      break;
    }
    case 'lobby-relay': {
      // Mesh flood with single hop (_fwd) — keeps older clients working without a hub.
      if (msg.payload && !msg._fwd) {
        lobbyBroadcast({ ...msg.payload, _via: fromId, _fwd: true }, fromId);
        if (msg.payload.type === 'lobby-hello' || msg.payload.type === 'lobby-ping') {
          onLobbyPresence(msg.payload, fromId);
        }
      }
      break;
    }
    default:
      break;
  }
}

function pushPeerList() {
  if (!state.isHost) return;
  const peers = [selfMeta(), ...state.peers.values()].map(({ id, name, device }) => ({
    id,
    name,
    device,
  }));
  broadcast({ type: 'peers', peers });
}

function pushLobbyPeerList() {
  if (!lobby.peer || !lobby.selfId) return;
  const peers = [lobbySelfMeta(), ...lobby.peers.values()].map(({ id, name, device, status }) => ({
    id,
    name,
    device,
    status: status === 'busy' ? 'busy' : 'online',
  }));
  lobbyBroadcast({ type: 'lobby-peers', peers });
}

function ensureDataTo(peerId) {
  if (!state.peer || peerId === state.selfId) return;
  if (state.dataCons.has(peerId)) return;
  // Guests connect to host only for presence; mesh data optional for ptt to host.
  // Host already has incoming connections. Guest↔guest: open data if we are lexicographically lower.
  if (!state.isHost && peerId !== state.hostId) {
    if (state.selfId < peerId) {
      const conn = state.peer.connect(peerId, { reliable: true });
      attachDataConn(conn, peerId);
    }
    return;
  }
  if (!state.isHost && peerId === state.hostId) {
    // already connected on join
    return;
  }
}

function ensureLobbyDataTo(peerId) {
  if (!lobby.peer || peerId === lobby.selfId) return;
  if (lobby.dataCons.has(peerId)) return;
  // Mesh: lex-lower dials first to cut glare; either side may already be connected via slot dial.
  if (lobby.selfId < peerId) {
    const conn = lobby.peer.connect(peerId, { reliable: true });
    attachLobbyDataConn(conn, peerId);
  }
}

function onPeerGone(peerId) {
  if (!peerId) return;
  state.peers.delete(peerId);
  const conn = state.dataCons.get(peerId);
  if (conn) {
    try {
      conn.close();
    } catch {
      /* ignore */
    }
    state.dataCons.delete(peerId);
  }
  teardownMedia(peerId);
  if (state.activePeerId === peerId) leaveTalk();
  renderPeers();
  if (state.isHost) {
    broadcast({ type: 'peer-left', id: peerId });
    pushPeerList();
  }
}

function onLobbyPeerGone(peerId) {
  if (!peerId) return;
  lobby.peers.delete(peerId);
  const conn = lobby.dataCons.get(peerId);
  if (conn) {
    try {
      conn.close();
    } catch {
      /* ignore */
    }
    lobby.dataCons.delete(peerId);
  }
  renderLobbyPeers();
  lobbyBroadcast({ type: 'lobby-peer-left', id: peerId });
  pushLobbyPeerList();
}

function teardownMedia(peerId) {
  const call = state.mediaCalls.get(peerId);
  if (call) {
    try {
      call.close();
    } catch {
      /* ignore */
    }
    state.mediaCalls.delete(peerId);
  }
  const audio = state.audios.get(peerId);
  if (audio) {
    audio.srcObject = null;
    audio.remove();
    state.audios.delete(peerId);
  }
}

async function maybeCall(peerId) {
  if (!state.peer || !peerId || peerId === state.selfId) return;
  if (state.mediaCalls.has(peerId)) return;
  // Only initiator with lower id places the call (glare avoidance).
  if (state.selfId > peerId) return;
  if (!state.localStream) {
    // Wait for mic unlock gesture — do not call getUserMedia from signaling path (iOS).
    state.micPending = true;
    showAudioUnlock();
    return;
  }
  const call = state.peer.call(peerId, state.localStream, {
    metadata: { from: state.selfId, name: state.displayName },
  });
  wireCall(call, peerId);
}

function wireCall(call, peerId) {
  if (!call) return;
  state.mediaCalls.set(peerId, call);

  call.on('stream', (remoteStream) => {
    let audio = state.audios.get(peerId);
    if (!audio) {
      audio = new Audio();
      audio.autoplay = true;
      audio.playsInline = true;
      audio.setAttribute('playsinline', '');
      audio.setAttribute('webkit-playsinline', '');
      // Keep in DOM for iOS; muted until unlock then unmute.
      audio.muted = !audioUnlocked;
      document.body.appendChild(audio);
      state.audios.set(peerId, audio);
    }
    audio.srcObject = remoteStream;
    const play = () =>
      audio.play().catch(() => {
        showAudioUnlock('Einmal tippen für Audio (Browser-Autoplay).');
        if (els.talkHint) els.talkHint.textContent = 'Einmal tippen für Audio.';
      });
    play();
    void unlockAudioPlayback().then(play);
  });

  call.on('close', () => {
    state.mediaCalls.delete(peerId);
    const audio = state.audios.get(peerId);
    if (audio) {
      audio.srcObject = null;
      audio.remove();
      state.audios.delete(peerId);
    }
  });

  call.on('error', () => {
    state.mediaCalls.delete(peerId);
  });
}

function answerIncoming(call) {
  const peerId = call.peer;
  // Answer immediately so the call is not dropped while waiting for iOS mic gesture.
  const outbound = state.localStream || new MediaStream();
  try {
    call.answer(outbound);
    wireCall(call, peerId);
  } catch (err) {
    console.error(err);
    try {
      call.close();
    } catch {
      /* ignore */
    }
    return;
  }
  if (!state.localStream) {
    state.micPending = true;
    showAudioUnlock();
  }
}

function renderPeers() {
  const peers = [...state.peers.values()].sort((a, b) => a.name.localeCompare(b.name, 'de'));
  els.peerCount.textContent = String(peers.length);
  els.emptyPeers.classList.toggle('hidden', peers.length > 0);
  els.peerList.innerHTML = '';

  const clickable = state.mode === 'one';
  els.peersHeading.textContent = clickable ? 'Partner wählen' : 'Im Raum';

  for (const peer of peers) {
    const li = document.createElement('li');
    li.dataset.id = peer.id;
    if (!clickable) li.classList.add('readonly');
    if (peer.id === state.activePeerId) li.classList.add('active');
    if (peer._remoteTalking) li.classList.add('remote-talking');
    if (clickable) li.tabIndex = 0;

    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.style.background = colorFor(peer.id);
    avatar.textContent = initials(peer.name);

    const meta = document.createElement('div');
    meta.className = 'peer-meta';
    meta.innerHTML = `<strong>${escapeHtml(peer.name)}</strong><span>${escapeHtml(peer.device || 'Browser')}</span>`;

    li.append(avatar, meta);
    if (peer._remoteTalking) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = 'Spricht';
      li.append(badge);
    }

    if (clickable) {
      li.addEventListener('click', () => selectPeer(peer.id));
      li.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectPeer(peer.id);
        }
      });
    }

    els.peerList.append(li);
  }

  if (state.mode === 'group' && peers.length > 0) {
    els.talkDock.classList.remove('hidden');
    els.talkTarget.innerHTML = `Gruppe · <strong>${peers.length}</strong>`;
    els.leaveTalkBtn.classList.add('hidden');
  }
}

function renderLobbyPeers() {
  const peers = [...lobby.peers.values()].sort((a, b) => a.name.localeCompare(b.name, 'de'));
  els.lobbyPeerCount.textContent = String(peers.length);
  els.emptyLobby.classList.toggle('hidden', peers.length > 0);
  els.lobbyPeerList.innerHTML = '';

  for (const peer of peers) {
    const li = document.createElement('li');
    li.classList.add('readonly');
    li.dataset.peerId = peer.id;
    li.dataset.status = peer.status || 'online';

    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.style.background = colorFor(peer.id);
    avatar.textContent = initials(peer.name);

    const meta = document.createElement('div');
    meta.className = 'peer-meta';
    meta.innerHTML = `<strong>${escapeHtml(peer.name)}</strong><span>${escapeHtml(peer.device || 'Browser')}</span>`;

    const statusEl = document.createElement('span');
    statusEl.className = `peer-status${peer.status === 'busy' ? ' busy' : ''}`;
    statusEl.textContent = statusLabel(peer.status);

    // Slot for pairing: inject "Code anfragen" into .peer-actions (full-width row on mobile)
    const actions = document.createElement('div');
    actions.className = 'peer-actions';
    actions.dataset.peerId = peer.id;

    li.append(avatar, meta, statusEl, actions);
    els.lobbyPeerList.append(li);

    const peerPayload = {
      id: peer.id,
      name: peer.name,
      device: peer.device,
      status: peer.status || 'online',
    };
    const actionDetail = {
      peer: peerPayload,
      actionsEl: actions,
      spaceId: lobby.spaceId,
    };
    // Direct inject (reliable) + event for any extra lobby action plugins.
    pairing?.injectAskButton(actionDetail);
    emitLobby('lobby-peer-actions', actionDetail);
  }

  emitLobby('lobby-peers-changed', {
    peers: peers.map(({ id, name, device, status }) => ({
      id,
      name,
      device,
      status: status || 'online',
    })),
    spaceId: lobby.spaceId,
    self: lobby.selfId ? lobbySelfMeta() : null,
  });
}

async function selectPeer(peerId) {
  if (state.mode !== 'one') return;
  if (!state.peers.has(peerId)) return;

  // Tear down other 1:1 media so only the selected peer gets TX when unmuted.
  for (const id of [...state.mediaCalls.keys()]) {
    if (id !== peerId) teardownMedia(id);
  }

  state.activePeerId = peerId;
  const peer = state.peers.get(peerId);
  els.talkTarget.innerHTML = `<strong>${escapeHtml(peer.name)}</strong>`;
  els.talkDock.classList.remove('hidden');
  els.leaveTalkBtn.classList.remove('hidden');
  els.talkHint.textContent = 'Verbinde…';
  renderPeers();

  try {
    await unlockMediaFromGesture();
    if (!state.mediaCalls.has(peerId)) {
      // Force call regardless of id order for intentional 1:1 pick.
      if (state.selfId < peerId || !state.mediaCalls.has(peerId)) {
        const existing = state.mediaCalls.get(peerId);
        if (!existing) {
          const call = state.peer.call(peerId, state.localStream, {
            metadata: { from: state.selfId, name: state.displayName },
          });
          wireCall(call, peerId);
        }
      }
    }
    els.talkHint.textContent = '';
  } catch (err) {
    console.error(err);
    els.talkHint.textContent = `Fehler: ${err.message || err}`;
  }
}

function leaveTalk() {
  setPtt(false);
  state.activePeerId = null;
  if (state.mode === 'one') {
    els.talkDock.classList.add('hidden');
    // Keep media optional; close active ones to free mic paths
    for (const id of [...state.mediaCalls.keys()]) teardownMedia(id);
  }
  els.talkHint.textContent = '';
  renderPeers();
}

function emitPttState(active) {
  const payload = {
    type: 'ptt-state',
    active,
    to: state.mode === 'one' ? state.activePeerId : null,
  };
  if (state.isHost) {
    broadcast(payload);
  } else {
    // Send to host for relay + direct to mesh peers
    sendTo(state.hostId, { type: 'relay', payload });
    broadcast(payload);
  }
}

function setPtt(down) {
  if (down && !state.localTrack) {
    void unlockMediaFromGesture()
      .then(() => setPtt(true))
      .catch(() => {});
    return;
  }
  if (!state.localTrack) return;
  if (state.mode === 'one' && !state.activePeerId && down) return;
  if (state.mode === 'group' && state.peers.size === 0 && down) return;
  if (state.pttDown === down) return;

  state.pttDown = down;
  state.localTrack.enabled = down;
  els.pttBtn.setAttribute('aria-pressed', down ? 'true' : 'false');
  els.pttBtn.querySelector('.ptt-label').textContent = down ? 'Du speekst…' : 'Halten & speeken';
  emitPttState(down);

  if (down) {
    void unlockAudioPlayback();
    const targets =
      state.mode === 'one' && state.activePeerId
        ? [state.activePeerId]
        : [...state.mediaCalls.keys()];
    for (const id of targets) {
      const audio = state.audios.get(id);
      if (audio) {
        audio.muted = false;
        audio.play().catch(() => {});
      }
    }
  }
}

function bindPtt() {
  const btn = els.pttBtn;
  let activePointer = null;
  const onDown = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    activePointer = e.pointerId;
    try {
      btn.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    setPtt(true);
  };
  const onUp = (e) => {
    if (activePointer != null && e.pointerId !== activePointer) return;
    e.preventDefault();
    activePointer = null;
    setPtt(false);
  };
  btn.addEventListener('pointerdown', onDown);
  btn.addEventListener('pointerup', onUp);
  btn.addEventListener('pointercancel', onUp);
  btn.addEventListener('lostpointercapture', () => {
    activePointer = null;
    setPtt(false);
  });
  // Extra touch safety for older WebKit that drops pointerup outside the button.
  btn.addEventListener(
    'touchend',
    (e) => {
      e.preventDefault();
      activePointer = null;
      setPtt(false);
    },
    { passive: false }
  );

  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || e.repeat) return;
    if (e.target && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
    if (state.mode === 'one' && !state.activePeerId) return;
    if (els.sessionPanel.classList.contains('hidden')) return;
    e.preventDefault();
    setPtt(true);
  });
  window.addEventListener('keyup', (e) => {
    if (e.code !== 'Space') return;
    setPtt(false);
  });
  window.addEventListener('blur', () => setPtt(false));
}

function destroyPeerQuiet(peer) {
  if (!peer) return;
  try {
    peer.destroy();
  } catch {
    /* ignore */
  }
}

/**
 * Peer open / connect budgets.
 * Hard ENTER_LOBBY_BUDGET_MS caps the whole join so mobile never sits forever on „Verbinde…“.
 * Slot claim is short (unavailable-id is fast); mesh dials run in parallel across slots.
 */
const PEER_OPEN_MS = 10000;
const LOBBY_SLOT_CLAIM_MS = 2200;
const LOBBY_SLOT_CONNECT_MS = 4500;
/** Wall-clock cap for enterLobby — always Online or fail with retry (never infinite Verbinde). */
const ENTER_LOBBY_BUDGET_MS = 28000;

function isIdUnavailableError(err) {
  const t = err?.type || '';
  return t === 'unavailable-id' || t === 'peer-unavailable';
}

function lobbyJoinError(err) {
  const t = err?.type || '';
  const msg = String(err?.message || err || '');
  if (t === 'aborted') {
    return new Error('Lobby verbinden abgebrochen. Bitte erneut tippen.');
  }
  if (t === 'timeout' || /timeout/i.test(msg) || /budget/i.test(msg)) {
    return new Error(
      'Lobby verbinden fehlgeschlagen (PeerJS Timeout). Bitte erneut tippen — auf dem Handy oft beim 2. Versuch.'
    );
  }
  if (isIdUnavailableError(err) || /nicht erreichbar/i.test(msg) || /mesh/i.test(msg)) {
    return new Error(
      'Lobby verbinden fehlgeschlagen — andere Geräte nicht erreichbar. Bitte erneut tippen.'
    );
  }
  if (msg && !/^Lobby verbinden fehlgeschlagen/i.test(msg)) {
    return new Error(`Lobby verbinden fehlgeschlagen: ${msg}`);
  }
  return err instanceof Error
    ? err
    : new Error('Lobby verbinden fehlgeschlagen. Bitte erneut tippen.');
}

function lobbyBudgetError() {
  const err = new Error('PeerJS Timeout — erneut versuchen.');
  err.type = 'timeout';
  return err;
}

function lobbyAbortError() {
  const err = new Error('Lobby-Beitritt abgebrochen.');
  err.type = 'aborted';
  return err;
}

/** Clamp a step timeout to the remaining enterLobby wall-clock budget (never past deadline). */
function msUntilDeadline(deadline, fallbackMs) {
  if (deadline == null) return fallbackMs;
  const left = deadline - Date.now();
  if (left <= 0) return 0;
  return Math.min(fallbackMs, left);
}

function assertLobbyJoinFresh(epoch, deadline) {
  if (epoch != null && epoch !== lobbyJoinEpoch) throw lobbyAbortError();
  if (deadline != null && Date.now() >= deadline) throw lobbyBudgetError();
}

/** Wait until PeerJS `open`, or reject on error / timeout (avoids stuck „Verbinde…“). */
function waitPeerOpen(peer, timeoutMs = PEER_OPEN_MS) {
  return new Promise((resolve, reject) => {
    if (!peer) {
      reject(new Error('Peer fehlt.'));
      return;
    }
    // PeerJS may have opened before the listener attaches (fast cloud / cached id).
    if (peer.id && peer.open === true) {
      resolve(peer.id);
      return;
    }
    let settled = false;
    let timer = null;
    const onOpen = (id) => {
      finish(() => resolve(id || peer.id));
    };
    const onError = (err) => {
      finish(() => reject(err));
    };
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      if (timer != null) clearTimeout(timer);
      try {
        peer.off?.('open', onOpen);
        peer.off?.('error', onError);
      } catch {
        /* ignore */
      }
      fn();
    };
    const ms = Math.max(1, timeoutMs | 0);
    timer = setTimeout(() => {
      finish(() => reject(lobbyBudgetError()));
    }, ms);
    peer.on('open', onOpen);
    peer.on('error', onError);
  });
}

function setEnterLobbyBtn(label, disabled = false) {
  els.enterLobbyBtn.disabled = disabled;
  els.enterLobbyBtn.textContent = label;
}

async function claimRoomHost(hostId) {
  const hostTry = new Peer(hostId, PEER_OPTS);
  try {
    const id = await waitPeerOpen(hostTry, 10000);
    state.peer = hostTry;
    state.selfId = id;
    state.isHost = true;
    return true;
  } catch (err) {
    destroyPeerQuiet(hostTry);
    if (
      err &&
      err.type &&
      err.type !== 'unavailable-id' &&
      err.type !== 'peer-unavailable' &&
      err.type !== 'timeout'
    ) {
      console.warn('Room host claim failed, joining as guest', err.type || err);
    }
    return false;
  }
}

function connectDataToHost(guest, hostId) {
  const conn = guest.connect(hostId, { reliable: true });
  attachDataConn(conn, hostId);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Host nicht erreichbar.')), 12000);
    conn.on('open', () => {
      clearTimeout(t);
      resolve(conn);
    });
    conn.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

/**
 * @param {string} roomCode
 * @param {{ forceGuest?: boolean, preferHost?: boolean, guestRetries?: number }} [opts]
 */
async function createAsHostOrGuest(roomCode, opts = {}) {
  const hostId = hostPeerId(roomCode);
  state.hostId = hostId;
  const guestRetries = opts.guestRetries ?? 6;

  if (!opts.forceGuest) {
    if (await claimRoomHost(hostId)) return;
    // Pairing approver: brief retry so we win the host id before requester joins.
    if (opts.preferHost) {
      await sleep(350);
      if (await claimRoomHost(hostId)) return;
    }
  } else {
    // Requester: give approver time to claim host (avoids dual-host race on iOS).
    await sleep(700);
  }

  const guest = new Peer(PEER_OPTS);
  try {
    const id = await waitPeerOpen(guest, 10000);
    state.peer = guest;
    state.selfId = id;
    state.isHost = false;

    let lastErr = null;
    for (let i = 0; i < guestRetries; i++) {
      try {
        await connectDataToHost(guest, hostId);
        return;
      } catch (err) {
        lastErr = err;
        // Drop half-open map entry before retry.
        const stale = state.dataCons.get(hostId);
        if (stale) {
          try {
            stale.close();
          } catch {
            /* ignore */
          }
          state.dataCons.delete(hostId);
        }
        await sleep(500 + i * 250);
      }
    }
    throw lastErr || new Error('Host nicht erreichbar.');
  } catch (err) {
    destroyPeerQuiet(guest);
    state.peer = null;
    state.selfId = null;
    state.isHost = false;
    state.dataCons.clear();
    // Manual join: reclaim empty/zombie room. Paired requester must not steal host.
    if (!opts.forceGuest && (await claimRoomHost(hostId))) return;
    throw err;
  }
}

/**
 * Claim one mesh slot PeerJS id. Returns true on open; false if taken / timed out.
 * @param {string} slotId
 * @param {number} [timeoutMs]
 * @param {{ deadline?: number, epoch?: number }} [opts]
 */
async function claimLobbySlot(slotId, timeoutMs = LOBBY_SLOT_CLAIM_MS, opts = {}) {
  assertLobbyJoinFresh(opts.epoch, opts.deadline);
  const openMs = msUntilDeadline(opts.deadline, timeoutMs);
  if (openMs <= 0) throw lobbyBudgetError();

  const hostTry = new Peer(slotId, PEER_OPTS);
  try {
    const id = await waitPeerOpen(hostTry, openMs);
    assertLobbyJoinFresh(opts.epoch, opts.deadline);
    lobby.peer = hostTry;
    lobby.selfId = id;
    lobby.isHost = true; // slot holder publishes presence (mesh — not exclusive hub)
    lobby.hostId = id;
    // Accept mesh peers immediately — do not wait for enterLobby UI setup.
    wireLobbyPeerEvents();
    return true;
  } catch (err) {
    destroyPeerQuiet(hostTry);
    if (err?.type === 'aborted') throw err;
    if (err?.type === 'timeout') {
      if (opts.deadline != null && Date.now() >= opts.deadline) throw err;
      return false;
    }
    if (err && !isIdUnavailableError(err)) {
      console.warn('Lobby slot claim failed', slotId, err.type || err);
    }
    return false;
  }
}

function clearLobbyPeerSession() {
  lobby.peer = null;
  lobbyEventsPeer = null;
  lobby.selfId = null;
  lobby.isHost = false;
  lobby.hostId = '';
  for (const [, conn] of lobby.dataCons) {
    try {
      conn.close();
    } catch {
      /* ignore */
    }
  }
  lobby.dataCons.clear();
}

/** Dial one discovery target with timeout (slot or legacy hub). */
function connectLobbyDataToPeer(peer, peerId, timeoutMs = LOBBY_SLOT_CONNECT_MS) {
  const stale = lobby.dataCons.get(peerId);
  if (stale) {
    try {
      stale.close();
    } catch {
      /* ignore */
    }
    lobby.dataCons.delete(peerId);
  }

  const conn = peer.connect(peerId, { reliable: true });
  attachLobbyDataConn(conn, peerId);
  return new Promise((resolve, reject) => {
    if (conn.open) {
      resolve(conn);
      return;
    }
    const t = setTimeout(() => {
      const err = new Error('Lobby-Peer nicht erreichbar.');
      err.type = 'timeout';
      try {
        conn.close();
      } catch {
        /* ignore */
      }
      if (lobby.dataCons.get(peerId) === conn) lobby.dataCons.delete(peerId);
      reject(err);
    }, Math.max(1, timeoutMs | 0));
    conn.on('open', () => {
      clearTimeout(t);
      resolve(conn);
    });
    conn.on('error', (e) => {
      clearTimeout(t);
      if (lobby.dataCons.get(peerId) === conn) lobby.dataCons.delete(peerId);
      reject(e);
    });
  });
}

/**
 * Parallel dial of every mesh slot (+ legacy hub). Returns count of open DataConnections.
 * @param {{ deadline?: number, epoch?: number }} [opts]
 */
async function meshDiscoverLobbyPeers(opts = {}) {
  if (!lobby.peer || !lobby.selfId) return 0;
  const targets = lobbyDiscoveryTargets(lobby.selfId);
  const stepCap = Math.min(
    LOBBY_SLOT_CONNECT_MS,
    Math.max(0, msUntilDeadline(opts.deadline, LOBBY_SLOT_CONNECT_MS))
  );
  if (stepCap < 600) return countOpenLobbyCons();

  await Promise.all(
    targets.map(async (targetId) => {
      try {
        assertLobbyJoinFresh(opts.epoch, opts.deadline);
        if (lobby.dataCons.get(targetId)?.open) return;
        await connectLobbyDataToPeer(lobby.peer, targetId, stepCap);
      } catch {
        /* empty or zombie slot — ignore */
      }
    })
  );

  for (const peerId of lobby.peers.keys()) {
    ensureLobbyDataTo(peerId);
  }
  return countOpenLobbyCons();
}

function countOpenLobbyCons() {
  let n = 0;
  for (const conn of lobby.dataCons.values()) {
    if (conn.open) n += 1;
  }
  return n;
}

/**
 * Background heal: dial slots we are not yet linked to (late joiners / zombie recovery).
 * Non-blocking; used from heartbeat.
 */
function softRescanLobbySlots() {
  if (!lobby.peer || lobby.destroyed || lobby.joining || !lobby.selfId) return;
  for (const id of lobbyDiscoveryTargets(lobby.selfId)) {
    if (lobby.dataCons.get(id)?.open) continue;
    if (lobby.dataCons.has(id)) continue;
    try {
      const conn = lobby.peer.connect(id, { reliable: true });
      attachLobbyDataConn(conn, id);
      setTimeout(() => {
        if (conn.open) return;
        try {
          conn.close();
        } catch {
          /* ignore */
        }
        if (lobby.dataCons.get(id) === conn) lobby.dataCons.delete(id);
      }, 4000);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Shared lobby mesh: each device claims a free PeerJS slot (`speeklbN`); no exclusive hub.
 * Then dials other slots in parallel for Online presence. Finishes within ENTER_LOBBY_BUDGET_MS.
 *
 * @param {{ deadline?: number, epoch?: number }} [opts]
 */
async function createLobbyHostOrGuest(opts = {}) {
  lobby.spaceId = SHARED_LOBBY_ID;
  lobby.hostId = '';
  assertLobbyJoinFresh(opts.epoch, opts.deadline);

  const slots = shuffleInPlace(lobbySlotIds());

  // 1) Claim any free slot — each phone gets its own PeerJS id (fixes 2nd-phone hub lockout).
  for (const slotId of slots) {
    assertLobbyJoinFresh(opts.epoch, opts.deadline);
    const left = msUntilDeadline(opts.deadline, LOBBY_SLOT_CLAIM_MS);
    if (left < 1100) break;
    if (await claimLobbySlot(slotId, Math.min(LOBBY_SLOT_CLAIM_MS, left), opts)) {
      await meshDiscoverLobbyPeers(opts);
      return;
    }
  }

  // 2) All slots busy — join as random guest into the mesh (still no exclusive hub).
  assertLobbyJoinFresh(opts.epoch, opts.deadline);
  const guest = new Peer(PEER_OPTS);
  try {
    const openMs = msUntilDeadline(opts.deadline, PEER_OPEN_MS);
    if (openMs <= 0) throw lobbyBudgetError();
    const id = await waitPeerOpen(guest, openMs);
    assertLobbyJoinFresh(opts.epoch, opts.deadline);
    lobby.peer = guest;
    lobby.selfId = id;
    lobby.isHost = false;
    lobby.hostId = '';
    wireLobbyPeerEvents();

    const linked = await meshDiscoverLobbyPeers(opts);
    if (linked > 0) return;

    // 3) Mesh unreachable (zombies): drop guest, reclaim any freed slot.
    destroyPeerQuiet(guest);
    clearLobbyPeerSession();
    assertLobbyJoinFresh(opts.epoch, opts.deadline);
    for (const slotId of shuffleInPlace(lobbySlotIds())) {
      assertLobbyJoinFresh(opts.epoch, opts.deadline);
      if (msUntilDeadline(opts.deadline, 1) < 1200) break;
      if (
        await claimLobbySlot(slotId, msUntilDeadline(opts.deadline, LOBBY_SLOT_CLAIM_MS), opts)
      ) {
        await meshDiscoverLobbyPeers(opts);
        return;
      }
    }
    throw lobbyJoinError(new Error('Lobby-Mesh nicht erreichbar.'));
  } catch (err) {
    if (lobby.peer === guest) {
      destroyPeerQuiet(guest);
      clearLobbyPeerSession();
    } else {
      destroyPeerQuiet(guest);
    }
    if (err?.type === 'aborted') throw err;
    throw lobbyJoinError(err);
  }
}

function wirePeerEvents() {
  const peer = state.peer;
  peer.on('connection', (conn) => {
    attachDataConn(conn, conn.peer);
    conn.on('open', () => {
      // hello arrives via data; also seed peer stub
      if (!state.peers.has(conn.peer)) {
        state.peers.set(conn.peer, {
          id: conn.peer,
          name: 'Gast…',
          device: 'Browser',
          _remoteTalking: false,
        });
        renderPeers();
      }
    });
  });

  peer.on('call', (call) => {
    answerIncoming(call);
  });

  peer.on('disconnected', () => {
    setStatus('Reconnect…', true);
    try {
      peer.reconnect();
    } catch {
      /* ignore */
    }
  });

  peer.on('close', () => {
    if (!state.destroyed) setStatus('Verbindung beendet', true);
  });

  peer.on('error', (err) => {
    console.warn('peer error', err);
    if (err?.type === 'network') setStatus('Netzwerkfehler', true);
  });
}

function wireLobbyPeerEvents() {
  const peer = lobby.peer;
  if (!peer || lobbyEventsPeer === peer) return;
  lobbyEventsPeer = peer;

  peer.on('connection', (conn) => {
    attachLobbyDataConn(conn, conn.peer);
    conn.on('open', () => {
      if (!lobby.peers.has(conn.peer)) {
        lobby.peers.set(conn.peer, {
          id: conn.peer,
          name: 'Gast…',
          device: 'Browser',
          status: 'online',
          updatedAt: Date.now(),
        });
        renderLobbyPeers();
      }
    });
  });

  peer.on('disconnected', () => {
    setLobbyStatus('Getrennt — reconnect…', true);
    try {
      peer.reconnect();
    } catch {
      /* ignore */
    }
  });

  peer.on('close', () => {
    if (!lobby.destroyed) setLobbyStatus('Verbindung beendet', true);
  });

  peer.on('error', (err) => {
    console.warn('lobby peer error', err);
    if (err?.type === 'network') setLobbyStatus('Netzwerkfehler', true);
  });
}

function startLobbyHeartbeat() {
  stopLobbyHeartbeat();
  lobby.heartbeatTimer = setInterval(() => {
    if (!lobby.peer || lobby.destroyed) return;
    const payload = { type: 'lobby-ping', peer: lobbySelfMeta() };
    lobbyBroadcast(payload);
    pushLobbyPeerList();
    softRescanLobbySlots();
  }, LOBBY_HEARTBEAT_MS);
}

function stopLobbyHeartbeat() {
  if (lobby.heartbeatTimer) {
    clearInterval(lobby.heartbeatTimer);
    lobby.heartbeatTimer = null;
  }
}

function setLobbyBusy(busy) {
  lobby.status = busy ? 'busy' : 'online';
  if (!lobby.peer || !lobby.selfId) return;
  const payload = { type: 'lobby-ping', peer: lobbySelfMeta() };
  lobbyBroadcast(payload);
  pushLobbyPeerList();
}

async function enterLobby() {
  if (!isSecureEnough()) {
    els.lobbyJoinHint.textContent =
      'Secure Context nötig (HTTPS oder localhost). Bitte die gehostete HTTPS-URL öffnen.';
    els.lobbyJoinHint.classList.add('warn');
    return;
  }

  // Re-entry while Verbinde… would stack PeerJS sessions and leave the button stuck.
  if (lobby.joining) return;

  const name = els.nameInput.value.trim() || `Gast-${Math.floor(Math.random() * 90 + 10)}`;
  lobby.displayName = name;
  state.displayName = name;
  saveName(name);

  lobby.joining = true;
  const epoch = ++lobbyJoinEpoch;
  const deadline = Date.now() + ENTER_LOBBY_BUDGET_MS;

  setEnterLobbyBtn('Verbinde…', true);
  els.lobbyJoinHint.classList.remove('warn');
  els.lobbyJoinHint.textContent = 'Lobby über PeerJS…';

  let budgetTimer = null;
  try {
    // Hard wall-clock race: guest retries + zombie reclaim must not exceed budget.
    await Promise.race([
      createLobbyHostOrGuest({ deadline, epoch }),
      new Promise((_, reject) => {
        budgetTimer = setTimeout(() => reject(lobbyBudgetError()), ENTER_LOBBY_BUDGET_MS);
      }),
    ]);

    if (epoch !== lobbyJoinEpoch) return;
    if (!lobby.peer || !lobby.selfId) {
      throw new Error('Lobby verbinden fehlgeschlagen. Bitte erneut tippen.');
    }

    startLobbyHeartbeat();

    els.lobbyYouName.textContent = name;
    setLobbyStatus('Online');

    els.lobbyJoinPanel.classList.add('hidden');
    els.lobbyPanel.classList.remove('hidden');
    // Keep button usable when join panel is shown again (Raumcode / Zurück zur Lobby).
    setEnterLobbyBtn('Lobby betreten', false);
    els.lobbyJoinHint.textContent =
      'Name → Online-Liste → „Code anfragen“ oder Raumcode zum Speeken.';
    els.lobbyJoinHint.classList.remove('warn');
    renderLobbyPeers();
  } catch (err) {
    if (epoch !== lobbyJoinEpoch) return;
    console.error(err);
    // Invalidate in-flight PeerJS work from this attempt, then drop peers.
    lobbyJoinEpoch += 1;
    cleanupLobby();
    setEnterLobbyBtn('Erneut versuchen', false);
    const friendly = lobbyJoinError(err);
    els.lobbyJoinHint.textContent = friendly.message || String(friendly);
    els.lobbyJoinHint.classList.add('warn');
  } finally {
    if (budgetTimer != null) clearTimeout(budgetTimer);
    lobby.joining = false;
    // Safety net: never leave the primary CTA disabled on „Verbinde…“.
    const label = els.enterLobbyBtn.textContent || '';
    if (els.enterLobbyBtn.disabled || /verbinde/i.test(label)) {
      const connected = !!(lobby.peer && lobby.selfId);
      if (!connected) {
        setEnterLobbyBtn('Erneut versuchen', false);
        if (!els.lobbyJoinHint.classList.contains('warn')) {
          els.lobbyJoinHint.textContent =
            'Lobby verbinden fehlgeschlagen. Bitte erneut tippen.';
          els.lobbyJoinHint.classList.add('warn');
        }
      } else if (/verbinde/i.test(label)) {
        setEnterLobbyBtn('Lobby betreten', false);
      }
    }
  }
}

/**
 * @param {{ forceGuest?: boolean, preferHost?: boolean, deferMic?: boolean }} [opts]
 */
async function join(opts = {}) {
  if (!isSecureEnough()) {
    els.joinHint.textContent = 'Mikrofon braucht HTTPS (oder localhost).';
    els.joinHint.classList.add('warn');
    return;
  }

  const roomCode = normalizeRoom(els.roomInput.value);
  if (roomCode.length < 4) {
    els.joinHint.textContent = 'Raumcode: mind. 4 Zeichen.';
    els.joinHint.classList.add('warn');
    if (els.roomJoinDetails) els.roomJoinDetails.open = true;
    return;
  }

  const expiresAt = state.roomExpiresAt || loadRoomExpiry(roomCode);
  if (expiresAt && Date.now() > expiresAt) {
    els.joinHint.textContent =
      'Dieser gepaarte Raumcode ist abgelaufen (ca. 10 Min.). Bitte neu anfragen oder „Neu“ tippen.';
    els.joinHint.classList.add('warn');
    clearRoomExpiry();
    if (els.roomJoinDetails) els.roomJoinDetails.open = true;
    return;
  }

  const name =
    (els.nameInput.value.trim() || state.displayName || lobby.displayName) ||
    `Gast-${Math.floor(Math.random() * 90 + 10)}`;
  state.displayName = name;
  state.mode = selectedMode();
  state.roomCode = roomCode;
  state.roomExpiresAt = expiresAt || null;
  saveName(name);
  saveRoom(roomCode);
  if (expiresAt) saveRoomExpiry(roomCode, expiresAt);
  else saveRoomExpiry(roomCode, null);

  els.joinBtn.disabled = true;
  els.joinBtn.textContent = 'Verbinde…';
  els.joinHint.classList.remove('warn');
  els.joinHint.textContent = '';

  try {
    // Presence first, mic second: getUserMedia must not delay/block host claim
    // (pair-approve path has no gesture on the requester; mic prompt must not race host id).
    await createAsHostOrGuest(roomCode, {
      forceGuest: !!opts.forceGuest,
      preferHost: !!opts.preferHost,
    });
    wirePeerEvents();
    await ensureMicOptional();

    els.youName.textContent = name;
    els.roomLabel.textContent = roomCode;
    els.modeChip.textContent = state.mode === 'group' ? 'Gruppe' : '1:1';
    els.sessionGuide.textContent =
      state.mode === 'group'
        ? 'Taste halten zum Speeken — alle im Raum hören mit.'
        : 'Partner antippen, dann Taste halten zum Speeken.';
    setStatus(state.isHost ? 'Host' : 'Online');

    els.lobbyJoinPanel.classList.add('hidden');
    els.lobbyPanel.classList.add('hidden');
    els.sessionPanel.classList.remove('hidden');

    if (state.mode === 'group') {
      els.talkDock.classList.remove('hidden');
      els.leaveTalkBtn.classList.add('hidden');
      els.talkTarget.textContent = 'Gruppe';
    }

    if (state.micPending) showAudioUnlock();

    setLobbyBusy(true);
    renderPeers();
  } catch (err) {
    console.error(err);
    cleanupSession();
    els.joinBtn.disabled = false;
    els.joinBtn.textContent = 'Beitreten';
    els.joinHint.textContent = `Fehler: ${err.message || err}`;
    els.joinHint.classList.add('warn');
    if (els.roomJoinDetails) els.roomJoinDetails.open = true;
  }
}

function cleanupSession() {
  state.destroyed = true;
  setPtt(false);
  for (const id of [...state.mediaCalls.keys()]) teardownMedia(id);
  for (const [, conn] of state.dataCons) {
    try {
      conn.close();
    } catch {
      /* ignore */
    }
  }
  state.dataCons.clear();
  state.peers.clear();
  if (state.peer) {
    try {
      state.peer.destroy();
    } catch {
      /* ignore */
    }
  }
  state.peer = null;
  state.selfId = null;
  state.isHost = false;
  state.activePeerId = null;
  state.destroyed = false;
  state.micPending = false;
  hideAudioUnlock();

  if (state.localStream) {
    for (const t of state.localStream.getTracks()) t.stop();
    state.localStream = null;
    state.localTrack = null;
  }

  setLobbyBusy(false);
}

function cleanupLobby() {
  lobby.destroyed = true;
  lobby.joining = false;
  stopLobbyHeartbeat();
  for (const [, conn] of lobby.dataCons) {
    try {
      conn.close();
    } catch {
      /* ignore */
    }
  }
  lobby.dataCons.clear();
  lobby.peers.clear();
  if (lobby.peer) {
    try {
      lobby.peer.destroy();
    } catch {
      /* ignore */
    }
  }
  lobby.peer = null;
  lobbyEventsPeer = null;
  lobby.selfId = null;
  lobby.isHost = false;
  lobby.hostId = '';
  lobby.status = 'online';
  lobby.destroyed = false;
  renderLobbyPeers();
}

function leaveRoom() {
  cleanupSession();
  clearRoomExpiry();
  els.sessionPanel.classList.add('hidden');
  els.talkDock.classList.add('hidden');
  els.joinBtn.disabled = false;
  els.joinBtn.textContent = 'Beitreten';
  els.joinHint.textContent = '';
  els.joinHint.classList.remove('warn');
  renderPeers();

  if (lobby.selfId && lobby.peer) {
    els.lobbyPanel.classList.remove('hidden');
    setEnterLobbyBtn('Lobby betreten', false);
    setLobbyStatus('Online');
  } else {
    els.lobbyJoinPanel.classList.remove('hidden');
    setEnterLobbyBtn('Lobby betreten', false);
  }
}

/** Auto-join after pair-approve (always 1:1, short-lived code). Keeps lobby session (busy). */
async function joinWithPairedCode({ roomCode, expiresAt, peerName, role }) {
  const code = normalizeRoom(roomCode);
  els.roomInput.value = code;
  state.roomExpiresAt = expiresAt || Date.now() + PAIR_TTL_MS;
  saveRoomExpiry(code, state.roomExpiresAt);
  const one = document.querySelector('input[name="mode"][value="one"]');
  if (one) one.checked = true;
  els.joinHint.classList.remove('warn');
  els.joinHint.textContent = peerName
    ? `Gepaart mit ${peerName} — trete dem 1:1-Raum bei…`
    : 'Gepaarter Code — trete dem 1:1-Raum bei…';
  if (els.roomJoinDetails) els.roomJoinDetails.open = true;
  // Approver = room host; requester = force guest after short delay (fixes iOS↔iOS race).
  // deferMic: requester join is triggered by DataConnection, not a user gesture.
  await join({
    preferHost: role === 'approver',
    forceGuest: role === 'requester',
    deferMic: true,
  });
}

function initPairing() {
  pairing = createPairingController({
    getSelfMeta: () => (lobby.selfId ? lobbySelfMeta() : null),
    connectPeer: connectLobbyPeer,
    onApprovedJoin: (info) => joinWithPairedCode(info),
    els,
  });
  pairing.bindUi();
  // Wire any lobby connections that already exist.
  for (const conn of lobby.dataCons.values()) {
    if (conn.open) pairing.wireConn(conn);
  }
}

function leaveLobby() {
  if (state.peer) cleanupSession();
  cleanupLobby();
  els.lobbyPanel.classList.add('hidden');
  els.sessionPanel.classList.add('hidden');
  els.lobbyJoinPanel.classList.remove('hidden');
  setEnterLobbyBtn('Lobby betreten', false);
  els.lobbyJoinHint.textContent =
    'Name → Online-Liste → „Code anfragen“ oder Raumcode zum Speeken.';
  els.lobbyJoinHint.classList.remove('warn');
}

function showRoomJoinFromLobby() {
  // Keep lobby PeerJS session; only switch UI to room-code form.
  els.lobbyPanel.classList.add('hidden');
  els.lobbyJoinPanel.classList.remove('hidden');
  if (els.roomJoinDetails) els.roomJoinDetails.open = true;
  if (lobby.selfId) {
    setEnterLobbyBtn('Zurück zur Lobby', false);
    els.lobbyJoinHint.textContent =
      'Du bleibst online in der Lobby. Raumcode eingeben zum Speeken — oder zurück zur Online-Liste.';
    els.lobbyJoinHint.classList.remove('warn');
  } else {
    setEnterLobbyBtn('Lobby betreten', false);
  }
  els.roomInput.focus();
}

function returnToLobbyUi() {
  if (!lobby.selfId || !lobby.peer) {
    enterLobby();
    return;
  }
  els.lobbyJoinPanel.classList.add('hidden');
  els.lobbyPanel.classList.remove('hidden');
  setEnterLobbyBtn('Lobby betreten', false);
  setLobbyStatus('Online');
  renderLobbyPeers();
}

function boot() {
  if (typeof Peer === 'undefined') {
    els.lobbyJoinHint.textContent = 'PeerJS fehlt.';
    els.lobbyJoinHint.classList.add('warn');
    els.enterLobbyBtn.disabled = true;
    els.joinBtn.disabled = true;
    return;
  }

  els.nameInput.value = savedName();
  const room = normalizeRoom(savedRoom()) || generateRoomCode();
  els.roomInput.value = room;

  if (!isSecureEnough()) {
    els.lobbyJoinHint.textContent = 'Kein Secure Context — HTTPS nutzen.';
    els.lobbyJoinHint.classList.add('warn');
  }

  // Do NOT destroy peers on pagehide — iOS Safari fires it when backgrounding,
  // which previously dropped lobby/room mid-pair. Release ids on real unload only.
  window.addEventListener('beforeunload', () => {
    destroyPeerQuiet(lobby.peer);
    destroyPeerQuiet(state.peer);
  });
  if (!visibilityBound) {
    visibilityBound = true;
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  bindPtt();
  initPairing();
  els.audioUnlockBtn?.addEventListener('click', () => {
    void unlockMediaFromGesture().catch((err) => {
      console.warn(err);
    });
  });
  // Neu always draws a fresh CSPRNG code (shared helper — pairing can call the same).
  els.genRoomBtn.addEventListener('click', () => {
    els.roomInput.value = generateRoomCode();
    clearRoomExpiry();
  });
  els.enterLobbyBtn.addEventListener('click', () => {
    if (lobby.selfId && lobby.peer) {
      returnToLobbyUi();
      return;
    }
    enterLobby();
  });
  els.joinBtn.addEventListener('click', join);
  els.roomInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') join();
  });
  els.nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (lobby.selfId && lobby.peer) returnToLobbyUi();
      else enterLobby();
    }
  });
  els.leaveTalkBtn.addEventListener('click', leaveTalk);
  els.leaveRoomBtn.addEventListener('click', leaveRoom);
  els.leaveLobbyBtn.addEventListener('click', leaveLobby);
  els.openRoomFromLobbyBtn.addEventListener('click', showRoomJoinFromLobby);

  // Expose for automated tests + pairing
  const lobbyApi = {
    getPeers: () =>
      [...lobby.peers.values()].map(({ id, name, device, status }) => ({
        id,
        name,
        device,
        status: status || 'online',
      })),
    getSelf: () => (lobby.selfId ? lobbySelfMeta() : null),
    getSpaceId: () => lobby.spaceId || null,
    getLobbyId: () => SHARED_LOBBY_ID,
    /**
     * True when lobby join finished: mesh slot claimed, or guest with ≥1 open DataConnection.
     * Peer open alone is not enough (avoids „Online“ / tests while still on Verbinde…).
     */
    isConnected: () => {
      if (lobby.joining || !lobby.peer || !lobby.selfId) return false;
      if (isLobbySlotId(lobby.selfId)) return true;
      return countOpenLobbyCons() > 0;
    },
    connectPeer: connectLobbyPeer,
    lobbyPeerId,
    lobbySlotIds,
    isLobbySlotId,
    sharedLobbyId: SHARED_LOBBY_ID,
    on: onLobbyEvent,
    off: (eventName, handler) => lobbyListeners.get(eventName)?.delete(handler),
  };

  // Expose for automated tests + pairing agents (import ./room-code.js or use this).
  const testApi = {
    getState: () => ({
      selfId: state.selfId,
      isHost: state.isHost,
      roomCode: state.roomCode,
      roomExpiresAt: state.roomExpiresAt,
      mode: state.mode,
      peerCount: state.peers.size,
      peers: [...state.peers.values()].map((p) => ({ id: p.id, name: p.name })),
      connected: !!(state.peer && state.selfId),
      lobbyConnected: (() => {
        if (lobby.joining || !lobby.peer || !lobby.selfId) return false;
        if (isLobbySlotId(lobby.selfId)) return true;
        return countOpenLobbyCons() > 0;
      })(),
      lobbyJoining: !!lobby.joining,
      spaceId: lobby.spaceId || null,
      lobbyId: SHARED_LOBBY_ID,
      lobbySlotId: isLobbySlotId(lobby.selfId) ? lobby.selfId : null,
      lobbyPeers: lobbyApi.getPeers(),
      micPending: !!state.micPending,
      hasLocalStream: !!state.localStream,
      peerHost: PEER_OPTS.host,
      peerPort: PEER_OPTS.port,
      peerPath: PEER_OPTS.path,
      peerSecure: PEER_OPTS.secure,
      peerSource: PEER_SOURCE,
      peerLabel: peerConfigLabel(peerResolved.config),
      iceServerCount: PEER_OPTS.config?.iceServers?.length || 0,
    }),
    normalizeRoom,
    hostPeerId,
    lobbyPeerId,
    lobbySlotIds,
    isLobbySlotId,
    sharedLobbyId: SHARED_LOBBY_ID,
    joinWithPairedCode,
    requestPair: (peerId, name) => pairing?.requestCode(peerId, name),
    approvePair: () => pairing?.approveIncoming(),
    generateRoomCode,
    peerConfig: () => ({ ...peerResolved.config, source: PEER_SOURCE, storageKey: PEER_STORAGE_KEY }),
    lobby: lobbyApi,
    /** Wall-clock enterLobby cap (ms) — tests assert Verbinde never exceeds this. */
    enterLobbyBudgetMs: ENTER_LOBBY_BUDGET_MS,
  };
  window.__speek = testApi;
  window.__speedchat = testApi; // legacy alias

  if (PEER_SOURCE !== 'cloud-default') {
    console.info(`[speek] PeerJS signaling: ${peerConfigLabel(peerResolved.config)} (${PEER_SOURCE})`);
  }
}

boot();
