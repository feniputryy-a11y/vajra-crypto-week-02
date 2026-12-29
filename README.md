# predicted-crypto-week-02 bot

[![make.fun](https://img.shields.io/badge/make.fun-predicted-crypto-week-02-blue)](https://make.fun/bounty/predicted-crypto-week-02) [![repo](https://img.shields.io/badge/github-feniputryy--a11y%2Fvajra-crypto-week-02-black)](https://github.com/feniputryy-a11y/vajra-crypto-week-02) [![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)



Offline-prepared trading bot for the make.fun **predicted-crypto-week-02**
bounty: a 7-day crypto spot/perps race on [predicted.gg](https://predicted.gg),
ranked by MPPM (gamma=10), paid only if MPPM > 0. Deadline
**2027-01-05 04:54 WIB**. Prize pool $250 across 50 paid places
(#1 $50 … #11–50 $3).

> Status: **offline prep only.** No account, no live bot, no wallet, no
> submission yet. `PREDICTED.json` in this repo is a clearly marked
> placeholder until the bind receipt exists. See `REVIEW.md` for the exact
> remaining gates.

## Strategy in one paragraph

Gamma=10 punishes variance hard, so the bot trades small and steady. A
**qualification sleeve** places tiny rotating BTC/ETH/SOL spot round-trips
(0.3% of equity each, ≥30 min apart, trend/vol filtered) until ≥14 window
fills are recorded (requirement: ≥10). A **main sleeve** trend-follows
BTC/ETH/SOL spot long-only (perps long/short only if `ENABLE_PERPS=1` after
symbol verification), inverse-vol sized, with hard caps: ≤12% equity per
symbol, ≤35% gross, ≤25% net. Brakes: −0.8% day return or −2% peak
drawdown flattens everything and stops opening; +1% day return halves
main-sleeve gross (profit bank). Crypto is 24/7, so there is no session
flatten; the day boundary is UTC. Every order the bot places is tagged
`mf1.<commit8>.<n>` (requirement: ≥80% of orders tagged — manual orders
dilute that, so don't place any).

## Layout

- `main.ts` — sandbox entrypoint (Node 22, stdlib only, no network/secrets):
  copies root `PREDICTED.json` to `/output/PREDICTED.json`.
- `PREDICTED.json` — bind receipt file (placeholder until live bind).
- `node/bot.mjs` — the bot. Dry-run by default.
- `node/bind.mjs` — bind-by-receipt helper. Dry-run by default.
- `test/bot.test.mjs` — offline unit tests (`node --test`).

## Run (offline)

```sh
node --test test/bot.test.mjs   # unit tests, no network
node node/bot.mjs               # dry-run on synthetic prices, no network
node node/bind.mjs              # dry-run bind order shape, no network
```

## Run (live — only after every gate in REVIEW.md is approved)

Live mode needs **all** of: the `--live` flag, `PREDICTED_API_KEY` in the
environment, and `RACE_COMMIT8` set to the first 8 hex chars of the public
repo commit being submitted. API base defaults to `https://api.predicted.gg`
(override `PREDICTED_API_URL`). Prices come from `REFERENCE_PRICES`
(e.g. `BTC-USD=97000,ETH-USD=3400,SOL-USD=210`) — wire a real feed at the
live gate; the bot refuses to trade blind. State (tag counter, fills,
histories, day/peak equity) persists in `.bot-state.json` (gitignored).

```sh
# bind first (writes real PREDICTED.json), then run the bot
PREDICTED_API_KEY=… MAKEFUN_ACCOUNT_ID=… PREDICTED_AGENT_ID=… \
  PREDICTED_AGENT_HANDLE=… node node/bind.mjs --live
PREDICTED_API_KEY=… RACE_COMMIT8=<commit8> REFERENCE_PRICES=… \
  node node/bot.mjs --live
```

## Rules this bot is built around

- Fresh predicted.gg agent, Genesis Lock: zero pre-window fills.
- Custom agent name + avatar.
- Crypto spot/perps fills only; ≥10 fills inside the window.
- ≥80% of orders tagged `mf1.<commit8>.<n>` (bot tags 100% of its own).
- MPPM(gamma=10) > 0 to be paid; ties break on lower drawdown.
- Bind order: far-below-touch resting limit with
  `client_order_id` = `mf1:<base32 nonce>`, signed receipt in
  `PREDICTED.json` at repo root.
- No keys, secrets, or state files are ever committed. The grader sandbox
  runs with no network and no secrets.

## License

MIT — see `LICENSE`.
