export type SwingTrendDirection = 'BUY' | 'SELL' | null;
export type SwingLevelKind = 'swing_low' | 'swing_high';

export interface SwingOhlcBar {
  index: number;
  open: number;
  high: number;
  low: number;
  close: number;
  timestampIso?: string;
}

export interface SwingLevelSegment {
  id: string;
  kind: SwingLevelKind;
  level: number;
  originIndex: number;
  confirmedIndex: number;
  endIndex: number;
  isActive: boolean;
  brokenByClose: boolean;
}

export interface SwingTrendResult {
  segments: SwingLevelSegment[];
  activeSwingLow: SwingLevelSegment | null;
  activeSwingHigh: SwingLevelSegment | null;
  currentTrend: SwingTrendDirection;
  lastBreakBarIndex: number | null;
  lastBreakDirection: SwingTrendDirection;
}

export interface SwingTrendOptions {
  leftBars?: number;
  rightBars?: number;
  excludeLastBar?: boolean;
}

interface ActiveSwingTrack {
  id: string;
  kind: SwingLevelKind;
  level: number;
  originIndex: number;
  confirmedIndex: number;
}

/**
 * Detects Swing Low & Swing High horizontal structure segments using wick pivots
 * and strictly requires a candle body close beyond the wick (`close < swingLow.level`
 * or `close > swingHigh.level`) to break a level and flip trend.
 * Wick pokes without a close past the level never break the structure.
 */
export function detectSwingTrendStructure(
  bars: ReadonlyArray<SwingOhlcBar>,
  options?: SwingTrendOptions
): SwingTrendResult {
  const leftBars = Math.max(1, options?.leftBars ?? 2);
  const rightBars = Math.max(1, options?.rightBars ?? 2);
  const excludeLastBar = options?.excludeLastBar ?? true;

  const closedEnd = excludeLastBar ? bars.length - 2 : bars.length - 1;
  if (closedEnd < leftBars + rightBars) {
    return {
      segments: [],
      activeSwingLow: null,
      activeSwingHigh: null,
      currentTrend: null,
      lastBreakBarIndex: null,
      lastBreakDirection: null,
    };
  }

  const segments: SwingLevelSegment[] = [];
  let activeLow: ActiveSwingTrack | null = null;
  let activeHigh: ActiveSwingTrack | null = null;
  let currentTrend: SwingTrendDirection = null;
  let lastBreakBarIndex: number | null = null;
  let lastBreakDirection: SwingTrendDirection = null;

  const isSwingLowPivot = (p: number): boolean => {
    const val = bars[p].low;
    for (let l = 1; l <= leftBars; l++) {
      if (!(val < bars[p - l].low)) return false;
    }
    for (let r = 1; r <= rightBars; r++) {
      if (!(val <= bars[p + r].low)) return false;
    }
    return true;
  };

  const isSwingHighPivot = (p: number): boolean => {
    const val = bars[p].high;
    for (let l = 1; l <= leftBars; l++) {
      if (!(val > bars[p - l].high)) return false;
    }
    for (let r = 1; r <= rightBars; r++) {
      if (!(val >= bars[p + r].high)) return false;
    }
    return true;
  };

  for (let i = 0; i <= closedEnd; i++) {
    const bar = bars[i];

    // Step 1: Strictly check candle close (body) against active Swing Low / Swing High wicks
    const brokeLowByClose =
      activeLow !== null && i > activeLow.originIndex && bar.close < activeLow.level;
    const brokeHighByClose =
      activeHigh !== null && i > activeHigh.originIndex && bar.close > activeHigh.level;

    if (brokeLowByClose && activeLow) {
      segments.push({
        id: activeLow.id,
        kind: 'swing_low',
        level: activeLow.level,
        originIndex: activeLow.originIndex,
        confirmedIndex: activeLow.confirmedIndex,
        endIndex: i,
        isActive: false,
        brokenByClose: true,
      });
      activeLow = null;
    }

    if (brokeHighByClose && activeHigh) {
      segments.push({
        id: activeHigh.id,
        kind: 'swing_high',
        level: activeHigh.level,
        originIndex: activeHigh.originIndex,
        confirmedIndex: activeHigh.confirmedIndex,
        endIndex: i,
        isActive: false,
        brokenByClose: true,
      });
      activeHigh = null;
    }

    if (brokeLowByClose && brokeHighByClose) {
      const dir: SwingTrendDirection = bar.close >= bar.open ? 'BUY' : 'SELL';
      currentTrend = dir;
      lastBreakBarIndex = i;
      lastBreakDirection = dir;
    } else if (brokeHighByClose) {
      currentTrend = 'BUY';
      lastBreakBarIndex = i;
      lastBreakDirection = 'BUY';
    } else if (brokeLowByClose) {
      currentTrend = 'SELL';
      lastBreakBarIndex = i;
      lastBreakDirection = 'SELL';
    }

    // Step 2: Confirm newly completed pivot at p = i - rightBars (causal, zero repaint)
    const p = i - rightBars;
    if (p >= leftBars) {
      if (isSwingLowPivot(p)) {
        const pivotLow = bars[p].low;
        const shouldAdoptLow =
          activeLow === null || pivotLow >= activeLow.level || currentTrend === 'SELL';

        if (shouldAdoptLow) {
          if (activeLow !== null) {
            segments.push({
              id: activeLow.id,
              kind: 'swing_low',
              level: activeLow.level,
              originIndex: activeLow.originIndex,
              confirmedIndex: activeLow.confirmedIndex,
              endIndex: Math.max(activeLow.originIndex + 1, p),
              isActive: false,
              brokenByClose: false,
            });
          }
          activeLow = {
            id: `swing-low-${p}-${bars[p].timestampIso ?? p}`,
            kind: 'swing_low',
            level: pivotLow,
            originIndex: p,
            confirmedIndex: i,
          };
        }
      }

      if (isSwingHighPivot(p)) {
        const pivotHigh = bars[p].high;
        const shouldAdoptHigh =
          activeHigh === null || pivotHigh <= activeHigh.level || currentTrend === 'BUY';

        if (shouldAdoptHigh) {
          if (activeHigh !== null) {
            segments.push({
              id: activeHigh.id,
              kind: 'swing_high',
              level: activeHigh.level,
              originIndex: activeHigh.originIndex,
              confirmedIndex: activeHigh.confirmedIndex,
              endIndex: Math.max(activeHigh.originIndex + 1, p),
              isActive: false,
              brokenByClose: false,
            });
          }
          activeHigh = {
            id: `swing-high-${p}-${bars[p].timestampIso ?? p}`,
            kind: 'swing_high',
            level: pivotHigh,
            originIndex: p,
            confirmedIndex: i,
          };
        }
      }
    }
  }

  const tailIndex = Math.max(closedEnd, bars.length - 1);
  let activeLowSegment: SwingLevelSegment | null = null;
  let activeHighSegment: SwingLevelSegment | null = null;

  if (activeLow) {
    activeLowSegment = {
      id: activeLow.id,
      kind: 'swing_low',
      level: activeLow.level,
      originIndex: activeLow.originIndex,
      confirmedIndex: activeLow.confirmedIndex,
      endIndex: Math.max(activeLow.originIndex, tailIndex),
      isActive: true,
      brokenByClose: false,
    };
    segments.push(activeLowSegment);
  }

  if (activeHigh) {
    activeHighSegment = {
      id: activeHigh.id,
      kind: 'swing_high',
      level: activeHigh.level,
      originIndex: activeHigh.originIndex,
      confirmedIndex: activeHigh.confirmedIndex,
      endIndex: Math.max(activeHigh.originIndex, tailIndex),
      isActive: true,
      brokenByClose: false,
    };
    segments.push(activeHighSegment);
  }

  return {
    segments,
    activeSwingLow: activeLowSegment,
    activeSwingHigh: activeHighSegment,
    currentTrend,
    lastBreakBarIndex,
    lastBreakDirection,
  };
}
