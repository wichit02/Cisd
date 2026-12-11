export type MarketStructureBias = 'BULLISH' | 'BEARISH';

export type SwingLabelKind = 'H' | 'L' | 'HH' | 'HL' | 'LH' | 'LL';

export type StructureBreakKind = 'BOS' | 'CHoCH';

export type StructureEventCode =
  | 'BULLISH_CHOCH_BROKEN' // Price closed below Protected Low -> uptrend structure broken
  | 'BEARISH_BOS_CONFIRMED' // Subsequent LH + LL formed -> downtrend confirmed
  | 'BEARISH_CHOCH_BROKEN' // Price closed above Protected High -> downtrend structure broken
  | 'BULLISH_BOS_CONFIRMED'; // Subsequent HL + HH formed -> uptrend confirmed

export interface StructureRawOhlcBar {
  index: number;
  timeLabel: string;
  timestampIso: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface StructureSwingPoint {
  id: string;
  index: number;
  timeLabel: string;
  timestampIso: string;
  type: 'HIGH' | 'LOW';
  label: SwingLabelKind;
  price: number;
  isProtected: boolean;
}

export interface StructureBreakSegment {
  id: string;
  kind: StructureBreakKind;
  direction: MarketStructureBias;
  eventCode: StructureEventCode;
  level: number;
  originIndex: number;
  breakIndex: number;
  breakTimeLabel: string;
  breakTimestampIso: string;
  breakClose: number;
  confirmedFollowingLeg: boolean;
}

export interface StructureBarAnnotation {
  index: number;
  timestampIso: string;
  timeLabel: string;
  bias: MarketStructureBias | null;
  protectedLow: number | null;
  protectedHigh: number | null;
  activeSwingHigh: number | null;
  activeSwingLow: number | null;
  breakEvent: StructureBreakSegment | null;
}

export type StructureRuleStatus =
  | 'UPTREND_PROTECTED_INTACT'
  | 'UPTREND_BROKEN_CHOCH'
  | 'DOWNTREND_CONFIRMED_LH_LL'
  | 'DOWNTREND_PROTECTED_INTACT'
  | 'DOWNTREND_BROKEN_CHOCH'
  | 'UPTREND_CONFIRMED_HL_HH'
  | 'WAIT_STRUCTURE';

export interface MarketStructureSummary {
  bias: MarketStructureBias | null;
  ruleStatus: StructureRuleStatus;
  statusHeadline: string;
  statusDetail: string;
  hhPrice: number | null;
  hhIndex: number | null;
  hlPrice: number | null;
  hlIndex: number | null;
  llPrice: number | null;
  llIndex: number | null;
  lhPrice: number | null;
  lhIndex: number | null;
  protectedLow: number | null;
  protectedLowIndex: number | null;
  protectedHigh: number | null;
  protectedHighIndex: number | null;
  nextBullBosLevel: number | null;
  nextBearBosLevel: number | null;
  latestBreakEvent: StructureBreakSegment | null;
  lastClosedPrice: number | null;
  lastClosedTimeLabel: string | null;
  lastClosedTimestampIso: string | null;
}

export interface MarketStructureResult {
  swings: StructureSwingPoint[];
  breaks: StructureBreakSegment[];
  barStates: StructureBarAnnotation[];
  summary: MarketStructureSummary;
}

export interface DetectMarketStructureOptions {
  excludeLastBar?: boolean;
  pivotLeft?: number;
  pivotRight?: number;
}

interface RawPivot {
  index: number;
  type: 'HIGH' | 'LOW';
  price: number;
}

function findAlternatingPivots(
  bars: StructureRawOhlcBar[],
  maxClosedIdx: number,
  pivotLeft: number,
  pivotRight: number
): RawPivot[] {
  if (maxClosedIdx < pivotLeft + pivotRight) return [];

  const raw: RawPivot[] = [];
  for (let i = pivotLeft; i <= maxClosedIdx - pivotRight; i++) {
    const h = bars[i].high;
    const l = bars[i].low;

    let isSwingHigh = true;
    for (let j = i - pivotLeft; j <= i + pivotRight; j++) {
      if (j === i) continue;
      if (j < i && bars[j].high > h) {
        isSwingHigh = false;
        break;
      }
      if (j > i && bars[j].high >= h) {
        isSwingHigh = false;
        break;
      }
    }

    let isSwingLow = true;
    for (let j = i - pivotLeft; j <= i + pivotRight; j++) {
      if (j === i) continue;
      if (j < i && bars[j].low < l) {
        isSwingLow = false;
        break;
      }
      if (j > i && bars[j].low <= l) {
        isSwingLow = false;
        break;
      }
    }

    if (isSwingHigh && isSwingLow) {
      const bullRange = h - bars[i].open;
      const bearRange = bars[i].open - l;
      if (bullRange >= bearRange) {
        raw.push({ index: i, type: 'HIGH', price: h });
      } else {
        raw.push({ index: i, type: 'LOW', price: l });
      }
    } else if (isSwingHigh) {
      raw.push({ index: i, type: 'HIGH', price: h });
    } else if (isSwingLow) {
      raw.push({ index: i, type: 'LOW', price: l });
    }
  }

  // Enforce strict alternation (H -> L -> H -> L), keeping the more extreme pivot when consecutive same-type pivots appear
  const alternating: RawPivot[] = [];
  for (const piv of raw) {
    const prev = alternating[alternating.length - 1];
    if (!prev) {
      alternating.push(piv);
      continue;
    }
    if (prev.type === piv.type) {
      if (
        (piv.type === 'HIGH' && piv.price >= prev.price) ||
        (piv.type === 'LOW' && piv.price <= prev.price)
      ) {
        alternating[alternating.length - 1] = piv;
      }
    } else {
      alternating.push(piv);
    }
  }
  return alternating;
}

function findExtremeBetween(
  bars: StructureRawOhlcBar[],
  startIdx: number,
  endIdx: number,
  kind: 'HIGH' | 'LOW'
): { index: number; price: number } {
  const from = Math.max(0, startIdx);
  const to = Math.min(bars.length - 1, endIdx);
  let bestIdx = from;
  let bestPrice = kind === 'HIGH' ? bars[from].high : bars[from].low;
  for (let i = from + 1; i <= to; i++) {
    const val = kind === 'HIGH' ? bars[i].high : bars[i].low;
    if ((kind === 'HIGH' && val >= bestPrice) || (kind === 'LOW' && val <= bestPrice)) {
      bestPrice = val;
      bestIdx = i;
    }
  }
  return { index: bestIdx, price: bestPrice };
}

/**
 * Market Structure Detector aligned with Swing High/Low, HH/HL/LH/LL, Protected Low/High, BOS & CHoCH:
 *
 * - Uptrend (BULLISH):
 *   - Must maintain Protected Low (latest HL that produced a valid Bullish BOS above H -> HH).
 *   - Valid Bullish BOS requires holding a Higher Low (no failed HL / lower low before breaking H) AND
 *     candle closing strictly above H (no failed HH).
 *   - Candle close strictly below Protected Low -> CHoCH ("โครงสร้างขาขึ้นเสีย") -> shifts bias to BEARISH.
 *   - Subsequent Lower High (LH < Protected High) + candle close below swing low (LL) -> Bearish BOS ("ยืนยันโครงสร้างขาลงมากขึ้น").
 *
 * - Downtrend (BEARISH):
 *   - Exact symmetric mirror using Protected High (latest LH).
 *   - Candle close strictly above Protected High -> CHoCH ("โครงสร้างขาลงเสีย") -> shifts bias to BULLISH.
 *   - Subsequent Higher Low (HL > Protected Low) + candle close above swing high (HH) -> Bullish BOS ("ยืนยันโครงสร้างขาขึ้นมากขึ้น").
 */
export function detectMarketStructure(
  rawBars: StructureRawOhlcBar[],
  options?: DetectMarketStructureOptions
): MarketStructureResult {
  const n = rawBars.length;
  const excludeLastBar = Boolean(options?.excludeLastBar);
  const maxClosedIdx = excludeLastBar ? n - 2 : n - 1;
  const pivotLeft = options?.pivotLeft ?? 3;
  const pivotRight = options?.pivotRight ?? 2;

  if (n < pivotLeft + pivotRight + 3 || maxClosedIdx < pivotLeft + pivotRight + 1) {
    return {
      swings: [],
      breaks: [],
      barStates: [],
      summary: {
        bias: null,
        ruleStatus: 'WAIT_STRUCTURE',
        statusHeadline: 'กำลังรอสร้างโครงสร้าง Swing High / Swing Low',
        statusDetail: 'ต้องมีแท่งเทียนปิดครบช่วง Swing ก่อนจึงจะกำหนด HH / HL / Protected Low',
        hhPrice: null,
        hhIndex: null,
        hlPrice: null,
        hlIndex: null,
        llPrice: null,
        llIndex: null,
        lhPrice: null,
        lhIndex: null,
        protectedLow: null,
        protectedLowIndex: null,
        protectedHigh: null,
        protectedHighIndex: null,
        nextBullBosLevel: null,
        nextBearBosLevel: null,
        latestBreakEvent: null,
        lastClosedPrice: maxClosedIdx >= 0 ? rawBars[maxClosedIdx].close : null,
        lastClosedTimeLabel: maxClosedIdx >= 0 ? rawBars[maxClosedIdx].timeLabel : null,
        lastClosedTimestampIso: maxClosedIdx >= 0 ? rawBars[maxClosedIdx].timestampIso : null,
      },
    };
  }

  const pivots = findAlternatingPivots(rawBars, maxClosedIdx, pivotLeft, pivotRight);
  const swings: StructureSwingPoint[] = [];
  const breaks: StructureBreakSegment[] = [];
  const barStates: StructureBarAnnotation[] = [];

  if (pivots.length < 2) {
    return {
      swings: [],
      breaks: [],
      barStates: [],
      summary: {
        bias: null,
        ruleStatus: 'WAIT_STRUCTURE',
        statusHeadline: 'กำลังรอสร้างโครงสร้าง Swing High / Swing Low',
        statusDetail: 'รอจุด Swing High และ Swing Low ครบคู่แรก',
        hhPrice: null,
        hhIndex: null,
        hlPrice: null,
        hlIndex: null,
        llPrice: null,
        llIndex: null,
        lhPrice: null,
        lhIndex: null,
        protectedLow: null,
        protectedLowIndex: null,
        protectedHigh: null,
        protectedHighIndex: null,
        nextBullBosLevel: null,
        nextBearBosLevel: null,
        latestBreakEvent: null,
        lastClosedPrice: rawBars[maxClosedIdx].close,
        lastClosedTimeLabel: rawBars[maxClosedIdx].timeLabel,
        lastClosedTimestampIso: rawBars[maxClosedIdx].timestampIso,
      },
    };
  }

  // Bootstrap initial structural direction from earliest confirmed Swing High + Swing Low pair
  const firstHigh = pivots.find((p) => p.type === 'HIGH') ?? null;
  const firstLow = pivots.find((p) => p.type === 'LOW') ?? null;

  let bias: MarketStructureBias | null = null;
  let startEvalBar = 0;

  let activeHigh: { price: number; index: number } | null = null;
  let activeLow: { price: number; index: number } | null = null;
  let protectedLow: { price: number; index: number } | null = null;
  let protectedHigh: { price: number; index: number } | null = null;

  let latestHH: { price: number; index: number } | null = null;
  let latestHL: { price: number; index: number } | null = null;
  let latestLL: { price: number; index: number } | null = null;
  let latestLH: { price: number; index: number } | null = null;

  // Tracks whether current trend just shifted via CHoCH and is waiting for subsequent LH+LL (or HL+HH) confirmation
  let pendingPostChochConfirmation = false;
  let lastBullBosHighId: string | null = null;
  let lastBearBosLowId: string | null = null;

  if (firstHigh && firstLow) {
    if (firstLow.index < firstHigh.index) {
      bias = 'BULLISH';
      protectedLow = { price: firstLow.price, index: firstLow.index };
      activeHigh = { price: firstHigh.price, index: firstHigh.index };
      latestHL = { ...protectedLow };
      latestHH = { ...activeHigh };
      swings.push(
        {
          id: `sw-${firstLow.index}-L`,
          index: firstLow.index,
          timeLabel: rawBars[firstLow.index].timeLabel,
          timestampIso: rawBars[firstLow.index].timestampIso,
          type: 'LOW',
          label: 'L',
          price: firstLow.price,
          isProtected: true,
        },
        {
          id: `sw-${firstHigh.index}-H`,
          index: firstHigh.index,
          timeLabel: rawBars[firstHigh.index].timeLabel,
          timestampIso: rawBars[firstHigh.index].timestampIso,
          type: 'HIGH',
          label: 'H',
          price: firstHigh.price,
          isProtected: false,
        }
      );
      startEvalBar = firstHigh.index + 1;
    } else {
      bias = 'BEARISH';
      protectedHigh = { price: firstHigh.price, index: firstHigh.index };
      activeLow = { price: firstLow.price, index: firstLow.index };
      latestLH = { ...protectedHigh };
      latestLL = { ...activeLow };
      swings.push(
        {
          id: `sw-${firstHigh.index}-H`,
          index: firstHigh.index,
          timeLabel: rawBars[firstHigh.index].timeLabel,
          timestampIso: rawBars[firstHigh.index].timestampIso,
          type: 'HIGH',
          label: 'H',
          price: firstHigh.price,
          isProtected: true,
        },
        {
          id: `sw-${firstLow.index}-L`,
          index: firstLow.index,
          timeLabel: rawBars[firstLow.index].timeLabel,
          timestampIso: rawBars[firstLow.index].timestampIso,
          type: 'LOW',
          label: 'L',
          price: firstLow.price,
          isProtected: false,
        }
      );
      startEvalBar = firstLow.index + 1;
    }
  }

  let runningImpulseHigh: { price: number; index: number } | null = activeHigh ? { ...activeHigh } : null;
  let runningImpulseLow: { price: number; index: number } | null = activeLow ? { ...activeLow } : null;

  // Map confirmed pivot confirmation bar index (i = pivot.index + pivotRight) for updating active targets without lookahead
  const pivotsConfirmedAt = new Map<number, RawPivot[]>();
  for (const piv of pivots) {
    if (piv.index < startEvalBar) continue;
    const confirmAt = piv.index + pivotRight;
    const list = pivotsConfirmedAt.get(confirmAt) ?? [];
    list.push(piv);
    pivotsConfirmedAt.set(confirmAt, list);
  }

  const pushOrUpdateSwing = (
    index: number,
    type: 'HIGH' | 'LOW',
    label: SwingLabelKind,
    price: number,
    isProtected: boolean
  ) => {
    if (isProtected) {
      for (const s of swings) {
        if (s.type === type) s.isProtected = false;
      }
    }
    const existing = swings.find((s) => s.index === index && s.type === type);
    if (existing) {
      existing.label = label;
      existing.isProtected = isProtected;
      existing.price = price;
      return existing;
    }
    const created: StructureSwingPoint = {
      id: `sw-${index}-${label}`,
      index,
      timeLabel: rawBars[index].timeLabel,
      timestampIso: rawBars[index].timestampIso,
      type,
      label,
      price,
      isProtected,
    };
    swings.push(created);
    return created;
  };

  for (let i = startEvalBar; i <= maxClosedIdx; i++) {
    const bar = rawBars[i];

    // Update running extreme along the active leg
    if (!runningImpulseHigh || bar.high >= runningImpulseHigh.price) {
      runningImpulseHigh = { price: bar.high, index: i };
    }
    if (!runningImpulseLow || bar.low <= runningImpulseLow.price) {
      runningImpulseLow = { price: bar.low, index: i };
    }

    // Check newly confirmed swing pivots at bar i (non-repainting, only known after pivotRight bars close)
    const newlyConfirmed = pivotsConfirmedAt.get(i);
    if (newlyConfirmed) {
      for (const piv of newlyConfirmed) {
        if (bias === 'BULLISH') {
          if (piv.type === 'HIGH') {
            if (!activeHigh || piv.price > activeHigh.price) {
              activeHigh = { price: piv.price, index: piv.index };
              latestHH = { price: piv.price, index: piv.index };
              pushOrUpdateSwing(piv.index, 'HIGH', 'HH', piv.price, false);
            }
          } else if (piv.type === 'LOW') {
            if (!protectedLow || piv.price > protectedLow.price) {
              // Higher Low candidate held above Protected Low (valid HL, wait for BOS close > activeHigh to promote Protected Low)
              latestHL = { price: piv.price, index: piv.index };
              pushOrUpdateSwing(piv.index, 'LOW', 'HL', piv.price, false);
            }
          }
        } else if (bias === 'BEARISH') {
          if (piv.type === 'LOW') {
            if (!activeLow || piv.price < activeLow.price) {
              activeLow = { price: piv.price, index: piv.index };
              latestLL = { price: piv.price, index: piv.index };
              pushOrUpdateSwing(piv.index, 'LOW', 'LL', piv.price, false);
            }
          } else if (piv.type === 'HIGH') {
            if (!protectedHigh || piv.price < protectedHigh.price) {
              // Lower High candidate held below Protected High (valid LH, wait for BOS close < activeLow to promote Protected High)
              latestLH = { price: piv.price, index: piv.index };
              pushOrUpdateSwing(piv.index, 'HIGH', 'LH', piv.price, false);
            }
          }
        }
      }
    }

    let breakEvent: StructureBreakSegment | null = null;

    if (bias === 'BULLISH') {
      // 1) Check CHoCH first: closed below Protected Low -> Bullish structure broken!
      if (protectedLow && bar.close < protectedLow.price) {
        const originHigh = findExtremeBetween(
          rawBars,
          protectedLow.index,
          i - 1,
          'HIGH'
        );
        const seg: StructureBreakSegment = {
          id: `ms-choch-bear-${protectedLow.index}-${i}`,
          kind: 'CHoCH',
          direction: 'BEARISH',
          eventCode: 'BULLISH_CHOCH_BROKEN',
          level: protectedLow.price,
          originIndex: protectedLow.index,
          breakIndex: i,
          breakTimeLabel: bar.timeLabel,
          breakTimestampIso: bar.timestampIso,
          breakClose: bar.close,
          confirmedFollowingLeg: false,
        };
        breaks.push(seg);
        breakEvent = seg;

        // Transition to BEARISH CHoCH: origin swing high becomes Protected High; wait for LH + LL to confirm bearish structure
        bias = 'BEARISH';
        pendingPostChochConfirmation = true;
        protectedHigh = { price: originHigh.price, index: originHigh.index };
        latestLH = { ...protectedHigh };
        pushOrUpdateSwing(
          originHigh.index,
          'HIGH',
          latestHH && originHigh.index === latestHH.index ? 'HH' : 'H',
          originHigh.price,
          true
        );

        activeLow = { price: bar.low, index: i };
        latestLL = { price: bar.low, index: i };
        pushOrUpdateSwing(i, 'LOW', 'LL', bar.low, false);
        protectedLow = null;
        activeHigh = null;
        runningImpulseLow = { price: bar.low, index: i };
        runningImpulseHigh = { price: bar.high, index: i };
      } else if (activeHigh && bar.close > activeHigh.price) {
        // 2) Valid BULLISH BOS check:
        //    Pullback low between activeHigh.index and i MUST NOT have broken Protected Low (no Failed HL),
        //    must form a genuine pullback (confirmed Swing Low in leg OR >= 2-bar dip below activeHigh bar low),
        //    and candle MUST CLOSE above activeHigh (no Failed HH).
        const pullback = findExtremeBetween(
          rawBars,
          activeHigh.index + 1,
          i - 1,
          'LOW'
        );
        const hasConfirmedPullbackPivot = pivots.some(
          (p) => p.type === 'LOW' && p.index > activeHigh!.index && p.index < i
        );
        const hasValidHigherLow =
          pullback.index > activeHigh.index &&
          pullback.index < i &&
          (!protectedLow || pullback.price > protectedLow.price) &&
          (hasConfirmedPullbackPivot ||
            (i - activeHigh.index >= 3 && pullback.price < rawBars[activeHigh.index].close));

        if (hasValidHigherLow) {
          const isPostChochConfirm = pendingPostChochConfirmation;
          pendingPostChochConfirmation = false;
          const seg: StructureBreakSegment = {
            id: `ms-bos-bull-${activeHigh.index}-${i}`,
            kind: 'BOS',
            direction: 'BULLISH',
            eventCode: 'BULLISH_BOS_CONFIRMED',
            level: activeHigh.price,
            originIndex: activeHigh.index,
            breakIndex: i,
            breakTimeLabel: bar.timeLabel,
            breakTimestampIso: bar.timestampIso,
            breakClose: bar.close,
            confirmedFollowingLeg: isPostChochConfirm,
          };
          breaks.push(seg);
          breakEvent = seg;

          // Promote pullback HL -> new Protected Low!
          protectedLow = { price: pullback.price, index: pullback.index };
          latestHL = { ...protectedLow };
          pushOrUpdateSwing(pullback.index, 'LOW', 'HL', pullback.price, true);

          // Update activeHigh to the new breakout impulse high -> HH
          activeHigh = { price: bar.high, index: i };
          latestHH = { price: bar.high, index: i };
          const hhSwing = pushOrUpdateSwing(i, 'HIGH', 'HH', bar.high, false);
          lastBullBosHighId = hhSwing.id;
          runningImpulseHigh = { price: bar.high, index: i };
        } else if (bar.high > activeHigh.price) {
          // Extended impulse high along the same leg -> slide HH marker to the true leg peak
          activeHigh = { price: bar.high, index: i };
          latestHH = { price: bar.high, index: i };
          if (lastBullBosHighId) {
            const idxExisting = swings.findIndex((s) => s.id === lastBullBosHighId);
            if (idxExisting >= 0) {
              swings[idxExisting] = {
                ...swings[idxExisting],
                index: i,
                timeLabel: bar.timeLabel,
                timestampIso: bar.timestampIso,
                price: bar.high,
              };
            }
          }
        }
      } else if (activeHigh && bar.high > activeHigh.price) {
        if (lastBullBosHighId && bar.close > activeHigh.price * 0.9999 && protectedLow && i - activeHigh.index <= 2) {
          // Within immediate impulse continuation before pullback
          activeHigh = { price: bar.high, index: i };
          latestHH = { price: bar.high, index: i };
          const idxExisting = swings.findIndex((s) => s.id === lastBullBosHighId);
          if (idxExisting >= 0) {
            swings[idxExisting] = {
              ...swings[idxExisting],
              index: i,
              timeLabel: bar.timeLabel,
              timestampIso: bar.timestampIso,
              price: bar.high,
            };
          }
        }
        // Wick above H after a pullback without candle close above H -> Failed Higher High, keep activeHigh intact
      }
    } else if (bias === 'BEARISH') {
      // 1) Check CHoCH first: closed above Protected High -> Bearish structure broken!
      if (protectedHigh && bar.close > protectedHigh.price) {
        const originLow = findExtremeBetween(
          rawBars,
          protectedHigh.index,
          i - 1,
          'LOW'
        );
        const seg: StructureBreakSegment = {
          id: `ms-choch-bull-${protectedHigh.index}-${i}`,
          kind: 'CHoCH',
          direction: 'BULLISH',
          eventCode: 'BEARISH_CHOCH_BROKEN',
          level: protectedHigh.price,
          originIndex: protectedHigh.index,
          breakIndex: i,
          breakTimeLabel: bar.timeLabel,
          breakTimestampIso: bar.timestampIso,
          breakClose: bar.close,
          confirmedFollowingLeg: false,
        };
        breaks.push(seg);
        breakEvent = seg;

        // Transition to BULLISH CHoCH: origin swing low becomes Protected Low; wait for HL + HH to confirm bullish structure
        bias = 'BULLISH';
        pendingPostChochConfirmation = true;
        protectedLow = { price: originLow.price, index: originLow.index };
        latestHL = { ...protectedLow };
        pushOrUpdateSwing(
          originLow.index,
          'LOW',
          latestLL && originLow.index === latestLL.index ? 'LL' : 'L',
          originLow.price,
          true
        );

        activeHigh = { price: bar.high, index: i };
        latestHH = { price: bar.high, index: i };
        const hhSwing = pushOrUpdateSwing(i, 'HIGH', 'HH', bar.high, false);
        lastBullBosHighId = hhSwing.id;
        lastBearBosLowId = null;
        protectedHigh = null;
        activeLow = null;
        runningImpulseHigh = { price: bar.high, index: i };
        runningImpulseLow = { price: bar.low, index: i };
      } else if (activeLow && bar.close < activeLow.price) {
        // 2) Valid BEARISH BOS check:
        //    Pullback high between activeLow.index and i MUST NOT have broken Protected High (no Failed LH),
        //    must form a genuine pullback (confirmed Swing High in leg OR >= 2-bar bounce above activeLow bar high),
        //    and candle MUST CLOSE below activeLow (no Failed LL).
        const pullback = findExtremeBetween(
          rawBars,
          activeLow.index + 1,
          i - 1,
          'HIGH'
        );
        const hasConfirmedPullbackPivot = pivots.some(
          (p) => p.type === 'HIGH' && p.index > activeLow!.index && p.index < i
        );
        const hasValidLowerHigh =
          pullback.index > activeLow.index &&
          pullback.index < i &&
          (!protectedHigh || pullback.price < protectedHigh.price) &&
          (hasConfirmedPullbackPivot ||
            (i - activeLow.index >= 3 && pullback.price > rawBars[activeLow.index].close));

        if (hasValidLowerHigh) {
          const isPostChochConfirm = pendingPostChochConfirmation;
          pendingPostChochConfirmation = false;
          const seg: StructureBreakSegment = {
            id: `ms-bos-bear-${activeLow.index}-${i}`,
            kind: 'BOS',
            direction: 'BEARISH',
            eventCode: 'BEARISH_BOS_CONFIRMED',
            level: activeLow.price,
            originIndex: activeLow.index,
            breakIndex: i,
            breakTimeLabel: bar.timeLabel,
            breakTimestampIso: bar.timestampIso,
            breakClose: bar.close,
            confirmedFollowingLeg: isPostChochConfirm,
          };
          breaks.push(seg);
          breakEvent = seg;

          // Promote pullback LH -> new Protected High!
          protectedHigh = { price: pullback.price, index: pullback.index };
          latestLH = { ...protectedHigh };
          pushOrUpdateSwing(pullback.index, 'HIGH', 'LH', pullback.price, true);

          // Update activeLow to the new breakdown low -> LL
          activeLow = { price: bar.low, index: i };
          latestLL = { price: bar.low, index: i };
          const llSwing = pushOrUpdateSwing(i, 'LOW', 'LL', bar.low, false);
          lastBearBosLowId = llSwing.id;
          runningImpulseLow = { price: bar.low, index: i };
        } else if (bar.low < activeLow.price) {
          activeLow = { price: bar.low, index: i };
          latestLL = { price: bar.low, index: i };
          if (lastBearBosLowId) {
            const idxExisting = swings.findIndex((s) => s.id === lastBearBosLowId);
            if (idxExisting >= 0) {
              swings[idxExisting] = {
                ...swings[idxExisting],
                index: i,
                timeLabel: bar.timeLabel,
                timestampIso: bar.timestampIso,
                price: bar.low,
              };
            }
          }
        }
      }
    }

    barStates.push({
      index: i,
      timestampIso: bar.timestampIso,
      timeLabel: bar.timeLabel,
      bias,
      protectedLow: protectedLow?.price ?? null,
      protectedHigh: protectedHigh?.price ?? null,
      activeSwingHigh: activeHigh?.price ?? null,
      activeSwingLow: activeLow?.price ?? null,
      breakEvent,
    });
  }

  // Sort swings chronologically and ensure only the current Protected Low / Protected High has isProtected = true
  swings.sort((a, b) => a.index - b.index);
  for (const s of swings) {
    s.isProtected =
      (bias === 'BULLISH' && protectedLow !== null && s.type === 'LOW' && s.index === protectedLow.index) ||
      (bias === 'BEARISH' && protectedHigh !== null && s.type === 'HIGH' && s.index === protectedHigh.index);
  }

  const latestBreakEvent = breaks.length > 0 ? breaks[breaks.length - 1] : null;
  const lastClosed = rawBars[maxClosedIdx];

  let ruleStatus: StructureRuleStatus = 'WAIT_STRUCTURE';
  let statusHeadline = 'กำลังรอโครงสร้าง Swing ชัดเจน';
  let statusDetail = 'รอเกิด HH / HL หรือ LH / LL เพื่อกำหนด Protected Low / Protected High';

  if (bias === 'BULLISH') {
    if (latestBreakEvent?.eventCode === 'BULLISH_BOS_CONFIRMED' && latestBreakEvent.confirmedFollowingLeg) {
      ruleStatus = 'UPTREND_CONFIRMED_HL_HH';
      statusHeadline = 'เกิด HL และ HH · ยืนยันโครงสร้างขาขึ้นมากขึ้น';
      statusDetail = 'ราคายก Higher Low แล้วปิดทะลุสร้าง HH สำเร็จ รักษา Protected Low ต่อ';
    } else if (latestBreakEvent?.eventCode === 'BEARISH_CHOCH_BROKEN' && pendingPostChochConfirmation) {
      ruleStatus = 'DOWNTREND_BROKEN_CHOCH';
      statusHeadline = 'ปิดสูงกว่า Protected High · โครงสร้างขาลงเสีย (CHoCH)';
      statusDetail = 'รอดูการยก HL และปิดทำ HH เพื่อยืนยันโครงสร้างขาขึ้นมากขึ้น';
    } else {
      ruleStatus = 'UPTREND_PROTECTED_INTACT';
      statusHeadline = 'รักษา Protected Low ได้ · โครงสร้างขาขึ้นยังไม่เสีย';
      statusDetail = 'ตราบใดที่ราคาปิดไม่ต่ำกว่า Protected Low แนวโน้มหลักยังคงเป็นขาขึ้น';
    }
  } else if (bias === 'BEARISH') {
    if (latestBreakEvent?.eventCode === 'BEARISH_BOS_CONFIRMED' && latestBreakEvent.confirmedFollowingLeg) {
      ruleStatus = 'DOWNTREND_CONFIRMED_LH_LL';
      statusHeadline = 'เกิด LH และ LL · ยืนยันโครงสร้างขาลงมากขึ้น';
      statusDetail = 'ราคากด Lower High แล้วปิดหลุดทำ LL สำเร็จ รักษา Protected High ต่อ';
    } else if (latestBreakEvent?.eventCode === 'BULLISH_CHOCH_BROKEN' && pendingPostChochConfirmation) {
      ruleStatus = 'UPTREND_BROKEN_CHOCH';
      statusHeadline = 'ปิดต่ำกว่า Protected Low · โครงสร้างขาขึ้นเสีย (CHoCH)';
      statusDetail = 'รอดูการเกิด LH และปิดหลุดทำ LL เพื่อยืนยันโครงสร้างขาลงมากขึ้น';
    } else {
      ruleStatus = 'DOWNTREND_PROTECTED_INTACT';
      statusHeadline = 'รักษา Protected High ได้ · โครงสร้างขาลงยังไม่เสีย';
      statusDetail = 'ตราบใดที่ราคาปิดไม่สูงกว่า Protected High แนวโน้มหลักยังคงเป็นขาลง';
    }
  }

  return {
    swings,
    breaks,
    barStates,
    summary: {
      bias,
      ruleStatus,
      statusHeadline,
      statusDetail,
      hhPrice: latestHH?.price ?? null,
      hhIndex: latestHH?.index ?? null,
      hlPrice: latestHL?.price ?? null,
      hlIndex: latestHL?.index ?? null,
      llPrice: latestLL?.price ?? null,
      llIndex: latestLL?.index ?? null,
      lhPrice: latestLH?.price ?? null,
      lhIndex: latestLH?.index ?? null,
      protectedLow: protectedLow?.price ?? null,
      protectedLowIndex: protectedLow?.index ?? null,
      protectedHigh: protectedHigh?.price ?? null,
      protectedHighIndex: protectedHigh?.index ?? null,
      nextBullBosLevel: bias === 'BULLISH' ? activeHigh?.price ?? null : null,
      nextBearBosLevel: bias === 'BEARISH' ? activeLow?.price ?? null : null,
      latestBreakEvent,
      lastClosedPrice: lastClosed.close,
      lastClosedTimeLabel: lastClosed.timeLabel,
      lastClosedTimestampIso: lastClosed.timestampIso,
    },
  };
}
