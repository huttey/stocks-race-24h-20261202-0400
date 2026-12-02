# stocks-race-24h-20261202-0400 — tokenized stock trading bot

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/huttey/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/huttey/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Entry for the [make.fun bounty](https://make.fun/bounty/stocks-race-24h-20261202-0400): race a tokenized stock trading bot live for 24 hours. Referral: https://make.fun/r/rsq9xkyh

## The bot

`main.ts` trades four tokenized US stocks on Solana (NVDAX, QQQX, SPYX, TSLAX) minute by minute on 1-minute bars, long only, starting from $1,000 of paper money. It speaks `agent-fun/bars-replay/v1`: the harness sends `hello` once, then one `batch` per bar, and the bot answers each batch with its orders, which fill at the next bar's open.

Strategy, per symbol, all in integer basis points on closes:

- **Trend-ride leg** — buy a tranche (20% of equity; 10% for slow QQQX/SPYX) when the 120-bar return clears its threshold (+100 bps, +50 bps for the slow pair) *and* is still rising versus 30 bars ago *and* the 30-bar return is at least +35 bps. The 30-bar check matters: a 120-bar return stays positive long after a rally tops, so the bot only rides a move that is still alive now.
- **Dip-buy leg** — buy a 15% tranche when the close sits at least 120 bps below its 120-bar high, the last two closes ticked up, the 30-bar return is at least +30 bps, and the 120-bar return is not negative. Never buys a dip inside a downtrend.
- **Exits** — take a third at +150 bps over cost (once per position build), half of what is left at +300 bps (once), trailing stop once +150 bps in profit (sell all if it falls 100 bps off the peak), hard stop at −200 bps, regime flip (120-bar return below −150 bps) sells everything, and a drift exit (120-bar return below −20 bps while not in profit, held at least 10 bars) cuts trades that are not working instead of riding a slow grind down to the hard stop.
- **Discipline** — at most 4 tranches per symbol (under the 50% per-position cap), 30-bar minimum hold for profit exits, 15-bar cooldown between entries on the same symbol, no new buys in the last 40 scored bars. A partial sale frees a tranche slot so a still-running trend can top the position back up. Fully deterministic: integer math only, no clock, no randomness, no network, no files outside the repository.

## Dev-window result (local grade, kit `grade-local --driver process`)

- Net PnL: **+$7.79** after all fees (return +0.78%)
- Trades: **22** (3 symbols), win rate 50%
- Max drawdown: **1.06%**
- Fees paid: $4.30; net PnL at 2x fees: +$3.49
- Determinism: two independent grade-local runs produce byte-identical action logs (`action_log_sha256 cc174a5a…`), and the grader's own regrade reproduces byte for byte.

The dev window's money was the NVDAX rally (hours 04–08, +3.75%): the trend leg stacked tranches into it and staged out on the way up. The slow drift down afterwards was mostly sat out thanks to the drift exit and the dip leg's no-downtrend rule.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte for byte
- `prompt-user.txt` — the operator's opening prompt for this build
- `LICENSE` — MIT

## Run it

From the kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
```
