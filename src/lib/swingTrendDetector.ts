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

interface PivotPoint {
  index: number;
  legStartIndex: number;
  confirmedIndex: number;
  level: number;
}

interface ActiveProtectedTrack {
  id: string;
  kind: SwingLevelKind;
  level: number;
  originIndex: number;
  confirmedIndex: number;
}

/**
 * Market-Structure Winning-Swing Detector ("โลชนะ High / High ชนะ Low"):
 * - Never draws unproven Swing High or Swing Low lines.
 * - Draws a green Protected Low line ONLY after a closed candle closes strictly
 *   above a confirmed Swing High (`close > swingHigh.level`).
 * - Draws an orange Protected High line ONLY after a closed candle closes strictly
 *   below a confirmed Swing Low (`close < swingLow.level`).
 * - While staying on the same trend side (`BUY` or `SELL`), only the winning side's
 *   line is extended/updated when a new pullback wins the next target swing; no line
 *   is drawn on the opposite side until it wins by candle close.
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

  const findLowestWickIndex = (fromIdx: number, toIdx: number): number | null => {
    const start = Math.max(0, fromIdx);
    const end = Math.min(closedEnd, toIdx);
    if (start > end) return null;
    let bestIdx = start;
    let bestVal = bars[start].low;
    for (let k = start + 1; k <= end; k++) {
      if (bars[k].low < bestVal) {
        bestVal = bars[k].low;
        bestIdx = k;
      }
    }
    return bestIdx;
  };

  const findHighestWickIndex = (fromIdx: number, toIdx: number): number | null => {
    const start = Math.max(0, fromIdx);
    const end = Math.min(closedEnd, toIdx);
    if (start > end) return null;
    let bestIdx = start;
    let bestVal = bars[start].high;
    for (let k = start + 1; k <= end; k++) {
      if (bars[k].high > bestVal) {
        bestVal = bars[k].high;
        bestIdx = k;
      }
    }
    return bestIdx;
  };

  const segments: SwingLevelSegment[] = [];
  let currentTrend: SwingTrendDirection = null;
  let protectedLow: ActiveProtectedTrack | null = null;
  let protectedHigh: ActiveProtectedTrack | null = null;

  // Unproven target pivots waiting to be won by a candle body close
  let targetHigh: PivotPoint | null = null;
  let targetLow: PivotPoint | null = null;

  let lastBreakBarIndex: number | null = null;
  let lastBreakDirection: SwingTrendDirection = null;

  for (let i = 0; i <= closedEnd; i++) {
    const bar = bars[i];

    if (currentTrend === null) {
      // Initial discovery: wait until a closed candle wins either targetHigh or targetLow
      const wonHigh = targetHigh !== null && i > targetHigh.index && bar.close > targetHigh.level;
      const wonLow = targetLow !== null && i > targetLow.index && bar.close < targetLow.level;

      if (wonHigh && (!wonLow || bar.close >= bar.open) && targetHigh) {
        const winLowIdx = findLowestWickIndex(targetHigh.legStartIndex, i - 1);
        if (winLowIdx !== null) {
          currentTrend = 'BUY';
          lastBreakBarIndex = i;
          lastBreakDirection = 'BUY';
          protectedLow = {
            id: `swing-low-${winLowIdx}-${bars[winLowIdx].timestampIso ?? winLowIdx}`,
            kind: 'swing_low',
            level: bars[winLowIdx].low,
            originIndex: winLowIdx,
            confirmedIndex: i,
          };
          targetHigh = null;
          targetLow = null;
        }
      } else if (wonLow && targetLow) {
        const winHighIdx = findHighestWickIndex(targetLow.legStartIndex, i - 1);
        if (winHighIdx !== null) {
          currentTrend = 'SELL';
          lastBreakBarIndex = i;
          lastBreakDirection = 'SELL';
          protectedHigh = {
            id: `swing-high-${winHighIdx}-${bars[winHighIdx].timestampIso ?? winHighIdx}`,
            kind: 'swing_high',
            level: bars[winHighIdx].high,
            originIndex: winHighIdx,
            confirmedIndex: i,
          };
          targetHigh = null;
          targetLow = null;
        }
      }
    } else if (currentTrend === 'BUY' && protectedLow) {
      // Check CHoCH first: candle closes strictly below active Protected Low -> flip SELL
      if (i > protectedLow.originIndex && bar.close < protectedLow.level) {
        segments.push({
          id: protectedLow.id,
          kind: 'swing_low',
          level: protectedLow.level,
          originIndex: protectedLow.originIndex,
          confirmedIndex: protectedLow.confirmedIndex,
          endIndex: i,
          isActive: false,
          brokenByClose: true,
        });

        const winHighIdx = findHighestWickIndex(protectedLow.originIndex, i - 1);
        protectedLow = null;
        targetHigh = null;
        targetLow = null;
        currentTrend = 'SELL';
        lastBreakBarIndex = i;
        lastBreakDirection = 'SELL';

        if (winHighIdx !== null) {
          protectedHigh = {
            id: `swing-high-${winHighIdx}-${bars[winHighIdx].timestampIso ?? winHighIdx}`,
            kind: 'swing_high',
            level: bars[winHighIdx].high,
            originIndex: winHighIdx,
            confirmedIndex: i,
          };
        }
      } else if (targetHigh !== null && i > targetHigh.index && bar.close > targetHigh.level) {
        // Continuation BOS: Low won targetHigh!
        const tHigh = targetHigh;
        const directIdx: number | null = findLowestWickIndex(tHigh.index + 1, i - 1);
        const directIsRealPullback: boolean =
          directIdx !== null &&
          directIdx > protectedLow.originIndex &&
          (bars[directIdx].low < bars[tHigh.index].low ||
            (directIdx >= 1 && bars[directIdx].low < bars[directIdx - 1].low));

        let chosenIdx: number | null = directIsRealPullback ? directIdx : null;
        if (chosenIdx === null && tHigh.legStartIndex < tHigh.index) {
          const legIdx: number | null = findLowestWickIndex(tHigh.legStartIndex + 1, i - 1);
          if (
            legIdx !== null &&
            legIdx > protectedLow.originIndex &&
            (bars[legIdx].low < bars[tHigh.legStartIndex].low ||
              (legIdx >= 1 && bars[legIdx].low < bars[legIdx - 1].low))
          ) {
            chosenIdx = legIdx;
          }
        }

        if (chosenIdx !== null) {
          segments.push({
            id: protectedLow.id,
            kind: 'swing_low',
            level: protectedLow.level,
            originIndex: protectedLow.originIndex,
            confirmedIndex: protectedLow.confirmedIndex,
            endIndex: Math.max(protectedLow.originIndex + 1, chosenIdx),
            isActive: false,
            brokenByClose: false,
          });
          protectedLow = {
            id: `swing-low-${chosenIdx}-${bars[chosenIdx].timestampIso ?? chosenIdx}`,
            kind: 'swing_low',
            level: bars[chosenIdx].low,
            originIndex: chosenIdx,
            confirmedIndex: i,
          };
        }
        targetHigh = null;
      }
    } else if (currentTrend === 'SELL' && protectedHigh) {
      // Check CHoCH first: candle closes strictly above active Protected High -> flip BUY
      if (i > protectedHigh.originIndex && bar.close > protectedHigh.level) {
        segments.push({
          id: protectedHigh.id,
          kind: 'swing_high',
          level: protectedHigh.level,
          originIndex: protectedHigh.originIndex,
          confirmedIndex: protectedHigh.confirmedIndex,
          endIndex: i,
          isActive: false,
          brokenByClose: true,
        });

        const winLowIdx = findLowestWickIndex(protectedHigh.originIndex, i - 1);
        protectedHigh = null;
        targetHigh = null;
        targetLow = null;
        currentTrend = 'BUY';
        lastBreakBarIndex = i;
        lastBreakDirection = 'BUY';

        if (winLowIdx !== null) {
          protectedLow = {
            id: `swing-low-${winLowIdx}-${bars[winLowIdx].timestampIso ?? winLowIdx}`,
            kind: 'swing_low',
            level: bars[winLowIdx].low,
            originIndex: winLowIdx,
            confirmedIndex: i,
          };
        }
      } else if (targetLow !== null && i > targetLow.index && bar.close < targetLow.level) {
        // Continuation BOS: High won targetLow!
        const tLow = targetLow;
        const directIdx: number | null = findHighestWickIndex(tLow.index + 1, i - 1);
        const directIsRealBounce: boolean =
          directIdx !== null &&
          directIdx > protectedHigh.originIndex &&
          (bars[directIdx].high > bars[tLow.index].high ||
            (directIdx >= 1 && bars[directIdx].high > bars[directIdx - 1].high));

        let chosenIdx: number | null = directIsRealBounce ? directIdx : null;
        if (chosenIdx === null && tLow.legStartIndex < tLow.index) {
          const legIdx: number | null = findHighestWickIndex(tLow.legStartIndex + 1, i - 1);
          if (
            legIdx !== null &&
            legIdx > protectedHigh.originIndex &&
            (bars[legIdx].high > bars[tLow.legStartIndex].high ||
              (legIdx >= 1 && bars[legIdx].high > bars[legIdx - 1].high))
          ) {
            chosenIdx = legIdx;
          }
        }

        if (chosenIdx !== null) {
          segments.push({
            id: protectedHigh.id,
            kind: 'swing_high',
            level: protectedHigh.level,
            originIndex: protectedHigh.originIndex,
            confirmedIndex: protectedHigh.confirmedIndex,
            endIndex: Math.max(protectedHigh.originIndex + 1, chosenIdx),
            isActive: false,
            brokenByClose: false,
          });
          protectedHigh = {
            id: `swing-high-${chosenIdx}-${bars[chosenIdx].timestampIso ?? chosenIdx}`,
            kind: 'swing_high',
            level: bars[chosenIdx].high,
            originIndex: chosenIdx,
            confirmedIndex: i,
          };
        }
        targetLow = null;
      }
    }

    // Step 2: Confirm newly completed 5-bar Swing High / Swing Low as pending targets ONLY (never drawn until won!)
    const p = i - rightBars;
    if (p >= leftBars) {
      if (isSwingHighPivot(p)) {
        const highVal = bars[p].high;
        if (currentTrend === null) {
          targetHigh = {
            index: p,
            legStartIndex: targetHigh ? Math.min(targetHigh.legStartIndex, p) : p,
            confirmedIndex: i,
            level: highVal,
          };
        } else if (currentTrend === 'BUY' && protectedLow && p > protectedLow.originIndex) {
          if (targetHigh === null || highVal >= targetHigh.level) {
            targetHigh = {
              index: p,
              legStartIndex: targetHigh ? Math.min(targetHigh.legStartIndex, p) : p,
              confirmedIndex: i,
              level: highVal,
            };
          }
        }
      }

      if (isSwingLowPivot(p)) {
        const lowVal = bars[p].low;
        if (currentTrend === null) {
          targetLow = {
            index: p,
            legStartIndex: targetLow ? Math.min(targetLow.legStartIndex, p) : p,
            confirmedIndex: i,
            level: lowVal,
          };
        } else if (currentTrend === 'SELL' && protectedHigh && p > protectedHigh.originIndex) {
          if (targetLow === null || lowVal <= targetLow.level) {
            targetLow = {
              index: p,
              legStartIndex: targetLow ? Math.min(targetLow.legStartIndex, p) : p,
              confirmedIndex: i,
              level: lowVal,
            };
          }
        }
      }
    }
  }

  const tailIndex = Math.max(closedEnd, bars.length - 1);
  let activeLowSegment: SwingLevelSegment | null = null;
  let activeHighSegment: SwingLevelSegment | null = null;

  if (currentTrend === 'BUY' && protectedLow) {
    activeLowSegment = {
      id: protectedLow.id,
      kind: 'swing_low',
      level: protectedLow.level,
      originIndex: protectedLow.originIndex,
      confirmedIndex: protectedLow.confirmedIndex,
      endIndex: Math.max(protectedLow.originIndex, tailIndex),
      isActive: true,
      brokenByClose: false,
    };
    segments.push(activeLowSegment);
  } else if (currentTrend === 'SELL' && protectedHigh) {
    activeHighSegment = {
      id: protectedHigh.id,
      kind: 'swing_high',
      level: protectedHigh.level,
      originIndex: protectedHigh.originIndex,
      confirmedIndex: protectedHigh.confirmedIndex,
      endIndex: Math.max(protectedHigh.originIndex, tailIndex),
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
