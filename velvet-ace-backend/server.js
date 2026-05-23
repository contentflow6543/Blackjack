require('dotenv').config();
const express    = require('express');
const cors       = require('cors');
const Database   = require('better-sqlite3');
const { v4: uuidv4 } = require('uuid');
const cron       = require('node-cron');
const { Connection, PublicKey, LAMPORTS_PER_SOL } = require('@solana/web3.js');
const path       = require('path');

/* ══════════════════════════════════════════════════
   CONFIG
══════════════════════════════════════════════════ */
const PORT          = process.env.PORT || 3000;
const CASINO_SOL_ADDR = process.env.CASINO_SOL_ADDR || '5PJDeTwyS4sNzrjLfjGwiTysnzPoQYpNMGtWpoPt6GAR';
const SOLANA_RPC    = process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';
const FRONTEND_URL  = process.env.FRONTEND_URL || '*';

/* ══════════════════════════════════════════════════
   DATABASE SETUP
══════════════════════════════════════════════════ */
const db = new Database(process.env.DB_PATH || 'casino.db');

db.exec(`
  CREATE TABLE IF NOT EXISTS players (
    id          TEXT PRIMARY KEY,
    sol_address TEXT UNIQUE,
    balance_eur REAL DEFAULT 0,
    total_won   REAL DEFAULT 0,
    total_lost  REAL DEFAULT 0,
    created_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS deposits (
    id          TEXT PRIMARY KEY,
    player_id   TEXT,
    tx_sig      TEXT UNIQUE,
    sol_amount  REAL,
    eur_amount  REAL,
    sol_price   REAL,
    confirmed   INTEGER DEFAULT 0,
    created_at  TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (player_id) REFERENCES players(id)
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id          TEXT PRIMARY KEY,
    player_id   TEXT,
    type        TEXT,
    amount_eur  REAL,
    description TEXT,
    created_at  TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (player_id) REFERENCES players(id)
  );

  CREATE TABLE IF NOT EXISTS sol_price_cache (
    id          INTEGER PRIMARY KEY DEFAULT 1,
    price_eur   REAL,
    change_24h  REAL,
    updated_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS seen_signatures (
    sig         TEXT PRIMARY KEY,
    processed   INTEGER DEFAULT 0,
    created_at  TEXT DEFAULT (datetime('now'))
  );

  INSERT OR IGNORE INTO sol_price_cache (id, price_eur, change_24h) VALUES (1, 0, 0);
`);

/* ══════════════════════════════════════════════════
   SOLANA CONNECTION
══════════════════════════════════════════════════ */
const connection = new Connection(SOLANA_RPC, 'confirmed');
const casinoPublicKey = new PublicKey(CASINO_SOL_ADDR);

/* ══════════════════════════════════════════════════
   SOL PRICE CACHE (fetched every 60s)
══════════════════════════════════════════════════ */
async function fetchAndCacheSolPrice() {
  try {
    const res = await fetch(
      'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=eur&include_24hr_change=true'
    );
    const data = await res.json();
    const price  = data.solana.eur;
    const change = data.solana.eur_24h_change;
    db.prepare(`UPDATE sol_price_cache SET price_eur=?, change_24h=?, updated_at=datetime('now') WHERE id=1`)
      .run(price, change);
    console.log(`[Price] SOL = €${price.toFixed(2)} (${change.toFixed(2)}%)`);
    return { price, change };
  } catch(e) {
    console.error('[Price] Fetch error:', e.message);
    return null;
  }
}

function getCachedSolPrice() {
  return db.prepare('SELECT price_eur, change_24h FROM sol_price_cache WHERE id=1').get();
}

/* ══════════════════════════════════════════════════
   SOLANA DEPOSIT WATCHER
   Polls the casino address every 15 seconds for
   new incoming transactions and credits players.
══════════════════════════════════════════════════ */
async function watchDeposits() {
  try {
    // Get recent signatures for casino address
    const sigs = await connection.getSignaturesForAddress(casinoPublicKey, { limit: 20 });

    for (const sigInfo of sigs) {
      const sig = sigInfo.signature;

      // Skip already seen
      const seen = db.prepare('SELECT sig FROM seen_signatures WHERE sig=?').get(sig);
      if (seen) continue;

      // Mark as seen immediately to avoid double processing
      db.prepare('INSERT OR IGNORE INTO seen_signatures (sig) VALUES (?)').run(sig);

      // Get full transaction
      const tx = await connection.getParsedTransaction(sig, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0
      });

      if (!tx || tx.meta?.err) continue;

      // Find all SOL transfers TO casino address
      const instructions = tx.transaction.message.instructions;
      for (const ix of instructions) {
        if (ix.program !== 'system') continue;
        if (ix.parsed?.type !== 'transfer') continue;

        const dest   = ix.parsed.info.destination;
        const source = ix.parsed.info.source;
        const lamports = ix.parsed.info.lamports;

        if (dest !== CASINO_SOL_ADDR) continue;

        const solAmount = lamports / LAMPORTS_PER_SOL;
        if (solAmount < 0.001) continue; // ignore dust

        // Find player by their sending address
        let player = db.prepare('SELECT * FROM players WHERE sol_address=?').get(source);
        if (!player) {
          // Auto-create player for this SOL address
          const newId = uuidv4();
          db.prepare('INSERT INTO players (id, sol_address) VALUES (?,?)').run(newId, source);
          player = db.prepare('SELECT * FROM players WHERE id=?').get(newId);
          console.log(`[Wallet] New player registered: ${source}`);
        }

        // Get current SOL price
        const priceRow = getCachedSolPrice();
        const solPrice = priceRow?.price_eur || 0;
        const eurAmount = solAmount * solPrice;

        // Credit deposit
        const depositId = uuidv4();
        db.prepare(`
          INSERT OR IGNORE INTO deposits (id, player_id, tx_sig, sol_amount, eur_amount, sol_price, confirmed)
          VALUES (?, ?, ?, ?, ?, ?, 1)
        `).run(depositId, player.id, sig, solAmount, eurAmount, solPrice, 1);

        // Check if already credited (idempotency)
        const existingDeposit = db.prepare('SELECT id FROM deposits WHERE tx_sig=?').get(sig);
        if (existingDeposit && existingDeposit.id !== depositId) continue;

        // Update player balance
        db.prepare('UPDATE players SET balance_eur=balance_eur+? WHERE id=?')
          .run(eurAmount, player.id);

        // Log transaction
        db.prepare(`INSERT INTO transactions (id, player_id, type, amount_eur, description) VALUES (?,?,?,?,?)`)
          .run(uuidv4(), player.id, 'deposit',
               eurAmount, `⬇ ${solAmount.toFixed(4)} SOL eingelegt (@€${solPrice.toFixed(2)})`);

        console.log(`[Deposit] ${source} → ${solAmount.toFixed(4)} SOL = €${eurAmount.toFixed(2)} (tx: ${sig.slice(0,16)}…)`);
      }
    }
  } catch(e) {
    console.error('[Watcher] Error:', e.message);
  }
}

/* ══════════════════════════════════════════════════
   EXPRESS APP
══════════════════════════════════════════════════ */
const app = express();
app.use(cors({ origin: FRONTEND_URL }));
app.use(express.json());

// Serve frontend if present
app.use(express.static(path.join(__dirname, 'public')));

/* ── HEALTH ── */
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', casino_address: CASINO_SOL_ADDR });
});

/* ── SOL PRICE ── */
app.get('/api/price/sol', (req, res) => {
  const row = getCachedSolPrice();
  res.json({ price_eur: row?.price_eur || 0, change_24h: row?.change_24h || 0 });
});

/* ── REGISTER / LOGIN by SOL address ── */
app.post('/api/player/login', (req, res) => {
  const { sol_address } = req.body;
  if (!sol_address) return res.status(400).json({ error: 'sol_address required' });

  let player = db.prepare('SELECT * FROM players WHERE sol_address=?').get(sol_address);
  if (!player) {
    const id = uuidv4();
    db.prepare('INSERT INTO players (id, sol_address) VALUES (?,?)').run(id, sol_address);
    player = db.prepare('SELECT * FROM players WHERE id=?').get(id);
  }

  const txs = db.prepare(
    'SELECT * FROM transactions WHERE player_id=? ORDER BY created_at DESC LIMIT 20'
  ).all(player.id);

  const deposits = db.prepare(
    'SELECT * FROM deposits WHERE player_id=? ORDER BY created_at DESC LIMIT 10'
  ).all(player.id);

  res.json({ player, transactions: txs, deposits });
});

/* ── GET PLAYER (poll for balance updates) ── */
app.get('/api/player/:sol_address', (req, res) => {
  const player = db.prepare('SELECT * FROM players WHERE sol_address=?').get(req.params.sol_address);
  if (!player) return res.status(404).json({ error: 'Player not found' });

  const txs = db.prepare(
    'SELECT * FROM transactions WHERE player_id=? ORDER BY created_at DESC LIMIT 20'
  ).all(player.id);

  res.json({ player, transactions: txs });
});

/* ── UPDATE BALANCE (after game round) ── */
app.post('/api/player/:sol_address/balance', (req, res) => {
  const { delta_eur, description, type } = req.body;
  const player = db.prepare('SELECT * FROM players WHERE sol_address=?').get(req.params.sol_address);
  if (!player) return res.status(404).json({ error: 'Player not found' });

  // Prevent going below 0
  const newBalance = Math.max(0, player.balance_eur + delta_eur);
  db.prepare('UPDATE players SET balance_eur=? WHERE id=?').run(newBalance, player.id);

  if (delta_eur > 0) {
    db.prepare('UPDATE players SET total_won=total_won+? WHERE id=?').run(delta_eur, player.id);
  } else if (delta_eur < 0) {
    db.prepare('UPDATE players SET total_lost=total_lost+? WHERE id=?').run(Math.abs(delta_eur), player.id);
  }

  db.prepare('INSERT INTO transactions (id, player_id, type, amount_eur, description) VALUES (?,?,?,?,?)')
    .run(uuidv4(), player.id, type || 'game', delta_eur, description || '');

  const updated = db.prepare('SELECT * FROM players WHERE id=?').get(player.id);
  res.json({ player: updated });
});

/* ── PENDING DEPOSITS (check if new deposit arrived) ── */
app.get('/api/player/:sol_address/deposits/pending', (req, res) => {
  const player = db.prepare('SELECT * FROM players WHERE sol_address=?').get(req.params.sol_address);
  if (!player) return res.json({ deposits: [] });

  const deposits = db.prepare(`
    SELECT * FROM deposits WHERE player_id=? AND confirmed=1
    ORDER BY created_at DESC LIMIT 5
  `).all(player.id);

  res.json({ deposits });
});

/* ── ADMIN: all players ── */
app.get('/api/admin/players', (req, res) => {
  const secret = req.headers['x-admin-secret'];
  if (secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const players = db.prepare('SELECT * FROM players ORDER BY created_at DESC').all();
  res.json({ players });
});

/* ══════════════════════════════════════════════════
   CRON JOBS
══════════════════════════════════════════════════ */
// Fetch SOL price every 60 seconds
cron.schedule('*/60 * * * * *', fetchAndCacheSolPrice);

// Watch deposits every 15 seconds
cron.schedule('*/15 * * * * *', watchDeposits);

/* ══════════════════════════════════════════════════
   START
══════════════════════════════════════════════════ */
app.listen(PORT, async () => {
  console.log(`\n♠  VELVET ACE BACKEND running on port ${PORT}`);
  console.log(`   Casino SOL address: ${CASINO_SOL_ADDR}`);
  console.log(`   Solana RPC: ${SOLANA_RPC}`);
  console.log(`   Watching for deposits every 15 seconds...\n`);

  // Initial fetch
  await fetchAndCacheSolPrice();
  await watchDeposits();
});
