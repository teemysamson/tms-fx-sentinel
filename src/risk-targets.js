const TIMEFRAME_MS = { "1h": 3600000 };

function candleTime(candle) {
  const value = candle?.time ?? candle?.openTime ?? candle?.timestamp;
  if (value == null || value === "") return 0;
  if (typeof value === "number" || (typeof value === "string" && /^\\d+(\\.\\d+)?$/.test(String(value).trim()))) {
    const n = Number(value);
    return Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : 0;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function findSwings(bars, strength = 2, timeframe = null) {
  const highs = [], lows = [];
  const duration = timeframe ? TIMEFRAME_MS[timeframe] : null;
  for (let i = strength; i < bars.length - strength; i++) {
    let isHigh = true, isLow = true, continuous = true;
    if (duration) {
      for (let k = i - strength + 1; k <= i + strength; k++) {
        if (candleTime(bars[k]) - candleTime(bars[k - 1]) > duration * 1.5) {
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

export function pipSizeFor(symbol) {
  if (symbol === "XAUUSD") return 0.10;
  return symbol.includes("JPY") ? 0.01 : 0.0001;
}

function pipDistance(entry, target, pip) {\n  // Normalize harmless IEEE-754 noise to the displayed tenth of a pip.\n  return Math.round((Math.abs(target - entry) / pip) * 10) / 10;\n}\n\nexport function roundPrice(symbol, price) {
  const digits = symbol === "XAUUSD" ? 2 : symbol.includes("JPY") ? 3 : 5;
  const factor = 10 ** digits;
  return Math.round((price + Number.EPSILON) * factor) / factor;
}

export function buildRiskTargets(symbol, side, entry, structuralStop, volatility, h1, config) {
  const pip = pipSizeFor(symbol);
  if (!["BUY", "SELL"].includes(side) || !Number.isFinite(entry) ||
      !Number.isFinite(structuralStop) || !Number.isFinite(volatility) ||
      !Array.isArray(h1) || !config) {
    return { ok: false, reason: "Invalid risk inputs." };
  }
  // A structural stop on the wrong side of entry is invalid; never silently flip it.
  if ((side === "BUY" && structuralStop >= entry) ||
      (side === "SELL" && structuralStop <= entry)) {
    return { ok: false, reason: "Structural stop is on the wrong side of entry." };
  }
  const structuralRisk = Math.abs(entry - structuralStop);
  const minRisk = config.minStopPips * pip;
  const maxRisk = config.maxStopPips * pip;
  if (structuralRisk <= 0 || structuralRisk > maxRisk) {
    return { ok: false, reason: "Structural stop exceeds the 50-pip maximum or is invalid." };
  }
  const risk = Math.max(structuralRisk, minRisk);
  const stop = roundPrice(symbol, side === "BUY" ? entry - risk : entry + risk);
  const actualRisk = Math.abs(entry - stop);
  if (actualRisk < minRisk - pip * 0.001 || actualRisk > maxRisk + pip * 0.001) {
    return { ok: false, reason: "Rounded stop falls outside the permitted pip range." };
  }
  if (volatility <= 0 || actualRisk > volatility * config.maxRiskAtr) {
    return { ok: false, reason: "Required stop exceeds the volatility risk ceiling." };
  }
  const tp1Distance = Math.max(config.minTP1Pips * pip, actualRisk * config.tp1RewardRisk);
  const tp1 = roundPrice(symbol, side === "BUY" ? entry + tp1Distance : entry - tp1Distance);
  const swings = findSwings(h1, 2, "1h");
  const targets = side === "BUY"
    ? swings.highs.map(item => item.price).filter(price => price > tp1)
    : swings.lows.map(item => item.price).filter(price => price < tp1);
  const rawTarget = targets.length
    ? (side === "BUY" ? Math.min(...targets) : Math.max(...targets))
    : null;
  if (!Number.isFinite(rawTarget)) {
    return { ok: false, reason: "No confirmed H1 swing target exists beyond TP1; setup rejected." };
  }
  const tp2 = roundPrice(symbol, rawTarget);
  const tp2Pips = pipDistance(entry, tp2, pip);
  if ((side === "BUY" && tp2 <= tp1) || (side === "SELL" && tp2 >= tp1)) {
    return { ok: false, reason: "Rounded H1 target is not beyond TP1; setup rejected." };
  }
  return {
    ok: true, stop, risk: actualRisk, stopPips: Math.round((actualRisk / pip) * 10) / 10,
    tp1, tp1Pips: pipDistance(entry, tp1, pip),
    tp2, tp2Pips,
    tp1R: Math.abs(tp1 - entry) / actualRisk,
    tp2R: Math.abs(tp2 - entry) / actualRisk
  };
}
