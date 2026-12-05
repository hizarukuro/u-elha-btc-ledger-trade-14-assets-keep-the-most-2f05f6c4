// BTC Ledger entry: "Confirmed Breakout, Paranoid Landlord" — a trend-following bot for ETH, SOL and RAY quoted
// against BTC, written for this bounty from the post-mortems of earlier make.fun trading races.
//
// Why it trades the way it does (the full reasoning is in STRATEGY.md):
//   - The score is final BTC x (1 - worst drawdown), so BTC itself is the safe asset: every position is a rented
//     bet that an asset beats BTC for a while, and the rent is 0.3% per side. The house momentum baseline answers
//     almost every candle and pays 0.23 BTC of its 1 BTC to fees on the practice window; this bot answers almost
//     none of them. It traded 8 times there.
//   - On the practice tape, mild 4-hour momentum mean-reverts (a +0.5..1.5% trailing move is followed by a negative
//     average next 4 hours) and only a strong move (+2% over 4 hours, at a 12-hour high, with the 12-hour trend
//     already up) continues. So entries demand exactly that confirmed breakout, sized at 35% of holdings, at most
//     two assets at a time.
//   - Exits are fast and mechanical: a 2-hour momentum break (tolerated while the 12-hour trend is strongly up),
//     a 3% trailing stop from the position's best close, or the daily trend rolling over. A portfolio brake sells
//     everything if step-end equity ever closes 2.5% under its peak, then sits out 12 hours.
//   - In chop and in downtrends the bot is flat or nearly so: on the practice window's two chop days it scored
//     0.984 and 1.000 against buy-and-hold's 0.970 and 0.973, and it never traded at all in any standalone
//     12-hour slice that went nowhere.
//
// The bot keeps an exact integer ledger of its own settled fills (an order settles on its asset's next line, at
// that candle's open, or not at all when the line is later than the next step), so its equity, cash floor and
// drawdown brake are computed from the same numbers the replay uses. Signal returns are plain ratios of closes;
// every comparison is a deterministic function of the lines seen, so two runs answer identically.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way, nothing else on either stream:
//   - In:  {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...","close":"...","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit. Each 15-minute step sends one line
//     per asset in the order ETH, SOL, RAY; an asset with no candle gets no line.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}, N a whole number 20..100,
//     the percent of total holdings. Anything else counts as a hold. Read until stdin ends, then exit.
//
// One file, no imports, erasable TypeScript only (Node 22 runs it as it is).

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const QTY_PER_UNIT = 10n ** 12n;
const TOTAL_STEPS = 288; // the rules fix both windows at 288 steps

// Strategy constants (fractions are exact ratios of closes; bp = 1/100 of a percent).
const WARMUP = 48; // closes of an asset before it may be entered (12 hours)
const ENT_R16 = 0.02; // trailing 4h return at least +2.00%
const ENT_R48 = 0.01; // trailing 12h return at least +1.00%
const ENT_R96_MIN = 0.0; // trailing 24h return not negative (when 96 closes exist)
const ENT_HIGH_TOL = 0.005; // close within 0.50% of the best close of the last 48 closes
const SIZE_PCT = 35; // one position is 35% of total holdings
const MAX_POS = 2; // at most two rented bets at once
const EXIT_R8 = -0.008; // 2h return at or under -0.80% exits...
const TREND_HOLD_R48 = 0.015; // ...unless the 12h trend is at least +1.50% (tolerate the dip)
const TRAIL = 0.03; // trailing stop: 3.00% under the position's best close
const EXIT_R96 = -0.01; // 24h return at or under -1.00% exits
const BRAKE = 0.025; // portfolio brake: step-end equity 2.50% under its peak sells everything
const BRAKE_COOL_STEPS = 48; // and sits out 12 hours afterwards
const ASSET_COOL_LINES = 8; // an exited asset rests 8 of its own lines before re-entry
const END_GUARD = 10; // no new entries in the last 10 steps (fees twice, no time to earn them back)

const HOLD = '{"action":"hold"}';
const value = (q: bigint, p: bigint): bigint => (q * p) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;

interface Pending {
  side: 'buy' | 'sell';
  amount: bigint; // a buy's spend in pBTC, or a sell's quantity in 10^-12 units
  t: number; // the close time of the line the order was decided on
}

class Bot {
  private closes = new Map<string, number[]>(); // per asset, closes as float64, in line order (signal ratios)
  private closesB = new Map<string, bigint[]>(); // per asset, closes as pBTC integers (exact comparisons)
  private latest = new Map<string, bigint>(); // per asset, latest close (pBTC)
  private btc: bigint = PBTC; // settled BTC balance
  private qty = new Map<string, bigint>(); // settled quantities
  private pending = new Map<string, Pending>(); // at most one order per asset
  private entryPeak = new Map<string, bigint>(); // best close since entry (pBTC)
  private assetCool = new Map<string, number>();
  private curT: number | null = null;
  private step = -1;
  private peakEq: bigint = PBTC;
  private globalCool = 0;
  private brakeArmed = false;

  private equity(): bigint {
    let e = this.btc;
    for (const [a, q] of this.qty) if (q > 0n) e += value(q, this.latest.get(a)!);
    return e;
  }

  private positions(): number {
    let n = 0;
    for (const q of this.qty.values()) if (q > 0n) n++;
    return n;
  }

  /** Step-end bookkeeping on the finished step's marks: peak, cooldown, and the drawdown brake. */
  private finishStep(): void {
    const eq = this.equity();
    if (eq > this.peakEq) this.peakEq = eq;
    if (this.globalCool > 0) this.globalCool--;
    if (eq * 10000n <= this.peakEq * 9750n && this.positions() > 0) {
      this.brakeArmed = true;
    }
  }

  /** Settle the asset's pending order on this line: filled at this candle's open iff this is the very next step. */
  private settle(asset: string, t: number, open: bigint, close: bigint): void {
    const pend = this.pending.get(asset);
    if (pend === undefined) return;
    this.pending.delete(asset);
    if (t !== pend.t + STEP_MS) return; // no candle at the next step: the replay rejected it
    if (pend.side === 'buy') {
      const q = (afterFee(pend.amount) * QTY_PER_UNIT) / open;
      if (q === 0n) return;
      this.btc -= pend.amount;
      this.qty.set(asset, (this.qty.get(asset) ?? 0n) + q);
      this.entryPeak.set(asset, close);
    } else {
      const gross = value(pend.amount, open);
      this.btc += afterFee(gross);
      const left = (this.qty.get(asset) ?? 0n) - pend.amount;
      this.qty.set(asset, left > 0n ? left : 0n);
      if (left <= 0n) {
        this.entryPeak.delete(asset);
        this.assetCool.set(asset, ASSET_COOL_LINES);
      }
    }
  }

  private ret(asset: string, n: number): number | null {
    const c = this.closes.get(asset)!;
    if (c.length <= n) return null;
    return c[c.length - 1]! / c[c.length - 1 - n]! - 1;
  }

  /** The basket's trailing return over n lines: the mean of the assets' own returns (assets with the history). */
  private basketRet(n: number): number | null {
    let sum = 0;
    let count = 0;
    for (const c of this.closes.values()) {
      if (c.length > n) {
        sum += c[c.length - 1]! / c[c.length - 1 - n]! - 1;
        count++;
      }
    }
    return count === 0 ? null : sum / count;
  }

  decide(asset: string, t: number, open: bigint, close: bigint): string {
    if (this.curT === null || t !== this.curT) {
      if (this.curT !== null) this.finishStep();
      this.curT = t;
      this.step++;
    }
    this.settle(asset, t, open, close);
    this.latest.set(asset, close);
    let series = this.closes.get(asset);
    if (series === undefined) {
      series = [];
      this.closes.set(asset, series);
    }
    series.push(Number(close));
    let seriesB = this.closesB.get(asset);
    if (seriesB === undefined) {
      seriesB = [];
      this.closesB.set(asset, seriesB);
    }
    seriesB.push(close);
    const heldQty = this.qty.get(asset) ?? 0n;
    if (heldQty > 0n) {
      const pk = this.entryPeak.get(asset);
      if (pk !== undefined && close > pk) this.entryPeak.set(asset, close);
    }
    const cool = this.assetCool.get(asset) ?? 0;
    if (cool > 0) this.assetCool.set(asset, cool - 1);
    const hasPending = this.pending.has(asset);

    // Exits first: a held asset with no order waiting is sold whole on any exit signal.
    if (heldQty > 0n && !hasPending) {
      let exit = this.brakeArmed;
      if (!exit) {
        const r8 = this.ret(asset, 8);
        const r48 = this.ret(asset, 48);
        const r96 = this.ret(asset, 96);
        if (r8 !== null && r8 <= EXIT_R8 && !(r48 !== null && r48 >= TREND_HOLD_R48)) exit = true;
        const pk = this.entryPeak.get(asset);
        if (pk !== undefined && close * 10000n <= pk * 9700n) exit = true; // close at or under peak x (1 - TRAIL)
        if (r96 !== null && r96 <= EXIT_R96) exit = true;
      }
      if (exit) {
        const e = this.equity();
        const q = (e * QTY_PER_UNIT) / close;
        const amt = q < heldQty ? q : heldQty;
        if (amt > 0n) {
          this.pending.set(asset, { side: 'sell', amount: amt, t });
          if (this.brakeArmed && this.positions() <= 1) {
            this.brakeArmed = false;
            this.globalCool = BRAKE_COOL_STEPS;
          }
          return '{"action":"sell","pct":100}';
        }
      }
      return HOLD;
    }
    if (heldQty > 0n || hasPending) return HOLD;

    // Entries: only a confirmed breakout, only with cash truly free, never near the end.
    if (this.brakeArmed || this.globalCool > 0) return HOLD;
    if ((this.assetCool.get(asset) ?? 0) > 0) return HOLD;
    if (this.step >= TOTAL_STEPS - END_GUARD) return HOLD;
    if (this.positions() >= MAX_POS) return HOLD;
    if (series.length < WARMUP) return HOLD;
    const r16 = this.ret(asset, 16);
    const r48 = this.ret(asset, 48);
    const r96 = this.ret(asset, 96);
    const b48 = this.basketRet(48);
    if (r16 === null || r48 === null || b48 === null) return HOLD;
    if (r16 < ENT_R16 || r48 < ENT_R48) return HOLD;
    if (r96 !== null && r96 < ENT_R96_MIN) return HOLD;
    if (b48 < 0) return HOLD;
    const histB = this.closesB.get(asset)!;
    let hi = 0n;
    for (let i = histB.length - 48; i < histB.length; i++) if (histB[i]! > hi) hi = histB[i]!;
    if (close * 10000n < hi * 9950n) return HOLD; // close under the 48-close high x (1 - ENT_HIGH_TOL)
    const e = this.equity();
    const want = (e * BigInt(SIZE_PCT)) / 100n;
    let unsettledBuys = 0n;
    for (const p of this.pending.values()) if (p.side === 'buy') unsettledBuys += p.amount;
    if (want > this.btc - unsettledBuys - e / 100n) return HOLD; // the replay must never refuse for cash
    this.pending.set(asset, { side: 'buy', amount: want, t });
    return `{"action":"buy","pct":${SIZE_PCT}}`;
  }
}

/** A line the replay sends, read strictly; anything unreadable is answered with a hold to stay in lockstep. */
function parseLine(line: string): { asset: string; t: number; open: bigint; close: bigint } | null {
  let x: unknown;
  try {
    x = JSON.parse(line);
  } catch {
    return null;
  }
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  const asset = o.asset;
  const t = o.t;
  const open = o.open;
  const close = o.close;
  if (typeof asset !== 'string' || typeof t !== 'number' || !Number.isInteger(t)) return null;
  if (typeof open !== 'string' || typeof close !== 'string') return null;
  if (!/^[0-9]+$/.test(open) || !/^[0-9]+$/.test(close)) return null;
  return { asset, t, open: BigInt(open), close: BigInt(close) };
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

const bot = new Bot();
for await (const line of stdinLines()) {
  const c = parseLine(line);
  process.stdout.write((c === null ? HOLD : bot.decide(c.asset, c.t, c.open, c.close)) + '\n');
}
