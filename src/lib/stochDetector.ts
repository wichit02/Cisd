export type StochSide = 'OVER_80' | 'UNDER_20';
export type StochSignalType = 'BUY' | 'SELL';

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

export const WPR_DEFAULT_PERIOD = 70;
export const WPR_UPPER_LEVEL = -20;
export const WPR_LOWER_LEVEL = -80;

export interface DetectStochOptions {
  /** Set true on live/sim feeds where the final candle is still open/forming */
  excludeLastBar?: boolean;
  /** Initial persisted side before scanning bars (used when aligning with server state) */
  initialSide?: StochSide | null;
  period?: number;
  kPeriod?: number;
  upperLevel?: number;
  lowerLevel?: number;
  maPeriod?: number;
}

/**
 * Exact MT5 Williams' Percent Range iWPR(70) with Levels -80 and -20
 * paired with one-time-per-side closed-bar alerting:
 * - Closes > -20: triggers OVER_80 (SELL / red dot) ONCE until a candle closes < -80.
 * - Closes < -80: triggers UNDER_20 (BUY / green dot) ONCE until a candle closes > -20.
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
  const upperLevel = options?.upperLevel ?? WPR_UPPER_LEVEL;
  const lowerLevel = options?.lowerLevel ?? WPR_LOWER_LEVEL;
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
      if (wprVal > upperLevel && currentSide !== 'OVER_80') {
        stochSwitchSide = 'OVER_80';
        stochSignal = 'SELL';
        currentSide = 'OVER_80';
        lastSwitchInfo = {
          side: 'OVER_80',
          signal: 'SELL',
          stochK: wprVal,
          price: bar.close,
          timeLabel: bar.timeLabel,
          timestampIso: bar.timestampIso,
        };
      } else if (wprVal < lowerLevel && currentSide !== 'UNDER_20') {
        stochSwitchSide = 'UNDER_20';
        stochSignal = 'BUY';
        currentSide = 'UNDER_20';
        lastSwitchInfo = {
          side: 'UNDER_20',
          signal: 'BUY',
          stochK: wprVal,
          price: bar.close,
          timeLabel: bar.timeLabel,
          timestampIso: bar.timestampIso,
        };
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
