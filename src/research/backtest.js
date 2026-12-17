/**
 * TMS FX SENTINEL — deterministic historical research runner.
 *
 * Entries occur at the next M15 open, with adverse spread/slippage applied.
 * Stops are evaluated before targets when both are touched in one OHLC bar.
 * This is a research simulator, not an execution or live-signal component.
 */
import {
  classifyMarketRegime,
  evaluateTrendContinuation,
  evaluateBreakoutRetest,
  evaluateMeanReversion,
  selectHybridCandidate
} from "./strategy-lab.js";
import { RESEARCH_TIMEFRAME_MS } from "./data-quality.js";
import { evaluateFrozenSMC, evaluateAlignedSweepSMC, FROZEN_SMC_VERSION, ALIGNED_SMC_VERSION } from "./smc-benchmark.js";

const M15 = RESEARCH_TIMEFRAME_MS["15m"];
const SUPPORTED = ["TREND_CONTINUATION", "BREAKOUT_RETEST", "MEAN_REVERSION", "SMC_FROZEN_BENCHMARK", "SMC_ALIGNED_SWEEP_EXPERIMENT", "HYBRID"];

function validateCosts(costs = {}) {
  const result = {
    spreadPrice: Number(costs.spreadPrice ?? 0),
    slippagePrice: Number(costs.slippagePrice ?? 0),
    commissionR: Number(costs.commissionR ?? 0),
    swapCostRPerM15Bar: Number(costs.swapCostRPerM15Bar ?? 0)
  };
  if (Object.values(result).some(value => !Number.isFinite(value) || value < 0)) {
    throw new TypeError("Execution costs must be finite, non-negative values.");
  }
  return result;
}

function evaluateCandidate(strategy, input, regime, parameters = {}) {
  if (strategy === "SMC_FROZEN_BENCHMARK") return evaluateFrozenSMC(input);
  if (strategy === "SMC_ALIGNED_SWEEP_EXPERIMENT") return evaluateAlignedSweepSMC(input);
  if (strategy === "TREND_CONTINUATION") return evaluateTrendContinuation(input, regime);
  if (strategy === "BREAKOUT_RETEST") return evaluateBreakoutRetest(input);
  if (strategy === "MEAN_REVERSION") return evaluateMeanReversion(input, regime, parameters);
  if (strategy === "HYBRID") {
    const candidates = [
      evaluateTrendContinuation(input, regime),
      evaluateBreakoutRetest(input),
      evaluateMeanReversion(input, regime)
    ];
    const selection = selectHybridCandidate(regime, candidates);
    return selection.status === "SELECTED_FOR_RESEARCH"
      ? selection.candidate
      : { strategy: selection.strategy || "HYBRID", status: "REJECTED", reason: selection.reason };
  }
  throw new TypeError(`Unsupported research strategy: ${strategy}`);
}

function candidateSide(candidate) {
  return candidate?.side === "BUY" ? 1 : candidate?.side === "SELL" ? -1 : 0;
}

function simulateTrade({ candidate, side, entryBar, futureBars, costs, targetR }) {
  const direction = candidateSide(candidate);
  const halfSpread = costs.spreadPrice / 2;
  const entryAdjustment = halfSpread + costs.slippagePrice;
  const entry = entryBar.open + direction * entryAdjustment;
  const stop = candidate.stopReference;
  if (!Number.isFinite(entry) || !Number.isFinite(stop) ||
      (direction > 0 && stop >= entry) || (direction < 0 && stop <= entry)) {
    return { status: "REJECTED", reason: "Stop is not on the protective side of the next-open entry." };
  }

  const risk = Math.abs(entry - stop);
  const target = entry + direction * risk * targetR;
  const exitAdjustment = halfSpread + costs.slippagePrice;
  let tpIndex = -1;

  for (let index = 0; index < futureBars.length; index++) {
    const bar = futureBars[index];
    if (index > 0 && bar.time - futureBars[index - 1].time > M15 * 1.5) {
      return {
        status: "UNRESOLVED_GAP",
        entryTime: entryBar.time,
        entry,
        stop,
        target,
        risk,
        gapTime: bar.time,
        heldBars: index,
        reason: "Price path crossed a missing M15 interval."
      };
    }
    const hitStop = direction > 0 ? bar.low <= stop : bar.high >= stop;
    const hitTarget = direction > 0 ? bar.high >= target : bar.low <= target;
    if (hitStop) {
      const exit = stop - direction * exitAdjustment;
      const grossR = ((exit - entry) * direction) / risk;
      const swapCostR = costs.swapCostRPerM15Bar * (index + 1);
      const totalCostR = costs.commissionR + swapCostR;
      return {
        status: "CLOSED",
        outcome: "STOP",
        entryTime: entryBar.time,
        exitTime: bar.time,
        entry,
        exit,
        stop,
        target,
        risk,
        heldBars: index + 1,
        grossR,
        totalCostR,
        netR: grossR - totalCostR
      };
    }
    if (hitTarget) {
      const exit = target - direction * exitAdjustment;
      const grossR = ((exit - entry) * direction) / risk;
      const swapCostR = costs.swapCostRPerM15Bar * (index + 1);
      const totalCostR = costs.commissionR + swapCostR;
      return {
        status: "CLOSED",
        outcome: "TARGET",
        entryTime: entryBar.time,
        exitTime: bar.time,
        entry,
        exit,
        stop,
        target,
        risk,
        heldBars: index + 1,
        grossR,
        totalCostR,
        netR: grossR - totalCostR
      };
    }
    tpIndex = index;
  }

  return {
    status: "UNRESOLVED_END",
    entryTime: entryBar.time,
    entry,
    stop,
    target,
    risk,
    heldBars: tpIndex + 1,
    reason: "Historical window ended before stop or target was reached."
  };
}

export function summarizeRegimeBreakdown(trades) {
  const groups = new Map();
  for (const trade of trades) {
    const regime = trade.regime || "UNKNOWN";
    if (!groups.has(regime)) groups.set(regime, []);
    groups.get(regime).push(trade);
  }
  return Object.fromEntries([...groups.entries()].map(([regime, items]) => {
    const closed = items.filter(item => item.status === "CLOSED");
    const wins = closed.filter(item => item.netR > 0);
    const netWins = closed.reduce((sum, item) => sum + Math.max(0, item.netR), 0);
    const netLosses = closed.reduce((sum, item) => sum + Math.max(0, -item.netR), 0);
    const netR = closed.reduce((sum, item) => sum + item.netR, 0);
    let equity = 0, peak = 0, maxDrawdownR = 0;
    for (const item of closed) {
      equity += item.netR;
      peak = Math.max(peak, equity);
      maxDrawdownR = Math.max(maxDrawdownR, peak - equity);
    }
    return [regime, {
      candidates: items.length,
      closedTrades: closed.length,
      wins: wins.length,
      losses: closed.length - wins.length,
      winRatePct: closed.length ? wins.length / closed.length * 100 : 0,
      netProfitFactor: netLosses ? netWins / netLosses : netWins ? null : 0,
      netR,
      netExpectancyR: closed.length ? netR / closed.length : 0,
      maxDrawdownR,
      unresolved: items.filter(item => item.status.startsWith("UNRESOLVED")).length,
      rejected: items.filter(item => item.status === "REJECTED").length
    }];
  }));
}

function summarizeTrades(trades) {
  const closed = trades.filter(trade => trade.status === "CLOSED");
  const wins = closed.filter(trade => trade.netR > 0);
  const losses = closed.filter(trade => trade.netR <= 0);
  const grossWins = closed.reduce((sum, trade) => sum + Math.max(0, trade.grossR), 0);
  const grossLosses = closed.reduce((sum, trade) => sum + Math.max(0, -trade.grossR), 0);
  const netWins = closed.reduce((sum, trade) => sum + Math.max(0, trade.netR), 0);
  const netLosses = closed.reduce((sum, trade) => sum + Math.max(0, -trade.netR), 0);
  const grossR = closed.reduce((sum, trade) => sum + trade.grossR, 0);
  const netR = closed.reduce((sum, trade) => sum + trade.netR, 0);
  const totalCostR = closed.reduce((sum, trade) => sum + trade.totalCostR, 0);
  let equity = 0;
  let peak = 0;
  let maxDrawdownR = 0;
  for (const trade of closed) {
    equity += trade.netR;
    peak = Math.max(peak, equity);
    maxDrawdownR = Math.max(maxDrawdownR, peak - equity);
  }
  return {
    totalCandidates: trades.length,
    closedTrades: closed.length,
    wins: wins.length,
    losses: losses.length,
    unresolvedGap: trades.filter(trade => trade.status === "UNRESOLVED_GAP").length,
    unresolvedEnd: trades.filter(trade => trade.status === "UNRESOLVED_END").length,
    rejectedEntries: trades.filter(trade => trade.status === "REJECTED").length,
    winRatePct: closed.length ? wins.length / closed.length * 100 : 0,
    grossProfitFactor: grossLosses ? grossWins / grossLosses : grossWins ? null : 0,
    netProfitFactor: netLosses ? netWins / netLosses : netWins ? null : 0,
    grossR,
    netR,
    grossExpectancyR: closed.length ? grossR / closed.length : 0,
    netExpectancyR: closed.length ? netR / closed.length : 0,
    totalCostR,
    maxDrawdownR,
    unresolved: trades.filter(trade => trade.status.startsWith("UNRESOLVED")).length
  };
}

/**
 * dataset is a createDatasetManifest result.
 * evaluation window restricts entry decisions; earlier candles remain available
 * for warm-up. All three timeframes are truncated at each decision timestamp.
 */
export function runResearchBacktest({
  dataset,
  strategy,
  costs = {},
  targetR = 2,
  evaluationStartMs = dataset?.coverage?.overlapStartMs,
  evaluationEndMs = dataset?.coverage?.overlapEndMs,
  maxTrades = 500,
  strategyParameters = {}
}) {
  if (!dataset?.usable) throw new TypeError("A usable dataset manifest is required.");
  if (!SUPPORTED.includes(strategy)) throw new TypeError(`Unsupported strategy: ${strategy}`);
  if (!Number.isFinite(targetR) || targetR <= 0) throw new TypeError("targetR must be positive.");
  if (!Number.isInteger(maxTrades) || maxTrades <= 0) throw new TypeError("maxTrades must be a positive integer.");
  const executionCosts = validateCosts(costs);
  const { h4, h1, m15 } = dataset.candles;
  if (h4.length < 55 || h1.length < 55 || m15.length < 60) {
    return {
      symbol: dataset.symbol,
      strategy,
      benchmarkVersion: strategy === "SMC_FROZEN_BENCHMARK" ? FROZEN_SMC_VERSION : strategy === "SMC_ALIGNED_SWEEP_EXPERIMENT" ? ALIGNED_SMC_VERSION : null,
      status: "INSUFFICIENT_HISTORY",
      fingerprint: dataset.fingerprint,
      trades: [],
      metrics: { closedTrades: 0, totalCandidates: 0, unresolved: 0 }
    };
  }

  const trades = [];
  let nextAvailableIndex = 0;
  let evaluatedBars = 0;
  let rejectedSignals = 0;

  for (let index = 0; index < m15.length - 1 && trades.length < maxTrades; index++) {
    const signalBar = m15[index];
    const decisionTimeMs = signalBar.time + M15;
    if (decisionTimeMs <= evaluationStartMs || decisionTimeMs > evaluationEndMs) continue;
    if (index < nextAvailableIndex) continue;

    const input = {
      h4: h4.filter(bar => bar.time + RESEARCH_TIMEFRAME_MS["4h"] <= decisionTimeMs),
      h1: h1.filter(bar => bar.time + RESEARCH_TIMEFRAME_MS["1h"] <= decisionTimeMs),
      m15: m15.slice(0, index + 1),
      decisionTimeMs
    };
    const regime = classifyMarketRegime(input, strategyParameters);
    evaluatedBars++;
    const candidate = evaluateCandidate(strategy, input, regime, strategyParameters);
    if (candidate.status !== "CANDIDATE") {
      rejectedSignals++;
      continue;
    }

    const entryIndex = index + 1;
    const entryBar = m15[entryIndex];
    // A missing interval between signal close and the next available bar means
    // the intended next-open entry cannot be reconstructed reliably.
    if (entryBar.time - signalBar.time > M15 * 1.5) {
      trades.push({
        strategy,
        regime: regime.regime,
        side: candidate.side,
        status: "REJECTED",
        reason: "Missing M15 interval between signal candle and next-open entry."
      });
      nextAvailableIndex = entryIndex;
      continue;
    }
    // Never allow a training/validation trade to consume candles beyond
    // its own evaluation window. Window-end exposure remains unresolved.
    const futureBars = m15.slice(entryIndex).filter(bar =>
      bar.time + M15 <= evaluationEndMs
    );
    const trade = simulateTrade({
      candidate,
      side: candidate.side,
      entryBar,
      futureBars,
      costs: executionCosts,
      targetR
    });
    trades.push({
      strategy,
      regime: regime.regime,
      side: candidate.side,
      reason: candidate.reason,
      ...trade
    });

    if (trade.status === "CLOSED") {
      const exitIndex = m15.findIndex(bar => bar.time === trade.exitTime);
      nextAvailableIndex = Math.max(entryIndex + 1, exitIndex + 1);
    } else if (trade.status === "UNRESOLVED_GAP") {
      const gapIndex = m15.findIndex(bar => bar.time === trade.gapTime);
      nextAvailableIndex = Math.max(entryIndex + 1, gapIndex + 1);
    } else {
      nextAvailableIndex = m15.length;
    }
  }

  const metrics = summarizeTrades(trades);
  metrics.byRegime = summarizeRegimeBreakdown(trades);

  return {
    symbol: dataset.symbol,
    strategy,
    benchmarkVersion: strategy === "SMC_FROZEN_BENCHMARK" ? FROZEN_SMC_VERSION : strategy === "SMC_ALIGNED_SWEEP_EXPERIMENT" ? ALIGNED_SMC_VERSION : null,
    status: "COMPLETED",
    fingerprint: dataset.fingerprint,
    evaluation: { startMs: evaluationStartMs, endMs: evaluationEndMs },
    assumptions: {
      entry: "Next M15 open with adverse half-spread and slippage.",
      exit: "Stop/target fills include adverse half-spread and slippage.",
      sameBarAmbiguity: "Stop-first.",
      targetR,
      strategyParameters,
      strategyExitModel: ["SMC_FROZEN_BENCHMARK", "SMC_ALIGNED_SWEEP_EXPERIMENT"].includes(strategy)
        ? "Common research targetR; production staged TP1/TP2 exits are not modelled."
        : "Common research targetR.",
      costs: executionCosts,
      noBrokerSpecificExecutionModel: true
    },
    diagnostics: { evaluatedBars, rejectedSignals },
    metrics,
    trades
  };
}

export function compareResearchStrategies(options) {
  const strategies = ["TREND_CONTINUATION", "BREAKOUT_RETEST", "MEAN_REVERSION", "SMC_FROZEN_BENCHMARK", "SMC_ALIGNED_SWEEP_EXPERIMENT", "HYBRID"];
  const results = strategies.map(strategy => runResearchBacktest({ ...options, strategy }));
  return {
    symbol: options.dataset.symbol,
    fingerprint: options.dataset.fingerprint,
    comparison: results.map(result => ({
      strategy: result.strategy,
      status: result.status,
      ...result.metrics
    })),
    results
  };
}
