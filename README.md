# Apex FX Bot (Deriv demo)

A small Node.js bot that trades the Deriv demo Options account on R_100 and shows a live status page.

## What it does

- Connects to Deriv's current Options API at `api.derivws.com`.
- Gets a short-lived WebSocket URL through the OTP endpoint.
- Subscribes to R_100 ticks.
- Uses a simple momentum rule: two rising ticks opens CALL, two falling ticks opens PUT.
- Buys a 5-tick contract with a fixed 1 USD stake.
- Stops opening trades at 200 USD total profit or at a 20 USD daily loss.
- Never adds real money. This is demo only.

No bot can guarantee profit. The target is a stop point, not a promise.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `DERIV_PAT` | required | Deriv Personal Access Token with Trade scope |
| `DERIV_APP_ID` | required | Deriv application ID |
| `DERIV_ACCOUNT_ID` | required | Demo Options account ID |
| `DERIV_SYMBOL` | `R_100` | Market symbol |
| `STAKE_USD` | `1` | Fixed stake per trade |
| `TARGET_PROFIT_USD` | `200` | Total closed profit target |
| `DAILY_LOSS_LIMIT_USD` | `20` | Stop for the day after this loss |
| `MAX_OPEN_TRADES` | `3` | Maximum open contracts |
| `COOLDOWN_MS` | `30000` | Wait between trades |
| `DURATION_TICKS` | `5` | Contract duration in ticks |
| `TRADE_ENABLED` | `true` | Set to `false` for monitoring only |

## Run

```bash
npm test
npm start
```

Open `/` for the status page, `/status` for JSON and `/health` for health checks.

## Deploy on Render

Use the included `render.yaml` blueprint. Set `DERIV_PAT` in the Render dashboard. The other values are in the blueprint.
