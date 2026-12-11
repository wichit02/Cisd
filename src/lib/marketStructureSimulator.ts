import { SYMBOL_SPECS, type TradingSymbol } from './aoSimulator';
import {
  detectMarketStructure,
  type MarketStructureResult,
  type StructureEventCode,
  type StructureRawOhlcBar,
} from './marketStructureDetector';

export type StructureTimeframe = 'H4' | 'M15' | 'M5';

export interface StructureTimeframeConfig {
  id: StructureTimeframe;
  label: string;
  thName: string;
  minutes: number;
  stepMult: number;
}

export const STRUCTURE_TIMEFRAMES: StructureTimeframeConfig[] = [
  { id: 'H4', label: 'H4', thName: '4 ชั่วโมง', minutes: 240, stepMult: 4.5 },
  { id: 'M15', label: 'M15', thName: '15 นาที', minutes: 15, stepMult: 1.45 },
  { id: 'M5', label: 'M5', thName: '5 นาที', minutes: 5, stepMult: 0.9 },
];

export const STRUCTURE_TIMEFRAME_MAP: Record<StructureTimeframe, StructureTimeframeConfig> =
  STRUCTURE_TIMEFRAMES.reduce(
    (acc, item) => {
      acc[item.id] = item;
      return acc;
    },
    {} as Record<StructureTimeframe, StructureTimeframeConfig>
  );

export type StructureSimForceAction =
  | 'BREAK_PROTECTED_LOW'
  | 'CONFIRM_LH_LL'
  | 'BREAK_PROTECTED_HIGH'
  | 'CONFIRM_HL_HH';

function roundToDigits(value: number, digits: number): number {
  const factor = Math.pow(10, digits);
  return Math.round(value * factor) / factor;
}

function formatStructureBarTime(date: Date, timeframe: StructureTimeframe): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (timeframe === 'H4') {
    const dd = String(date.getDate()).padStart(2, '0');
    const mon = String(date.getMonth() + 1).padStart(2, '0');
    return `${dd}/${mon} ${hh}:${mm}`;
  }
  return `${hh}:${mm}`;
}

// 48-bar balanced market-structure cycle (net sum = 0.00):
// Uptrend HH/HL BOS legs -> CHoCH break below Protected Low -> LH + LL Bearish BOS -> CHoCH break above Protected High -> HL + HH Bullish BOS
const STRUCTURE_CYCLE_PATTERN = [
  // Initial L -> H -> HL -> HH (Bullish BOS)
  -0.70, -0.85, -0.50,
  0.80, 1.05, 0.95, 0.85, 0.70,
  -0.65, -0.75, -0.55,
  0.80, 1.10, 1.25, 1.15,
  // Pullback HL -> HH #2
  -0.60, -0.70, -0.45,
  0.75, 0.95, 1.10, 0.90,
  // CHoCH break below Protected Low -> Bearish shift
  -1.15, -1.35, -1.45, -1.25,
  // LH bounce -> LL breakdown (Bearish BOS confirmed)
  0.60, 0.75, 0.50,
  -0.95, -1.15, -1.30, -1.05,
  // LH #2 -> LL #2
  0.55, 0.65, 0.45,
  -0.85, -1.05, -1.10, -0.80,
  // CHoCH break above Protected High -> Bullish shift + recovery
  1.15, 1.40, 1.35, 1.20,
  -0.45, -0.55, 0.85, 1.10,
];

function getTfPhaseOffset(timeframe: StructureTimeframe): number {
  if (timeframe === 'H4') return 3;
  if (timeframe === 'M5') return 15;
  return 9;
}

export function planNextStructureCloseDelta(
  barTimestampOrIndex: string | number,
  symbol: TradingSymbol = 'US100',
  timeframe: StructureTimeframe = 'M15'
): number {
  const spec = SYMBOL_SPECS[symbol];
  const tfMeta = STRUCTURE_TIMEFRAME_MAP[timeframe] || STRUCTURE_TIMEFRAME_MAP.M15;
  const barStep = spec.stepSize * tfMeta.stepMult;
  const intervalMs = tfMeta.minutes * 60 * 1000;
  const waveIdx =
    typeof barTimestampOrIndex === 'string'
      ? Math.round(new Date(barTimestampOrIndex).getTime() / intervalMs)
      : barTimestampOrIndex;
  const len = STRUCTURE_CYCLE_PATTERN.length;
  const shifted = waveIdx + getTfPhaseOffset(timeframe);
  const phase = ((shifted % len) + len) % len;
  return STRUCTURE_CYCLE_PATTERN[phase] * barStep;
}

function buildOhlcBar(
  index: number,
  barTime: Date,
  openRaw: number,
  delta: number,
  symbol: TradingSymbol,
  timeframe: StructureTimeframe
): StructureRawOhlcBar {
  const spec = SYMBOL_SPECS[symbol];
  const tfMeta = STRUCTURE_TIMEFRAME_MAP[timeframe] || STRUCTURE_TIMEFRAME_MAP.M15;
  const barStep = spec.stepSize * tfMeta.stepMult;
  const open = roundToDigits(openRaw, spec.digits);
  const close = roundToDigits(open + delta, spec.digits);
  const wickUp =
    Math.abs(Math.sin(index * 1.9 + getTfPhaseOffset(timeframe))) * barStep * 0.34 +
    barStep * 0.08;
  const wickDown =
    Math.abs(Math.cos(index * 1.4 + getTfPhaseOffset(timeframe))) * barStep * 0.34 +
    barStep * 0.08;
  const high = roundToDigits(Math.max(open, close) + wickUp, spec.digits);
  const low = roundToDigits(Math.min(open, close) - wickDown, spec.digits);

  return {
    index,
    timeLabel: formatStructureBarTime(barTime, timeframe),
    timestampIso: barTime.toISOString(),
    open,
    high,
    low,
    close,
  };
}

export interface StructureSeriesWithDetection {
  bars: StructureRawOhlcBar[];
  detection: MarketStructureResult;
}

export function generateInitialStructureSeries(
  symbol: TradingSymbol = 'US100',
  timeframe: StructureTimeframe = 'M15',
  count = 180
): StructureSeriesWithDetection {
  const spec = SYMBOL_SPECS[symbol];
  const tfMeta = STRUCTURE_TIMEFRAME_MAP[timeframe] || STRUCTURE_TIMEFRAME_MAP.M15;
  const barStep = spec.stepSize * tfMeta.stepMult;
  const intervalMs = tfMeta.minutes * 60 * 1000;
  const rawBars: StructureRawOhlcBar[] = [];

  const nowMs = Math.floor(Date.now() / intervalMs) * intervalMs;
  let price = spec.basePrice - barStep * 1.6;

  for (let i = 0; i < count; i++) {
    const barTime = new Date(nowMs - (count - 1 - i) * intervalMs);
    const delta = planNextStructureCloseDelta(barTime.toISOString(), symbol, timeframe);
    const bar = buildOhlcBar(i, barTime, price, delta, symbol, timeframe);
    rawBars.push(bar);
    price = bar.close;
  }

  return {
    bars: rawBars,
    detection: detectMarketStructure(rawBars, { excludeLastBar: true }),
  };
}

export function tickFormingStructureBar(
  existingBars: StructureRawOhlcBar[],
  nextPrice: number,
  symbol: TradingSymbol = 'US100',
  timeframe: StructureTimeframe = 'M15'
): StructureSeriesWithDetection {
  const spec = SYMBOL_SPECS[symbol];
  if (existingBars.length === 0) {
    return generateInitialStructureSeries(symbol, timeframe);
  }

  const nextBars = existingBars.map((b, idx) => {
    if (idx !== existingBars.length - 1) return b;
    const price = roundToDigits(nextPrice, spec.digits);
    return {
      ...b,
      close: price,
      high: roundToDigits(Math.max(b.high, price), spec.digits),
      low: roundToDigits(Math.min(b.low, price), spec.digits),
    };
  });

  return {
    bars: nextBars,
    detection: detectMarketStructure(nextBars, { excludeLastBar: true }),
  };
}

export function finalizeStructureBarAndOpenNext(
  existingBars: StructureRawOhlcBar[],
  finalClose: number,
  symbol: TradingSymbol = 'US100',
  timeframe: StructureTimeframe = 'M15',
  maxBars = 360
): StructureSeriesWithDetection {
  const spec = SYMBOL_SPECS[symbol];
  const tfMeta = STRUCTURE_TIMEFRAME_MAP[timeframe] || STRUCTURE_TIMEFRAME_MAP.M15;
  const intervalMs = tfMeta.minutes * 60 * 1000;
  if (existingBars.length === 0) {
    return generateInitialStructureSeries(symbol, timeframe);
  }

  const closedPrice = roundToDigits(finalClose, spec.digits);
  const lastIdx = existingBars.length - 1;
  const lastBar = existingBars[lastIdx];
  const nextTime = new Date(new Date(lastBar.timestampIso).getTime() + intervalMs);

  const combined: StructureRawOhlcBar[] = existingBars.map((b, idx) => {
    if (idx !== lastIdx) return b;
    return {
      ...b,
      close: closedPrice,
      high: roundToDigits(Math.max(b.high, closedPrice), spec.digits),
      low: roundToDigits(Math.min(b.low, closedPrice), spec.digits),
    };
  });

  combined.push({
    index: combined.length,
    timeLabel: formatStructureBarTime(nextTime, timeframe),
    timestampIso: nextTime.toISOString(),
    open: closedPrice,
    high: closedPrice,
    low: closedPrice,
    close: closedPrice,
  });

  const sliced = combined.slice(-maxBars).map((b, idx) => ({ ...b, index: idx }));
  return {
    bars: sliced,
    detection: detectMarketStructure(sliced, { excludeLastBar: true }),
  };
}

function appendSyntheticDeltaSequence(
  bars: StructureRawOhlcBar[],
  deltas: number[],
  symbol: TradingSymbol,
  timeframe: StructureTimeframe
): StructureRawOhlcBar[] {
  const tfMeta = STRUCTURE_TIMEFRAME_MAP[timeframe] || STRUCTURE_TIMEFRAME_MAP.M15;
  const intervalMs = tfMeta.minutes * 60 * 1000;
  let working = bars.slice();

  for (const delta of deltas) {
    const lastIdx = working.length - 1;
    const lastBar = working[lastIdx];
    const finalized = buildOhlcBar(
      lastIdx,
      new Date(lastBar.timestampIso),
      lastBar.open,
      delta,
      symbol,
      timeframe
    );
    working[lastIdx] = finalized;

    const nextTime = new Date(new Date(finalized.timestampIso).getTime() + intervalMs);
    working.push({
      index: working.length,
      timeLabel: formatStructureBarTime(nextTime, timeframe),
      timestampIso: nextTime.toISOString(),
      open: finalized.close,
      high: finalized.close,
      low: finalized.close,
      close: finalized.close,
    });
  }

  return working.slice(-360).map((b, idx) => ({ ...b, index: idx }));
}

function getLatestClosedEventCode(det: MarketStructureResult): StructureEventCode | null {
  const closedCount = det.barStates.length;
  if (closedCount === 0) return null;
  return det.barStates[closedCount - 1].breakEvent?.eventCode ?? null;
}

export function appendNextStructureBar(
  existingBars: StructureRawOhlcBar[],
  symbol: TradingSymbol = 'US100',
  timeframe: StructureTimeframe = 'M15',
  forceAction?: StructureSimForceAction
): StructureSeriesWithDetection {
  const spec = SYMBOL_SPECS[symbol];
  const tfMeta = STRUCTURE_TIMEFRAME_MAP[timeframe] || STRUCTURE_TIMEFRAME_MAP.M15;
  const barStep = spec.stepSize * tfMeta.stepMult;

  if (existingBars.length === 0) {
    return generateInitialStructureSeries(symbol, timeframe);
  }

  if (!forceAction) {
    const openBar = existingBars[existingBars.length - 1];
    const delta = planNextStructureCloseDelta(openBar.timestampIso, symbol, timeframe);
    return finalizeStructureBarAndOpenNext(existingBars, openBar.open + delta, symbol, timeframe);
  }

  // Targeted structural simulation scenarios: append multi-bar sequence if needed so detector genuinely fires the requested structural rule
  let working = existingBars.slice();
  const baseDet = detectMarketStructure(working, { excludeLastBar: true });
  const summary = baseDet.summary;
  const lastPrice = working[working.length - 1].open;

  if (forceAction === 'BREAK_PROTECTED_LOW') {
    if (summary.bias !== 'BULLISH' || summary.protectedLow === null) {
      // Establish a clean bullish leg with HL + HH first so Protected Low exists
      const anchor = lastPrice;
      const setupDeltas = [
        -barStep * 1.4,
        -barStep * 1.3,
        barStep * 1.6,
        barStep * 1.7,
        barStep * 1.5,
        -barStep * 1.2,
        -barStep * 1.0,
        barStep * 1.4,
        barStep * 1.6,
        barStep * 1.4,
      ];
      if (anchor > 0) {
        working = appendSyntheticDeltaSequence(working, setupDeltas, symbol, timeframe);
      }
    }
    const postSetup = detectMarketStructure(working, { excludeLastBar: true });
    const targetLow = postSetup.summary.protectedLow;
    if (targetLow !== null) {
      const curr = working[working.length - 1].open;
      const dropNeeded = Math.max(barStep * 1.5, curr - targetLow + barStep * 0.9);
      working = appendSyntheticDeltaSequence(
        working,
        [-dropNeeded * 0.45, -dropNeeded * 0.65],
        symbol,
        timeframe
      );
    }
  } else if (forceAction === 'CONFIRM_LH_LL') {
    // Ensure we are in BEARISH bias (or break Protected Low first), then form LH bounce (< Protected High) and close below activeLow (LL)
    if (summary.bias !== 'BEARISH' || summary.protectedHigh === null) {
      working = appendNextStructureBar(working, symbol, timeframe, 'BREAK_PROTECTED_LOW').bars;
    }
    const afterBear = detectMarketStructure(working, { excludeLastBar: true });
    const protHigh = afterBear.summary.protectedHigh ?? lastPrice + barStep * 3;
    const activeLow = afterBear.summary.nextBearBosLevel ?? afterBear.summary.llPrice ?? lastPrice - barStep;
    const curr = working[working.length - 1].open;
    const maxSafeBounce = Math.max(barStep * 0.8, (protHigh - curr) * 0.45);
    const bounceStep = Math.min(barStep * 2.4, maxSafeBounce);
    // 4-bar LH bounce (3 up + 1 down keeping close > activeLow), then decisive close strictly below activeLow
    const bounceDeltas = [bounceStep * 0.35, bounceStep * 0.45, bounceStep * 0.35, -bounceStep * 0.35];
    working = appendSyntheticDeltaSequence(working, bounceDeltas, symbol, timeframe);
    const currAfterBounce = working[working.length - 1].open;
    const breakdownNeeded = Math.max(barStep * 1.4, currAfterBounce - activeLow + barStep * 0.9);
    working = appendSyntheticDeltaSequence(
      working,
      [-breakdownNeeded],
      symbol,
      timeframe
    );
  } else if (forceAction === 'BREAK_PROTECTED_HIGH') {
    if (summary.bias !== 'BEARISH' || summary.protectedHigh === null) {
      const setupDeltas = [
        barStep * 1.4,
        barStep * 1.3,
        -barStep * 1.6,
        -barStep * 1.7,
        -barStep * 1.5,
        barStep * 1.2,
        barStep * 1.0,
        -barStep * 1.4,
        -barStep * 1.6,
        -barStep * 1.4,
      ];
      working = appendSyntheticDeltaSequence(working, setupDeltas, symbol, timeframe);
    }
    const postSetup = detectMarketStructure(working, { excludeLastBar: true });
    const targetHigh = postSetup.summary.protectedHigh;
    if (targetHigh !== null) {
      const curr = working[working.length - 1].open;
      const rallyNeeded = Math.max(barStep * 1.5, targetHigh - curr + barStep * 0.9);
      working = appendSyntheticDeltaSequence(
        working,
        [rallyNeeded * 0.45, rallyNeeded * 0.65],
        symbol,
        timeframe
      );
    }
  } else if (forceAction === 'CONFIRM_HL_HH') {
    if (summary.bias !== 'BULLISH' || summary.protectedLow === null) {
      working = appendNextStructureBar(working, symbol, timeframe, 'BREAK_PROTECTED_HIGH').bars;
    }
    const afterBull = detectMarketStructure(working, { excludeLastBar: true });
    const protLow = afterBull.summary.protectedLow ?? lastPrice - barStep * 3;
    const activeHigh = afterBull.summary.nextBullBosLevel ?? afterBull.summary.hhPrice ?? lastPrice + barStep;
    const curr = working[working.length - 1].open;
    const maxSafeDip = Math.max(barStep * 0.8, (curr - protLow) * 0.45);
    const dipStep = Math.min(barStep * 2.4, maxSafeDip);
    // 4-bar HL dip (3 down + 1 up keeping close < activeHigh), then decisive close strictly above activeHigh
    const dipDeltas = [-dipStep * 0.35, -dipStep * 0.45, -dipStep * 0.35, dipStep * 0.35];
    working = appendSyntheticDeltaSequence(working, dipDeltas, symbol, timeframe);
    const currAfterDip = working[working.length - 1].open;
    const breakoutNeeded = Math.max(barStep * 1.4, activeHigh - currAfterDip + barStep * 0.9);
    working = appendSyntheticDeltaSequence(
      working,
      [breakoutNeeded],
      symbol,
      timeframe
    );
  }

  const finalDet = detectMarketStructure(working, { excludeLastBar: true });
  // Ensure at least one closing bar emitted an event if minor step fell slightly short
  const lastEvent = getLatestClosedEventCode(finalDet);
  if (!lastEvent && forceAction === 'BREAK_PROTECTED_LOW' && finalDet.summary.protectedLow !== null) {
    const curr = working[working.length - 1].open;
    const extraDrop = Math.max(barStep, curr - finalDet.summary.protectedLow + barStep * 0.7);
    working = appendSyntheticDeltaSequence(working, [-extraDrop], symbol, timeframe);
  } else if (!lastEvent && forceAction === 'BREAK_PROTECTED_HIGH' && finalDet.summary.protectedHigh !== null) {
    const curr = working[working.length - 1].open;
    const extraRise = Math.max(barStep, finalDet.summary.protectedHigh - curr + barStep * 0.7);
    working = appendSyntheticDeltaSequence(working, [extraRise], symbol, timeframe);
  }

  return {
    bars: working,
    detection: detectMarketStructure(working, { excludeLastBar: true }),
  };
}
