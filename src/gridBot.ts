/**
 * Bulk.trade Grid Trading Bot
 *
 * Agentic workflow for range-bound markets that places a grid of buy/sell orders.
 *
 * API Reference: https://docs.bulk.trade/api-reference/introduction
 * Base HTTP API: https://exchange-api2.bulk.trade/api/v1
 * WebSocket: wss://exchange-wss.bulk.trade
 */

import * as ed from '@noble/ed25519';
import WebSocket from 'ws';

// ============================================================================
// CONFIGURATION
// ============================================================================

interface GridConfig {
  symbol: string;           // e.g., "BTC-USD"
  lowerBound: number;       // Grid lower price (e.g., 60000)
  upperBound: number;       // Grid upper price (e.g., 70000)
  gridLevels: number;       // Number of grid levels (e.g., 10)
  totalCapital: number;     // Total capital in USD
  adjustIntervalMs: number; // How often to adjust grid (e.g., 300000 = 5min)
  volatilityThreshold: number; // % change to trigger grid reset
}

interface BulkConfig {
  httpUrl: string;
  wsUrl: string;
  publicKey: string;
  privateKey: string;
}

// ============================================================================
// BULK API CLIENT
// ============================================================================

class BulkApiClient {
  private config: BulkConfig;

  constructor(config: BulkConfig) {
    this.config = config;
  }

  // Generate nonce in nanoseconds
  private getNonce(): bigint {
    return BigInt(Date.now()) * 1_000_000n;
  }

  // Sign message with Ed25519
  async signMessage(message: object): Promise<string> {
    const msgBytes = new TextEncoder().encode(JSON.stringify(message));
    const privateKeyBytes = Buffer.from(this.config.privateKey, 'hex');
    const signature = await ed.signAsync(msgBytes, privateKeyBytes);
    return Buffer.from(signature).toString('base64');
  }

  // Query account (no signature required)
  async queryAccount(type: 'fullAccount' | 'openOrders' | 'positions' | 'fills'): Promise<any> {
    const response = await fetch(`${this.config.httpUrl}/account`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type,
        user: this.config.publicKey
      })
    });
    return response.json();
  }

  // Get open orders
  async getOpenOrders(): Promise<any[]> {
    const result = await this.queryAccount('openOrders');
    return result.orders || [];
  }

  // Get current positions
  async getPositions(): Promise<any[]> {
    const result = await this.queryAccount('positions');
    return result.positions || [];
  }

  // Get L2 orderbook
  async getOrderbook(symbol: string): Promise<{ bids: [number, number][]; asks: [number, number][] }> {
    const response = await fetch(`${this.config.httpUrl}/l2book?symbol=${symbol}`);
    return response.json();
  }

  // Get ticker data
  async getTicker(symbol: string): Promise<any> {
    const response = await fetch(`${this.config.httpUrl}/ticker/${symbol}`);
    return response.json();
  }

  // Place a single limit order
  async placeOrder(params: {
    symbol: string;
    side: 'buy' | 'sell';
    price: number;
    size: number;
    tif?: 'GTC' | 'IOC' | 'ALO';
    reduceOnly?: boolean;
  }): Promise<any> {
    const nonce = this.getNonce();

    const orderAction = {
      order: {
        c: params.symbol,          // coin/symbol
        b: params.side === 'buy',  // is_buy
        px: params.price.toString(),
        sz: params.size.toString(),
        r: params.reduceOnly || false,
        t: {
          limit: {
            tif: params.tif || 'GTC'
          }
        }
      }
    };

    const signedPayload = {
      action: orderAction,
      nonce: nonce.toString(),
      signature: await this.signMessage({ ...orderAction, nonce: nonce.toString() })
    };

    const response = await fetch(`${this.config.httpUrl}/order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signedPayload)
    });

    return response.json();
  }

  // Place multiple orders atomically (bundled)
  async placeOrdersBatch(orders: Array<{
    symbol: string;
    side: 'buy' | 'sell';
    price: number;
    size: number;
  }>): Promise<any> {
    const nonce = this.getNonce();

    const actions = orders.map(order => ({
      order: {
        c: order.symbol,
        b: order.side === 'buy',
        px: order.price.toString(),
        sz: order.size.toString(),
        r: false,
        t: { limit: { tif: 'GTC' } }
      }
    }));

    const signedPayload = {
      action: actions,
      nonce: nonce.toString(),
      signature: await this.signMessage({ action: actions, nonce: nonce.toString() })
    };

    const response = await fetch(`${this.config.httpUrl}/order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signedPayload)
    });

    return response.json();
  }

  // Cancel a single order
  async cancelOrder(symbol: string, orderId: string): Promise<any> {
    const nonce = this.getNonce();

    const cancelAction = {
      cancel: {
        c: symbol,
        oid: orderId
      }
    };

    const signedPayload = {
      action: cancelAction,
      nonce: nonce.toString(),
      signature: await this.signMessage({ ...cancelAction, nonce: nonce.toString() })
    };

    const response = await fetch(`${this.config.httpUrl}/order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signedPayload)
    });

    return response.json();
  }

  // Cancel all orders for symbol(s)
  async cancelAllOrders(symbols?: string[]): Promise<any> {
    const nonce = this.getNonce();

    const cancelAction = {
      cancelAll: {
        c: symbols || []  // Empty array = cancel ALL orders
      }
    };

    const signedPayload = {
      action: cancelAction,
      nonce: nonce.toString(),
      signature: await this.signMessage({ ...cancelAction, nonce: nonce.toString() })
    };

    const response = await fetch(`${this.config.httpUrl}/order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(signedPayload)
    });

    return response.json();
  }
}

// ============================================================================
// WEBSOCKET CLIENT
// ============================================================================

class BulkWebSocket {
  private ws: WebSocket | null = null;
  private config: BulkConfig;
  private handlers: Map<string, (data: any) => void> = new Map();
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 5;

  constructor(config: BulkConfig) {
    this.config = config;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.config.wsUrl);

      this.ws.on('open', () => {
        console.log('[WS] Connected to Bulk Exchange');
        this.reconnectAttempts = 0;
        resolve();
      });

      this.ws.on('message', (data: Buffer) => {
        try {
          const msg = JSON.parse(data.toString());
          this.handleMessage(msg);
        } catch (e) {
          console.error('[WS] Parse error:', e);
        }
      });

      this.ws.on('close', () => {
        console.log('[WS] Connection closed');
        this.attemptReconnect();
      });

      this.ws.on('error', (err) => {
        console.error('[WS] Error:', err);
        reject(err);
      });
    });
  }

  private attemptReconnect() {
    if (this.reconnectAttempts < this.maxReconnectAttempts) {
      this.reconnectAttempts++;
      console.log(`[WS] Reconnecting... attempt ${this.reconnectAttempts}`);
      setTimeout(() => this.connect(), 2000 * this.reconnectAttempts);
    }
  }

  private handleMessage(msg: any) {
    const channel = msg.channel || msg.type;
    const handler = this.handlers.get(channel);
    if (handler) {
      handler(msg);
    }
  }

  // Subscribe to orderbook updates
  subscribeOrderbook(symbol: string, handler: (data: any) => void) {
    this.handlers.set('orderbook', handler);
    this.send({
      method: 'subscribe',
      subscription: [{ type: 'l2book', symbol }]
    });
  }

  // Subscribe to account updates (fills, order updates)
  subscribeAccount(handler: (data: any) => void) {
    this.handlers.set('account', handler);
    // Account subscription may require authentication
    this.send({
      method: 'subscribe',
      subscription: [{ type: 'account', user: this.config.publicKey }]
    });
  }

  // Subscribe to fills
  subscribeFills(handler: (data: any) => void) {
    this.handlers.set('fill', handler);
    this.send({
      method: 'subscribe',
      subscription: [{ type: 'fills', user: this.config.publicKey }]
    });
  }

  private send(msg: object) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  close() {
    this.ws?.close();
  }
}

// ============================================================================
// GRID TRADING BOT
// ============================================================================

interface GridLevel {
  price: number;
  side: 'buy' | 'sell';
  size: number;
  orderId?: string;
  filled: boolean;
}

class GridTradingBot {
  private api: BulkApiClient;
  private ws: BulkWebSocket;
  private config: GridConfig;
  private gridLevels: GridLevel[] = [];
  private isRunning = false;
  private currentMidPrice = 0;
  private lastAdjustTime = 0;

  // Stats for visualization
  private stats = {
    totalTrades: 0,
    buysFilled: 0,
    sellsFilled: 0,
    realizedPnl: 0,
    gridResets: 0,
    startTime: Date.now()
  };

  constructor(apiConfig: BulkConfig, gridConfig: GridConfig) {
    this.api = new BulkApiClient(apiConfig);
    this.ws = new BulkWebSocket(apiConfig);
    this.config = gridConfig;
  }

  // Calculate grid levels based on range and number of levels
  private calculateGridLevels(): GridLevel[] {
    const { lowerBound, upperBound, gridLevels, totalCapital } = this.config;
    const step = (upperBound - lowerBound) / gridLevels;
    const capitalPerLevel = totalCapital / gridLevels;
    const levels: GridLevel[] = [];

    // Calculate mid-price (current price assumed at center of range)
    const midPrice = (lowerBound + upperBound) / 2;

    for (let i = 0; i <= gridLevels; i++) {
      const price = lowerBound + (step * i);
      const side = price < midPrice ? 'buy' : 'sell';
      const size = capitalPerLevel / price;

      levels.push({
        price: Math.round(price * 100) / 100,  // Round to 2 decimals
        side,
        size: Math.round(size * 100000) / 100000,  // Round to 5 decimals
        filled: false
      });
    }

    return levels;
  }

  // Setup the initial grid
  async setupGrid(): Promise<void> {
    console.log('\n=== SETTING UP GRID ===');
    console.log(`Symbol: ${this.config.symbol}`);
    console.log(`Range: $${this.config.lowerBound} - $${this.config.upperBound}`);
    console.log(`Levels: ${this.config.gridLevels}`);
    console.log(`Capital: $${this.config.totalCapital}`);

    // Cancel any existing orders
    console.log('\n[1] Canceling existing orders...');
    await this.api.cancelAllOrders([this.config.symbol]);

    // Calculate new grid levels
    console.log('[2] Calculating grid levels...');
    this.gridLevels = this.calculateGridLevels();

    // Display grid
    console.log('\n[3] Grid Levels:');
    console.log('─'.repeat(50));
    this.gridLevels.forEach((level, i) => {
      const indicator = level.side === 'buy' ? '🟢 BUY ' : '🔴 SELL';
      console.log(`  ${indicator} @ $${level.price.toFixed(2)} | Size: ${level.size.toFixed(5)}`);
    });
    console.log('─'.repeat(50));

    // Place all orders in a batch
    console.log('\n[4] Placing grid orders...');
    const orders = this.gridLevels.map(level => ({
      symbol: this.config.symbol,
      side: level.side,
      price: level.price,
      size: level.size
    }));

    try {
      const result = await this.api.placeOrdersBatch(orders);
      console.log('[✓] Grid orders placed successfully');

      // Store order IDs
      if (result.orders) {
        result.orders.forEach((order: any, i: number) => {
          if (this.gridLevels[i]) {
            this.gridLevels[i].orderId = order.oid;
          }
        });
      }
    } catch (error) {
      console.error('[✗] Failed to place grid orders:', error);
      throw error;
    }
  }

  // Handle a fill - place opposing order at next level
  private async handleFill(fill: any): Promise<void> {
    console.log(`\n[FILL] ${fill.side} ${fill.sz} @ $${fill.px}`);

    const filledPrice = parseFloat(fill.px);
    const filledLevel = this.gridLevels.find(l =>
      Math.abs(l.price - filledPrice) < 0.01
    );

    if (!filledLevel) return;

    filledLevel.filled = true;
    this.stats.totalTrades++;

    if (filledLevel.side === 'buy') {
      this.stats.buysFilled++;

      // Find next sell level above
      const nextSellPrice = this.findNextLevelAbove(filledPrice);
      if (nextSellPrice) {
        console.log(`[GRID] Placing opposing SELL @ $${nextSellPrice}`);
        await this.api.placeOrder({
          symbol: this.config.symbol,
          side: 'sell',
          price: nextSellPrice,
          size: filledLevel.size
        });
      }
    } else {
      this.stats.sellsFilled++;

      // Find next buy level below
      const nextBuyPrice = this.findNextLevelBelow(filledPrice);
      if (nextBuyPrice) {
        console.log(`[GRID] Placing opposing BUY @ $${nextBuyPrice}`);
        await this.api.placeOrder({
          symbol: this.config.symbol,
          side: 'buy',
          price: nextBuyPrice,
          size: filledLevel.size
        });
      }
    }

    // Calculate rough PnL (simplified)
    const gridStep = (this.config.upperBound - this.config.lowerBound) / this.config.gridLevels;
    this.stats.realizedPnl += gridStep * filledLevel.size;
  }

  private findNextLevelAbove(price: number): number | null {
    const step = (this.config.upperBound - this.config.lowerBound) / this.config.gridLevels;
    const nextPrice = price + step;
    return nextPrice <= this.config.upperBound ? nextPrice : null;
  }

  private findNextLevelBelow(price: number): number | null {
    const step = (this.config.upperBound - this.config.lowerBound) / this.config.gridLevels;
    const nextPrice = price - step;
    return nextPrice >= this.config.lowerBound ? nextPrice : null;
  }

  // Check if price moved outside range (volatility spike)
  private async checkVolatility(): Promise<boolean> {
    const ticker = await this.api.getTicker(this.config.symbol);
    const currentPrice = parseFloat(ticker.lastPrice || ticker.last);

    const rangeCenter = (this.config.lowerBound + this.config.upperBound) / 2;
    const rangeSize = this.config.upperBound - this.config.lowerBound;

    // Check if price moved more than threshold % from center
    const deviation = Math.abs(currentPrice - rangeCenter) / rangeCenter * 100;

    if (deviation > this.config.volatilityThreshold) {
      console.log(`[VOLATILITY] Price deviation ${deviation.toFixed(2)}% exceeds threshold`);
      return true;
    }

    // Check if price is outside grid range
    if (currentPrice < this.config.lowerBound || currentPrice > this.config.upperBound) {
      console.log(`[VOLATILITY] Price $${currentPrice} outside grid range`);
      return true;
    }

    return false;
  }

  // Adjust grid based on market conditions
  private async adjustGrid(): Promise<void> {
    const now = Date.now();
    if (now - this.lastAdjustTime < this.config.adjustIntervalMs) {
      return;
    }
    this.lastAdjustTime = now;

    console.log('\n[ADJUST] Checking grid conditions...');

    const volatilitySpike = await this.checkVolatility();

    if (volatilitySpike) {
      console.log('[ADJUST] Volatility spike detected - resetting grid');
      this.stats.gridResets++;

      // Get current price and recenter grid
      const ticker = await this.api.getTicker(this.config.symbol);
      const currentPrice = parseFloat(ticker.lastPrice || ticker.last);
      const rangeHalf = (this.config.upperBound - this.config.lowerBound) / 2;

      // Recenter grid around current price
      this.config.lowerBound = currentPrice - rangeHalf;
      this.config.upperBound = currentPrice + rangeHalf;

      await this.setupGrid();
    } else {
      console.log('[ADJUST] Grid conditions normal');
    }
  }

  // Main bot loop
  async start(): Promise<void> {
    console.log('\n╔══════════════════════════════════════╗');
    console.log('║     BULK GRID TRADING BOT v1.0       ║');
    console.log('╚══════════════════════════════════════╝\n');

    this.isRunning = true;

    // Setup initial grid
    await this.setupGrid();

    // Connect to WebSocket
    console.log('\n[WS] Connecting to real-time feed...');
    await this.ws.connect();

    // Subscribe to orderbook for price monitoring
    this.ws.subscribeOrderbook(this.config.symbol, (data) => {
      if (data.bids?.[0]) {
        const bid = parseFloat(data.bids[0][0]);
        const ask = data.asks?.[0] ? parseFloat(data.asks[0][0]) : bid;
        this.currentMidPrice = (bid + ask) / 2;
      }
    });

    // Subscribe to fills
    this.ws.subscribeFills(async (data) => {
      if (data.type === 'fill') {
        await this.handleFill(data);
      }
    });

    // Periodic adjustment loop
    const adjustLoop = setInterval(async () => {
      if (this.isRunning) {
        await this.adjustGrid();
        this.printStats();
      }
    }, this.config.adjustIntervalMs);

    // Handle shutdown
    process.on('SIGINT', async () => {
      console.log('\n\n[SHUTDOWN] Stopping bot...');
      this.isRunning = false;
      clearInterval(adjustLoop);

      // Cancel all orders on shutdown
      console.log('[SHUTDOWN] Canceling all orders...');
      await this.api.cancelAllOrders([this.config.symbol]);

      this.ws.close();
      this.printFinalStats();
      process.exit(0);
    });

    console.log('\n[✓] Bot running. Press Ctrl+C to stop.\n');
  }

  private printStats(): void {
    const runtime = Math.floor((Date.now() - this.stats.startTime) / 1000 / 60);
    console.log('\n--- STATS ---');
    console.log(`Runtime: ${runtime} minutes`);
    console.log(`Total Trades: ${this.stats.totalTrades}`);
    console.log(`Buys Filled: ${this.stats.buysFilled} | Sells Filled: ${this.stats.sellsFilled}`);
    console.log(`Estimated PnL: $${this.stats.realizedPnl.toFixed(2)}`);
    console.log(`Grid Resets: ${this.stats.gridResets}`);
    console.log('-------------\n');
  }

  private printFinalStats(): void {
    console.log('\n╔══════════════════════════════════════╗');
    console.log('║          FINAL STATISTICS            ║');
    console.log('╠══════════════════════════════════════╣');
    console.log(`║ Total Trades:     ${this.stats.totalTrades.toString().padStart(15)} ║`);
    console.log(`║ Buys Filled:      ${this.stats.buysFilled.toString().padStart(15)} ║`);
    console.log(`║ Sells Filled:     ${this.stats.sellsFilled.toString().padStart(15)} ║`);
    console.log(`║ Realized PnL:     $${this.stats.realizedPnl.toFixed(2).padStart(14)} ║`);
    console.log(`║ Grid Resets:      ${this.stats.gridResets.toString().padStart(15)} ║`);
    console.log('╚══════════════════════════════════════╝\n');
  }

  // Get current state for visualization
  getState(): object {
    return {
      config: this.config,
      gridLevels: this.gridLevels,
      currentMidPrice: this.currentMidPrice,
      stats: this.stats,
      isRunning: this.isRunning
    };
  }
}

// ============================================================================
// MAIN ENTRY POINT
// ============================================================================

async function main() {
  // Load configuration from environment
  const apiConfig: BulkConfig = {
    httpUrl: process.env.BULK_HTTP_URL || 'https://exchange-api2.bulk.trade/api/v1',
    wsUrl: process.env.BULK_WS_URL || 'wss://exchange-wss.bulk.trade',
    publicKey: process.env.BULK_PUBLIC_KEY || '',
    privateKey: process.env.BULK_PRIVATE_KEY || ''
  };

  if (!apiConfig.publicKey || !apiConfig.privateKey) {
    console.error('Error: BULK_PUBLIC_KEY and BULK_PRIVATE_KEY must be set');
    process.exit(1);
  }

  const gridConfig: GridConfig = {
    symbol: process.env.GRID_SYMBOL || 'BTC-USD',
    lowerBound: parseFloat(process.env.GRID_LOWER || '60000'),
    upperBound: parseFloat(process.env.GRID_UPPER || '70000'),
    gridLevels: parseInt(process.env.GRID_LEVELS || '10'),
    totalCapital: parseFloat(process.env.GRID_CAPITAL || '10000'),
    adjustIntervalMs: parseInt(process.env.GRID_ADJUST_INTERVAL || '300000'),
    volatilityThreshold: parseFloat(process.env.GRID_VOLATILITY_THRESHOLD || '5')
  };

  const bot = new GridTradingBot(apiConfig, gridConfig);
  await bot.start();
}

// Export for testing and visualization server
export { GridTradingBot, BulkApiClient, BulkWebSocket, GridConfig, BulkConfig };

// Run if executed directly (not when imported)
const isMainModule = process.argv[1]?.includes('gridBot');
if (isMainModule) {
  main().catch(console.error);
}
