export type StochSide = 'ABOVE_50' | 'BELOW_50';
export type StochSignalType = 'BUY' | 'SELL';
export type StochTimeframe = 'M15' | 'M5' | 'M1';

export interface StochRawOhlcBar {
  index: number;
  timeLabel: string;
  timestampIso: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface StochM1Bar extends StochRawOhlcBar {
  stochK: number | null;
  stochD: number | null;
  ma20: number | null;
  stochSwitchSide: StochSide | null;
  stochSignal: StochSignalType | null;
}

export interface LastStochSwitchInfo {
  side: StochSide;
  signal: StochSignalType;
  stochK: number;
  price: number;
  timeLabel: string;
  timestampIso: string;
}

export interface StochDetectionResult {
  bars: StochM1Bar[];
  currentSide: StochSide | null;
  latestStochK: number | null;
  latestClosedStochK: number | null;
  latestMa20?: number | null;
  lastSwitchInfo: LastStochSwitchInfo | null;
}

export const WPR_DEFAULT_PERIOD = 14;
export const WPR_UPPER_LEVEL = -20;
export const WPR_MID_LEVEL = -50;
export const WPR_LOWER_LEVEL = -80;

export interface DetectStochOptions {
  /** Set true on live/sim feeds where the final candle is still open/forming */
  excludeLastBar?: boolean;
  /** Initial persisted side before scanning bars (used when aligning with server state) */
  initialSide?: StochSide | null;
  period?: number;
  kPeriod?: number;
  upperLevel?: number;
  midLevel?: number;
  lowerLevel?: number;
  maPeriod?: number;
}

/**
 * Exact MT5 Williams' Percent Range iWPR(14) with Levels -80, -50, -20
 * paired with closed-bar -50 crossover alerting:
 * - Closes < -50 from above: triggers BELOW_50 (SELL / red dot) ONCE until a candle closes > -50.
 * - Closes > -50 from below: triggers ABOVE_50 (BUY / green dot) ONCE until a candle closes < -50.
 */
export function detectStochOnBars(
  rawBars: StochRawOhlcBar[],
  options?: DetectStochOptions
): StochDetectionResult {
  const n = rawBars.length;
  if (n === 0) {
    return {
      bars: [],
      currentSide: options?.initialSide ?? null,
      latestStochK: null,
      latestClosedStochK: null,
      latestMa20: null,
      lastSwitchInfo: null,
    };
  }

  const period = options?.period ?? options?.kPeriod ?? WPR_DEFAULT_PERIOD;
  const midLevel = options?.midLevel ?? WPR_MID_LEVEL;
  const maPeriod = options?.maPeriod ?? 20;
  const excludeLastBar = Boolean(options?.excludeLastBar);

  // Moving Average: Period 20, Shift 0, Method Simple, Apply to Close
  const maValues: Array<number | null> = new Array(n).fill(null);
  let closeSum = 0;
  for (let i = 0; i < n; i++) {
    closeSum += rawBars[i].close;
    if (i >= maPeriod) {
      closeSum -= rawBars[i - maPeriod].close;
    }
    if (i >= maPeriod - 1) {
      maValues[i] = Number((closeSum / maPeriod).toFixed(4));
    }
  }

  // MT5 Williams' Percent Range: %R = -100 * (HighestHigh(N) - Close) / (HighestHigh(N) - LowestLow(N))
  const wprValues: Array<number | null> = new Array(n).fill(null);
  for (let i = period - 1; i < n; i++) {
    let highestHigh = -Infinity;
    let lowestLow = Infinity;
    for (let j = i - (period - 1); j <= i; j++) {
      if (rawBars[j].high > highestHigh) highestHigh = rawBars[j].high;
      if (rawBars[j].low < lowestLow) lowestLow = rawBars[j].low;
    }
    const denom = highestHigh - lowestLow;
    const rawWpr = denom > 0 ? -100 * ((highestHigh - rawBars[i].close) / denom) : -50;
    wprValues[i] = Math.max(-100, Math.min(0, Math.round(rawWpr * 100) / 100));
  }

  let currentSide: StochSide | null = options?.initialSide ?? null;
  let lastSwitchInfo: LastStochSwitchInfo | null = null;
  const bars: StochM1Bar[] = [];

  for (let i = 0; i < n; i++) {
    const bar = rawBars[i];
    const wprVal = wprValues[i];
    const ma20 = maValues[i];
    const isOpenFormingBar = excludeLastBar && i === n - 1;

    let stochSwitchSide: StochSide | null = null;
    let stochSignal: StochSignalType | null = null;

    if (!isOpenFormingBar && wprVal !== null) {
      if (wprVal < midLevel) {
        if (currentSide === 'ABOVE_50') {
          stochSwitchSide = 'BELOW_50';
          stochSignal = 'SELL';
          currentSide = 'BELOW_50';
          lastSwitchInfo = {
            side: 'BELOW_50',
            signal: 'SELL',
            stochK: wprVal,
            price: bar.close,
            timeLabel: bar.timeLabel,
            timestampIso: bar.timestampIso,
          };
        } else if (currentSide === null) {
          currentSide = 'BELOW_50';
        }
      } else if (wprVal > midLevel) {
        if (currentSide === 'BELOW_50') {
          stochSwitchSide = 'ABOVE_50';
          stochSignal = 'BUY';
          currentSide = 'ABOVE_50';
          lastSwitchInfo = {
            side: 'ABOVE_50',
            signal: 'BUY',
            stochK: wprVal,
            price: bar.close,
            timeLabel: bar.timeLabel,
            timestampIso: bar.timestampIso,
          };
        } else if (currentSide === null) {
          currentSide = 'ABOVE_50';
        }
      }
    }

    bars.push({
      ...bar,
      index: i,
      stochK: wprVal,
      stochD: null,
      ma20,
      stochSwitchSide,
      stochSignal,
    });
  }

  const latestBar = bars[bars.length - 1];
  const latestClosedBar = bars.length >= 2 ? bars[bars.length - 2] : latestBar;

  return {
    bars,
    currentSide,
    latestStochK: latestBar?.stochK ?? null,
    latestClosedStochK: latestClosedBar?.stochK ?? null,
    latestMa20: latestBar?.ma20 ?? null,
    lastSwitchInfo,
  };
}

/**
 * Ultra-fast incremental live tick update: updates ONLY the final forming bar's OHLC and WPR(14)
 * without cloning or recomputing all historical bars. Returns the exact same reference
 * when price did not change the forming bar.
 */
export function updateFormingBarWprOnly(
  prev: StochDetectionResult,
  price: number,
  period: number = WPR_DEFAULT_PERIOD,
  maPeriod: number = 20
): StochDetectionResult {
  const n = prev.bars.length;
  if (n === 0 || !Number.isFinite(price) || price <= 0) return prev;
  const lastIdx = n - 1;
  const lastBar = prev.bars[lastIdx];
  const nextHigh = Math.max(lastBar.high, price);
  const nextLow = Math.min(lastBar.low, price);
  if (
    price === lastBar.close &&
    nextHigh === lastBar.high &&
    nextLow === lastBar.low
  ) {
    return prev;
  }

  let nextWpr: number | null = lastBar.stochK;
  if (n >= period) {
    let highestHigh = nextHigh;
    let lowestLow = nextLow;
    const startIdx = n - period;
    for (let j = startIdx; j < lastIdx; j++) {
      const b = prev.bars[j];
      if (b.high > highestHigh) highestHigh = b.high;
      if (b.low < lowestLow) lowestLow = b.low;
    }
    const denom = highestHigh - lowestLow;
    const rawWpr = denom > 0 ? -100 * ((highestHigh - price) / denom) : -50;
    nextWpr = Math.max(-100, Math.min(0, Math.round(rawWpr * 100) / 100));
  }

  let nextMa20: number | null = lastBar.ma20;
  if (n >= maPeriod) {
    let sum = price;
    for (let j = n - maPeriod; j < lastIdx; j++) {
      sum += prev.bars[j].close;
    }
    nextMa20 = Number((sum / maPeriod).toFixed(4));
  }

  const nextBars = prev.bars.slice();
  nextBars[lastIdx] = {
    ...lastBar,
    close: price,
    high: nextHigh,
    low: nextLow,
    stochK: nextWpr,
    ma20: nextMa20,
  };

  return {
    ...prev,
    bars: nextBars,
    latestStochK: nextWpr,
    latestMa20: nextMa20,
  };
}

