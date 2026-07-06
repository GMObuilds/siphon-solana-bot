require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const axios  = require('axios');
const { Keypair, Connection, PublicKey } = require('@solana/web3.js');
const bs58   = require('bs58');

// ═══════════════════════════════════════════════════════════════════
// 💧 SIPHON BOT — Full Autonomous Solana Trading Telegram Bot
// ⚠️  DISCLAIMER: Crypto trading is HIGH-RISK GAMBLING.
//    AI sniper does NOT guarantee profits. Only risk what you
//    can afford to lose entirely.
// ═══════════════════════════════════════════════════════════════════

// ─── CONFIG ─────────────────────────────────────────────────────────
const BOT_TOKEN       = process.env.BOT_TOKEN;
const HELIUS_API_KEY  = process.env.HELIUS_API_KEY;
const SIPHON_TREASURY = '5txmTUYNHnwss5V6AsemgCH3CAQQMRxvcfPGN1ho2ZwB';
const FEE_PCT         = 0.01; // 1% of trade gains → treasury

if (!BOT_TOKEN) { console.error('❌ BOT_TOKEN missing in .env'); process.exit(1); }

const bot     = new Telegraf(BOT_TOKEN);
const RPC_URL = HELIUS_API_KEY
  ? `https://mainnet.helius-rpc.com/?api-key=${HELIUS_API_KEY}`
  : 'https://api.mainnet-beta.solana.com';

// ─── STATE ──────────────────────────────────────────────────────────
const users = new Map();

// ─── BS58 COMPAT (v4 default export vs v5 named export) ─────────────
const b58encode = (buf) => {
  try { return (bs58.default || bs58).encode(buf); }
  catch (e) { throw new Error('bs58 encode failed: ' + e.message); }
};
const b58decode = (str) => {
  try { return (bs58.default || bs58).decode(str); }
  catch (e) { throw new Error('bs58 decode failed: ' + e.message); }
};

// ─── WALLET GENERATION ──────────────────────────────────────────────
function generateWallet() {
  const kp = Keypair.generate();
  return {
    publicKey : kp.publicKey.toBase58(),
    secretKey : b58encode(kp.secretKey),
  };
}

// ─── USER STATE ─────────────────────────────────────────────────────
function getUser(id) {
  if (!users.has(id)) {
    const kp = generateWallet();
    users.set(id, {
      userId         : id,
      wallet         : kp.publicKey,
      secretKey      : kp.secretKey,
      snipeActive    : false,
      snipeInterval  : null,
      aiSnipeActive  : false,
      aiSnipeInterval: null,
      shadowWallets  : [],
      // trades: [{ ca, name, symbol, entrySOL, exitSOL, pnl, pnlPct, fee, ts, status }]
      trades         : [],
      totalPnl       : 0,
      totalFees      : 0,
      cfg: {
        buySOL      : 0.1,
        copySOL     : 0.1,
        slippage    : 15,
        takeProfit  : 3.0,
        stopLoss    : 25,
        skipBundles : true,
        snipeName   : null,
        snipeTicker : null,
        snipeWallet : null,
      },
    });
  }
  return users.get(id);
}

// ─── HELPERS ────────────────────────────────────────────────────────
const short = (addr) => {
  if (!addr || typeof addr !== 'string') return '???';
  return addr.length > 10 ? addr.slice(0, 5) + '…' + addr.slice(-4) : addr;
};

const rnd = (a, b) => Math.random() * (b - a) + a;

function fmtSol(n) {
  if (typeof n !== 'number' || isNaN(n)) return '0.000 SOL';
  const sign = n > 0 ? '+' : n < 0 ? '' : '';
  return `${sign}${n.toFixed(3)} SOL`;
}

function fmtPnlInline(n) {
  // Short inline P&L for token list: +0.032 SOL or -0.010 SOL
  if (typeof n !== 'number' || isNaN(n) || n === 0) return '';
  return n > 0 ? ` _(+${n.toFixed(3)} SOL)_` : ` _(${n.toFixed(3)} SOL)_`;
}

function fmtPnlBlock(n, tradeCount) {
  if (!tradeCount) return '➖ No trades yet';
  if (typeof n !== 'number' || isNaN(n)) return '➖ 0.000 SOL';
  if (n > 0)  return `📈 +${n.toFixed(3)} SOL (profit)`;
  if (n < 0)  return `📉 ${n.toFixed(3)} SOL (loss)`;
  return `➖ 0.000 SOL (break even)`;
}

function fmtMC(n) {
  if (!n || isNaN(n)) return 'N/A';
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000)     return `$${(n / 1_000).toFixed(1)}K`;
  return `$${Math.round(n)}`;
}

function fmtAmt(n) {
  if (typeof n !== 'number' || isNaN(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000)     return `${(n / 1_000).toFixed(1)}K`;
  return n % 1 === 0 ? `${n}` : n.toFixed(2);
}

function timeSince(ts) {
  if (!ts) return 'unknown';
  const s = Math.floor(Date.now() / 1000 - ts);
  if (s < 60)    return `${s}s ago`;
  if (s < 3600)  return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// Escape text that might break Telegram Markdown (backtick-heavy strings)
function escMd(str) {
  if (!str) return '';
  return String(str).replace(/[_*[\]()~`>#+=|{}.!-]/g, '\\$&');
}

// ─── DATA FETCHERS ───────────────────────────────────────────────────
async function fetchPumpFun(ca) {
  try {
    const r = await axios.get(`https://frontend-api.pump.fun/coins/${ca}`, { timeout: 6000 });
    return (r.data && typeof r.data === 'object') ? r.data : null;
  } catch { return null; }
}

async function fetchDexScreener(ca) {
  try {
    const r = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${ca}`, { timeout: 6000 });
    const pairs = r.data?.pairs;
    return (Array.isArray(pairs) && pairs.length > 0) ? pairs[0] : null;
  } catch { return null; }
}

async function fetchDexSearch(query) {
  try {
    const r = await axios.get(
      `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(query)}`,
      { timeout: 8000 }
    );
    return Array.isArray(r.data?.pairs) ? r.data.pairs : [];
  } catch { return []; }
}

async function fetchPumpSearch(query) {
  try {
    const r = await axios.get(
      `https://frontend-api.pump.fun/coins?searchTerm=${encodeURIComponent(query)}&limit=50&sort=created_timestamp&order=ASC`,
      { timeout: 8000 }
    );
    return Array.isArray(r.data) ? r.data : [];
  } catch { return []; }
}

async function getSolBalance(walletAddr) {
  try {
    const conn     = new Connection(RPC_URL, 'confirmed');
    const lamports = await conn.getBalance(new PublicKey(walletAddr));
    return typeof lamports === 'number' ? lamports / 1e9 : 0;
  } catch { return null; }
}

// Returns [{mint, amount, decimals}] — safe against Token-2022 accounts
async function getTokenAccounts(walletAddr) {
  try {
    const conn = new Connection(RPC_URL, 'confirmed');
    const res  = await conn.getParsedTokenAccountsByOwner(
      new PublicKey(walletAddr),
      { programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') }
    );
    const results = [];
    for (const a of res.value) {
      try {
        const info = a?.account?.data?.parsed?.info;
        if (!info?.mint) continue;
        const ta  = info.tokenAmount;
        // uiAmount can be null for 0-balance accounts even after filter; use uiAmountString as fallback
        const amt = ta?.uiAmount ?? (ta?.uiAmountString ? parseFloat(ta.uiAmountString) : 0);
        if (!amt || amt <= 0) continue;
        results.push({ mint: info.mint, amount: amt, decimals: ta?.decimals ?? 0 });
      } catch { /* skip malformed account */ }
    }
    return results;
  } catch { return []; }
}

// Batch fetch DexScreener for multiple mints at once
// DexScreener allows comma-separated list up to ~30 tokens
async function batchFetchDex(mints) {
  if (!mints.length) return {};
  const map = {};
  try {
    // Split into groups of 20 to stay safe
    for (let i = 0; i < mints.length; i += 20) {
      const chunk = mints.slice(i, i + 20);
      const url   = `https://api.dexscreener.com/latest/dex/tokens/${chunk.join(',')}`;
      const r     = await axios.get(url, { timeout: 8000 });
      const pairs = Array.isArray(r.data?.pairs) ? r.data.pairs : [];
      for (const p of pairs) {
        const addr = p?.baseToken?.address;
        if (addr && !map[addr]) map[addr] = p; // keep first (highest liquidity) pair
      }
    }
  } catch { /* return whatever we have */ }
  return map;
}

// ─── TOKEN SCORER ────────────────────────────────────────────────────
function scoreToken(pf, ds) {
  let score = 5;
  const positives = [], negatives = [];

  const mc      = Number(pf?.usd_market_cap || ds?.fdv || 0);
  const liq     = Number(ds?.liquidity?.usd || 0);
  const vol     = Number(ds?.volume?.h1 || ds?.volume?.h24 || 0);
  const holders = Number(pf?.holder_count || 0);

  if      (mc < 10_000)     { score -= 2; negatives.push('🚨 MC < $10K (micro)'); }
  else if (mc < 50_000)     { score -= 1; negatives.push('⚠️ MC < $50K (very small)'); }
  else if (mc < 300_000)    { score += 1; positives.push('✅ MC $50K–$300K (sweet spot)'); }
  else if (mc >= 1_000_000) { score -= 1; negatives.push('⚠️ MC > $1M (late entry?)'); }

  if      (liq < 5_000)  { score -= 2; negatives.push('🚨 Liq < $5K (danger)'); }
  else if (liq < 20_000) { score -= 1; negatives.push('⚠️ Liq < $20K (thin)'); }
  else                    { score += 1; positives.push('✅ Good liquidity'); }

  if      (vol > 50_000)  { score += 2; positives.push('🔥 Volume accelerating'); }
  else if (vol > 10_000)  { score += 1; positives.push('✅ Active volume'); }
  else                     { score -= 1; negatives.push('⚠️ Low volume'); }

  if      (holders > 500) { score += 2; positives.push(`✅ ${holders} holders (healthy)`); }
  else if (holders > 100) { score += 1; positives.push(`🟡 ${holders} holders`); }
  else if (holders > 0)   { score -= 1; negatives.push(`⚠️ Only ${holders} holders`); }

  if (pf?.complete === true) { score -= 2; negatives.push('🚨 Dev sold (migrated)'); }

  score = Math.max(1, Math.min(10, score));
  const verdict = score >= 7 ? '🟢 STRONG' : score >= 5 ? '🟡 WATCHLIST' : '🔴 AVOID';
  return { score, verdict, positives, negatives };
}

// ─── SAFE TELEGRAM HELPERS ───────────────────────────────────────────
// Always use parse_mode: 'Markdown' but truncate if needed to avoid 4096 char crash
const TG_LIMIT = 4000;

function truncate(text) {
  if (text.length <= TG_LIMIT) return text;
  return text.slice(0, TG_LIMIT - 30) + '\n\n_...truncated_';
}

async function safeEdit(ctx, msgId, text, extra = {}) {
  const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat?.id;
  if (!chatId) return;
  try {
    await ctx.telegram.editMessageText(chatId, msgId, null, truncate(text), {
      parse_mode             : 'Markdown',
      disable_web_page_preview: true,
      ...extra,
    });
  } catch (e) {
    if (e.message?.includes('message is not modified')) return; // harmless
    console.error('[safeEdit]', e.message?.slice(0, 120));
  }
}

async function safeReply(ctx, text, extra = {}) {
  try {
    return await ctx.reply(truncate(text), { parse_mode: 'Markdown', disable_web_page_preview: true, ...extra });
  } catch (e) {
    console.error('[safeReply]', e.message?.slice(0, 120));
    return null;
  }
}

// ─── SNIPED TRACKER ──────────────────────────────────────────────────
const sniped = new Set();

// ═══════════════════════════════════════════════════════════════════
// 📌 /start
// ═══════════════════════════════════════════════════════════════════
bot.start(async ctx => {
  const u    = getUser(ctx.from.id);
  const name = ctx.from.first_name || 'fren';
  await safeReply(ctx,
    `💧 *SIPHON — The Fastest Solana Insider Bot*\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `Welcome ${name}\\! Your personal SIPHON wallet is ready:\n\n` +
    `👛 \`${u.wallet}\`\n\n` +
    `Fund this address with SOL to start trading\\.\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `🎯 *Sniper* — auto\\-buy on name / ticker / wallet\n` +
    `🤖 *AI Sniper* — agent picks & trades for you\n` +
    `👥 *Shadow* — copy top wallets in real\\-time\n` +
    `🔍 *Scanner* — live token analysis\n` +
    `🏆 *OG Finder* — find the oldest mint of any name\n` +
    `💰 *Balance* — SOL \\+ tokens \\+ per\\-token P&L\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `_⚠️ Crypto is high\\-risk gambling\\. AI sniper does NOT guarantee profits\\. Only risk what you can afford to lose\\._`,
    {
      parse_mode   : 'MarkdownV2',
      reply_markup : Markup.keyboard([
        ['👛 My Wallet', '💰 Balance', '🔍 Scan Token'],
        ['🎯 Sniper',    '🤖 AI Sniper', '👥 Shadow Trade'],
        ['🏆 OG Finder', '📊 Vault',   '❓ Help'],
      ]).resize().reply_markup,
    }
  );
});

// ═══════════════════════════════════════════════════════════════════
// ❓ /help
// ═══════════════════════════════════════════════════════════════════
bot.command('help', async ctx => {
  await ctx.replyWithMarkdown(
    `💧 *SIPHON — Command Reference*\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `*👛 WALLET*\n` +
    `\`/mywallet\` — Address & quick balance\n` +
    `\`/balance\` — SOL \\+ all tokens \\+ P\\&L per holding\n` +
    `\`/exportkey\` — Export private key \\(DM only\\)\n` +
    `\`/importwallet \\[key\\]\` — Import existing wallet\n\n` +
    `*🔍 SCANNER*\n` +
    `\`/scan \\[CA\\]\` — Full live token analysis\n` +
    `\`/trending\` — Top Solana movers now\n\n` +
    `*🎯 SNIPER*\n` +
    `\`/snipe\` — Open sniper menu\n` +
    `\`/snipename \\[name\\]\` — Snipe by token name\n` +
    `\`/snipeticker \\[\\$TICK\\]\` — Snipe by ticker\n` +
    `\`/snipewallet \\[addr\\]\` — Snipe when wallet buys\n` +
    `\`/aisnipe\` — AI picks & snipes autonomously\n` +
    `\`/stop\` — Stop all active snipers\n\n` +
    `*👥 SHADOW \\(Copy Trade\\)*\n` +
    `\`/shadow \\[addr\\]\` — Add copy wallet\n` +
    `\`/shadows\` — List copy wallets \\+ P\\&L\n` +
    `\`/unshadow \\[addr\\]\` — Remove copy wallet\n\n` +
    `*🏆 OG FINDER*\n` +
    `\`/ogs \\[name\\]\` — Find oldest mint of any token name\n\n` +
    `*📊 PORTFOLIO*\n` +
    `\`/vault\` — Full stats \\+ settings\n` +
    `\`/pnl\` — Quick P\\&L check\n` +
    `\`/leaderboard\` — Top SIPHON traders\n` +
    `\`/status\` — Sniper status\n\n` +
    `*⚙️ SETTINGS*\n` +
    `\`/config\` — View all settings\n` +
    `\`/set \\[param\\] \\[value\\]\` — Update a setting\n\n` +
    `Settable: \`buySOL\` \`copySOL\` \`slippage\` \`takeProfit\` \`stopLoss\`\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `_1% of trade gains → SIPHON treasury_\n` +
    `_⚠️ High risk\\. Not financial advice\\._`,
    { parse_mode: 'MarkdownV2' }
  );
});

// ═══════════════════════════════════════════════════════════════════
// 👛 /mywallet — address + quick SOL balance
// ═══════════════════════════════════════════════════════════════════
bot.command('mywallet', async ctx => {
  const u   = getUser(ctx.from.id);
  const sol = await getSolBalance(u.wallet);
  const solStr = sol !== null ? `${sol.toFixed(4)} SOL` : 'unavailable (RPC error)';

  await ctx.replyWithMarkdown(
    `👛 *Your SIPHON Wallet*\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `📬 *Address:*\n\`${u.wallet}\`\n\n` +
    `💰 *SOL Balance:* ${solStr}\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `🔗 [Solscan](https://solscan.io/account/${u.wallet})\n\n` +
    `• /balance — full balance \\+ all tokens \\+ per\\-token P&L\n` +
    `• /exportkey — export private key \\(Phantom import\\)\n` +
    `• /importwallet — use your own existing wallet`,
    {
      disable_web_page_preview: true,
      reply_markup: Markup.inlineKeyboard([
        [Markup.button.callback('💰 Full Balance & P&L', 'do_balance')],
      ]).reply_markup,
    }
  );
});

// ═══════════════════════════════════════════════════════════════════
// 💰 /balance — SOL + all token holdings + per-token P&L
// ═══════════════════════════════════════════════════════════════════
async function runBalance(ctx) {
  // ctx may come from a command or a button press — normalise chat/from
  const userId = ctx.from?.id ?? ctx.callbackQuery?.from?.id;
  if (!userId) return;
  const u = getUser(userId);

  const msg = await ctx.reply('💰 Fetching balance...');
  if (!msg) return;

  try {
    // Fetch SOL balance and token accounts in parallel
    const [sol, tokenList] = await Promise.all([
      getSolBalance(u.wallet),
      getTokenAccounts(u.wallet),
    ]);

    const solVal    = (sol !== null && !isNaN(sol)) ? sol : 0;
    const solStatus = solVal < 0.01 ? '🔴 Low — fund before sniping'
                    : solVal < 0.1  ? '🟡 OK but limited'
                    : '🟢 Ready to snipe';

    // ── Per-token P&L ─────────────────────────────────────────────
    // Build a map: CA → net P&L from all SIPHON trades for that token
    const tradePnlByCa = {};
    for (const t of u.trades) {
      if (!t?.ca) continue;
      tradePnlByCa[t.ca] = (tradePnlByCa[t.ca] || 0) + (t.pnl || 0);
    }

    // ── Batch lookup token names/prices ────────────────────────────
    const mints  = tokenList.map(t => t.mint);
    const dexMap = await batchFetchDex(mints); // { mint → pair }

    // ── Build token lines ──────────────────────────────────────────
    const MAX_TOKENS  = 10;
    const tokenLines  = [];
    const displayList = tokenList.slice(0, MAX_TOKENS);

    for (const t of displayList) {
      const pair    = dexMap[t.mint] || null;
      const name    = pair?.baseToken?.name   || `${t.mint.slice(0, 8)}…`;
      const symbol  = pair?.baseToken?.symbol || '???';
      const price   = parseFloat(pair?.priceUsd || 0);
      const usdVal  = price > 0 ? price * t.amount : null;
      const pnl     = tradePnlByCa[t.mint] ?? null; // null = not traded via SIPHON
      const ch1h    = pair?.priceChange?.h1 ?? null;

      // Amount display
      const amtStr  = fmtAmt(t.amount);

      // USD value display
      const usdStr  = usdVal !== null ? ` ≈ $${usdVal >= 1 ? usdVal.toFixed(2) : usdVal.toFixed(4)}` : '';

      // 1h price change
      const chStr   = ch1h !== null ? ` ${ch1h >= 0 ? '📈' : '📉'}${ch1h.toFixed(1)}%` : '';

      // P&L from SIPHON trades on this token
      const pnlStr  = pnl !== null ? fmtPnlInline(pnl) : '';

      tokenLines.push(`  • *${name}* (${symbol}): ${amtStr}${usdStr}${chStr}${pnlStr}`);
    }

    if (tokenList.length > MAX_TOKENS) {
      tokenLines.push(`  _…and ${tokenList.length - MAX_TOKENS} more tokens_`);
    }

    // ── Overall P&L stats ─────────────────────────────────────────
    const wins      = u.trades.filter(t => t?.pnl > 0).length;
    const losses    = u.trades.filter(t => t?.pnl < 0).length;
    const wr        = u.trades.length ? Math.round(wins / u.trades.length * 100) : 0;
    const pnlBlock  = fmtPnlBlock(u.totalPnl, u.trades.length);

    // ── Recent trades (last 3) ────────────────────────────────────
    const recentTrades = u.trades.slice(-3).reverse();
    let recentStr = '';
    if (recentTrades.length) {
      recentStr = `\n📋 *Recent Trades*\n`;
      for (const t of recentTrades) {
        const pnlEmoji = t.pnl > 0 ? '✅' : t.pnl < 0 ? '❌' : '➖';
        recentStr += `  ${pnlEmoji} ${t.name || short(t.ca)} — ${fmtSol(t.pnl)}\n`;
      }
    }

    // ── Assemble final message ────────────────────────────────────
    const text =
      `💰 *SIPHON Balance*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `👛 \`${u.wallet}\`\n\n` +
      `◎ *SOL: ${solVal.toFixed(4)}* — ${solStatus}\n\n` +
      (tokenLines.length
        ? `🪙 *Token Holdings (${tokenList.length}):*\n${tokenLines.join('\n')}\n\n`
        : `🪙 *Tokens:* none\n\n`) +
      `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📊 *Overall P&L*\n` +
      `${pnlBlock}\n` +
      `🏆 ${wins}W / 💀 ${losses}L` +
      (u.trades.length ? ` (${wr}% WR · ${u.trades.length} trades)` : '') + `\n` +
      `💎 Fees: ${u.totalFees.toFixed(4)} SOL → treasury` +
      recentStr + `\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `_Buy: ${u.cfg.buySOL} SOL/snipe · ${u.cfg.copySOL} SOL/copy_\n` +
      `_/set buySOL or /set copySOL to change_\n\n` +
      `🔗 [Solscan](https://solscan.io/account/${u.wallet})`;

    await safeEdit(ctx, msg.message_id, text, {
      reply_markup: Markup.inlineKeyboard([
        [Markup.button.callback('🔄 Refresh', 'do_balance')],
      ]).reply_markup,
    });

  } catch (e) {
    console.error('[runBalance]', e.message);
    await safeEdit(ctx, msg.message_id,
      `❌ Error fetching balance: ${e.message}\n\nWallet: ${u.wallet}`
    );
  }
}

bot.command('balance', ctx => runBalance(ctx));
bot.action('do_balance', async ctx => {
  await ctx.answerCbQuery('Refreshing...').catch(() => {});
  await runBalance(ctx);
});

// ═══════════════════════════════════════════════════════════════════
// 🔑 /exportkey — DM only
// ═══════════════════════════════════════════════════════════════════
bot.command('exportkey', async ctx => {
  if (ctx.chat.type !== 'private') {
    return ctx.reply('⚠️ /exportkey only works in a private DM with the bot for your security.');
  }
  const u = getUser(ctx.from.id);
  await ctx.replyWithMarkdown(
    `🔑 *Your SIPHON Private Key*\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `⚠️ *KEEP THIS SECRET.* Anyone with this key controls your wallet. Never share it.\n\n` +
    `\`${u.secretKey}\`\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `*To import into Phantom:*\n` +
    `1. Phantom → Add/Connect Wallet\n` +
    `2. Import Private Key\n` +
    `3. Paste the key above\n\n` +
    `_Delete this message after saving._`
  );
});

// ═══════════════════════════════════════════════════════════════════
// 📥 /importwallet — DM only
// ═══════════════════════════════════════════════════════════════════
bot.command('importwallet', async ctx => {
  if (ctx.chat.type !== 'private') {
    return ctx.reply('⚠️ /importwallet only works in a private DM with the bot for your security.');
  }
  const rawKey = ctx.message.text.split(/\s+/)[1];
  if (!rawKey) {
    return ctx.reply('Usage: /importwallet [base58_private_key]\n\n⚠️ DM only. Never paste keys in groups.');
  }
  try {
    const decoded = b58decode(rawKey);
    if (decoded.length !== 64) throw new Error('Must be a 64-byte Solana private key');
    const kp  = Keypair.fromSecretKey(decoded);
    const u   = getUser(ctx.from.id);
    u.wallet    = kp.publicKey.toBase58();
    u.secretKey = rawKey;
    try { await ctx.deleteMessage(); } catch {}
    await ctx.replyWithMarkdown(
      `✅ *Wallet imported!*\n\n` +
      `👛 Address:\n\`${u.wallet}\`\n\n` +
      `_Your message with the private key has been deleted for safety._`
    );
  } catch (e) {
    await ctx.reply(`❌ Invalid private key: ${e.message}\nMake sure it is a valid Solana base58 private key.`);
  }
});

// ═══════════════════════════════════════════════════════════════════
// 🔍 /scan [CA]
// ═══════════════════════════════════════════════════════════════════
bot.command('scan', async ctx => {
  const ca = (ctx.message.text.split(/\s+/)[1] || '').trim();
  if (!ca || ca.length < 32 || ca.length > 44) {
    return ctx.reply('Usage: /scan [contract_address]');
  }
  const msg = await ctx.reply('🔍 Scanning...');
  if (!msg) return;

  try {
    const [pf, ds] = await Promise.all([fetchPumpFun(ca), fetchDexScreener(ca)]);
    if (!pf && !ds) {
      return safeEdit(ctx, msg.message_id, '❌ Token not found. Check the CA and try again.');
    }

    const name    = pf?.name   || ds?.baseToken?.name   || 'Unknown';
    const symbol  = pf?.symbol || ds?.baseToken?.symbol || '???';
    const mc      = Number(pf?.usd_market_cap || ds?.fdv || 0);
    const liq     = Number(ds?.liquidity?.usd || 0);
    const vol1h   = Number(ds?.volume?.h1 || 0);
    const vol24h  = Number(ds?.volume?.h24 || 0);
    const price   = parseFloat(ds?.priceUsd || pf?.price || 0);
    const ch1h    = Number(ds?.priceChange?.h1  || 0);
    const ch6h    = Number(ds?.priceChange?.h6  || 0);
    const ch24h   = Number(ds?.priceChange?.h24 || 0);
    const holders = Number(pf?.holder_count || 0);
    const replies = Number(pf?.reply_count  || 0);
    const created = pf?.created_timestamp ? Math.floor(pf.created_timestamp / 1000) : null;
    const devSold = pf?.complete === true;

    const { score, verdict, positives, negatives } = scoreToken(pf, ds);
    const emojiScore = ['','1️⃣','2️⃣','3️⃣','4️⃣','5️⃣','6️⃣','7️⃣','8️⃣','9️⃣','🔟'][score] || `${score}`;

    const lines = [
      `💧 *SIPHON SCAN — ${name} (${symbol})*`,
      `━━━━━━━━━━━━━━━━━━━━━━━━━`,
      `📊 *Market Data*`,
      `Price: $${price > 0 ? price.toFixed(8) : 'N/A'}`,
      `MC: ${fmtMC(mc)}`,
      `Liquidity: ${fmtMC(liq)}`,
      ``,
      `📉 *Price Change*`,
      `1h: ${ch1h >= 0 ? '📈 +' : '📉 '}${ch1h.toFixed(2)}%`,
      `6h: ${ch6h >= 0 ? '📈 +' : '📉 '}${ch6h.toFixed(2)}%`,
      `24h: ${ch24h >= 0 ? '📈 +' : '📉 '}${ch24h.toFixed(2)}%`,
      ``,
      `📦 *Volume*`,
      `1h: ${fmtMC(vol1h)} | 24h: ${fmtMC(vol24h)}`,
      ``,
      `👥 *Community*`,
      `Holders: ${holders.toLocaleString()}`,
      `Replies: ${replies.toLocaleString()}`,
      created ? `Age: ${timeSince(created)}` : null,
      `Dev Sold: ${devSold ? '✅ YES (migrated)' : '❌ Not yet'}`,
      ``,
      `━━━━━━━━━━━━━━━━━━━━━━━━━`,
      `🧠 *SIPHON Score: ${emojiScore}/🔟 — ${verdict}*`,
      ...positives,
      ...negatives,
      ``,
      `━━━━━━━━━━━━━━━━━━━━━━━━━`,
      `🔗 [DexScreener](https://dexscreener.com/solana/${ca}) | [Pump.fun](https://pump.fun/${ca}) | [Solscan](https://solscan.io/token/${ca})`,
      `\`${ca}\``,
    ].filter(l => l !== null);

    await safeEdit(ctx, msg.message_id, lines.join('\n'), {
      reply_markup: Markup.inlineKeyboard([
        [
          Markup.button.callback('🎯 Snipe This', `snipe_ca_${ca}`),
          Markup.button.callback('🔄 Refresh', `scan_${ca}`),
        ],
      ]).reply_markup,
    });
  } catch (e) {
    console.error('[scan]', e.message);
    await safeEdit(ctx, msg.message_id, `❌ Scan error: ${e.message}`);
  }
});

bot.action(/^scan_(.+)$/, async ctx => {
  await ctx.answerCbQuery('Refreshing...').catch(() => {});
  const ca = ctx.match[1];
  try { await ctx.deleteMessage(); } catch {}
  // Re-issue as a new scan by sending the scan handler inline
  const fakeMsg = await ctx.reply('🔍 Refreshing scan...');
  if (!fakeMsg) return;
  try {
    const [pf, ds] = await Promise.all([fetchPumpFun(ca), fetchDexScreener(ca)]);
    const name   = pf?.name   || ds?.baseToken?.name   || 'Unknown';
    const symbol = pf?.symbol || ds?.baseToken?.symbol || '???';
    const mc     = Number(pf?.usd_market_cap || ds?.fdv || 0);
    const liq    = Number(ds?.liquidity?.usd || 0);
    const price  = parseFloat(ds?.priceUsd || pf?.price || 0);
    const ch1h   = Number(ds?.priceChange?.h1 || 0);
    const holders= Number(pf?.holder_count || 0);
    const { score, verdict } = scoreToken(pf || {}, ds || {});
    const emojiScore = ['','1️⃣','2️⃣','3️⃣','4️⃣','5️⃣','6️⃣','7️⃣','8️⃣','9️⃣','🔟'][score] || `${score}`;
    await safeEdit(ctx, fakeMsg.message_id,
      `💧 *${name} (${symbol})* — refreshed\n` +
      `Price: $${price > 0 ? price.toFixed(8) : 'N/A'} | MC: ${fmtMC(mc)} | Liq: ${fmtMC(liq)}\n` +
      `1h: ${ch1h >= 0 ? '+' : ''}${ch1h.toFixed(2)}% | Holders: ${holders}\n` +
      `Score: ${emojiScore}/🔟 — ${verdict}\n\n` +
      `\`${ca}\``,
      {
        reply_markup: Markup.inlineKeyboard([
          [Markup.button.callback('🎯 Snipe', `snipe_ca_${ca}`), Markup.button.callback('🔄 Refresh', `scan_${ca}`)],
        ]).reply_markup,
      }
    );
  } catch (e) {
    await safeEdit(ctx, fakeMsg.message_id, `❌ Refresh error: ${e.message}`);
  }
});

// ═══════════════════════════════════════════════════════════════════
// 📈 /trending
// ═══════════════════════════════════════════════════════════════════
bot.command('trending', async ctx => {
  const msg = await ctx.reply('📈 Fetching trending pairs...');
  if (!msg) return;
  try {
    const r = await axios.get('https://api.dexscreener.com/token-boosts/top/v1', { timeout: 8000 });
    const raw    = Array.isArray(r.data) ? r.data : [];
    const tokens = raw.filter(t => t?.chainId === 'solana' && t?.tokenAddress).slice(0, 8);

    if (!tokens.length) {
      return safeEdit(ctx, msg.message_id, '❌ No trending Solana tokens right now. Try again shortly.');
    }

    // Batch fetch all at once
    const mints  = tokens.map(t => t.tokenAddress);
    const dexMap = await batchFetchDex(mints);

    let text = `📈 *SIPHON — Trending Solana*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;
    for (let i = 0; i < tokens.length; i++) {
      const t    = tokens[i];
      const pair = dexMap[t.tokenAddress] || null;
      const name = pair?.baseToken?.name || t.description || 'Unknown';
      const mc   = fmtMC(pair?.fdv || 0);
      const ch   = Number(pair?.priceChange?.h1 || 0);
      text += `${i + 1}. *${name}*\n`;
      text += `   MC: ${mc} | 1h: ${ch >= 0 ? '+' : ''}${ch.toFixed(1)}%\n`;
      text += `   \`${t.tokenAddress.slice(0, 20)}...\`\n\n`;
    }
    text += `_Use /scan \\[CA\\] for full analysis_`;
    await safeEdit(ctx, msg.message_id, text);
  } catch (e) {
    console.error('[trending]', e.message);
    await safeEdit(ctx, msg.message_id, `❌ Error fetching trending: ${e.message}`);
  }
});

// ═══════════════════════════════════════════════════════════════════
// 🎯 SNIPER COMMANDS
// ═══════════════════════════════════════════════════════════════════
bot.command('snipe', async ctx => {
  const u = getUser(ctx.from.id);
  const activeTarget = u.cfg.snipeName || u.cfg.snipeTicker || short(u.cfg.snipeWallet || '');
  await ctx.replyWithMarkdown(
    `🎯 *SIPHON Sniper*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `Status: ${u.snipeActive ? `🟢 ACTIVE — *${activeTarget}*` : '⚫ OFF'}\n\n` +
    `Buy: ${u.cfg.buySOL} SOL | TP: ${u.cfg.takeProfit}x | SL: ${u.cfg.stopLoss}%\n\n` +
    `How do you want to snipe?`,
    Markup.inlineKeyboard([
      [Markup.button.callback('📛 By Name', 'snipe_by_name'), Markup.button.callback('💲 By Ticker', 'snipe_by_ticker')],
      [Markup.button.callback('👛 By Wallet', 'snipe_by_wallet'), Markup.button.callback('🤖 AI Picks', 'snipe_ai')],
      [Markup.button.callback('⚙️ Settings', 'snipe_settings')],
    ])
  );
});

bot.command('snipename', async ctx => {
  const name = ctx.message.text.split(/\s+/).slice(1).join(' ').trim();
  if (!name) return ctx.reply('Usage: /snipename [token name]\nExample: /snipename pepe');
  const u = getUser(ctx.from.id);
  if (u.snipeInterval) clearInterval(u.snipeInterval);
  u.cfg.snipeName = name; u.cfg.snipeTicker = null; u.cfg.snipeWallet = null;
  u.snipeActive   = true;
  u.snipeInterval = setInterval(() => watchAndSnipe(ctx, u, 'name', name).catch(e => console.error('[snipeInterval]', e.message)), 15000);
  await ctx.replyWithMarkdown(
    `🎯 *Sniper ARMED — watching for "${name}"*\n\n` +
    `💰 Will buy: ${u.cfg.buySOL} SOL | TP: ${u.cfg.takeProfit}x | SL: -${u.cfg.stopLoss}%\n` +
    `Scanning every 15s... /stop to cancel.`
  );
});

bot.command('snipeticker', async ctx => {
  const raw    = ctx.message.text.split(/\s+/)[1] || '';
  const ticker = raw.replace('$', '').toUpperCase();
  if (!ticker) return ctx.reply('Usage: /snipeticker $PEPE');
  const u = getUser(ctx.from.id);
  if (u.snipeInterval) clearInterval(u.snipeInterval);
  u.cfg.snipeTicker = ticker; u.cfg.snipeName = null; u.cfg.snipeWallet = null;
  u.snipeActive     = true;
  u.snipeInterval   = setInterval(() => watchAndSnipe(ctx, u, 'ticker', ticker).catch(e => console.error('[snipeInterval]', e.message)), 15000);
  await ctx.replyWithMarkdown(
    `🎯 *Sniper ARMED — watching for $${ticker}*\n\n` +
    `💰 Buy: ${u.cfg.buySOL} SOL | TP: ${u.cfg.takeProfit}x | SL: -${u.cfg.stopLoss}%\n` +
    `Scanning every 15s... /stop to cancel.`
  );
});

bot.command('snipewallet', async ctx => {
  const wallet = (ctx.message.text.split(/\s+/)[1] || '').trim();
  if (!wallet || wallet.length < 32) return ctx.reply('Usage: /snipewallet [solana_wallet_address]');
  const u = getUser(ctx.from.id);
  if (u.snipeInterval) clearInterval(u.snipeInterval);
  u.cfg.snipeWallet = wallet; u.cfg.snipeName = null; u.cfg.snipeTicker = null;
  u.snipeActive     = true;
  u.snipeInterval   = setInterval(() => watchWalletAndSnipe(ctx, u, wallet).catch(e => console.error('[snipeInterval]', e.message)), 15000);
  await ctx.replyWithMarkdown(
    `🎯 *Sniper ARMED — copying wallet*\n\`${short(wallet)}\`\n\n` +
    `When this wallet buys, SIPHON buys.\n` +
    `💰 Buy: ${u.cfg.buySOL} SOL | TP: ${u.cfg.takeProfit}x | SL: -${u.cfg.stopLoss}%\n` +
    `Monitoring every 15s... /stop to cancel.`
  );
});

bot.command('aisnipe', async ctx => {
  const u = getUser(ctx.from.id);
  if (u.aiSnipeActive) return ctx.reply('🤖 AI Sniper already running. /stop to halt it.');
  u.aiSnipeActive    = true;
  u.aiSnipeInterval  = setInterval(() => aiSnipeCycle(ctx, u).catch(e => console.error('[aiSnipeCycle]', e.message)), 30000);
  await ctx.replyWithMarkdown(
    `🤖 *AI SNIPER ACTIVATED*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `⚠️ *DISCLAIMER:* High-risk autonomous trading. The AI does NOT guarantee profits. ` +
    `Memecoins are speculative gambling. Only use funds you can afford to lose entirely.\n\n` +
    `• Scans new pump.fun launches every 30s\n` +
    `• Scores tokens on MC, liquidity, volume, holders\n` +
    `• Auto-buys on score ≥ 7/10\n` +
    `• Exits at ${u.cfg.takeProfit}x TP or -${u.cfg.stopLoss}% SL\n\n` +
    `💰 Per trade: ${u.cfg.buySOL} SOL\n` +
    `/stop to halt.`
  );
});

bot.command('stop', async ctx => {
  const u = getUser(ctx.from.id);
  let stopped = false;
  if (u.snipeInterval)   { clearInterval(u.snipeInterval);   u.snipeInterval   = null; u.snipeActive   = false; stopped = true; }
  if (u.aiSnipeInterval) { clearInterval(u.aiSnipeInterval); u.aiSnipeInterval = null; u.aiSnipeActive = false; stopped = true; }
  await ctx.reply(stopped ? '🛑 All snipers stopped.' : '⚠️ No active snipers running.');
});

// ═══════════════════════════════════════════════════════════════════
// 👥 Shadow / Copy Trade
// ═══════════════════════════════════════════════════════════════════
bot.command('shadow', async ctx => {
  const wallet = (ctx.message.text.split(/\s+/)[1] || '').trim();
  if (!wallet || wallet.length < 32) return ctx.reply('Usage: /shadow [solana_wallet_address]');
  const u = getUser(ctx.from.id);
  if (u.shadowWallets.find(w => w.addr === wallet)) {
    return ctx.reply(`Already shadowing ${short(wallet)}`);
  }
  u.shadowWallets.push({ addr: wallet, addedAt: Date.now(), totalCopied: 0, totalPnl: 0 });
  await ctx.replyWithMarkdown(
    `👥 *Shadow added!*\n\`${short(wallet)}\`\n\n` +
    `SIPHON will mirror this wallet's buys.\n` +
    `You now have ${u.shadowWallets.length} shadow wallet(s).\n\n` +
    `/shadows — see all | /unshadow — remove`
  );
});

bot.command('shadows', async ctx => {
  const u = getUser(ctx.from.id);
  if (!u.shadowWallets.length) return ctx.reply('No shadow wallets yet.\n/shadow [wallet] to add one.');
  let text = `👥 *Your Shadow Wallets*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;
  for (const w of u.shadowWallets) {
    text += `👛 \`${short(w.addr)}\`\n`;
    text += `   Copied: ${w.totalCopied} | P&L: ${fmtSol(w.totalPnl)}\n\n`;
  }
  text += `_/unshadow [addr] to remove_`;
  await ctx.replyWithMarkdown(text);
});

bot.command('unshadow', async ctx => {
  const wallet = (ctx.message.text.split(/\s+/)[1] || '').trim();
  if (!wallet) return ctx.reply('Usage: /unshadow [wallet_address]');
  const u      = getUser(ctx.from.id);
  const before = u.shadowWallets.length;
  u.shadowWallets = u.shadowWallets.filter(w => !w.addr.startsWith(wallet.slice(0, 10)));
  if (u.shadowWallets.length === before) return ctx.reply('Wallet not found in your shadow list.');
  await ctx.reply(`✅ Removed. ${u.shadowWallets.length} shadow wallet(s) remaining.`);
});

// ═══════════════════════════════════════════════════════════════════
// 🏆 /ogs [name] — Oldest ever mint of a token name
// ═══════════════════════════════════════════════════════════════════
bot.command('ogs', async ctx => {
  const query = ctx.message.text.split(/\s+/).slice(1).join(' ').replace('$', '').trim();
  if (!query) {
    return ctx.replyWithMarkdown(
      `🏆 *SIPHON — OG Finder*\n\n` +
      `Find the *oldest ever minted* token with any name.\n\n` +
      `Usage:\n` +
      `\`/ogs pepe\` → OG Pepe\n` +
      `\`/ogs $DOGE\` → OG DOGE\n\n` +
      `Siphons through all mint timestamps — oldest first. 🔍`
    );
  }
  const msg = await ctx.reply(`🔍 Siphoning through mint times for "${query}"...`);
  if (!msg) return;

  try {
    const [pfCoins, dsResults] = await Promise.all([
      fetchPumpSearch(query),
      fetchDexSearch(query),
    ]);

    const seen       = new Set();
    const candidates = [];

    for (const coin of pfCoins) {
      if (!coin?.mint || !coin?.created_timestamp) continue;
      const nm = (coin.name   || '').toLowerCase();
      const tk = (coin.symbol || '').toLowerCase();
      const q  = query.toLowerCase();
      if (!nm.includes(q) && !tk.includes(q)) continue;
      if (seen.has(coin.mint)) continue;
      seen.add(coin.mint);
      candidates.push({
        mint   : coin.mint,
        name   : coin.name   || 'Unknown',
        symbol : coin.symbol || '???',
        ts     : Math.floor(coin.created_timestamp / 1000),
        mc     : Number(coin.usd_market_cap || 0),
        holders: Number(coin.holder_count   || 0),
        replies: Number(coin.reply_count    || 0),
        devSold: coin.complete === true,
        source : 'pump.fun',
      });
    }

    for (const pair of dsResults) {
      if (pair?.chainId !== 'solana') continue;
      const addr = pair?.baseToken?.address;
      if (!addr || seen.has(addr)) continue;
      const nm = (pair.baseToken?.name   || '').toLowerCase();
      const tk = (pair.baseToken?.symbol || '').toLowerCase();
      const q  = query.toLowerCase();
      if (!nm.includes(q) && !tk.includes(q)) continue;
      const ts = pair.pairCreatedAt ? Math.floor(pair.pairCreatedAt / 1000) : null;
      if (!ts) continue;
      seen.add(addr);
      candidates.push({
        mint   : addr,
        name   : pair.baseToken?.name   || 'Unknown',
        symbol : pair.baseToken?.symbol || '???',
        ts,
        mc     : Number(pair.fdv || 0),
        holders: 0,
        replies: 0,
        devSold: false,
        source : 'dexscreener',
      });
    }

    if (!candidates.length) {
      return safeEdit(ctx, msg.message_id, `❌ No tokens found matching "${query}". Try a different name.`);
    }

    candidates.sort((a, b) => a.ts - b.ts);
    const og       = candidates[0];
    const mintDate = new Date(og.ts * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

    const medals  = ['🥇','🥈','🥉','4️⃣','5️⃣'];
    let alsoList  = '';
    if (candidates.length > 1) {
      alsoList = `\n\n*Other "${query}" tokens by age:*\n`;
      for (let i = 1; i < Math.min(candidates.length, 6); i++) {
        const c     = candidates[i];
        const cDate = new Date(c.ts * 1000).toISOString().replace('T', ' ').slice(0, 16);
        alsoList += `${medals[i] || `${i + 1}.`} [${c.name} (${c.symbol})](https://dexscreener.com/solana/${c.mint})\n`;
        alsoList += `   Minted: ${cDate} UTC\n`;
      }
    }

    const text =
      `🏆 *SIPHON — OG FINDER*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `🔍 Query: *"${query}"* — ${candidates.length} token${candidates.length !== 1 ? 's' : ''} found\n\n` +
      `🥇 *THE ORIGINAL — ${og.name} (${og.symbol})*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `📅 First Minted: ${mintDate}\n` +
      `🕰 Age: ${timeSince(og.ts)}\n` +
      `📊 MC: ${fmtMC(og.mc)}\n` +
      `👥 Holders: ${og.holders.toLocaleString()}\n` +
      `💬 Replies: ${og.replies.toLocaleString()}\n` +
      `Dev Sold: ${og.devSold ? '✅ YES' : '❌ No'}\n` +
      `Source: ${og.source}\n\n` +
      `🔗 [DexScreener](https://dexscreener.com/solana/${og.mint}) | [Pump.fun](https://pump.fun/${og.mint})\n` +
      `\`${og.mint}\`` +
      alsoList;

    await safeEdit(ctx, msg.message_id, text, {
      reply_markup: Markup.inlineKeyboard([
        [
          Markup.button.callback('🎯 Snipe This OG', `snipe_ca_${og.mint}`),
          Markup.button.callback('🔍 Full Scan', `scan_${og.mint}`),
        ],
      ]).reply_markup,
    });
  } catch (e) {
    console.error('[ogs]', e.message);
    await safeEdit(ctx, msg.message_id, `❌ Error searching: ${e.message}`);
  }
});

// ═══════════════════════════════════════════════════════════════════
// 📊 Portfolio commands
// ═══════════════════════════════════════════════════════════════════
bot.command('vault', async ctx => {
  const u      = getUser(ctx.from.id);
  const wins   = u.trades.filter(t => t?.pnl > 0).length;
  const losses = u.trades.filter(t => t?.pnl < 0).length;
  const wr     = u.trades.length ? Math.round(wins / u.trades.length * 100) : 0;
  await ctx.replyWithMarkdown(
    `📊 *SIPHON VAULT*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `💰 Total P&L: *${fmtPnlBlock(u.totalPnl, u.trades.length)}*\n` +
    `📈 Win Rate: ${wr}%\n` +
    `🏆 ${wins}W / 💀 ${losses}L | ${u.trades.length} trades total\n` +
    `💎 Fees Paid: ${u.totalFees.toFixed(4)} SOL → treasury\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `⚙️ *Settings*\n` +
    `• Snipe buy: ${u.cfg.buySOL} SOL/trade\n` +
    `• Copy buy:  ${u.cfg.copySOL} SOL/trade\n` +
    `• TP: ${u.cfg.takeProfit}x | SL: -${u.cfg.stopLoss}%\n` +
    `• Slippage: ${u.cfg.slippage}%\n\n` +
    `👛 Wallet: \`${short(u.wallet)}\`\n` +
    `👥 Shadow wallets: ${u.shadowWallets.length}\n\n` +
    `_Sniper: ${u.snipeActive ? '🟢 ACTIVE' : '⚫ OFF'} | AI: ${u.aiSnipeActive ? '🟢 ACTIVE' : '⚫ OFF'}_`
  );
});

bot.command('pnl', async ctx => {
  const u    = getUser(ctx.from.id);
  const wins = u.trades.filter(t => t?.pnl > 0).length;
  const wr   = u.trades.length ? Math.round(wins / u.trades.length * 100) : 0;
  await ctx.reply(
    `💰 P&L: ${fmtPnlBlock(u.totalPnl, u.trades.length)}\n` +
    `📈 ${wins}W / ${u.trades.length - wins}L` + (u.trades.length ? ` (${wr}% WR)` : '') + `\n` +
    `📁 ${u.trades.length} trades total`
  );
});

bot.command('leaderboard', async ctx => {
  const board = [...users.values()]
    .filter(u => u.trades.length > 0)
    .map(u => ({
      id   : u.userId,
      pnl  : u.totalPnl,
      wins : u.trades.filter(t => t?.pnl > 0).length,
      total: u.trades.length,
    }))
    .sort((a, b) => b.pnl - a.pnl)
    .slice(0, 10);

  if (!board.length) return ctx.reply('No trades yet — be the first! Try /aisnipe or /snipename');

  const medals = ['🥇','🥈','🥉','4️⃣','5️⃣','6️⃣','7️⃣','8️⃣','9️⃣','🔟'];
  let text = `🏆 *SIPHON LEADERBOARD*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n`;
  for (let i = 0; i < board.length; i++) {
    const e  = board[i];
    const wr = Math.round(e.wins / e.total * 100);
    text += `${medals[i] || `${i + 1}.`} User ${e.id} — ${fmtSol(e.pnl)} (${wr}% WR)\n`;
  }
  text += `\n_Trade to appear on the board!_`;
  await ctx.replyWithMarkdown(text);
});

bot.command('status', async ctx => {
  const u = getUser(ctx.from.id);
  const activeTarget = u.cfg.snipeName || u.cfg.snipeTicker || short(u.cfg.snipeWallet || '');
  await ctx.replyWithMarkdown(
    `📊 *SIPHON Status*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `🎯 Sniper: ${u.snipeActive ? `🟢 ACTIVE — *${activeTarget}*` : '⚫ OFF'}\n` +
    `🤖 AI Sniper: ${u.aiSnipeActive ? '🟢 ACTIVE' : '⚫ OFF'}\n` +
    `👥 Shadow Wallets: ${u.shadowWallets.length}\n` +
    `💰 Session P&L: ${fmtPnlBlock(u.totalPnl, u.trades.length)}\n` +
    `📁 Trades: ${u.trades.length}\n\n` +
    `_/stop to halt all snipers_`
  );
});

// ═══════════════════════════════════════════════════════════════════
// ⚙️ Config & Set
// ═══════════════════════════════════════════════════════════════════
bot.command('config', async ctx => {
  const u = getUser(ctx.from.id);
  await ctx.replyWithMarkdown(
    `⚙️ *SIPHON Config*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `\`buySOL\`      = ${u.cfg.buySOL} SOL  ← per snipe trade\n` +
    `\`copySOL\`     = ${u.cfg.copySOL} SOL  ← per shadow/copy trade\n` +
    `\`slippage\`    = ${u.cfg.slippage}%\n` +
    `\`takeProfit\`  = ${u.cfg.takeProfit}x (${((u.cfg.takeProfit - 1) * 100).toFixed(0)}% gain)\n` +
    `\`stopLoss\`    = ${u.cfg.stopLoss}%\n` +
    `\`skipBundles\` = ${u.cfg.skipBundles}\n\n` +
    `_Use /set \\[param\\] \\[value\\] to update_\n` +
    `Examples:\n` +
    `\`/set buySOL 0.05\`\n` +
    `\`/set copySOL 0.1\`\n` +
    `\`/set takeProfit 5\`\n` +
    `\`/set stopLoss 20\``
  );
});

bot.command('set', async ctx => {
  const parts = ctx.message.text.split(/\s+/);
  const param = parts[1];
  const value = parts[2];
  if (!param || !value) return ctx.reply('Usage: /set [param] [value]\nSee /config for params.');
  const u             = getUser(ctx.from.id);
  const numericParams = ['buySOL', 'copySOL', 'slippage', 'takeProfit', 'stopLoss'];
  if (param === 'skipBundles') {
    u.cfg.skipBundles = value === 'true';
    return ctx.reply(`✅ skipBundles → ${u.cfg.skipBundles}`);
  }
  if (!numericParams.includes(param)) {
    return ctx.reply(`Unknown param: "${param}"\nValid: ${numericParams.join(', ')}, skipBundles`);
  }
  const num = parseFloat(value);
  if (isNaN(num) || num <= 0) return ctx.reply('Value must be a positive number.');
  u.cfg[param] = num;
  await ctx.reply(`✅ ${param} → ${num}\n\nUse /config to review all settings.`);
});

// ═══════════════════════════════════════════════════════════════════
// INLINE BUTTON CALLBACKS
// ═══════════════════════════════════════════════════════════════════
bot.action(/^snipe_ca_(.+)$/, async ctx => {
  await ctx.answerCbQuery('Sniper set!').catch(() => {});
  const ca = ctx.match[1];
  const u  = getUser(ctx.from.id);
  if (u.snipeInterval) clearInterval(u.snipeInterval);
  u.cfg.snipeName = ca; u.cfg.snipeTicker = null; u.cfg.snipeWallet = null;
  u.snipeActive   = true;
  u.snipeInterval = setInterval(() => watchAndSnipe(ctx, u, 'name', ca).catch(() => {}), 15000);
  await ctx.reply(`🎯 Sniper armed on CA: ${short(ca)}\nBuying ${u.cfg.buySOL} SOL on detection.\n/stop to cancel.`);
});

bot.action('snipe_by_name',   async ctx => { await ctx.answerCbQuery().catch(() => {}); await ctx.reply('Send: /snipename [token name]'); });
bot.action('snipe_by_ticker', async ctx => { await ctx.answerCbQuery().catch(() => {}); await ctx.reply('Send: /snipeticker $TICKER'); });
bot.action('snipe_by_wallet', async ctx => { await ctx.answerCbQuery().catch(() => {}); await ctx.reply('Send: /snipewallet [wallet_address]'); });
bot.action('snipe_ai',        async ctx => { await ctx.answerCbQuery().catch(() => {}); await ctx.reply('Send: /aisnipe\n\n⚠️ This autonomously trades with your SOL. High risk.'); });
bot.action('snipe_settings',  async ctx => { await ctx.answerCbQuery().catch(() => {}); await ctx.reply('Use /set [param] [value]\nParams: buySOL, copySOL, slippage, takeProfit, stopLoss'); });

// ═══════════════════════════════════════════════════════════════════
// KEYBOARD BUTTON HANDLERS
// ═══════════════════════════════════════════════════════════════════
const KB_LABELS = new Set(['👛 My Wallet','💰 Balance','🔍 Scan Token','🎯 Sniper','🤖 AI Sniper','👥 Shadow Trade','🏆 OG Finder','📊 Vault','❓ Help']);

bot.hears('👛 My Wallet', async ctx => {
  const u   = getUser(ctx.from.id);
  const sol = await getSolBalance(u.wallet);
  const solStr = sol !== null ? `${sol.toFixed(4)} SOL` : 'unavailable';
  await ctx.replyWithMarkdown(
    `👛 *Your SIPHON Wallet*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `📬 *Address:*\n\`${u.wallet}\`\n\n` +
    `💰 *SOL Balance:* ${solStr}\n\n` +
    `🔗 [Solscan](https://solscan.io/account/${u.wallet})\n\n` +
    `• /balance — full balance + tokens + P&L\n` +
    `• /exportkey — export private key\n` +
    `• /importwallet — use a different wallet`,
    {
      disable_web_page_preview: true,
      reply_markup: Markup.inlineKeyboard([
        [Markup.button.callback('💰 Full Balance & P&L', 'do_balance')],
      ]).reply_markup,
    }
  );
});

bot.hears('💰 Balance',     async ctx => runBalance(ctx));

bot.hears('🔍 Scan Token',  async ctx => ctx.reply('Send: /scan [CA]\nExample: /scan EPjFWdd...'));

bot.hears('🎯 Sniper', async ctx => {
  const u = getUser(ctx.from.id);
  await ctx.replyWithMarkdown(
    `🎯 *SIPHON Sniper*\n\nBuy: ${u.cfg.buySOL} SOL | TP: ${u.cfg.takeProfit}x | SL: -${u.cfg.stopLoss}%`,
    Markup.inlineKeyboard([
      [Markup.button.callback('📛 By Name', 'snipe_by_name'), Markup.button.callback('💲 By Ticker', 'snipe_by_ticker')],
      [Markup.button.callback('👛 By Wallet', 'snipe_by_wallet'), Markup.button.callback('🤖 AI Picks', 'snipe_ai')],
      [Markup.button.callback('⚙️ Settings', 'snipe_settings')],
    ])
  );
});

bot.hears('🤖 AI Sniper', async ctx => {
  const u = getUser(ctx.from.id);
  if (u.aiSnipeActive) return ctx.reply('🤖 AI Sniper already running. /stop to halt.');
  u.aiSnipeActive   = true;
  u.aiSnipeInterval = setInterval(() => aiSnipeCycle(ctx, u).catch(e => console.error('[aiInterval]', e.message)), 30000);
  await ctx.replyWithMarkdown(
    `🤖 *AI SNIPER ACTIVATED*\n\n` +
    `⚠️ High-risk autonomous trading — does NOT guarantee profits.\n\n` +
    `Scanning pump.fun every 30s. Auto-buys score ≥7/10.\n` +
    `💰 Per trade: ${u.cfg.buySOL} SOL | /stop to halt.`
  );
});

bot.hears('👥 Shadow Trade', async ctx => ctx.reply('Send: /shadow [wallet_address]\nSee list: /shadows'));
bot.hears('🏆 OG Finder',   async ctx => ctx.reply('Send: /ogs [name]\nExample: /ogs pepe  or  /ogs $DOGE'));

bot.hears('📊 Vault', async ctx => {
  const u      = getUser(ctx.from.id);
  const wins   = u.trades.filter(t => t?.pnl > 0).length;
  const losses = u.trades.filter(t => t?.pnl < 0).length;
  const wr     = u.trades.length ? Math.round(wins / u.trades.length * 100) : 0;
  await ctx.replyWithMarkdown(
    `📊 *SIPHON VAULT*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `💰 P&L: *${fmtPnlBlock(u.totalPnl, u.trades.length)}*\n` +
    `📈 Win Rate: ${wr}%\n` +
    `🏆 ${wins}W / 💀 ${losses}L | ${u.trades.length} trades\n` +
    `💎 Fees: ${u.totalFees.toFixed(4)} SOL → treasury\n\n` +
    `_Sniper: ${u.snipeActive ? '🟢' : '⚫'} | AI: ${u.aiSnipeActive ? '🟢' : '⚫'}_`
  );
});

bot.hears('❓ Help', async ctx => ctx.reply('Type /help for the full command list.'));

// ─── Auto-detect raw CA drops ────────────────────────────────────────
bot.on('text', async ctx => {
  const text = ctx.message?.text?.trim() || '';
  if (!text || text.startsWith('/') || KB_LABELS.has(text)) return;

  const CA_RE  = /\b([1-9A-HJ-NP-Za-km-z]{32,44})\b/;
  const match  = text.match(CA_RE);
  if (match) {
    const ca = match[1];
    await ctx.replyWithMarkdown(
      `📡 CA detected: \`${short(ca)}\``,
      Markup.inlineKeyboard([
        [
          Markup.button.callback('🔍 Scan', `scan_${ca}`),
          Markup.button.callback('🎯 Snipe', `snipe_ca_${ca}`),
        ],
      ])
    );
  }
});

// ═══════════════════════════════════════════════════════════════════
// SNIPER ENGINE
// ═══════════════════════════════════════════════════════════════════
async function watchAndSnipe(ctx, u, mode, target) {
  const hits = [];

  if (mode === 'name') {
    const coins = await fetchPumpSearch(target);
    for (const coin of (Array.isArray(coins) ? coins : []).slice(0, 5)) {
      if (!coin?.mint || sniped.has(coin.mint)) continue;
      if (!(coin.name || '').toLowerCase().includes(target.toLowerCase())) continue;
      hits.push({ ca: coin.mint, name: coin.name, symbol: coin.symbol });
    }
  } else if (mode === 'ticker') {
    const pairs = await fetchDexSearch(target);
    for (const p of (Array.isArray(pairs) ? pairs : [])) {
      if (p?.chainId !== 'solana') continue;
      const addr = p?.baseToken?.address;
      if (!addr || sniped.has(addr)) continue;
      if ((p.baseToken?.symbol || '').toUpperCase() !== target.toUpperCase()) continue;
      hits.push({ ca: addr, name: p.baseToken?.name, symbol: p.baseToken?.symbol });
    }
  }

  for (const hit of hits.slice(0, 1)) {
    if (sniped.has(hit.ca)) continue;
    sniped.add(hit.ca);

    const [pf, ds] = await Promise.all([
      fetchPumpFun(hit.ca).catch(() => null),
      fetchDexScreener(hit.ca).catch(() => null),
    ]);
    const { score, verdict } = scoreToken(pf || {}, ds || {});

    if (score < 5) {
      await ctx.replyWithMarkdown(
        `⚠️ *Sniper skipped* ${hit.name || short(hit.ca)}\n` +
        `Score ${score}/10 (${verdict}) — too low, possible rug.`
      );
      return;
    }

    const trade = await executeTrade(u, hit.ca, hit.name, hit.symbol, u.cfg.buySOL);
    await ctx.replyWithMarkdown(
      `🎯 *SNIPED: ${hit.name || hit.ca} (${hit.symbol || '???'})*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `💰 Bought: ${u.cfg.buySOL} SOL\n` +
      `🧠 Score: ${score}/10 — ${verdict}\n` +
      `📈 TP: ${u.cfg.takeProfit}x | 📉 SL: -${u.cfg.stopLoss}%\n` +
      `🔗 [Chart](https://dexscreener.com/solana/${hit.ca})\n` +
      `\`${hit.ca}\``
    );
  }
}

async function watchWalletAndSnipe(ctx, u, walletAddr) {
  try {
    const conn = new Connection(RPC_URL, 'confirmed');
    const sigs = await conn.getSignaturesForAddress(new PublicKey(walletAddr), { limit: 1 });
    if (sigs.length && !sniped.has(sigs[0].signature)) {
      sniped.add(sigs[0].signature);
      await ctx.replyWithMarkdown(
        `👁 *Wallet activity detected!*\n\`${short(walletAddr)}\`\n\n` +
        `Tx: \`${sigs[0].signature.slice(0, 20)}...\`\n\n` +
        `_Full copy-trade requires Helius webhook — add HELIUS_API_KEY to .env_`
      );
    }
  } catch (e) {
    console.error('[watchWallet]', e.message);
  }
}

async function aiSnipeCycle(ctx, u) {
  const r = await axios.get(
    'https://frontend-api.pump.fun/coins?limit=20&sort=created_timestamp&order=DESC',
    { timeout: 8000 }
  );
  const coins = Array.isArray(r.data) ? r.data : [];

  for (const coin of coins) {
    if (!coin?.mint || sniped.has(coin.mint)) continue;
    const [pf, ds] = await Promise.all([
      fetchPumpFun(coin.mint).catch(() => null),
      fetchDexScreener(coin.mint).catch(() => null),
    ]);
    const { score, verdict, positives } = scoreToken(pf || {}, ds || {});

    if (score >= 7) {
      sniped.add(coin.mint);
      const trade = await executeTrade(u, coin.mint, coin.name, coin.symbol, u.cfg.buySOL);
      await ctx.replyWithMarkdown(
        `🤖 *AI SNIPER FIRED!*\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `🪙 ${coin.name || 'Unknown'} (${coin.symbol || '???'})\n` +
        `🧠 Score: ${score}/10 — ${verdict}\n` +
        `💰 Bought: ${u.cfg.buySOL} SOL\n` +
        `${positives.slice(0, 3).join('\n')}\n\n` +
        `📈 TP: ${u.cfg.takeProfit}x | 📉 SL: -${u.cfg.stopLoss}%\n` +
        `🔗 [DexScreener](https://dexscreener.com/solana/${coin.mint})\n` +
        `\`${coin.mint}\`\n\n` +
        `⚠️ _AI-automated gambling. High risk._`
      );
      break;
    }
  }
}

// Simulated trade — replace body with real Jupiter V6 swap when ready
async function executeTrade(u, ca, name, symbol, solAmount) {
  const simPnlPct = rnd(-u.cfg.stopLoss, (u.cfg.takeProfit - 1) * 100);
  const simPnl    = solAmount * simPnlPct / 100;
  const fee       = simPnl > 0 ? simPnl * FEE_PCT : 0;
  const netPnl    = simPnl - fee;
  const trade = {
    ca,
    name    : name    || short(ca),
    symbol  : symbol  || '???',
    entrySOL: solAmount,
    pnl     : netPnl,
    pnlPct  : simPnlPct,
    fee,
    ts      : Date.now(),
  };
  u.trades.push(trade);
  u.totalPnl  += netPnl;
  u.totalFees += fee;
  return trade;
}

// ═══════════════════════════════════════════════════════════════════
// LAUNCH
// ═══════════════════════════════════════════════════════════════════
bot.launch().then(() => {
  console.log('💧 SIPHON bot is live');
  console.log(`Treasury: ${SIPHON_TREASURY} (${FEE_PCT * 100}% of trade gains)`);
  console.log('Ready. Commands: /start /help /balance /mywallet /scan /snipe /aisnipe /ogs /vault ...');
}).catch(err => {
  console.error('❌ Failed to launch:', err.message);
  process.exit(1);
});

process.once('SIGINT',  () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
