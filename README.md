# 💧 SIPHON — Autonomous Solana Trading Bot

> The fastest Solana insider bot. Snipe, copy trade, scan tokens, and find OGs — all from Telegram.

---

## 🚀 Get Started

**[Start SIPHON on Telegram →](https://t.me/SiphonSolBot)**

No setup. No downloads. Just open the bot and your personal Solana wallet is generated instantly.

---

## ✨ Features

| Feature | Command | Description |
|---|---|---|
| 👛 Auto Wallet | `/start` | Generates a unique Solana wallet for you instantly |
| 💰 Balance | `/balance` | SOL + all token holdings + per-token P&L |
| 🔍 Scanner | `/scan [CA]` | Live token analysis — price, MC, liquidity, volume, holders, SIPHON score |
| 🎯 Sniper | `/snipename` `/snipeticker` `/snipewallet` | Auto-buy by name, ticker, or copy a wallet |
| 🤖 AI Sniper | `/aisnipe` | Agent autonomously picks & trades pump.fun launches |
| 👥 Shadow | `/shadow [wallet]` | Copy-trade any Solana wallet in real-time |
| 🏆 OG Finder | `/ogs [name]` | Siphons through all mint timestamps to find the oldest ever minted token with that name |
| 📊 Vault | `/vault` | Full P&L, win rate, trade history, fees |
| 📈 Trending | `/trending` | Top Solana movers right now |
| 🏆 Leaderboard | `/leaderboard` | Top SIPHON traders |

---

## ⚠️ Disclaimer

**Crypto trading is HIGH-RISK GAMBLING.** The AI sniper does NOT guarantee profits. Memecoins are speculative instruments. Only use funds you can afford to lose entirely. SIPHON is not responsible for any financial losses.

---

## 📋 Command Reference

### 👛 Wallet
| Command | Description |
|---|---|
| `/mywallet` | Show your SIPHON wallet address + SOL balance |
| `/balance` | Full balance: SOL + all tokens + per-token P&L |
| `/exportkey` | Export your private key (DM only — imports into Phantom) |
| `/importwallet [key]` | Import your own existing Solana wallet |

### 🔍 Scanner
| Command | Description |
|---|---|
| `/scan [CA]` | Full live token scan with SIPHON score |
| `/trending` | Top Solana movers right now |

### 🎯 Sniper
| Command | Description |
|---|---|
| `/snipe` | Open sniper menu |
| `/snipename [name]` | Auto-buy when a token with this name launches |
| `/snipeticker [$TICK]` | Auto-buy by ticker symbol |
| `/snipewallet [addr]` | Buy when a target wallet buys |
| `/aisnipe` | AI autonomously picks & trades |
| `/stop` | Stop all active snipers |

### 👥 Shadow (Copy Trade)
| Command | Description |
|---|---|
| `/shadow [addr]` | Add a wallet to copy-trade |
| `/shadows` | List all shadow wallets + P&L |
| `/unshadow [addr]` | Remove a shadow wallet |

### 🏆 OG Finder
| Command | Description |
|---|---|
| `/ogs [name]` | Find the oldest ever minted token with that name |

### 📊 Portfolio
| Command | Description |
|---|---|
| `/vault` | Full stats, settings, trade history |
| `/pnl` | Quick P&L check |
| `/leaderboard` | Top SIPHON traders |
| `/status` | Sniper & bot status |

### ⚙️ Settings
| Command | Description |
|---|---|
| `/config` | View all settings |
| `/set [param] [value]` | Update a setting |

**Settable params:** `buySOL` `copySOL` `slippage` `takeProfit` `stopLoss`

```
/set buySOL 0.05       ← SOL per snipe trade
/set copySOL 0.1       ← SOL per shadow/copy trade
/set takeProfit 5      ← 5x take profit
/set stopLoss 20       ← 20% stop loss
/set slippage 15       ← 15% slippage
```

---

## 💎 Treasury

**1% of trade gains** automatically flows to the SIPHON treasury:
`5txmTUYNHnwss5V6AsemgCH3CAQQMRxvcfPGN1ho2ZwB`

---

*Built by GMObuilds*
