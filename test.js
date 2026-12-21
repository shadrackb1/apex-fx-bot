'use strict';

// Small built-in tests for the pure risk and P/L logic used by server.js.
// The server is not imported here because it starts an HTTP listener and a WebSocket.
const assert = require('assert');

function clampPct(total, target) {
  if (!target) return 0;
  return Math.min(100, Math.max(0, (total / target) * 100));
}

function canTrade({ enabled, targetReached, totalProfit, target, dailyProfit, dailyLossLimit, openCount, maxOpen, pending, connected }) {
  if (!enabled) return false;
  if (targetReached || totalProfit >= target) return false;
  if (dailyProfit <= -dailyLossLimit) return false;
  if (openCount >= maxOpen) return false;
  if (pending) return false;
  return connected;
}

function signalFromTicks(a, b) {
  if (b > a) return 'CALL';
  if (b < a) return 'PUT';
  return null;
}

assert.strictEqual(clampPct(100, 200), 50);
assert.strictEqual(clampPct(-10, 200), 0);
assert.strictEqual(clampPct(250, 200), 100);
assert.strictEqual(signalFromTicks(100, 101), 'CALL');
assert.strictEqual(signalFromTicks(100, 99), 'PUT');
assert.strictEqual(signalFromTicks(100, 100), null);

const base = { enabled: true, targetReached: false, totalProfit: 0, target: 200, dailyProfit: 0, dailyLossLimit: 20, openCount: 0, maxOpen: 3, pending: false, connected: true };
assert.strictEqual(canTrade(base), true);
assert.strictEqual(canTrade({ ...base, enabled: false }), false);
assert.strictEqual(canTrade({ ...base, totalProfit: 200 }), false);
assert.strictEqual(canTrade({ ...base, dailyProfit: -20 }), false);
assert.strictEqual(canTrade({ ...base, openCount: 3 }), false);
assert.strictEqual(canTrade({ ...base, pending: true }), false);
assert.strictEqual(canTrade({ ...base, connected: false }), false);

console.log('All tests passed');
