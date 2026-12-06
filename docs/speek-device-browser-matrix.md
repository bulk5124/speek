# Speek — device / browser verification matrix

Manual checklist for cross-device voice rooms (Pages cloud path: `https://bulk5124.github.io/speek/`).  
LAN-only PeerServer (NBPR-22) is optional and must not block this path.

## Automated (CI / local)

| Suite | Covers |
|-------|--------|
| `npm test` | Room codes + Peer config (incl. **TURN** in default ICE) |
| `npm run test:join` | Two Chromium contexts, same room code, mutual presence |
| `npm run test:lobby` | Shared lobby Online list |
| `npm run test:pairing` | Code anfragen → Annehmen → shared 1:1 room + single host |
| `npm run test:chat-button` | Mobile viewports: „Code anfragen“ fully inside peer row (≥44×44) |
| `npm run test:join-deferred-mic` | Join succeeds when `getUserMedia` blocked; unlock banner |

Playwright cannot fully emulate iOS Safari autoplay / gesture rules — use the manual rows below.

## Manual matrix

For each cell: both sides open the **same** Pages URL → Lobby betreten → **Code anfragen** / **Annehmen** (or shared room code) → see each other under **Im Raum** → 1:1 partner tap → **Audio freigeben** if shown → hold PTT both ways.

| Link | Signaling | Audio TX/RX | Notes / expected quirks |
|------|-----------|-------------|-------------------------|
| iOS Safari ↔ iOS Safari | ☐ | ☐ | Primary regression: pairing worked, room join failed before this fix. Approver = host; requester may need **Audio freigeben**. |
| iOS Safari ↔ Android Chrome | ☐ | ☐ | |
| iOS Safari ↔ Desktop Chrome | ☐ | ☐ | |
| iOS Safari ↔ Desktop Firefox | ☐ | ☐ | |
| iOS Safari ↔ Desktop Edge | ☐ | ☐ | |
| Android Chrome ↔ Android Chrome | ☐ | ☐ | |
| Android Chrome ↔ Desktop Chrome | ☐ | ☐ | |
| Desktop Chrome ↔ Desktop Firefox | ☐ | ☐ | |
| Desktop Chrome ↔ Desktop Edge | ☐ | ☐ | |
| Desktop Firefox ↔ Desktop Edge | ☐ | ☐ | |
| Mobile Safari ↔ Desktop Safari (Mac) | ☐ | ☐ | |
| Same Wi‑Fi (LAN) both mobile | ☐ | ☐ | STUN usually enough; TURN still available |
| Mobile cellular ↔ home Wi‑Fi | ☐ | ☐ | Needs PeerJS public TURN (now default ICE) |
| Mobile ↔ PC, one on VPN | ☐ | ☐ | May need TURN; if fail, retry / leave VPN |

### Extra checks (any one mobile device)

- [ ] Background Speek 10s → return → still in lobby/room or reconnects (status pill)
- [ ] Lock screen → unlock → PTT still works after **Audio freigeben** if needed
- [ ] Safe areas: PTT / buttons clear of home indicator notch
- [ ] Input focus does not zoom page (iOS)
- [ ] Manual room code join (group) without pairing
- [ ] Leave room → back in lobby Online list

## Known WebRTC limits

- Browsers without WebRTC / without mic permission cannot Speek.
- Extremely symmetric NATs can still fail even with public TURN.
- Firefox on iOS is WebKit — treat as Safari.
- Dual Peer sessions (lobby + room) are intentional; do not destroy on `pagehide` (iOS background).
