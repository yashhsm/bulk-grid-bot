# Bulk Grid Trading Bot

Agentic workflow for range-bound markets that places a grid of buy/sell orders on [Bulk.trade](https://bulk.trade).

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                     GRID TRADING BOT                            │
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│  ┌──────────────┐    ┌──────────────┐    ┌──────────────┐      │
│  │   Setup &    │───▶│   Query      │───▶│   Fetch      │      │
│  │   Auth       │    │   Account    │    │   Market     │      │
│  └──────────────┘    └──────────────┘    └──────────────┘      │
│         │                   │                   │               │
│         ▼                   ▼                   ▼               │
│  ┌──────────────────────────────────────────────────────┐      │
│  │              Calculate Grid Levels                    │      │
│  │   ┌─────┬─────┬─────┬─────┬─────┬─────┬─────┬─────┐ │      │
│  │   │ BUY │ BUY │ BUY │ BUY │ MID │SELL │SELL │SELL │ │      │
│  │   │ L1  │ L2  │ L3  │ L4  │PRICE│ L1  │ L2  │ L3  │ │      │
│  │   └─────┴─────┴─────┴─────┴─────┴─────┴─────┴─────┘ │      │
│  └──────────────────────────────────────────────────────┘      │
│         │                                                       │
│         ▼                                                       │
│  ┌──────────────────────────────────────────────────────┐      │
│  │            Place Grid Orders (Atomic Batch)           │      │
│  │                                                       │      │
│  │  POST /order { action: [order1, order2, ...] }       │      │
│  │  Signed with Ed25519                                  │      │
│  └──────────────────────────────────────────────────────┘      │
│         │                                                       │
│         ▼                                                       │
│  ┌──────────────────────────────────────────────────────┐      │
│  │              Monitor & Adjust Loop                    │      │
│  │  ┌──────────────┐    ┌──────────────────────────┐    │      │
│  │  │   WebSocket  │───▶│  On Fill: Place Opposing │    │      │
│  │  │   Orderbook  │    │  Order at Next Level     │    │      │
│  │  │   + Fills    │    └──────────────────────────┘    │      │
│  │  └──────────────┘                                     │      │
│  │         │                                             │      │
│  │         ▼                                             │      │
│  │  ┌──────────────────────────────────────────────┐    │      │
│  │  │  Volatility Check (every 5 min)              │    │      │
│  │  │  - If price outside range: Recenter grid     │    │      │
│  │  │  - Cancel all & place new orders             │    │      │
│  │  └──────────────────────────────────────────────┘    │      │
│  └──────────────────────────────────────────────────────┘      │
│                                                                 │
└─────────────────────────────────────────────────────────────────┘
```

## Workflow Steps

1. **Setup/Authentication**: Initialize Ed25519 keys for signing bulk actions
2. **Query Account**: `POST /account {"type": "openOrders", "user": "PUBLIC_KEY"}`
3. **Fetch Market Data**: WebSocket subscription for orderbook and price
4. **Calculate Grid**: Set levels based on range and volatility (e.g., $60k-$70k, 10 legs)
5. **Place Grid Orders**: Atomic batch of limit orders via signed request
6. **Monitor & Adjust**: WebSocket listener for fills, auto-place opposing orders
7. **Volatility Handling**: Cancel/replace grid on significant price movement

## Installation

```bash
cd bulk-grid-bot
npm install
```

## Configuration

Copy the example environment file and add your keys:

```bash
cp .env.example .env
```

Edit `.env` with your settings:

```env
BULK_PUBLIC_KEY=your_ed25519_public_key
BULK_PRIVATE_KEY=your_ed25519_private_key_hex
GRID_SYMBOL=BTC-USD
GRID_LOWER=60000
GRID_UPPER=70000
GRID_LEVELS=10
GRID_CAPITAL=10000
```

## Usage

### Run Bot Only (CLI)

```bash
npm run dev
```

### Run with Dashboard

```bash
npm run server
```

Then open http://localhost:8080 in your browser.

### Demo Mode

If no keys are provided, the bot runs in demo mode with simulated data.

## API Reference

Based on [Bulk.trade API Documentation](https://docs.bulk.trade/api-reference/introduction):

| Endpoint | Method | Auth | Purpose |
|----------|--------|------|---------|
| `/account` | POST | None | Query open orders, positions |
| `/order` | POST | Ed25519 | Place/cancel orders |
| `/l2book` | GET | None | Get orderbook snapshot |
| `/ticker/{symbol}` | GET | None | Get 24h stats |

### Field Notation

| Short | Full | Purpose |
|-------|------|---------|
| `c` | coin | Symbol (e.g., BTC-USD) |
| `b` | is_buy | Buy = true, Sell = false |
| `px` | price | Order price |
| `sz` | size | Order size |
| `r` | reduce_only | Only reduce position |
| `tif` | time_in_force | GTC, IOC, ALO |

## Grid Strategy

```
Upper Bound: $70,000 ─── SELL ───┐
                                  │
    Level 10: $69,000 ─── SELL    │
    Level 9:  $68,000 ─── SELL    │
    Level 8:  $67,000 ─── SELL    │
    Level 7:  $66,000 ─── SELL    │ Grid Range
                                  │
    Mid Price: $65,000 ◀── Current Price
                                  │
    Level 5:  $64,000 ─── BUY     │
    Level 4:  $63,000 ─── BUY     │
    Level 3:  $62,000 ─── BUY     │
    Level 2:  $61,000 ─── BUY     │
                                  │
Lower Bound: $60,000 ─── BUY ────┘
```

**Profit Mechanism**:
- When price drops and hits a BUY order → Buy executes
- Bot places SELL at next level above
- When price rises back → SELL executes = Profit from spread

## License

MIT
