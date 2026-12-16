/**
 * TMS FX SENTINEL — isolated, deterministic strategy research lab.
 *
 * Research only. Nothing in this module is wired to live alerts or execution.
 * All inputs are filtered to fully closed candles at the supplied decision time.
 */

import { closedCandlesAt } from "./data-quality.js";

const MINIMUMS = Object.freeze({ h4: 55, h1: 55, m15: 30 });

function ema(values, period) {
  if (values.length < period) return [];
  const alpha = 2 / (period + 1);
  let current = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  const result = Array(period - 1).fill(null);
  result.push(current);
  for (let index = period; index < values.length; index++) {
    current = values[index] * alpha + current * (1 - alpha);
    result.push(current);
  }
  return result;
}

function trueRanges(bars) {
  return bars.map((bar, index) => {
    if (index === 0) return bar.high - bar.low;
    const previousClose = bars[index - 1].close;
    return Math.max(
      bar.high - bar.low,
      Math.abs(bar.high - previousClose),
      Math.abs(bar.low - previousClose)
    );
  });
}

function average(values) {
  return values.length
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : null;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function efficiencyRatio(bars, period = 20) {
  if (bars.length <= period) return null;
  const window = bars.slice(-(period + 1));
  const net = Math.abs(window.at(-1).close - window[0].close);
  let path = 0;
  for (let index = 1; index < window.length; index++) {
    path += Math.abs(window[index].close - window[index - 1].close);
  }
  return path > 0 ? net / path : 0;
}

function volatilityRatio(bars, period = 14, baseline = 50) {
  // Compare the latest ATR window with a separate, non-overlapping baseline.
  if (bars.length < baseline + period + 1) return null;
  const ranges = trueRanges(bars);
  const current = average(ranges.slice(-period));
  const reference = median(ranges.slice(-(baseline + period), -period));
  return reference > 0 ? current / reference : null;
}

function candidate(strategy, side, bars, reason, extra = {}) {
  const recent = bars.slice(-6);
  const stopReference = side === "BUY"
    ? Math.min(...recent.map(bar => bar.low))
    : Math.max(...recent.map(bar => bar.high));
  return {
    strategy,
    side,
    status: "CANDIDATE",
    referenceEntry: bars.at(-1).close,
    stopReference,
    reason,
    ...extra
  };
}

function closedInputs(input) {
  if (!input || !Number.isFinite(input.decisionTimeMs)) {
    throw new TypeError("decisionTimeMs is required for every research evaluation.");
  }
  return {
    h4: closedCandlesAt(input.h4 || [], "4h", input.decisionTimeMs),
    h1: closedCandlesAt(input.h1 || [], "1h", input.decisionTimeMs),
    m15: closedCandlesAt(input.m15 || [], "15m", input.decisionTimeMs)
  };
}

/**
 * Interpretable regime classifier. Thresholds are research defaults, not tuned
 * or validated trading parameters. Freeze them before each out-of-sample run.
 */
export function classifyMarketRegime(input, parameters = {}) {
  const volatilityThreshold = Number(parameters.volatilityThreshold ?? 2.2);
  const rangeEfficiencyMax = Number(parameters.rangeEfficiencyMax ?? 0.22);
  const trendEfficiencyMin = Number(parameters.trendEfficiencyMin ?? 0.30);
  if (![volatilityThreshold, rangeEfficiencyMax, trendEfficiencyMin].every(Number.isFinite) ||
      volatilityThreshold <= 0 || rangeEfficiencyMax < 0 || trendEfficiencyMin <= rangeEfficiencyMax || trendEfficiencyMin > 1) {
    throw new TypeError("Invalid regime parameter set.");
  }
  const { h4, h1, m15 } = closedInputs(input);
  if (h4.length < MINIMUMS.h4 || h1.length < MINIMUMS.h1 || m15.length < MINIMUMS.m15) {
    return {
      regime: "UNCERTAIN",
      reason: "Insufficient fully closed history.",
      counts: { h4: h4.length, h1: h1.length, m15: m15.length }
    };
  }

  const h4Closes = h4.map(bar => bar.close);
  const h1Closes = h1.map(bar => bar.close);
  const h4Fast = ema(h4Closes, 20);
  const h4Slow = ema(h4Closes, 50);
  const h1Fast = ema(h1Closes, 20);
  const h1Slow = ema(h1Closes, 50);
  const h1ER = efficiencyRatio(h1, 20);
  const volRatio = volatilityRatio(m15);

  // Extreme volatility is a hard risk veto. A breakout-shaped candle pattern
  // must not bypass this regime gate.
  if (volRatio !== null && volRatio >= volatilityThreshold) {
    return {
      regime: "HIGH_VOLATILITY",
      direction: "NEUTRAL",
      reason: "Recent M15 true range is at least the configured volatility threshold times the prior non-overlapping baseline median.",
      metrics: { h1EfficiencyRatio: h1ER, volatilityRatio: volRatio }
    };
  }

  const breakoutIndex = m15.length - 2;
  const breakoutBar = m15[breakoutIndex];
  const latestM15 = m15.at(-1);
  const breakoutReference = m15.slice(breakoutIndex - 20, breakoutIndex);
  const priorHigh = Math.max(...breakoutReference.map(bar => bar.high));
  const priorLow = Math.min(...breakoutReference.map(bar => bar.low));
  const bullishBreakout = breakoutBar.close > priorHigh &&
    latestM15.low <= priorHigh && latestM15.close > priorHigh && latestM15.close > latestM15.open;
  const bearishBreakout = breakoutBar.close < priorLow &&
    latestM15.high >= priorLow && latestM15.close < priorLow && latestM15.close < latestM15.open;

  if (bullishBreakout || bearishBreakout) {
    return {
      regime: "BREAKOUT_EXPANSION",
      direction: bullishBreakout ? "BULLISH" : "BEARISH",
      reason: "A completed M15 breakout was followed by a confirming retest.",
      metrics: { h1EfficiencyRatio: h1ER, volatilityRatio: volRatio }
    };
  }

  const h4Up = h4Closes.at(-1) > h4Slow.at(-1) &&
    h4Fast.at(-1) > h4Slow.at(-1) &&
    h4Slow.at(-1) > h4Slow.at(-6);
  const h4Down = h4Closes.at(-1) < h4Slow.at(-1) &&
    h4Fast.at(-1) < h4Slow.at(-1) &&
    h4Slow.at(-1) < h4Slow.at(-6);
  const h1Up = h1Closes.at(-1) > h1Slow.at(-1) &&
    h1Fast.at(-1) > h1Slow.at(-1) &&
    h1Slow.at(-1) > h1Slow.at(-6);
  const h1Down = h1Closes.at(-1) < h1Slow.at(-1) &&
    h1Fast.at(-1) < h1Slow.at(-1) &&
    h1Slow.at(-1) < h1Slow.at(-6);

  if (h1ER !== null && h1ER <= rangeEfficiencyMax) {
    return {
      regime: "RANGE",
      direction: "NEUTRAL",
      reason: "H1 directional efficiency is low; no directional trend is established.",
      metrics: { h1EfficiencyRatio: h1ER, volatilityRatio: volRatio }
    };
  }

  if (h4Up && h1Up && h1ER !== null && h1ER >= trendEfficiencyMin) {
    return {
      regime: "TREND_UP",
      direction: "BULLISH",
      reason: "H4 and H1 EMA structure and slope agree; H1 directional efficiency confirms.",
      metrics: { h1EfficiencyRatio: h1ER, volatilityRatio: volRatio }
    };
  }

  if (h4Down && h1Down && h1ER !== null && h1ER >= trendEfficiencyMin) {
    return {
      regime: "TREND_DOWN",
      direction: "BEARISH",
      reason: "H4 and H1 EMA structure and slope agree; H1 directional efficiency confirms.",
      metrics: { h1EfficiencyRatio: h1ER, volatilityRatio: volRatio }
    };
  }

  return {
    regime: "UNCERTAIN",
    direction: "NEUTRAL",
    reason: "Timeframes or regime measurements do not provide a clear classification.",
    metrics: { h1EfficiencyRatio: h1ER, volatilityRatio: volRatio }
  };
}

export function evaluateTrendContinuation(input, regime) {
  const { h1, m15 } = closedInputs(input);
  if (!["TREND_UP", "TREND_DOWN"].includes(regime?.regime) || h1.length < 55 || m15.length < 55) {
    return { strategy: "TREND_CONTINUATION", status: "REJECTED", reason: "Trend regime or history requirement not met." };
  }
  const side = regime.regime === "TREND_UP" ? "BUY" : "SELL";
  const fast = ema(m15.map(bar => bar.close), 20);
  const slow = ema(m15.map(bar => bar.close), 50);
  const last = m15.at(-1);
  const aligned = side === "BUY" ? fast.at(-1) > slow.at(-1) : fast.at(-1) < slow.at(-1);
  const pullbackAndReclaim = side === "BUY"
    ? last.low <= fast.at(-1) && last.close > fast.at(-1) && last.close > last.open
    : last.high >= fast.at(-1) && last.close < fast.at(-1) && last.close < last.open;
  if (!aligned || !pullbackAndReclaim) {
    return { strategy: "TREND_CONTINUATION", status: "REJECTED", reason: "No aligned M15 EMA pullback-and-reclaim trigger." };
  }
  return candidate("TREND_CONTINUATION", side, m15, "H4/H1 trend regime with M15 EMA20 pullback and directional close.");
}

export function evaluateBreakoutRetest(input) {
  const { m15 } = closedInputs(input);
  if (m15.length < 25) {
    return { strategy: "BREAKOUT_RETEST", status: "REJECTED", reason: "Insufficient M15 history." };
  }

  const breakoutIndex = m15.length - 2;
  const breakout = m15[breakoutIndex];
  const retest = m15.at(-1);
  const reference = m15.slice(breakoutIndex - 20, breakoutIndex);
  const high = Math.max(...reference.map(bar => bar.high));
  const low = Math.min(...reference.map(bar => bar.low));

  if (breakout.close > high && retest.low <= high && retest.close > high && retest.close > retest.open) {
    return candidate("BREAKOUT_RETEST", "BUY", m15, "Prior completed candle broke range high; latest candle retested and closed back above.");
  }
  if (breakout.close < low && retest.high >= low && retest.close < low && retest.close < retest.open) {
    return candidate("BREAKOUT_RETEST", "SELL", m15, "Prior completed candle broke range low; latest candle retested and closed back below.");
  }
  return { strategy: "BREAKOUT_RETEST", status: "REJECTED", reason: "No completed breakout followed by a confirming retest." };
}

export function evaluateMeanReversion(input, regime, parameters = {}) {
  const extensionThresholdAtr = Number(parameters.meanReversionExtensionAtr ?? 1.5);
  if (!Number.isFinite(extensionThresholdAtr) || extensionThresholdAtr <= 0) {
    throw new TypeError("meanReversionExtensionAtr must be positive.");
  }
  const { m15 } = closedInputs(input);
  if (regime?.regime !== "RANGE" || m15.length < 30) {
    return { strategy: "MEAN_REVERSION", status: "REJECTED", reason: "Mean reversion is only eligible in a confirmed range." };
  }
  const window = m15.slice(-21, -1);
  const mean = average(window.map(bar => bar.close));
  const range = trueRanges(m15);
  const currentAtr = average(range.slice(-14));
  const last = m15.at(-1);
  if (!mean || !currentAtr) {
    return { strategy: "MEAN_REVERSION", status: "REJECTED", reason: "Range mean or volatility unavailable." };
  }
  const extension = (last.close - mean) / currentAtr;
  if (extension <= -extensionThresholdAtr && last.close > last.open) {
    return candidate("MEAN_REVERSION", "BUY", m15, "Range regime; close is at least the configured ATR extension below recent mean with bullish rejection.", { mean, extension });
  }
  if (extension >= extensionThresholdAtr && last.close < last.open) {
    return candidate("MEAN_REVERSION", "SELL", m15, "Range regime; close is at least the configured ATR extension above recent mean with bearish rejection.", { mean, extension });
  }
  return { strategy: "MEAN_REVERSION", status: "REJECTED", reason: "No sufficiently extended range rejection." };
}

/**
 * Adapter for the frozen production SMC evaluator. Pass its result as data;
 * this module never imports or changes the production strategy.
 */
export function adaptSMCResearchCandidate(setup) {
  if (!setup || !["BUY", "SELL"].includes(setup.side) ||
      ![setup.entry, setup.stop, setup.tp1, setup.tp2, setup.risk].every(Number.isFinite) ||
      setup.risk <= 0) {
    return { strategy: "SMC", status: "REJECTED", reason: "Frozen SMC engine did not return a complete valid setup." };
  }
  return {
    strategy: "SMC",
    status: "CANDIDATE",
    side: setup.side,
    referenceEntry: setup.entry,
    stopReference: setup.stop,
    tp1: setup.tp1,
    tp2: setup.tp2,
    risk: setup.risk,
    reason: "Candidate passed the frozen SMC engine; independent research scoring remains required."
  };
}

/**
 * Conservative hybrid router: route only the specialist assigned to the
 * detected regime. Uncertain/high-volatility regimes abstain. SMC remains a
 * separately evaluated benchmark until evidence justifies a routing rule.
 */
export function selectHybridCandidate(regime, candidates) {
  const route = {
    TREND_UP: "TREND_CONTINUATION",
    TREND_DOWN: "TREND_CONTINUATION",
    BREAKOUT_EXPANSION: "BREAKOUT_RETEST",
    RANGE: "MEAN_REVERSION"
  }[regime?.regime];

  if (!route) {
    return { status: "NO_TRADE", strategy: null, reason: "Regime is not eligible for automatic research routing." };
  }
  const selected = candidates.find(item => item?.strategy === route && item.status === "CANDIDATE");
  if (!selected) {
    return { status: "NO_TRADE", strategy: route, reason: "The regime-matched specialist did not produce a valid candidate." };
  }
  return {
    status: "SELECTED_FOR_RESEARCH",
    strategy: route,
    side: selected.side,
    candidate: selected,
    reason: "Exactly one regime-matched research specialist qualified; this is not a live signal."
  };
}
