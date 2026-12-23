'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const PAT = process.env.DERIV_PAT || '';
const APP_ID = process.env.DERIV_APP_ID || '';
const ACCOUNT_ID = process.env.DERIV_ACCOUNT_ID || '';
const SYMBOL = process.env.DERIV_SYMBOL || 'R_100';
const STAKE = Number(process.env.STAKE_USD || 1);
const TARGET_PROFIT = Number(process.env.TARGET_PROFIT_USD || 200);
const DAILY_LOSS_LIMIT = Number(process.env.DAILY_LOSS_LIMIT_USD || 20);
const MAX_OPEN = Number(process.env.MAX_OPEN_TRADES || 3);
const COOLDOWN_MS = Number(process.env.COOLDOWN_MS || 30000);
const DURATION_TICKS = Number(process.env.DURATION_TICKS || 5);
const TAKE_PROFIT_TRADE = Number(process.env.TAKE_PROFIT_TRADE_USD || 0.30);
const ALERT_URL = process.env.TRADE_ALERT_URL || 'https://ntfy.sh/apex-fx-bot-pixel-20261221';
const ALERT_MIN_INTERVAL_MS = Number(process.env.ALERT_MIN_INTERVAL_MS || 10000);
const STRATEGY_REFRESH_MS = Number(process.env.STRATEGY_REFRESH_MS || 15000);
const MIN_STRATEGY_SAMPLES = Number(process.env.MIN_STRATEGY_SAMPLES || 20);
const WIN_PROFIT_PER_TRADE = 0.92;
const DEFAULT_STRATEGY = process.env.DEFAULT_STRATEGY || 'momentum';
const RANDOM_FILTER = String(process.env.RANDOM_FILTER || 'false').toLowerCase() === 'true';
const RANDOM_SKIP_RATE = Number(process.env.RANDOM_SKIP_RATE || 0.25);
const RANDOM_LOSS_PAUSE_MIN_MS = Number(process.env.RANDOM_LOSS_PAUSE_MIN_MS || 8000);
const RANDOM_LOSS_PAUSE_MAX_MS = Number(process.env.RANDOM_LOSS_PAUSE_MAX_MS || 20000);
const TRADE_ENABLED = String(process.env.TRADE_ENABLED || 'true').toLowerCase() !== 'false';
const API_BASE = 'https://api.derivws.com';
const STATE_FILE = path.join(__dirname, 'bot-state.json');

const state = {
  botId: 'apex-fx-bot-1',
  accountId: ACCOUNT_ID,
  symbol: SYMBOL,
  demoOnly: true,
  state: 'starting',
  connected: false,
  tradeEnabled: TRADE_ENABLED,
  balance: null,
  startBalance: null,
  totalProfit: 0,
  dailyProfit: 0,
  day: eatDay(),
  targetProfit: TARGET_PROFIT,
  dailyLossLimit: DAILY_LOSS_LIMIT,
  stake: STAKE,
  maxOpen: MAX_OPEN,
  takeProfitTrade: TAKE_PROFIT_TRADE,
  activeStrategy: DEFAULT_STRATEGY,
  randomFilter: {
    enabled: RANDOM_FILTER,
    skipRate: RANDOM_SKIP_RATE,
    lossPauseMinMs: RANDOM_LOSS_PAUSE_MIN_MS,
    lossPauseMaxMs: RANDOM_LOSS_PAUSE_MAX_MS,
    skippedSignals: 0,
    lossPauses: 0,
    pausedUntil: null,
  },
  strategyStats: {},
  tickHistorySize: 0,
  openTrades: [],
  trades: [],
  ticks: [],
  lastTick: null,
  lastSignal: null,
  lastError: null,
  lastMessageAt: null,
  startedAt: new Date().toISOString(),
  targetReached: false,
  haltedReason: null,
};

let ws = null;
let reconnectTimer = null;
let watchdogTimer = null;
let balanceTimer = null;
let proposalPending = false;
let lastOrderAt = 0;
let requestSeq = 1;
let pendingTrade = null;
let stopped = false;
let tickHistory = [];
let activeStrategy = DEFAULT_STRATEGY;
let lastStrategyEvalAt = 0;
let alertQueue = [];
let alertTimer = null;
let lastAlertAt = 0;
let randomPauseUntil = 0;

function eatDay() {
  return new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
}

function now() {
  return new Date().toISOString();
}

function log(...args) {
  console.log(now(), ...args);
}

function notify(text) {
  if (!ALERT_URL) return;
  alertQueue.push(text);
  if (alertQueue.length > 50) alertQueue = alertQueue.slice(-50);
  scheduleAlertFlush();
}

function scheduleAlertFlush() {
  if (alertTimer || !alertQueue.length) return;
  const wait = Math.max(0, lastAlertAt + ALERT_MIN_INTERVAL_MS - Date.now());
  alertTimer = setTimeout(async () => {
    alertTimer = null;
    if (!alertQueue.length) return;
    const lines = alertQueue.splice(0, 50);
    lastAlertAt = Date.now();
    try {
      const r = await fetch(ALERT_URL, {
        method: 'POST',
        headers: { 'Title': 'Apex FX Bot', 'Priority': 'default', 'Tags': 'chart_with_upwards_trend' },
        body: lines.join('\n'),
      });
      if (!r.ok) log('ALERT FAIL', r.status);
    } catch (e) {
      log('ALERT ERROR', e.message);
    }
    if (alertQueue.length) scheduleAlertFlush();
  }, wait);
}

function saveState() {
  try {
    const data = {
      totalProfit: state.totalProfit,
      day: state.day,
      dailyProfit: state.dailyProfit,
      targetReached: state.targetReached,
      startBalance: state.startBalance,
      trades: state.trades.slice(0, 100),
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    // Ephemeral filesystems may reject writes. The bot still works in memory.
  }
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (typeof data.totalProfit === 'number') state.totalProfit = data.totalProfit;
    if (typeof data.dailyProfit === 'number') state.dailyProfit = data.dailyProfit;
    if (typeof data.day === 'string') state.day = data.day;
    if (Array.isArray(data.trades)) state.trades = data.trades.slice(0, 100);
    if (typeof data.startBalance === 'number') state.startBalance = data.startBalance;
    if (data.targetReached) state.targetReached = true;
  } catch (e) {
    // Ignore a missing or broken state file.
  }
}

function resetDayIfNeeded() {
  const today = eatDay();
  if (state.day !== today) {
    state.day = today;
    state.dailyProfit = 0;
    if (!state.targetReached) state.haltedReason = null;
    saveState();
  }
}

function nextReq() {
  return requestSeq++;
}

function send(msg) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(msg));
    return true;
  } catch (e) {
    state.lastError = String(e.message || e);
    return false;
  }
}

async function getOtpUrl() {
  if (!PAT || !APP_ID || !ACCOUNT_ID) {
    throw new Error('Missing DERIV_PAT, DERIV_APP_ID or DERIV_ACCOUNT_ID');
  }
  const url = `${API_BASE}/trading/v1/options/accounts/${encodeURIComponent(ACCOUNT_ID)}/otp`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${PAT}`,
      'Deriv-App-ID': APP_ID,
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.data || !body.data.url) {
    throw new Error(`OTP request failed (${res.status}): ${JSON.stringify(body).slice(0, 300)}`);
  }
  return body.data.url;
}

function canOpenTrade() {
  resetDayIfNeeded();
  if (!TRADE_ENABLED) return { ok: false, reason: 'trading disabled' };
  if (state.targetReached || state.totalProfit >= state.targetProfit) return { ok: false, reason: 'target reached' };
  if (state.dailyProfit <= -state.dailyLossLimit) return { ok: false, reason: 'daily loss limit reached' };
  if (state.openTrades.length >= state.maxOpen) return { ok: false, reason: 'max open trades' };
  if (proposalPending || pendingTrade) return { ok: false, reason: 'proposal pending' };
  if (!state.connected) return { ok: false, reason: 'not connected' };
  return { ok: true };
}

const STRATEGIES = {
  momentum: (t, i) => {
    if (i < 1) return null;
    if (t[i].quote > t[i - 1].quote) return 'CALL';
    if (t[i].quote < t[i - 1].quote) return 'PUT';
    return null;
  },
  reversal: (t, i) => {
    if (i < 1) return null;
    if (t[i].quote > t[i - 1].quote) return 'PUT';
    if (t[i].quote < t[i - 1].quote) return 'CALL';
    return null;
  },
  breakout: (t, i) => {
    if (i < 5) return null;
    const prev = t.slice(i - 5, i).reduce((sum, x) => sum + x.quote, 0) / 5;
    if (t[i].quote > prev) return 'CALL';
    if (t[i].quote < prev) return 'PUT';
    return null;
  },
  trend3: (t, i) => {
    if (i < 3) return null;
    const a = t[i - 2].quote, b = t[i - 1].quote, c = t[i].quote;
    if (c > b && b > a) return 'CALL';
    if (c < b && b < a) return 'PUT';
    return null;
  },
  reversal3: (t, i) => {
    if (i < 3) return null;
    const a = t[i - 2].quote, b = t[i - 1].quote, c = t[i].quote;
    if (c > b && b > a) return 'PUT';
    if (c < b && b < a) return 'CALL';
    return null;
  },
  digit_over_1: () => 'DIGITOVER',
  digit_differs_5: () => 'DIGITDIFF',
};

function lastDigit(price) {
  return Number(Number(price).toFixed(2).slice(-1));
}

function evaluateStrategies() {
  const h = tickHistory;
  const out = {};
  for (const name of Object.keys(STRATEGIES)) {
    let wins = 0, losses = 0, total = 0;
    for (let i = 10; i + DURATION_TICKS < h.length; i++) {
      const signal = STRATEGIES[name](h, i);
      if (!signal) continue;
      const entry = h[i].quote;
      const exit = h[i + DURATION_TICKS].quote;
      const won = signal === 'DIGITOVER' ? lastDigit(exit) > 1 : (signal === 'DIGITDIFF' ? lastDigit(exit) !== 5 : (signal === 'CALL' ? exit > entry : exit < entry));
      if (won) wins++; else losses++;
      total++;
    }
    const winProfit = name === 'digit_over_1' ? 0.22 : (name === 'digit_differs_5' ? 0.09 : WIN_PROFIT_PER_TRADE);
    const profit = Math.round((wins * winProfit - losses * STAKE) * 100) / 100;
    out[name] = { wins, losses, total, winRate: total ? Math.round((wins / total) * 1000) / 10 : 0, profit };
  }
  return out;
}

function selectStrategy(force) {
  if (!force && Date.now() - lastStrategyEvalAt < STRATEGY_REFRESH_MS) return;
  if (tickHistory.length < MIN_STRATEGY_SAMPLES + DURATION_TICKS + 10) return;
  const stats = evaluateStrategies();
  let best = activeStrategy;
  let bestRate = -1;
  let bestProfit = -Infinity;
  for (const name of Object.keys(stats)) {
    const s = stats[name];
    if (s.total < MIN_STRATEGY_SAMPLES) continue;
    if (s.profit > bestProfit || (s.profit === bestProfit && s.winRate > bestRate)) {
      best = name;
      bestRate = s.winRate;
      bestProfit = s.profit;
    }
  }
  if (best !== activeStrategy) {
    log('STRATEGY SWITCH', activeStrategy, '->', best, 'evals', JSON.stringify(stats));
    activeStrategy = best;
  }
  state.activeStrategy = activeStrategy;
  state.strategyStats = stats;
  lastStrategyEvalAt = Date.now();
}

function requestProposal(contractType) {
  const check = canOpenTrade();
  if (!check.ok) return;
  proposalPending = true;
  state.lastSignal = { contractType, strategy: activeStrategy, at: now(), quote: state.lastTick && state.lastTick.quote };
  const req_id = nextReq();
  pendingTrade = { req_id, contractType, strategy: activeStrategy };
  const proposalReq = {
    proposal: 1,
    subscribe: 1,
    amount: STAKE,
    basis: 'stake',
    contract_type: contractType,
    currency: 'USD',
    underlying_symbol: SYMBOL,
    duration: DURATION_TICKS,
    duration_unit: 't',
    req_id,
  };
  if (contractType === 'DIGITOVER') proposalReq.barrier = 1;
  if (contractType === 'DIGITDIFF') proposalReq.barrier = 5;
  send(proposalReq);
}

function maybeTrade() {
  if (tickHistory.length < 3) return;
  if (!canOpenTrade().ok) return;
  if (Date.now() - lastOrderAt < COOLDOWN_MS) return;
  if (RANDOM_FILTER) {
    if (Date.now() < randomPauseUntil) return;
    if (Math.random() < RANDOM_SKIP_RATE) {
      state.randomFilter.skippedSignals += 1;
      lastOrderAt = Date.now();
      return;
    }
  }
  const signal = STRATEGIES[activeStrategy](tickHistory, tickHistory.length - 1);
  if (signal) requestProposal(signal);
}

function onProposal(msg) {
  if (!pendingTrade || !msg.proposal || !msg.proposal.id) return;
  const price = msg.proposal.ask_price;
  const req_id = nextReq();
  pendingTrade.proposalId = msg.proposal.id;
  pendingTrade.askPrice = price;
  log('Proposal', pendingTrade.contractType, 'ask', price, 'payout', msg.proposal.payout);
  send({ buy: msg.proposal.id, price, req_id });
  if (msg.subscription && msg.subscription.id) {
    send({ forget: msg.subscription.id });
  }
}

function onBuy(msg) {
  if (!msg.buy || !msg.buy.contract_id) return;
  lastOrderAt = Date.now();
  const b = msg.buy;
  if (typeof b.balance_after === 'number') state.balance = b.balance_after;
  const trade = {
    contractId: b.contract_id,
    direction: pendingTrade ? pendingTrade.contractType : 'UNKNOWN',
    strategy: pendingTrade ? pendingTrade.strategy : activeStrategy,
    stake: STAKE,
    buyPrice: b.buy_price,
    payout: b.payout,
    openedAt: now(),
    status: 'open',
    profit: 0,
    balanceAfter: b.balance_after,
  };
  state.openTrades.push(trade);
  pendingTrade = null;
  proposalPending = false;
  log('BUY', trade.contractId, trade.direction, 'price', b.buy_price, 'balance', b.balance_after);
  notify(`OPEN ${trade.direction} #${trade.contractId} stake $${STAKE} balance $${b.balance_after}`);
  send({ proposal_open_contract: 1, contract_id: b.contract_id, subscribe: 1, req_id: nextReq() });
  send({ balance: 1, req_id: nextReq() });
  saveState();
}

function findOpen(contractId) {
  return state.openTrades.find((t) => Number(t.contractId) === Number(contractId));
}

function onContract(msg) {
  const c = msg.proposal_open_contract;
  if (!c || !c.contract_id) return;
  const trade = findOpen(c.contract_id);
  if (!trade) return;
  if (typeof c.profit === 'number') trade.profit = c.profit;
  trade.status = c.status || trade.status;
  trade.peakProfit = Math.max(trade.peakProfit || 0, Number(c.profit || 0));
  if (!c.is_sold && c.status === 'open' && !c.is_expired && Number(c.profit || 0) >= TAKE_PROFIT_TRADE && Number(c.is_valid_to_sell) === 1 && !trade.sellRequested) {
    trade.sellRequested = true;
    log('TAKE PROFIT SELL', trade.contractId, 'profit', c.profit);
    send({ sell: Number(c.contract_id), price: 0, req_id: nextReq() });
  }
  if (c.is_sold) {
    const profit = Number(c.profit || 0);
    trade.profit = profit;
    trade.status = c.status || (profit >= 0 ? 'won' : 'lost');
    trade.closedAt = now();
    trade.exitTick = c.exit_tick;
    trade.entrySpot = c.entry_spot;
    state.openTrades = state.openTrades.filter((t) => Number(t.contractId) !== Number(c.contract_id));
    state.totalProfit = Math.round((state.totalProfit + profit) * 100) / 100;
    state.dailyProfit = Math.round((state.dailyProfit + profit) * 100) / 100;
    state.trades.unshift(trade);
    state.trades = state.trades.slice(0, 100);
    if (RANDOM_FILTER && profit < 0) {
      const pauseMs = RANDOM_LOSS_PAUSE_MIN_MS + Math.floor(Math.random() * Math.max(1, RANDOM_LOSS_PAUSE_MAX_MS - RANDOM_LOSS_PAUSE_MIN_MS + 1));
      randomPauseUntil = Date.now() + pauseMs;
      state.randomFilter.lossPauses += 1;
      state.randomFilter.pausedUntil = new Date(randomPauseUntil).toISOString();
      log('RANDOM LOSS PAUSE', pauseMs, 'ms');
    }
    if (state.totalProfit >= state.targetProfit) {
      state.targetReached = true;
      state.state = 'target reached';
      state.haltedReason = 'target reached';
      log('TARGET REACHED', state.totalProfit);
    }
    if (state.dailyProfit <= -state.dailyLossLimit) {
      state.state = 'daily loss limit reached';
      state.haltedReason = 'daily loss limit reached';
      log('DAILY LOSS LIMIT REACHED', state.dailyProfit);
    }
    log('CLOSED', trade.contractId, trade.status, 'profit', profit, 'total', state.totalProfit, 'daily', state.dailyProfit);
    saveState();
  }
}

function handleMessage(msg) {
  state.lastMessageAt = now();
  if (msg.error) {
    state.lastError = `${msg.msg_type || 'error'}: ${msg.error.message || JSON.stringify(msg.error)}`;
    log('API ERROR', state.lastError);
    if (msg.msg_type === 'proposal' || msg.msg_type === 'buy') {
      proposalPending = false;
      pendingTrade = null;
    }
    if (msg.msg_type === 'sell' && msg.echo_req && msg.echo_req.sell) {
      const t = findOpen(msg.echo_req.sell);
      if (t) t.sellRequested = false;
    }
    return;
  }
  if (msg.msg_type === 'balance' && msg.balance) {
    state.balance = Number(msg.balance.balance);
    if (state.startBalance === null) {
      state.startBalance = state.balance;
      saveState();
    }
  } else if (msg.msg_type === 'tick' && msg.tick) {
    const t = { quote: Number(msg.tick.quote), epoch: msg.tick.epoch };
    state.lastTick = t;
    state.ticks.push(t);
    if (state.ticks.length > 40) state.ticks.shift();
    tickHistory.push(t);
    if (tickHistory.length > 2000) tickHistory.shift();
    state.tickHistorySize = tickHistory.length;
    selectStrategy(false);
    maybeTrade();
  } else if (msg.msg_type === 'proposal') {
    onProposal(msg);
  } else if (msg.msg_type === 'buy') {
    onBuy(msg);
  } else if (msg.msg_type === 'proposal_open_contract') {
    onContract(msg);
  }
}

function clearTimers() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (watchdogTimer) clearInterval(watchdogTimer);
  if (balanceTimer) clearInterval(balanceTimer);
  reconnectTimer = watchdogTimer = balanceTimer = null;
}

function scheduleReconnect(reason) {
  if (stopped) return;
  state.connected = false;
  state.state = 'reconnecting';
  proposalPending = false;
  pendingTrade = null;
  if (ws) {
    try { ws.close(); } catch (e) {}
  }
  ws = null;
  clearTimers();
  state.lastError = reason || state.lastError;
  log('Reconnect in 5s:', reason || 'connection closed');
  reconnectTimer = setTimeout(connect, 5000);
}

async function connect() {
  if (stopped) return;
  state.state = 'connecting';
  let otpUrl;
  try {
    otpUrl = await getOtpUrl();
  } catch (e) {
    state.lastError = String(e.message || e);
    log('OTP failed:', state.lastError);
    scheduleReconnect(state.lastError);
    return;
  }

  try {
    ws = new WebSocket(otpUrl);
  } catch (e) {
    scheduleReconnect(String(e.message || e));
    return;
  }

  ws.addEventListener('open', () => {
    state.connected = true;
    state.state = 'running';
    state.lastError = null;
    state.lastMessageAt = now();
    log('Connected to Deriv demo WebSocket');
    send({ balance: 1, subscribe: 1, req_id: nextReq() });
    send({ ticks: SYMBOL, subscribe: 1, req_id: nextReq() });
    send({ portfolio: 1, req_id: nextReq() });
    for (const t of state.openTrades) {
      send({ proposal_open_contract: 1, contract_id: t.contractId, subscribe: 1, req_id: nextReq() });
    }

    clearInterval(watchdogTimer);
    watchdogTimer = setInterval(() => {
      if (!state.connected) return;
      const last = state.lastMessageAt ? new Date(state.lastMessageAt).getTime() : 0;
      if (Date.now() - last > 45000) {
        scheduleReconnect('watchdog: no messages for 45s');
      }
    }, 15000);

    clearInterval(balanceTimer);
    balanceTimer = setInterval(() => {
      send({ balance: 1, req_id: nextReq() });
    }, 30000);
  });

  ws.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch (e) { return; }
    if (msg.msg_type === 'portfolio' && msg.portfolio) {
      const active = new Set((msg.portfolio.contracts || []).map((c) => Number(c.contract_id)).filter(Boolean));
      for (const c of msg.portfolio.contracts || []) {
        if (Number(c.contract_id) && !findOpen(c.contract_id)) {
          send({ proposal_open_contract: 1, contract_id: c.contract_id, subscribe: 1, req_id: nextReq() });
        }
      }
      const before = state.openTrades.length;
      state.openTrades = state.openTrades.filter((t) => {
        const id = Number(t.contractId);
        if (active.has(id)) return true;
        const ageMs = Date.now() - new Date(t.openedAt).getTime();
        if (ageMs > 120000) {
          log('PRUNE stale open trade', t.contractId, 'age', Math.round(ageMs / 1000), 's');
          return false;
        }
        return true;
      });
      if (state.openTrades.length !== before) saveState();
    }
    handleMessage(msg);
  });

  ws.addEventListener('close', () => scheduleReconnect('websocket closed'));
  ws.addEventListener('error', () => {
    state.lastError = 'websocket error';
  });
}

function statusJson() {
  return {
    ...state,
    progressPct: state.targetProfit ? Math.min(100, Math.max(0, (state.totalProfit / state.targetProfit) * 100)) : 0,
    riskNotice: 'Demo account only. No trading bot can guarantee profit or a target.',
  };
}

function htmlPage() {
  const s = statusJson();
  const rows = s.trades.slice(0, 30).map((t) => `
    <tr>
      <td>${t.contractId}</td>
      <td>${t.direction}</td>
      <td>${t.status}</td>
      <td class="${t.profit >= 0 ? 'win' : 'loss'}">${t.profit >= 0 ? '+' : ''}${Number(t.profit).toFixed(2)}</td>
      <td>${t.closedAt || t.openedAt || ''}</td>
    </tr>`).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="10">
<title>Apex FX Bot (Deriv Demo)</title>
<style>
  body{margin:0;background:#0e1512;color:#f7f5ef;font-family:Georgia,'Times New Roman',serif}
  main{max-width:900px;margin:0 auto;padding:28px 18px 48px}
  h1{font-size:30px;margin:0 0 4px}
  .sub{color:#a9b8af;font-family:Arial,sans-serif;font-size:13px;margin-bottom:22px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:20px}
  .card{background:#17211c;border:1px solid #2a3a31;border-radius:10px;padding:14px}
  .label{font-family:Arial,sans-serif;font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#8fa397}
  .value{font-size:24px;margin-top:5px}
  .win{color:#7fd6a4}.loss{color:#f08c7c}
  .bar{height:8px;background:#24332b;border-radius:99px;overflow:hidden;margin-top:8px}
  .bar i{display:block;height:100%;background:#c9824f}
  table{width:100%;border-collapse:collapse;font-family:Arial,sans-serif;font-size:13px;background:#17211c;border-radius:10px;overflow:hidden}
  th,td{padding:9px 10px;text-align:left;border-bottom:1px solid #24332b}
  th{color:#8fa397;font-weight:600;background:#131c17}
  .notice{margin-top:18px;color:#c7b299;font-family:Arial,sans-serif;font-size:12px;line-height:1.5}
  code{color:#e5c9a9}
</style>
</head>
<body>
<main>
  <h1>Apex FX Bot</h1>
  <div class="sub">Deriv demo account ${s.accountId || 'not set'} · ${s.symbol} · ${s.stake} USD stake · auto-refresh 10s</div>
  <div class="grid">
    <div class="card"><div class="label">State</div><div class="value">${s.state}</div></div>
    <div class="card"><div class="label">Balance</div><div class="value">${s.balance === null ? '...' : Number(s.balance).toFixed(2)} USD</div></div>
    <div class="card"><div class="label">Total profit</div><div class="value ${s.totalProfit >= 0 ? 'win' : 'loss'}">${s.totalProfit >= 0 ? '+' : ''}${Number(s.totalProfit).toFixed(2)} USD</div></div>
    <div class="card"><div class="label">Target ${s.targetProfit} USD</div><div class="value">${s.progressPct.toFixed(1)}%</div><div class="bar"><i style="width:${s.progressPct}%"></i></div></div>
    <div class="card"><div class="label">Daily P/L</div><div class="value ${s.dailyProfit >= 0 ? 'win' : 'loss'}">${s.dailyProfit >= 0 ? '+' : ''}${Number(s.dailyProfit).toFixed(2)} USD</div></div>
    <div class="card"><div class="label">Last price</div><div class="value">${s.lastTick ? s.lastTick.quote : '...'}</div></div>
  </div>
  <div class="card" style="margin-bottom:20px"><div class="label">Open trades (${s.openTrades.length}/${s.maxOpen})</div><div class="value" style="font-size:16px">${s.openTrades.length ? s.openTrades.map((t) => `${t.contractId} ${t.direction} ${t.status} ${Number(t.profit).toFixed(2)}`).join('<br>') : 'None'}</div></div>
  <table>
    <thead><tr><th>Contract</th><th>Direction</th><th>Status</th><th>Profit</th><th>Closed</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="5">No closed trades yet.</td></tr>'}</tbody>
  </table>
  <p class="notice">${s.riskNotice} Daily loss cap: ${s.dailyLossLimit} USD. Trading stops at the target or the daily cap. Data: <code>/status</code> · Health: <code>/health</code></p>
</main>
</body>
</html>`;
}

const SELF_URL = process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || '';
if (SELF_URL) {
  setInterval(() => {
    fetch(`${SELF_URL.replace(/\/$/, '')}/health`).catch(() => {});
  }, 10 * 60 * 1000);
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'apex-fx-bot', connected: state.connected, state: state.state }));
  } else if (url === '/status') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(statusJson(), null, 2));
  } else {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(htmlPage());
  }
});

loadState();
server.listen(PORT, () => {
  log('HTTP server on', PORT);
  if (!TRADE_ENABLED) log('TRADE_ENABLED=false: monitoring only');
  connect();
});

process.on('SIGTERM', () => {
  stopped = true;
  clearTimers();
  if (ws) { try { ws.close(); } catch (e) {} }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000);
});
