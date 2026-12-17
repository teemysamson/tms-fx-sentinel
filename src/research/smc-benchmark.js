/**
 * TMS FX SENTINEL — frozen SMC research benchmark.
 *
 * Faithful research-only copy of the TMS_V1_COMPREHENSIVE_12 setup evaluator
 * as inspected in src/index.js on 2026-12-16. Keep independent of production.
 * Do not "improve" rules here: any variant must receive a new strategy ID.
 *
 * This module evaluates only fully closed candles at decisionTimeMs.
 */
import { closedCandlesAt, RESEARCH_TIMEFRAME_MS } from "./data-quality.js";

export const FROZEN_SMC_VERSION = "TMS_V1_COMPREHENSIVE_12";
export const ALIGNED_SMC_VERSION = "SMC_ALIGNED_SWEEP_EXPERIMENT_1";
const TF = RESEARCH_TIMEFRAME_MS;
const CONFIG = Object.freeze({
  minimumH4: 110,
  minimumH1: 40,
  minimumM15: 45,
  sweepLookbackH1: 12,
  sweepSwingLookback: 10,
  maxSweepAgeH1: 12,
  displacementMultiplier: 1.2,
  fvgSearchBars: 30,
  maxRiskAtr: 5,
  stopAtrBuffer: 0.15,
  tp1RewardRisk: 1.5,
  rewardRisk: 3
});

function emaSeries(values, period) {
  if (!Array.isArray(values) || values.length < period) return [];
  const k = 2 / (period + 1);
  let current = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const out = Array(period - 1).fill(null);
  out.push(current);
  for (let i = period; i < values.length; i++) {
    current = values[i] * k + current * (1 - k);
    out.push(current);
  }
  return out;
}

function atr(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length < period + 1) return null;
  const ranges = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], p = bars[i - 1];
    ranges.push(Math.max(
      b.high - b.low,
      Math.abs(b.high - p.close),
      Math.abs(b.low - p.close)
    ));
  }
  const recent = ranges.slice(-period);
  return recent.length < period ? null : recent.reduce((a, b) => a + b, 0) / period;
}

function countDataGaps(bars, timeframe, fromIndex = 0, toIndex = bars.length - 1) {
  const duration = TF[timeframe];
  let gaps = 0;
  for (let i = Math.max(1, fromIndex + 1); i <= Math.min(toIndex, bars.length - 1); i++) {
    if (bars[i].time - bars[i - 1].time > duration * 1.5) gaps++;
  }
  return gaps;
}

function findSwings(bars, strength = 2, timeframe = null) {
  const highs = [], lows = [];
  const duration = timeframe ? TF[timeframe] : null;
  for (let i = strength; i < bars.length - strength; i++) {
    let isHigh = true, isLow = true, continuous = true;
    if (duration) {
      for (let k = i - strength + 1; k <= i + strength; k++) {
        if (bars[k].time - bars[k - 1].time > duration * 1.5) {
          continuous = false;
          break;
        }
      }
    }
    if (!continuous) continue;
    for (let j = 1; j <= strength; j++) {
      if (bars[i].high <= bars[i - j].high || bars[i].high <= bars[i + j].high) isHigh = false;
      if (bars[i].low >= bars[i - j].low || bars[i].low >= bars[i + j].low) isLow = false;
    }
    if (isHigh) highs.push({ index: i, price: bars[i].high });
    if (isLow) lows.push({ index: i, price: bars[i].low });
  }
  return { highs, lows };
}

function getStructure(bars) {
  if (!Array.isArray(bars) || bars.length < 10) {
    return { direction: "UNKNOWN", reason: "Insufficient candles" };
  }
  let latestBreak = null;
  const start = Math.max(5, bars.length - 10);
  for (let i = start; i < bars.length; i++) {
    const candle = bars[i], previous = bars[i - 1];
    if (candle.time - previous.time > TF["1h"] * 1.5) continue;
    const swings = findSwings(bars.slice(0, i), 2, "1h");
    const lastHigh = swings.highs.at(-1), lastLow = swings.lows.at(-1);
    const highPathContinuous = lastHigh && countDataGaps(bars, "1h", lastHigh.index, i) === 0;
    const lowPathContinuous = lastLow && countDataGaps(bars, "1h", lastLow.index, i) === 0;
    if (highPathContinuous && previous.close <= lastHigh.price && candle.close > lastHigh.price) {
      latestBreak = { direction: "BULLISH", level: lastHigh.price, index: i, type: "BOS" };
    }
    if (lowPathContinuous && previous.close >= lastLow.price && candle.close < lastLow.price) {
      latestBreak = { direction: "BEARISH", level: lastLow.price, index: i, type: "BOS" };
    }
  }
  if (latestBreak) return latestBreak;
  const swings = findSwings(bars, 2, "1h");
  if (swings.highs.length < 2 || swings.lows.length < 2) {
    return { direction: "UNKNOWN", reason: "Insufficient confirmed swings" };
  }
  const previousHigh = swings.highs.at(-2).price;
  const latestHigh = swings.highs.at(-1).price;
  const previousLow = swings.lows.at(-2).price;
  const latestLow = swings.lows.at(-1).price;
  if (latestHigh > previousHigh && latestLow > previousLow) {
    return { direction: "BULLISH", high: latestHigh, low: latestLow, type: "HH/HL" };
  }
  if (latestHigh < previousHigh && latestLow < previousLow) {
    return { direction: "BEARISH", high: latestHigh, low: latestLow, type: "LH/LL" };
  }
  return { direction: "RANGE", high: latestHigh, low: latestLow, type: "RANGING" };
}

function getTrend(bars) {
  const closes = bars.map(bar => bar.close);
  const series = emaSeries(closes, 100);
  if (series.length < 11 || series.at(-1) == null || series.at(-11) == null) return "UNKNOWN";
  const currentEMA = series.at(-1), olderEMA = series.at(-11);
  const last = bars.at(-1);
  if (last.close > currentEMA && currentEMA > olderEMA) return "BULLISH";
  if (last.close < currentEMA && currentEMA < olderEMA) return "BEARISH";
  return "NEUTRAL";
}

export function detectLiquiditySweep(bars, preferredDirection = null) {
  if (!Array.isArray(bars) || bars.length < 20) return null;
  const start = Math.max(10, bars.length - CONFIG.sweepLookbackH1);
  // Preserve V12's newest-qualifying-sweep policy exactly.
  for (let i = bars.length - 1; i >= start; i--) {
    const candle = bars[i];
    const swings = findSwings(bars.slice(0, i), 2, "1h");
    const recentHighs = swings.highs.slice(-CONFIG.sweepSwingLookback);
    const recentLows = swings.lows.slice(-CONFIG.sweepSwingLookback);
    const sweptHigh = recentHighs.filter(s => candle.high > s.price && candle.close < s.price).at(-1);
    const sweptLow = recentLows.filter(s => candle.low < s.price && candle.close > s.price).at(-1);
    const ageBars = bars.length - 1 - i;
    if (ageBars > CONFIG.maxSweepAgeH1) continue;
    if (countDataGaps(bars, "1h", i, bars.length - 1) > 0) continue;
    const common = {
      index: i, time: candle.time, ageBars,
      candleHigh: candle.high, candleLow: candle.low, candleClose: candle.close
    };
    if (sweptHigh && sweptLow) {
      if (preferredDirection) continue;
      return {
        ...common, direction: "AMBIGUOUS", sweptHigh: true, sweptLow: true,
        highLevel: sweptHigh.price, lowLevel: sweptLow.price,
        highExtreme: candle.high, lowExtreme: candle.low,
        reason: "Both liquidity sides swept."
      };
    }
    if (sweptLow) {
      if (preferredDirection && preferredDirection !== "BULLISH") continue;
      return {
        ...common, direction: "BULLISH", sweptHigh: false, sweptLow: true,
        level: sweptLow.price, extreme: candle.low,
        reason: "Sell-side liquidity swept and candle closed back above."
      };
    }
    if (sweptHigh) {
      if (preferredDirection && preferredDirection !== "BEARISH") continue;
      return {
        ...common, direction: "BEARISH", sweptHigh: true, sweptLow: false,
        level: sweptHigh.price, extreme: candle.high,
        reason: "Buy-side liquidity swept and candle closed back below."
      };
    }
  }
  return null;
}

function isDisplacementAt(bars, index, side) {
  if (index < 20 || index >= bars.length) return false;
  const candle = bars[index], previous = bars.slice(index - 20, index);
  const averageBody = previous.reduce((sum, bar) => sum + Math.abs(bar.close - bar.open), 0) / previous.length;
  const body = Math.abs(candle.close - candle.open);
  if (!averageBody || body < averageBody * CONFIG.displacementMultiplier) return false;
  const range = candle.high - candle.low;
  if (range <= 0 || body / range < 0.6) return false;
  return side === "BUY" ? candle.close > candle.open : candle.close < candle.open;
}

function findFVGCreatedByDisplacement(bars, displacementIndex, side) {
  if (displacementIndex < 1 || displacementIndex + 1 >= bars.length) return null;
  const first = bars[displacementIndex - 1];
  const middle = bars[displacementIndex];
  const third = bars[displacementIndex + 1];
  const duration = TF["15m"];
  if (middle.time - first.time > duration * 1.5 ||
      third.time - middle.time > duration * 1.5) return null;
  if (!isDisplacementAt(bars, displacementIndex, side)) return null;
  if (side === "BUY") {
    const low = first.high, high = third.low;
    if (high <= low || middle.close <= middle.open) return null;
    return { low, high, displacementIndex, confirmationIndex: displacementIndex + 1,
      displacementTime: middle.time, createdTime: third.time, side };
  }
  const low = third.high, high = first.low;
  if (high <= low || middle.close >= middle.open) return null;
  return { low, high, displacementIndex, confirmationIndex: displacementIndex + 1,
    displacementTime: middle.time, createdTime: third.time, side };
}

function findFVGRetest(bars, side, sweep) {
  if (!Array.isArray(bars) || bars.length < 25 || !sweep?.time) {
    return { sequence: null, stage: "DISPLACEMENT", reason: "Insufficient M15 history or missing sweep time." };
  }
  const sweepCloseTime = sweep.time + TF["1h"];
  const firstEligible = bars.findIndex(bar => bar.time >= sweepCloseTime);
  if (firstEligible < 0) {
    return { sequence: null, stage: "DISPLACEMENT", reason: "No M15 candles after the completed H1 sweep." };
  }
  const start = Math.max(firstEligible, bars.length - CONFIG.fvgSearchBars);
  let sawDisplacement = false, sawFVG = false;
  const retestIndex = bars.length - 1;
  const retest = bars[retestIndex];
  for (let displacementIndex = retestIndex - 2; displacementIndex >= start; displacementIndex--) {
    if (!isDisplacementAt(bars, displacementIndex, side)) continue;
    sawDisplacement = true;
    const fvg = findFVGCreatedByDisplacement(bars, displacementIndex, side);
    if (!fvg) continue;
    sawFVG = true;
    if (fvg.createdTime < sweepCloseTime) continue;
    if (retestIndex <= fvg.confirmationIndex) continue;
    if (countDataGaps(bars, "15m", fvg.confirmationIndex, retestIndex) > 0) continue;
    const touched = retest.low <= fvg.high && retest.high >= fvg.low;
    if (!touched) continue;
    if (side === "BUY" && retest.close > fvg.low && retest.close > retest.open) {
      return {
        sequence: { ...fvg, retestIndex, retestTime: retest.time, entry: retest.close },
        stage: "CONFIRMED",
        reason: "Completed displacement, FVG and later bullish retest."
      };
    }
    if (side === "SELL" && retest.close < fvg.high && retest.close < retest.open) {
      return {
        sequence: { ...fvg, retestIndex, retestTime: retest.time, entry: retest.close },
        stage: "CONFIRMED",
        reason: "Completed displacement, FVG and later bearish retest."
      };
    }
  }
  if (!sawDisplacement) return {
    sequence: null, stage: "DISPLACEMENT", reason: "No qualifying post-sweep displacement candle."
  };
  if (!sawFVG) return {
    sequence: null, stage: "FVG", reason: "Displacement found, but no valid FVG was confirmed."
  };
  return {
    sequence: null, stage: "RETEST", reason: "FVG found, but the latest candle did not confirm a later retest."
  };
}

/** Evaluate a named SMC research policy using only fully closed candles. */
function evaluateSMC(input, alignedSweepOnly = false) {
  if (!input || !Number.isFinite(input.decisionTimeMs) || input.decisionTimeMs <= 0) {
    throw new TypeError("decisionTimeMs is required for the frozen SMC benchmark.");
  }
  const h4 = closedCandlesAt(input.h4 || [], "4h", input.decisionTimeMs);
  const h1 = closedCandlesAt(input.h1 || [], "1h", input.decisionTimeMs);
  const m15 = closedCandlesAt(input.m15 || [], "15m", input.decisionTimeMs);
  const base = {
    strategy: alignedSweepOnly ? "SMC_ALIGNED_SWEEP_EXPERIMENT" : "SMC_FROZEN_BENCHMARK",
    benchmarkVersion: alignedSweepOnly ? ALIGNED_SMC_VERSION : FROZEN_SMC_VERSION,
    side: "WAIT", trend: "UNKNOWN",
    structure: { direction: "UNKNOWN", reason: "Not evaluated" },
    sweep: null, displacement: false, fvg: null,
    volatility: null, stage: "HISTORY"
  };
  if (h4.length < CONFIG.minimumH4 || h1.length < CONFIG.minimumH1 ||
      m15.length < CONFIG.minimumM15) {
    return { ...base, status: "REJECTED", reason: "Insufficient completed candle history." };
  }
  const trend = getTrend(h4);
  const structure = getStructure(h1);
  const sweep = detectLiquiditySweep(h1, alignedSweepOnly ? trend : null);
  const volatility = atr(m15, 14);
  const current = { ...base, trend, structure, sweep, volatility };
  if (!volatility || volatility <= 0) {
    return { ...current, status: "REJECTED", stage: "RISK", reason: "M15 volatility unavailable." };
  }
  if (trend !== "BULLISH" && trend !== "BEARISH") {
    return { ...current, status: "REJECTED", stage: "TREND", reason: "H4 trend is neutral or unknown." };
  }
  if (structure.direction !== trend) {
    return { ...current, status: "REJECTED", stage: "STRUCTURE", reason: "H1 structure does not agree with H4 trend." };
  }
  if (!sweep || sweep.direction !== trend) {
    return { ...current, status: "REJECTED", stage: "SWEEP", reason: "No recent H1 liquidity sweep aligned with the trend." };
  }
  const side = trend === "BULLISH" ? "BUY" : "SELL";
  const result = findFVGRetest(m15, side, sweep);
  if (!result.sequence) {
    return { ...current, status: "REJECTED", stage: result.stage, reason: result.reason };
  }
  const sequence = result.sequence;
  const recent = m15.slice(Math.max(0, sequence.retestIndex - 5), sequence.retestIndex + 1);
  const recentLow = Math.min(...recent.map(bar => bar.low));
  const recentHigh = Math.max(...recent.map(bar => bar.high));
  const stop = side === "BUY"
    ? Math.min(recentLow, sweep.extreme, sequence.low) - volatility * CONFIG.stopAtrBuffer
    : Math.max(recentHigh, sweep.extreme, sequence.high) + volatility * CONFIG.stopAtrBuffer;
  const entry = sequence.entry;
  const risk = Math.abs(entry - stop);
  if (!Number.isFinite(risk) || risk <= 0 || risk > volatility * CONFIG.maxRiskAtr) {
    return { ...current, displacement: true, fvg: sequence, status: "REJECTED", stage: "RISK", reason: "Risk validation failed." };
  }
  const tp1 = side === "BUY"
    ? entry + risk * CONFIG.tp1RewardRisk
    : entry - risk * CONFIG.tp1RewardRisk;
  const tp2 = side === "BUY"
    ? entry + risk * CONFIG.rewardRisk
    : entry - risk * CONFIG.rewardRisk;
  return {
    ...current,
    side, trend, structure, sweep, displacement: true,
    fvg: sequence, entry, stop, tp1, tp2, target: tp2, risk, volatility,
    signalTime: m15[sequence.retestIndex].time,
    status: "CANDIDATE", stage: "CONFIRMED", reason: "All strategy conditions passed."
  };
}

/** Frozen baseline: newest qualifying sweep, even if it opposes the trend. */
export function evaluateFrozenSMC(input) {
  return evaluateSMC(input, false);
}

/** Research-only alternative: newest qualifying sweep aligned with H4 trend. */
export function evaluateAlignedSweepSMC(input) {
  return evaluateSMC(input, true);
}
