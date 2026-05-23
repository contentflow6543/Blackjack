# ♠ Velvet Ace — Blackjack Backend

## So deployst du in 10 Minuten

### Schritt 1 — Railway (Backend, kostenlos)
1. Gehe auf **railway.app** → GitHub-Account verknüpfen
2. Klicke **"New Project" → "Deploy from GitHub repo"**
3. Lade diesen Ordner als ZIP auf GitHub hoch, oder ziehe ihn direkt in Railway
4. Unter **Variables** diese Werte eintragen:
   ```
   CASINO_SOL_ADDR = 5PJDeTwyS4sNzrjLfjGwiTysnzPoQYpNMGtWpoPt6GAR
   SOLANA_RPC      = https://api.mainnet-beta.solana.com
   ADMIN_SECRET    = (selbst wählen, z.B. meinGeheimnis123)
   FRONTEND_URL    = * 
   ```
5. Deploy klicken → Railway gibt dir eine URL wie `https://velvet-ace.railway.app`

### Schritt 2 — Frontend URL eintragen
In `public/index.html` Zeile mit `API_BASE`:
```js
const API_BASE = 'https://velvet-ace.railway.app'; // deine Railway URL
```

### Schritt 3 — Fertig!
- Backend läuft auf Railway
- Überwacht deine SOL-Adresse alle 15 Sekunden
- Spieler zahlen SOL ein → Server erkennt es → Guthaben automatisch gutgeschrieben

## Wie die Einzahlung funktioniert
1. Spieler gibt seine SOL-Wallet-Adresse als Login ein
2. Spieler sendet SOL an `5PJDeTwyS4sNzrjLfjGwiTysnzPoQYpNMGtWpoPt6GAR`
3. Server prüft alle 15s neue Transaktionen via Solana RPC
4. Erkennt die Transaktion → schreibt EUR-Guthaben gut (SOL × Live-Kurs)
5. Frontend pollt alle 10s → zeigt "Einzahlung erkannt!" Banner → Spiel beginnt

## API Endpoints
- `GET  /api/health` — Status check
- `GET  /api/price/sol` — Aktueller SOL/EUR Kurs
- `POST /api/player/login` — Spieler einloggen/registrieren
- `GET  /api/player/:sol_address` — Spieler-Guthaben abrufen
- `POST /api/player/:sol_address/balance` — Guthaben nach Spielrunde aktualisieren
- `GET  /api/admin/players` — Alle Spieler (Admin-Header nötig)
