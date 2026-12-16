/**
 * TMS FX SENTINEL — chronological walk-forward research orchestration.
 * Research-only. Validation selects a parameter set; each test window is run
 * once with that frozen set. No random shuffling and no test-set tuning.
 */
import { runResearchBacktest } from "./backtest.js";
import { RESEARCH_TIMEFRAME_MS } from "./data-quality.js";

const M15 = RESEARCH_TIMEFRAME_MS["15m"];
const REQUIRED_WARMUP = Object.freeze({ h4: 55, h1: 55, m15: 65 });
const DEFAULT_STRATEGIES = Object.freeze([
  "TREND_CONTINUATION", "BREAKOUT_RETEST", "MEAN_REVERSION",
  "SMC_FROZEN_BENCHMARK", "HYBRID"
]);
const DEFAULT_GRID = Object.freeze({
  targetR: [1.5, 2, 2.5],
  volatilityThreshold: [2.0, 2.2, 2.4],
  rangeEfficiencyMax: [0.18, 0.22, 0.26],
  trendEfficiencyMin: [0.28, 0.30, 0.34],
  meanReversionExtensionAtr: [1.25, 1.5, 1.75]
});

function finitePositive(value, name) {
  if (!Number.isFinite(value) || value <= 0) throw new TypeError(`${name} must be positive.`);
}

function countClosedBefore(candles, timeframe, timestamp) {
  const duration = RESEARCH_TIMEFRAME_MS[timeframe];
  return candles.filter(bar => bar.time + duration <= timestamp).length;
}

function summarize(results) {
  const closed = results.filter(item => item.status === "CLOSED");
  const netR = closed.reduce((sum, item) => sum + item.netR, 0);
  const wins = closed.filter(item => item.netR > 0);
  const grossWins = closed.reduce((sum, item) => sum + Math.max(0, item.netR), 0);
  const grossLosses = closed.reduce((sum, item) => sum + Math.max(0, -item.netR), 0);
  let equity = 0, peak = 0, maxDrawdownR = 0;
  for (const trade of closed) {
    equity += trade.netR;
    peak = Math.max(peak, equity);
    maxDrawdownR = Math.max(maxDrawdownR, peak - equity);
  }
  const byRegime = {};
  for (const regime of new Set(results.map(item => item.regime || "UNKNOWN"))) {
    const group = results.filter(item => (item.regime || "UNKNOWN") === regime);
    const completed = group.filter(item => item.status === "CLOSED");
    const positive = completed.reduce((sum, item) => sum + Math.max(0, item.netR), 0);
    const negative = completed.reduce((sum, item) => sum + Math.max(0, -item.netR), 0);
    const groupNetR = completed.reduce((sum, item) => sum + item.netR, 0);
    byRegime[regime] = {
      candidates: group.length,
      closedTrades: completed.length,
      netR: groupNetR,
      expectancyR: completed.length ? groupNetR / completed.length : null,
      profitFactor: negative ? positive / negative : positive ? null : 0,
      unresolved: group.filter(item => String(item.status).startsWith("UNRESOLVED")).length,
      rejected: group.filter(item => item.status === "REJECTED").length
    };
  }
  return {
    candidates: results.length,
    closedTrades: closed.length,
    wins: wins.length,
    losses: closed.length - wins.length,
    netR,
    expectancyR: closed.length ? netR / closed.length : null,
    profitFactor: grossLosses ? grossWins / grossLosses : grossWins ? null : 0,
    maxDrawdownR,
    unresolved: results.filter(item => String(item.status).startsWith("UNRESOLVED")).length,
    byRegime
  };
}

export function buildParameterGrid(grid) {
  const keys = Object.keys(grid).sort();
  if (!keys.length) throw new TypeError("A non-empty parameter grid is required.");
  const baseline = {};
  for (const key of keys) {
    const values = grid[key];
    if (!Array.isArray(values) || !values.length || values.some(value => !Number.isFinite(value)) || new Set(values).size !== values.length) {
      throw new TypeError("Parameter grid " + key + " must contain unique finite numbers.");
    }
    baseline[key] = [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];
  }
  const combinations = [baseline];
  // One-factor-at-a-time isolates parameter effects and limits data snooping.
  for (const key of keys) for (const value of grid[key]) {
    if (value !== baseline[key]) combinations.push({ ...baseline, [key]: value });
  }
  return combinations;
}

/**
 * Anchored expanding-window folds. Full pre-window candles remain in the
 * dataset for indicator warm-up, while each runResearchBacktest call strictly
 * limits signal decisions and exits to the named evaluation window.
 */
export function buildWalkForwardFolds(dataset, options = {}) {
  if (!dataset?.usable || !dataset.candles?.m15?.length) {
    throw new TypeError("A usable dataset manifest is required.");
  }
  const foldCount = Number(options.foldCount ?? 3);
  const initialTrainFraction = Number(options.initialTrainFraction ?? 0.40);
  const validationFraction = Number(options.validationFraction ?? 0.15);
  const testFraction = Number(options.testFraction ?? 0.15);
  const stepFraction = Number(options.stepFraction ?? 0.15);
  const embargoMs = Number(options.embargoMs ?? 4 * 60 * 60 * 1000);
  const warmupBars = options.warmupBars ?? REQUIRED_WARMUP;
  if (!Number.isInteger(foldCount) || foldCount < 1 || foldCount > 20) {
    throw new TypeError("foldCount must be an integer from 1 to 20.");
  }
  if (![initialTrainFraction, validationFraction, testFraction, stepFraction].every(Number.isFinite) ||
      initialTrainFraction <= 0 || validationFraction <= 0 || testFraction <= 0 || stepFraction <= 0 ||
      initialTrainFraction + validationFraction + testFraction + (foldCount - 1) * stepFraction > 1 + 1e-9) {
    throw new TypeError("Walk-forward fractions do not fit chronologically inside the dataset.");
  }
  if (!Number.isFinite(embargoMs) || embargoMs < 0) throw new TypeError("embargoMs must be non-negative.");
  for (const key of ["h4", "h1", "m15"]) {
    if (!Number.isInteger(warmupBars[key]) || warmupBars[key] < 1) {
      throw new TypeError(`warmupBars.${key} must be a positive integer.`);
    }
  }

  const bars = dataset.candles.m15;
  const startMs = Math.max(bars[0].time + M15, dataset.coverage?.overlapStartMs ?? bars[0].time + M15);
  const endMs = Math.min(bars.at(-1).time + M15, dataset.coverage?.overlapEndMs ?? bars.at(-1).time + M15);
  const span = endMs - startMs;
  if (!Number.isFinite(span) || span <= 0) throw new RangeError("Dataset has no common M15 evaluation overlap.");
  const folds = [];

  for (let index = 0; index < foldCount; index++) {
    const trainEndMs = startMs + span * (initialTrainFraction + index * stepFraction);
    const validationStartMs = trainEndMs + embargoMs;
    const validationEndMs = startMs + span * (initialTrainFraction + index * stepFraction + validationFraction);
    const testStartMs = validationEndMs + embargoMs;
    const testEndMs = startMs + span * (initialTrainFraction + index * stepFraction + validationFraction + testFraction);
    if (testEndMs > endMs || validationStartMs >= validationEndMs || testStartMs >= testEndMs) {
      throw new RangeError(`Fold ${index + 1} has an empty or out-of-range partition after embargo.`);
    }
    const warmup = {
      h4: countClosedBefore(dataset.candles.h4, "4h", trainEndMs),
      h1: countClosedBefore(dataset.candles.h1, "1h", trainEndMs),
      m15: countClosedBefore(dataset.candles.m15, "15m", trainEndMs)
    };
    if (warmup.h4 < warmupBars.h4 || warmup.h1 < warmupBars.h1 || warmup.m15 < warmupBars.m15) {
      throw new RangeError(`Fold ${index + 1} lacks required pre-evaluation warm-up history.`);
    }
    folds.push({
      index: index + 1,
      train: { startMs, endMs: trainEndMs },
      validation: { startMs: validationStartMs, endMs: validationEndMs },
      test: { startMs: testStartMs, endMs: testEndMs },
      embargoMs,
      warmupBarsAvailable: warmup
    });
  }
  return folds;
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

/** Circular moving-block bootstrap; preserves local order within each block. */
export function blockBootstrapConfidenceInterval(values, options = {}) {
  const repetitions = Number(options.repetitions ?? 1000);
  const blockLength = Number(options.blockLength ?? 5);
  const seed = Number(options.seed ?? 20261217);
  const minimumSamples = Number(options.minimumSamples ?? 20);
  if (!Array.isArray(values) || values.some(value => !Number.isFinite(value))) {
    throw new TypeError("Bootstrap values must be a finite numeric array.");
  }
  if (!Number.isInteger(repetitions) || repetitions < 100 ||
      !Number.isInteger(blockLength) || blockLength < 1 ||
      !Number.isInteger(seed) || !Number.isInteger(minimumSamples) || minimumSamples < 2) {
    throw new TypeError("Invalid bootstrap configuration.");
  }
  if (values.length < minimumSamples) {
    return { status: "INSUFFICIENT_SAMPLE", sampleSize: values.length, minimumSamples, lower: null, upper: null };
  }
  const random = seededRandom(seed);
  const estimates = [];
  for (let iteration = 0; iteration < repetitions; iteration++) {
    const sample = [];
    while (sample.length < values.length) {
      const start = Math.floor(random() * values.length);
      for (let offset = 0; offset < blockLength && sample.length < values.length; offset++) {
        sample.push(values[(start + offset) % values.length]);
      }
    }
    estimates.push(sample.reduce((sum, value) => sum + value, 0) / sample.length);
  }
  estimates.sort((a, b) => a - b);
  return {
    status: "ESTIMATED",
    method: "CIRCULAR_MOVING_BLOCK_BOOTSTRAP",
    sampleSize: values.length,
    blockLength,
    repetitions,
    seed,
    lower: estimates[Math.floor((repetitions - 1) * 0.025)],
    median: estimates[Math.floor((repetitions - 1) * 0.5)],
    upper: estimates[Math.floor((repetitions - 1) * 0.975)],
    caveat: "Intervals are conditional on the observed trade sequence and chosen block length; they do not remove market-regime or data-quality uncertainty."
  };
}

function chooseValidationResult(candidates, minimumTrades) {
  const eligible = candidates.filter(item => item.metrics.closedTrades >= minimumTrades &&
    Number.isFinite(item.metrics.expectancyR));
  if (!eligible.length) return null;
  eligible.sort((a, b) =>
    b.metrics.expectancyR - a.metrics.expectancyR ||
    a.metrics.maxDrawdownR - b.metrics.maxDrawdownR ||
    a.metrics.closedTrades - b.metrics.closedTrades
  );
  return eligible[0];
}

export function runWalkForwardEvaluation({
  dataset,
  strategies = DEFAULT_STRATEGIES,
  costs = {},
  foldOptions = {},
  parameterGrid = DEFAULT_GRID,
  minimumValidationTrades = 10,
  bootstrapOptions = {}
}) {
  if (!Array.isArray(strategies) || !strategies.length) throw new TypeError("At least one strategy is required.");
  if (!Number.isInteger(minimumValidationTrades) || minimumValidationTrades < 1) {
    throw new TypeError("minimumValidationTrades must be a positive integer.");
  }
  const folds = buildWalkForwardFolds(dataset, foldOptions);
  const parameterSets = buildParameterGrid(parameterGrid);
  const reports = [];

  for (const strategy of strategies) {
    const strategyFolds = [];
    for (const fold of folds) {
      const train = runResearchBacktest({
        dataset, strategy, costs,
        evaluationStartMs: fold.train.startMs,
        evaluationEndMs: fold.train.endMs
      });
      const validationRuns = parameterSets.map(parameters => {
        const { targetR = 2, ...strategyParameters } = parameters;
        const result = runResearchBacktest({
          dataset, strategy, costs, targetR, strategyParameters,
          evaluationStartMs: fold.validation.startMs,
          evaluationEndMs: fold.validation.endMs
        });
        return { parameters, metrics: summarize(result.trades), status: result.status };
      });
      const selected = chooseValidationResult(validationRuns, minimumValidationTrades);
      let test = null;
      if (selected) {
        const { targetR = 2, ...strategyParameters } = selected.parameters;
        const result = runResearchBacktest({
          dataset, strategy, costs, targetR, strategyParameters,
          evaluationStartMs: fold.test.startMs,
          evaluationEndMs: fold.test.endMs
        });
        test = { status: result.status, metrics: summarize(result.trades), trades: result.trades };
      }
      strategyFolds.push({
        fold: fold.index,
        windows: { train: fold.train, validation: fold.validation, test: fold.test },
        warmupBarsAvailable: fold.warmupBarsAvailable,
        train: { status: train.status, metrics: summarize(train.trades) },
        validation: {
          parameterSetsEvaluated: validationRuns.length,
          selectedParameters: selected?.parameters ?? null,
          selectedMetrics: selected?.metrics ?? null,
          eligibleParameterSets: validationRuns.filter(item => item.metrics.closedTrades >= minimumValidationTrades).length
        },
        test
      });
    }
    const testedFolds = strategyFolds.filter(item => item.test);
    const foldExpectancies = testedFolds.map(item => item.test.metrics.expectancyR).filter(Number.isFinite);
    const testTrades = testedFolds.flatMap(item => item.test.trades.filter(trade => trade.status === "CLOSED"));
    const tradeReturns = testTrades.map(trade => trade.netR);
    const profitableFolds = testedFolds.filter(item => item.test.metrics.netR > 0).length;
    const mean = foldExpectancies.length
      ? foldExpectancies.reduce((sum, value) => sum + value, 0) / foldExpectancies.length
      : null;
    const variance = foldExpectancies.length > 1
      ? foldExpectancies.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (foldExpectancies.length - 1)
      : null;
    reports.push({
      strategy,
      status: testedFolds.length ? "EVALUATED" : "NOT_ENOUGH_VALIDATION_TRADES",
      folds: strategyFolds,
      stability: {
        testFolds: testedFolds.length,
        profitableFolds,
        profitableFoldPct: testedFolds.length ? profitableFolds / testedFolds.length * 100 : null,
        meanFoldExpectancyR: mean,
        foldExpectancyStdDevR: variance === null ? null : Math.sqrt(variance),
        parameterStability: strategyFolds.length
          ? new Set(strategyFolds.filter(item => item.validation.selectedParameters)
              .map(item => JSON.stringify(item.validation.selectedParameters))).size
          : 0,
        totalTestClosedTrades: testTrades.length,
        confidenceInterval: blockBootstrapConfidenceInterval(tradeReturns, bootstrapOptions)
      }
    });
  }

  return {
    schemaVersion: "TMS_WALK_FORWARD_R4",
    dataset: { symbol: dataset.symbol, fingerprint: dataset.fingerprint },
    methodology: {
      ordering: "Strict chronological anchored expanding windows; no shuffle.",
      selection: "Bounded predeclared parameter grid selected on validation only; each selected configuration is evaluated once on its subsequent test window.",
      warmup: "Earlier closed candles remain available for indicator warm-up; evaluation decisions are restricted to each partition.",
      embargo: "A time gap separates train/validation and validation/test; trade exits are truncated at each partition end.",
      costs,
      bootstrap: "Circular moving-block bootstrap over chronological closed test-trade returns; intervals withheld below minimum sample.",
      limitations: [
        "OHLC bar simulation cannot reconstruct intrabar path or exact executable fills.",
        "Costs are assumptions unless calibrated to broker-specific historical spread, slippage, commission and swap.",
        "Fold and bootstrap uncertainty do not guarantee future performance.",
        "The SMC arm still uses the common targetR exit model rather than production staged exits."
      ]
    },
    folds,
    strategies: reports
  };
}
