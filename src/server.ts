/**
 * Dashboard Server
 *
 * Serves the visualization dashboard and provides real-time bot status via WebSocket.
 */

import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'http';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { GridTradingBot, BulkConfig, GridConfig } from './gridBot.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/status' });

// Serve static files
app.use(express.static(join(__dirname, '../public')));

// Connected clients
const clients = new Set<WebSocket>();

wss.on('connection', (ws) => {
  console.log('[Server] Dashboard client connected');
  clients.add(ws);

  ws.on('close', () => {
    clients.delete(ws);
    console.log('[Server] Dashboard client disconnected');
  });
});

// Broadcast state to all connected clients
function broadcastState(state: object) {
  const data = JSON.stringify(state);
  clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data);
    }
  });
}

// Main
async function main() {
  const port = parseInt(process.env.PORT || '8080');

  // Load configuration
  const apiConfig: BulkConfig = {
    httpUrl: process.env.BULK_HTTP_URL || 'https://exchange-api2.bulk.trade/api/v1',
    wsUrl: process.env.BULK_WS_URL || 'wss://exchange-wss.bulk.trade',
    publicKey: process.env.BULK_PUBLIC_KEY || 'DEMO_KEY',
    privateKey: process.env.BULK_PRIVATE_KEY || 'DEMO_PRIVATE_KEY'
  };

  const gridConfig: GridConfig = {
    symbol: process.env.GRID_SYMBOL || 'BTC-USD',
    lowerBound: parseFloat(process.env.GRID_LOWER || '60000'),
    upperBound: parseFloat(process.env.GRID_UPPER || '70000'),
    gridLevels: parseInt(process.env.GRID_LEVELS || '10'),
    totalCapital: parseFloat(process.env.GRID_CAPITAL || '10000'),
    adjustIntervalMs: parseInt(process.env.GRID_ADJUST_INTERVAL || '300000'),
    volatilityThreshold: parseFloat(process.env.GRID_VOLATILITY_THRESHOLD || '5')
  };

  // Start HTTP server
  server.listen(port, () => {
    console.log(`\n╔══════════════════════════════════════╗`);
    console.log(`║     BULK GRID BOT DASHBOARD          ║`);
    console.log(`╠══════════════════════════════════════╣`);
    console.log(`║ Dashboard: http://localhost:${port}      ║`);
    console.log(`║ WebSocket: ws://localhost:${port}/status ║`);
    console.log(`╚══════════════════════════════════════╝\n`);
  });

  // Demo mode if no keys provided
  if (apiConfig.publicKey === 'DEMO_KEY') {
    console.log('[Server] Running in DEMO mode - no real trading');
    console.log('[Server] Set BULK_PUBLIC_KEY and BULK_PRIVATE_KEY for live trading\n');

    // Send demo state updates
    let demoState = {
      isRunning: true,
      config: gridConfig,
      gridLevels: [] as any[],
      currentMidPrice: 65000,
      stats: {
        totalTrades: 0,
        buysFilled: 0,
        sellsFilled: 0,
        realizedPnl: 0,
        gridResets: 0,
        startTime: Date.now()
      }
    };

    // Generate grid levels
    const step = (gridConfig.upperBound - gridConfig.lowerBound) / gridConfig.gridLevels;
    for (let i = 0; i <= gridConfig.gridLevels; i++) {
      const price = gridConfig.lowerBound + (step * i);
      demoState.gridLevels.push({
        price,
        side: price < demoState.currentMidPrice ? 'buy' : 'sell',
        size: (gridConfig.totalCapital / gridConfig.gridLevels) / price,
        filled: false
      });
    }

    setInterval(() => {
      // Simulate price movement
      demoState.currentMidPrice += (Math.random() - 0.5) * 100;
      demoState.currentMidPrice = Math.max(
        gridConfig.lowerBound,
        Math.min(gridConfig.upperBound, demoState.currentMidPrice)
      );

      // Simulate fills
      if (Math.random() > 0.8) {
        demoState.stats.totalTrades++;
        if (Math.random() > 0.5) {
          demoState.stats.buysFilled++;
        } else {
          demoState.stats.sellsFilled++;
        }
        demoState.stats.realizedPnl += (Math.random() * 20);
      }

      broadcastState(demoState);
    }, 1000);

    return;
  }

  // Live trading mode
  const bot = new GridTradingBot(apiConfig, gridConfig);

  // Broadcast state periodically
  setInterval(() => {
    broadcastState(bot.getState());
  }, 1000);

  // Start bot
  await bot.start();
}

main().catch(console.error);
