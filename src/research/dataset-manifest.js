/**
 * Reproducible research dataset manifests and chronological evaluation splits.
 * No source candles are silently repaired, sorted or filled.
 */
import { validateCandleSeries, RESEARCH_TIMEFRAME_MS } from "./data-quality.js";

const TIMEFRAMES = ["4h", "1h", "15m"];
const SERIES_KEYS = { "4h": "h4", "1h": "h1", "15m": "m15" };

async function sha256(value) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Web Crypto SHA-256 is required to fingerprint a research dataset.");
  }
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function canonicalBars(bars) {
  return bars.map(bar => [
    bar.time, bar.open, bar.high, bar.low, bar.close
  ]);
}

/**
 * Input:
 * {
 *   symbol, source, retrievedAt, asOfMs,
 *   candles: { h4: [], h1: [], m15: [] }
 * }
 */
export async function createDatasetManifest(input) {
  if (!input || typeof input.symbol !== "string" || !input.symbol.trim()) {
    throw new TypeError("A non-empty symbol is required.");
  }
  if (!input.candles || typeof input.candles !== "object") {
    throw new TypeError("Candle arrays are required.");
  }
  const asOfMs = Number(input.asOfMs);
  if (!Number.isFinite(asOfMs) || asOfMs <= 0) {
    throw new TypeError("asOfMs must be a positive millisecond timestamp.");
  }

  const series = {};
  const diagnostics = {};
  for (const timeframe of TIMEFRAMES) {
    const result = validateCandleSeries(
      input.candles[SERIES_KEYS[timeframe]] || [],
      timeframe,
      asOfMs
    );
    const key = SERIES_KEYS[timeframe];
    series[key] = result.candles;
    diagnostics[key] = result.diagnostics;
  }

  const invalidTimeframes = TIMEFRAMES.filter(tf => !series[SERIES_KEYS[tf]].length);
  const starts = TIMEFRAMES.map(tf => series[SERIES_KEYS[tf]][0]?.time ?? Infinity);
  const ends = TIMEFRAMES.map(tf => {
    const last = series[SERIES_KEYS[tf]].at(-1);
    return last ? last.time + RESEARCH_TIMEFRAME_MS[tf] : -Infinity;
  });
  const overlapStartMs = Math.max(...starts);
  const overlapEndMs = Math.min(...ends);
  const hasOverlap = Number.isFinite(overlapStartMs) &&
    Number.isFinite(overlapEndMs) && overlapStartMs < overlapEndMs;

  const canonical = JSON.stringify({
    schemaVersion: "TMS_RESEARCH_DATASET_V1",
    symbol: input.symbol.trim().toUpperCase(),
    source: String(input.source || "UNSPECIFIED"),
    asOfMs,
    candles: {
      h4: canonicalBars(series.h4),
      h1: canonicalBars(series.h1),
      m15: canonicalBars(series.m15)
    }
  });
  const fingerprint = await sha256(canonical);
  const status = invalidTimeframes.length || !hasOverlap
    ? "REJECT"
    : TIMEFRAMES.some(tf => diagnostics[SERIES_KEYS[tf]].issues.length) ? "WARN" : "PASS";

  return {
    schemaVersion: "TMS_RESEARCH_DATASET_V1",
    symbol: input.symbol.trim().toUpperCase(),
    source: String(input.source || "UNSPECIFIED"),
    retrievedAt: input.retrievedAt || new Date(asOfMs).toISOString(),
    asOfMs,
    status,
    usable: status !== "REJECT",
    fingerprint: `sha256:${fingerprint}`,
    coverage: {
      overlapStartMs: hasOverlap ? overlapStartMs : null,
      overlapEndMs: hasOverlap ? overlapEndMs : null,
      h4: { count: series.h4.length, first: series.h4[0]?.time ?? null, last: series.h4.at(-1)?.time ?? null },
      h1: { count: series.h1.length, first: series.h1[0]?.time ?? null, last: series.h1.at(-1)?.time ?? null },
      m15: { count: series.m15.length, first: series.m15[0]?.time ?? null, last: series.m15.at(-1)?.time ?? null }
    },
    diagnostics,
    candles: series
  };
}

/**
 * Split by chronological M15 close times. Higher-timeframe candles remain
 * available only when they closed by each split's end; evaluation decisions
 * are restricted to the split's M15 time interval. Earlier history is retained
 * as warm-up, never as evaluation data.
 */
export function splitDatasetChronologically(dataset, ratios = { train: 0.6, validation: 0.2, test: 0.2 }) {
  if (!dataset?.usable || !dataset.candles?.m15?.length) {
    throw new TypeError("A usable dataset manifest is required.");
  }
  const keys = ["train", "validation", "test"];
  const values = keys.map(key => Number(ratios[key]));
  if (values.some(value => !Number.isFinite(value) || value <= 0) ||
      Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) > 1e-9) {
    throw new TypeError("Train, validation and test ratios must be positive and sum to 1.");
  }

  const bars = dataset.candles.m15;
  const first = bars[0].time;
  const last = bars.at(-1).time + RESEARCH_TIMEFRAME_MS["15m"];
  const totalDuration = last - first;
  const trainEnd = first + totalDuration * values[0];
  const validationEnd = trainEnd + totalDuration * values[1];

  const windows = {
    train: { startMs: first, endMs: trainEnd },
    validation: { startMs: trainEnd, endMs: validationEnd },
    test: { startMs: validationEnd, endMs: last }
  };

  return Object.fromEntries(keys.map(key => {
    const window = windows[key];
    const m15Evaluation = bars.filter(bar => {
      const close = bar.time + RESEARCH_TIMEFRAME_MS["15m"];
      return close > window.startMs && close <= window.endMs;
    });
    const historyEnd = window.endMs;
    const history = Object.fromEntries(TIMEFRAMES.map(tf => {
      const seriesKey = SERIES_KEYS[tf];
      return [seriesKey, dataset.candles[seriesKey].filter(bar =>
        bar.time + RESEARCH_TIMEFRAME_MS[tf] <= historyEnd
      )];
    }));
    return [key, {
      startMs: window.startMs,
      endMs: window.endMs,
      evaluationM15: m15Evaluation,
      history
    }];
  }));
}
