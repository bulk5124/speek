# Speek (hosted)

Browser-only Push-to-Talk: **gleichen Link** öffnen, **Namen** eingeben → gemeinsame **Lobby** (Online-Liste) → **Code anfragen** oder **Raumcode** zum Speeken.

Kein Node auf dem Gerät · kein lokales WLAN nötig · keine Firewall-Freigabe.

---

## START (30 Sekunden)

1. Gehostete HTTPS-URL öffnen (Cursor Publish oder lokaler Testserver).
2. **Namen** tippen → **Lobby betreten** (eine gemeinsame Lobby für alle).
3. Unter **Lobby** siehst du, **wer online ist** — **ohne Raumcode**.
4. Zum Speeken:
   - **Safe-code pairing:** bei einer Person **Code anfragen** → die Person tippt **Annehmen** → beide landen automatisch im **1:1**-Raum (6-Zeichen-Code, ~10 Min gültig).
   - **Manuell:** **Mit Raumcode speeken** / Code teilen oder **Neu**.
5. Mikrofon → **Halten & speeken** (oder **Leertaste**).

Ausführlich: [`START.md`](./START.md)

## Sicherheit

| Thema | Bedeutung |
|--------|-----------|
| **Raumcode = Zugang** | Wer den Code kennt, kann dem Raum beitreten. |
| **Safe-code pairing** | Code nur nach Freigabe; 6 Zeichen, ca. **10 Minuten** gültig. |
| **Geheim halten** | Nicht öffentlich posten (Chat-Kanäle, Social Media). |
| **Nach der Session** | Neuen Code erzeugen (**Neu**) oder neu anfragen. |
| **Raumcode-Zufall** | `crypto.getRandomValues` über gemeinsamen Helper [`room-code.js`](./room-code.js) (`generateRoomCode`) — 6 Zeichen aus eindeutigem Alphabet, kein Wortlisten-Zyklus. Eindeutigkeit ist birthday-bound (kein used-codes-DB; absichtlich serverless). |
| **Verschlüsselung** | Sprache läuft **Ende-zu-Ende** über WebRTC **DTLS-SRTP** (Peer-to-Peer). Signaling (PeerJS) sieht nur SDP/ICE und Anwesenheit — keinen Sprachinhalt. |
| **Keine Secrets im Client** | Keine API-Keys; öffentliche STUN/TURN (PeerJS) + PeerJS-Cloud. |

---

## Technik

- **Frontend:** statisches HTML/CSS/JS
- **Shared Lobby:** PeerJS-Mesh-Slots `speeklb0`…`speeklb7` (kein exklusiver Hub) — eine Online-Liste für alle
- **Signaling / Room presence:** PeerJS — Default **Cloud** (`0.peerjs.com`); Firmenpfad: **LAN PeerServer** ([`peerserver/`](./peerserver/), Raum-Host-Peer-ID `scv1{code}`)
- **Peer-Host konfigurierbar:** Query / `localStorage` / `window.SPEEK_PEER_CONFIG` — siehe [`peer-config.js`](./peer-config.js)
- **Medien:** WebRTC `MediaConnection` (Audio-Tracks), PTT via `MediaStreamTrack.enabled` (unverändert)
- **1:1:** eine Medienverbindung zum gewählten Peer
- **Gruppe:** Mesh zwischen Teilnehmern im Raum (kleine Gruppen)
- **Safe-code pairing:** `pairing.js` — DataConnection `pair-request` / `pair-approve` / `pair-deny`; UI-Hook `speek:lobby-peer-actions` → „Code anfragen“

### LAN / Firma (Option 2)

```bash
cd peerserver && npm install && npm run certs && npm run start:lan
# → https://<LAN-IP>:8443/?peerHost=…&peerPort=8443&peerPath=/peerjs&peerSecure=1
```

Nur gleiches WLAN; kein öffentliches GitHub nötig. Anleitung: [`docs/speek-private-firm-hosting.md`](./docs/speek-private-firm-hosting.md).

---

## Lokal testen

```bash
# Repo-Root (statische Site)
python3 -m http.server 8765 --bind 127.0.0.1
# → http://127.0.0.1:8765  (Mikrofon ok auf localhost)
# oder: npm start
```

Zwei Browserfenster / ein Inkognito-Fenster: gleicher Raumcode → Peer-Liste prüfen.

Automatische Signaling-Tests (Playwright):

```bash
npm install
npm test              # room-code + peer-config
npm run test:peerserver   # nach: cd peerserver && npm install
npm run test:join
npm run test:join-deferred-mic
npm run test:lobby
npm run test:pairing
npm run test:chat-button
```

Geräte-/Browser-Matrix (manuell): [`docs/speek-device-browser-matrix.md`](./docs/speek-device-browser-matrix.md).

---

## Hosting / öffnen

| Weg | Hinweis |
|-----|---------|
| **GitHub Pages** | Branch `main`, Ordner `/` (Root) → `https://bulk5124.github.io/speek/` — bei **privatem** Free-Repo oft nicht verfügbar |
| **Cursor Publish** | Repo-Root publishen (Slug z. B. `speek`), Sichtbarkeit **public** für Handy ohne Login |
| Lokal | siehe oben |

Ausführlich starten: [`START.md`](./START.md)

---

## Veröffentlichen (Cursor)

1. Dieses Repo ist der Hosted-App-Root (`index.html` + Assets).
2. Agent **auf dem Repo** → `publish-app` für Repo-Root (Slug z. B. `speek`).
3. Sichtbarkeit **public**, wenn PC + Handy ohne Login denselben Link brauchen.
4. HTTPS-Link teilen.

Alternative: GitHub Pages / Cloudflare Pages / Netlify (static). Signaling bleibt PeerJS Cloud.

---

## Grenzen

- PeerJS-Cloud und öffentliche STUN sind **kostenlos**, aber Drittanbieter — bei Ausfall kurz warten oder Code neu versuchen (Demo-Pfad).
- **LAN-Pfad:** PeerServer muss laufen; Gast-WLAN mit Client-Isolation oft problematisch; außerhalb des LANs kein Signaling.
- Harte NATs: Default-ICE enthält PeerJS-TURN; Extremfälle (VPN/Carrier) können trotzdem scheitern — erneut versuchen oder LAN-PeerServer.
- Mesh skaliert für kleine Gruppen (~2–6), nicht für große Konferenzen.

---

## License

MIT
