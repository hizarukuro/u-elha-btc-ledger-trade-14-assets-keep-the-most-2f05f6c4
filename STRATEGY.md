# Strategy — "Confirmed Breakout, Paranoid Landlord"

The bot trades ETH, SOL and RAY against BTC on 15-minute candles. It starts with 1 BTC, and the score is
`final BTC x (1 - worst drawdown)`, so BTC itself is the safe asset and every position is a rented bet that an
asset will beat BTC for a while. Rent is 0.3% per side, and every order is at least 20% of total holdings, so
trades are few, sized deliberately, and never chased.

## What the practice tape taught (288 steps, 1–4 Dec 2026)

Three reference lines on the dev window, all computed with the kit's own arithmetic:

| line | score | final BTC | worst DD | trades | fees |
|---|---|---|---|---|---|
| do nothing | 1.000000 | 1.000000 | 0.00% | 0 | 0 |
| house momentum baseline | 0.620892 | 0.787967 | 21.20% | 440 | 0.2324 BTC |
| buy & hold basket (33/33/33) | 1.054376 | 1.080864 | 2.45% | 3 | 0.0062 BTC |
| **this bot** | **1.023552** | **1.039052** | **1.49%** | **8** | **0.0106 BTC** |

Two facts shaped the design:

1. **Activity is the enemy.** The house momentum baseline answers nearly every candle and pays 0.2324 BTC —
   almost a quarter of its capital — in fees, ending 21% under water. The friction budget rules everything:
   a round trip costs ~0.6% of the position, so a trade is only worth taking when the expected move is several
   times that.
2. **Mild momentum mean-reverts; only breakouts continue.** Pooling every asset and every hour of the tape:
   after a trailing 4-hour move of +0.5% to +1.5%, the next 4 hours average **−0.15%**. After a move of
   **+1.5% or more**, the next 4 hours average **+1.5 to +1.8%**, with the median just as strong. The tape's
   first two days are that mean-reverting chop (buy & hold scores 0.970 / 0.973 there); the third day is a
   broad rally (+9.5% for the basket) that only confirmed breakouts catch.

## Rules the bot follows

State: the bot keeps an exact integer ledger of its own settled fills — an order settles on its asset's next
line, at that candle's open, or not at all when the next line is later than the next step — so its equity,
cash floor and drawdown brake use the same numbers the replay does. All decisions are pure functions of the
lines seen: no clock, no randomness, no float in the money path.

**Entry** (an asset the bot does not hold, no order of its waiting, at most two positions open, never in the
last 10 steps, after 48 of the asset's closes exist):

- trailing 4-hour return ≥ **+2.00%**, and
- trailing 12-hour return ≥ **+1.00%**, and
- trailing 24-hour return ≥ 0% (when 96 closes exist), and
- the basket's mean 12-hour return ≥ 0% (the higher-timeframe gate: no entries against a falling market), and
- the close is within 0.50% of the best close of the last 48 closes (a breakout, not a mid-range spike), and
- the buy, 35% of total holdings, fits in truly free cash: settled BTC minus the spends of buys still waiting
  to fill, minus a 1%-of-equity buffer — so the replay never refuses it for insufficient funds.

**Exit** (the whole position, on the first of):

- the 2-hour return breaks to **−0.80%** or worse — tolerated while the 12-hour trend is still up at least
  +1.50%, so a strong trend's ordinary dip does not shake the bot out;
- the close falls **3.00%** under the best close since entry (trailing stop);
- the 24-hour return rolls over to **−1.00%** or worse.

**Portfolio brake:** if step-end equity ever closes **2.50%** under its running peak while anything is held,
everything is sold on the next lines and the bot sits out 48 steps (12 hours). An exited asset also rests for
8 of its own lines before it can be re-entered.

## How it behaves by regime (standalone slices of the practice window)

| window | regime | this bot | buy & hold basket |
|---|---|---|---|
| steps 0–95 | chop | 0.9835 | 0.9702 |
| steps 96–191 | chop | 1.0000 (no trades) | 0.9728 |
| steps 192–287 | up | 1.0219 | 1.0737 |
| steps 144–191 | down | 1.0000 (no trades) | ~0.96 |
| any 12-hour slice | — | never traded (48-close warmup) | — |

In chop and down windows the bot is flat or nearly so and beats buy & hold; in the up window it captures a
share of the rally with a shallower drawdown (1.49% against the basket's 2.45% over the full tape) — it does
not try to match buy & hold's full-window number on a tape whose last day rallied 9.5%, because the same
always-invested posture is what loses 3% in each chop day and would lose far more in a down window. The final
window is three unknown days; this bot is built to keep its BTC in all of them and to earn only when a real
breakout pays it to.
