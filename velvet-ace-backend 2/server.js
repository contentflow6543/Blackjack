require('dotenv').config();
const express  = require('express');
const cors     = require('cors');
const { v4: uuidv4 } = require('uuid');
const cron     = require('node-cron');
const { Connection, PublicKey, LAMPORTS_PER_SOL } = require('@solana/web3.js');
const path     = require('path');

/* ══════ CONFIG ══════ */
const PORT            = process.env.PORT || 3000;
const CASINO_SOL_ADDR = process.env.CASINO_SOL_ADDR || '5PJDeTwyS4sNzrjLfjGwiTysnzPoQYpNMGtWpoPt6GAR';
const SOLANA_RPC      = process.env.SOLANA_RPC      || 'https://api.mainnet-beta.solana.com';
const FRONTEND_URL    = process.env.FRONTEND_URL    || '*';
const ADMIN_SECRET    = process.env.ADMIN_SECRET    || 'velvetace123';

/* ══════ IN-MEMORY DATABASE (no native deps needed) ══════
   Data survives as long as server runs.
   For persistence across restarts, Railway Volume can be added later.
═══════════════════════════════════════════════════════════ */
const DB = {
  players:    new Map(), // sol_address → player object
  deposits:   new Map(), // tx_sig → deposit object
  seenSigs:   new Set(), // already processed tx signatures
  priceCache: { price_eur: 0, change_24h: 0, updated_at: null },
};

function getPlayer(sol_address) {
  return DB.players.get(sol_address) || null;
}

function upsertPlayer(sol_address) {
  if (!DB.players.has(sol_address)) {
    DB.players.set(sol_address, {
      id:          uuidv4(),
      sol_address,
      balance_eur: 0,
      total_won:   0,
      total_lost:  0,
      transactions: [],
      created_at:  new Date().toISOString(),
    });
    console.log(`[DB] New player: ${sol_address}`);
  }
  return DB.players.get(sol_address);
}

function addTransaction(sol_address, type, amount_eur, description) {
  const player = getPlayer(sol_address);
  if (!player) return;
  player.transactions.unshift({
    id:          uuidv4(),
    type,
    amount_eur,
    description,
    created_at:  new Date().toISOString(),
  });
  if (player.transactions.length > 50) player.transactions.pop();
}

/* ══════ SOLANA ══════ */
const connection      = new Connection(SOLANA_RPC, 'confirmed');
const casinoPublicKey = new PublicKey(CASINO_SOL_ADDR);

/* ══════ SOL PRICE ══════ */
async function fetchAndCachePrice() {
  try {
    const res  = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=eur&include_24hr_change=true');
    const data = await res.json();
    DB.priceCache.price_eur  = data.solana.eur;
    DB.priceCache.change_24h = data.solana.eur_24h_change;
    DB.priceCache.updated_at = new Date().toISOString();
    console.log(`[Price] SOL = €${data.solana.eur.toFixed(2)}`);
  } catch(e) {
    console.error('[Price] Error:', e.message);
  }
}

/* ══════ DEPOSIT WATCHER ══════ */
async function watchDeposits() {
  try {
    const sigs = await connection.getSignaturesForAddress(casinoPublicKey, { limit: 25 });

    for (const sigInfo of sigs) {
      const sig = sigInfo.signature;
      if (DB.seenSigs.has(sig)) continue;
      DB.seenSigs.add(sig);

      const tx = await connection.getParsedTransaction(sig, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0,
      });

      if (!tx || tx.meta?.err) continue;

      for (const ix of tx.transaction.message.instructions) {
        if (ix.program !== 'system' || ix.parsed?.type !== 'transfer') continue;

        const dest      = ix.parsed.info.destination;
        const source    = ix.parsed.info.source;
        const lamports  = ix.parsed.info.lamports;

        if (dest !== CASINO_SOL_ADDR) continue;

        const solAmount = lamports / LAMPORTS_PER_SOL;
        if (solAmount < 0.001) continue;

        // Idempotency check
        if (DB.deposits.has(sig)) continue;

        const solPrice  = DB.priceCache.price_eur || 0;
        const eurAmount = solAmount * solPrice;

        const player = upsertPlayer(source);
        player.balance_eur += eurAmount;

        DB.deposits.set(sig, {
          id: uuidv4(), player_sol: source, tx_sig: sig,
          sol_amount: solAmount, eur_amount: eurAmount,
          sol_price: solPrice, created_at: new Date().toISOString(),
        });

        addTransaction(source, 'deposit',
          eurAmount,
          `⬇ ${solAmount.toFixed(4)} SOL eingelegt (@€${solPrice.toFixed(2)})`
        );

        console.log(`[Deposit] ${source} → ${solAmount.toFixed(4)} SOL = €${eurAmount.toFixed(2)} | tx: ${sig.slice(0,16)}…`);
      }
    }
  } catch(e) {
    console.error('[Watcher] Error:', e.message);
  }
}

/* ══════ EXPRESS ══════ */
const app = express();
app.use(cors({ origin: FRONTEND_URL }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/* Health */
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', casino_address: CASINO_SOL_ADDR, players: DB.players.size });
});

/* SOL price */
app.get('/api/price/sol', (req, res) => {
  res.json(DB.priceCache);
});

/* Login / register */
app.post('/api/player/login', (req, res) => {
  const { sol_address } = req.body;
  if (!sol_address || sol_address.length < 32)
    return res.status(400).json({ error: 'Invalid sol_address' });

  const player = upsertPlayer(sol_address);
  res.json({ player, transactions: player.transactions });
});

/* Get player */
app.get('/api/player/:sol_address', (req, res) => {
  const player = getPlayer(req.params.sol_address);
  if (!player) return res.status(404).json({ error: 'Not found' });
  res.json({ player, transactions: player.transactions });
});

/* Update balance after game round */
app.post('/api/player/:sol_address/balance', (req, res) => {
  const { delta_eur, description, type } = req.body;
  const player = getPlayer(req.params.sol_address);
  if (!player) return res.status(404).json({ error: 'Not found' });

  player.balance_eur = Math.max(0, player.balance_eur + delta_eur);
  if (delta_eur > 0) player.total_won  += delta_eur;
  else               player.total_lost += Math.abs(delta_eur);

  addTransaction(req.params.sol_address, type || 'game', delta_eur, description || '');
  res.json({ player });
});

/* Admin */
app.get('/api/admin/players', (req, res) => {
  if (req.headers['x-admin-secret'] !== ADMIN_SECRET)
    return res.status(403).json({ error: 'Forbidden' });
  res.json({ players: [...DB.players.values()] });
});

/* ══════ CRON ══════ */
cron.schedule('*/60 * * * * *', fetchAndCachePrice);   // price every 60s
cron.schedule('*/15 * * * * *', watchDeposits);         // deposits every 15s

/* ══════ START ══════ */
app.listen(PORT, async () => {
  console.log(`\n♠  VELVET ACE BACKEND — port ${PORT}`);
  console.log(`   Casino SOL: ${CASINO_SOL_ADDR}`);
  await fetchAndCachePrice();
  await watchDeposits();
  console.log('   Watching blockchain every 15s...\n');
});
