/**
 * TMS FX SENTINEL — research-only candle data validation.
 *
 * This module is intentionally isolated from the production signal path.
 * It accepts canonical OHLC candles and never changes or repairs source data.
 */

export const RESEARCH_TIMEFRAME_MS = Object.freeze({
  "15m": 15 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "4h": 4 * 60 * 60 * 1000
});

function toTimestampMs(value) {
  if (value == null || value === "") return 0;
  if (typeof value === "number" ||
      (typeof value === "string" && /^\\d+(\\.\\d+)?$/.test(value.trim()))) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return 0;
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function isValidOHLC(bar) {
  const values = [bar.open, bar.high, bar.low, bar.close].map(Number);
  if (!values.every(Number.isFinite)) return false;
  const [open, high, low, close] = values;
  return open > 0 && high > 0 && low > 0 && close > 0 &&
    high >= low &&
    high >= Math.max(open, close) &&
    low <= Math.min(open, close);
}

function crossesWeekend(startMs, endMs) {
  const firstDay = Math.floor(startMs / 86400000) * 86400000;
  for (let day = firstDay; day <= endMs; day += 86400000) {
    const weekday = new Date(day).getUTCDay();
    if (weekday === 0 || weekday === 6) return true;
  }
  return false;
}

/**
 * Validate a chronological series without silently sorting, deduplicating,
 * filling, or modifying candles. Structural ordering/duplicate errors make
 * the entire series unusable. Incomplete latest candles are excluded.
 *
 * Canonical candle shape: { time, open, high, low, close }.
 * Numeric timestamps may be seconds or milliseconds; ISO strings are allowed.
 */
export function validateCandleSeries(candles, timeframe, asOfMs = Date.now()) {
  const duration = RESEARCH_TIMEFRAME_MS[timeframe];
  if (!duration) throw new TypeError(`Unsupported timeframe: ${timeframe}`);
  if (!Array.isArray(candles)) throw new TypeError("Candles must be an array.");
  if (!Number.isFinite(asOfMs) || asOfMs <= 0) {
    throw new TypeError("asOfMs must be a positive millisecond timestamp.");
  }

  const issues = [];
  const accepted = [];
  let duplicateTimestamps = 0;
  let outOfOrderTimestamps = 0;
  let invalidOHLC = 0;
  let missingTimestamps = 0;
  let incompleteCandles = 0;

  let previousInputTime = 0;
  const seen = new Set();

  for (let index = 0; index < candles.length; index++) {
    const source = candles[index];
    const time = toTimestampMs(source?.time ?? source?.openTime ?? source?.timestamp);
    if (!time) {
      missingTimestamps++;
      issues.push({ index, code: "MISSING_TIMESTAMP" });
      continue;
    }
    if (seen.has(time)) {
      duplicateTimestamps++;
      issues.push({ index, code: "DUPLICATE_TIMESTAMP", time });
      continue;
    }
    seen.add(time);
    if (previousInputTime && time < previousInputTime) {
      outOfOrderTimestamps++;
      issues.push({ index, code: "OUT_OF_ORDER_TIMESTAMP", time, previousTime: previousInputTime });
    }
    previousInputTime = time;

    if (time + duration > asOfMs) {
      incompleteCandles++;
      issues.push({ index, code: "INCOMPLETE_CANDLE", time });
      continue;
    }
    if (!isValidOHLC(source)) {
      invalidOHLC++;
      issues.push({ index, code: "INVALID_OHLC", time });
      continue;
    }

    accepted.push({
      time,
      open: Number(source.open),
      high: Number(source.high),
      low: Number(source.low),
      close: Number(source.close)
    });
  }

  const fatalOrderingError = duplicateTimestamps > 0 || outOfOrderTimestamps > 0;
  const usable = fatalOrderingError ? [] : accepted;
  let gaps = 0;
  let weekendGaps = 0;
  let nonWeekendGaps = 0;
  let largestGapMinutes = 0;

  for (let index = 1; index < usable.length; index++) {
    const start = usable[index - 1].time;
    const end = usable[index].time;
    const delta = end - start;
    if (delta <= duration * 1.5) continue;
    gaps++;
    largestGapMinutes = Math.max(largestGapMinutes, Math.round(delta / 60000));
    if (crossesWeekend(start, end)) weekendGaps++;
    else nonWeekendGaps++;
  }

  const status = fatalOrderingError || usable.length === 0
    ? "REJECT"
    : (invalidOHLC || missingTimestamps || gaps || incompleteCandles ? "WARN" : "PASS");

  return {
    timeframe,
    status,
    usable: !fatalOrderingError && usable.length > 0,
    candles: usable,
    diagnostics: {
      inputCandles: candles.length,
      acceptedCandles: usable.length,
      invalidOHLC,
      missingTimestamps,
      duplicateTimestamps,
      outOfOrderTimestamps,
      incompleteCandles,
      gaps,
      weekendGaps,
      nonWeekendGaps,
      largestGapMinutes,
      firstTime: usable[0]?.time ?? null,
      lastTime: usable.at(-1)?.time ?? null,
      issues
    }
  };
}

/**
 * Return only candles fully closed by the decision timestamp.
 * A candle opening at T closes at T + timeframe duration.
 */
export function closedCandlesAt(candles, timeframe, decisionTimeMs) {
  const duration = RESEARCH_TIMEFRAME_MS[timeframe];
  if (!duration) throw new TypeError(`Unsupported timeframe: ${timeframe}`);
  if (!Number.isFinite(decisionTimeMs) || decisionTimeMs <= 0) {
    throw new TypeError("decisionTimeMs must be a positive millisecond timestamp.");
  }
  return candles.filter(candle => {
    const time = toTimestampMs(candle?.time ?? candle?.openTime ?? candle?.timestamp);
    return time > 0 && time + duration <= decisionTimeMs;
  });
}
