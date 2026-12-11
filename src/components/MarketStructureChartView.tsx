import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowDownRight,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  Bell,
  CheckCircle2,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  SkipForward,
  Smartphone,
  Square,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { SYMBOL_SPECS, type TradingSymbol } from '../lib/aoSimulator';
import {
  type MarketStructureResult,
  type StructureBreakSegment,
  type StructureEventCode,
  type StructureRawOhlcBar,
} from '../lib/marketStructureDetector';
import {
  STRUCTURE_TIMEFRAME_MAP,
  STRUCTURE_TIMEFRAMES,
  type StructureSimForceAction,
  type StructureTimeframe,
  appendNextStructureBar,
  finalizeStructureBarAndOpenNext,
  generateInitialStructureSeries,
  planNextStructureCloseDelta,
  tickFormingStructureBar,
} from '../lib/marketStructureSimulator';
import type { SignalLogRecord } from '../lib/sheetsApi';
import {
  play10SecondSound,
  stop10SecondSound,
  unlockAudioAlert,
} from '../lib/audioAlert';
import {
  dispatchMobileSignalNotification,
  getExistingPushSubscription,
  subscribeDeviceToWebPush,
} from '../lib/webPushClient';

interface MarketStructureChartViewProps {
  symbol: TradingSymbol;
  customPrefix: string;
  isWebMode?: boolean;
  telegramSyncedReady?: boolean | null;
  onGoToTelegram: () => void;
  onSignalDetected: (record: SignalLogRecord) => void;
  initialTimeframe?: StructureTimeframe;
}

interface LiveStructureResponse {
  symbol: TradingSymbol;
  timeframe: StructureTimeframe;
  feedProvider?: 'xm_bridge' | 'cfd_ws' | 'yahoo_fallback';
  brokerSymbol?: string;
  marketState?: string;
  fetchedAt?: string;
  bars: StructureRawOhlcBar[];
  detection: MarketStructureResult;
}

interface StructureAlertToast {
  id: string;
  mode: 'live' | 'sim';
  timeframe: StructureTimeframe;
  eventCode: StructureEventCode;
  direction: 'BUY' | 'SELL';
  headline: string;
  detail: string;
  price: number;
  level: number;
  telegramDelivered: boolean;
  telegramMissingToken: boolean;
  telegramError?: string;
  mobileDelivered: boolean;
}

const mt5DateFormatter = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'Asia/Bangkok',
});

function formatMt5AxisDate(timestampIso: string): string {
  const dt = new Date(timestampIso);
  if (Number.isNaN(dt.getTime())) return '';
  const parts = mt5DateFormatter.formatToParts(dt);
  const day = parts.find((p) => p.type === 'day')?.value || '';
  const month = parts.find((p) => p.type === 'month')?.value || '';
  const hour = parts.find((p) => p.type === 'hour')?.value || '';
  const minute = parts.find((p) => p.type === 'minute')?.value || '';
  return `${day} ${month} ${hour}:${minute}`;
}

const nyOffsetFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  timeZoneName: 'shortOffset',
});

function getXmServerOffsetSec(): number {
  const parts = nyOffsetFormatter.formatToParts(new Date());
  const tzStr = parts.find((p) => p.type === 'timeZoneName')?.value || 'GMT-5';
  const match = tzStr.match(/GMT([+-]\d+)/);
  const nyOffsetHrs = match ? parseInt(match[1], 10) : -5;
  return (nyOffsetHrs + 7) * 3600;
}

function formatTimeframeCountdown(timeframe: StructureTimeframe): string {
  const tfMeta = STRUCTURE_TIMEFRAME_MAP[timeframe] || STRUCTURE_TIMEFRAME_MAP.M15;
  const intervalSec = tfMeta.minutes * 60;
  const nowSec = Math.floor(Date.now() / 1000);
  const xmSec = nowSec + getXmServerOffsetSec();
  const remaining = intervalSec - (xmSec % intervalSec);
  const hh = Math.floor(remaining / 3600);
  const mm = String(Math.floor((remaining % 3600) / 60)).padStart(2, '0');
  const ss = String(remaining % 60).padStart(2, '0');
  if (hh > 0) return `${String(hh).padStart(2, '0')}:${mm}:${ss}`;
  return `${mm}:${ss}`;
}

const LiveStructureCountdownText: React.FC<{ timeframe: StructureTimeframe }> = React.memo(
  ({ timeframe }) => {
    const [text, setText] = useState<string>(() => formatTimeframeCountdown(timeframe));
    useEffect(() => {
      setText(formatTimeframeCountdown(timeframe));
      const id = window.setInterval(() => {
        const next = formatTimeframeCountdown(timeframe);
        setText((prev) => (prev === next ? prev : next));
      }, 1000);
      return () => window.clearInterval(id);
    }, [timeframe]);
    return (
      <text
        x={5}
        y={28}
        fontSize="11.5"
        fill="#e5e7eb"
        className="font-mono tabular-nums"
      >
        {text}
      </text>
    );
  }
);

function getEventHeadlineTh(ev: StructureEventCode): {
  headline: string;
  detail: string;
  direction: 'BUY' | 'SELL';
} {
  switch (ev) {
    case 'BULLISH_CHOCH_BROKEN':
      return {
        headline: 'ราคาปิดต่ำกว่า Protected Low · โครงสร้างขาขึ้นเสีย (CHoCH)',
        detail: 'เตือนโครงสร้างขาขึ้นเสียแล้ว เฝ้ารอการเกิด LH และ LL เพื่อยืนยันขาลง',
        direction: 'SELL',
      };
    case 'BEARISH_BOS_CONFIRMED':
      return {
        headline: 'เกิด LH และ LL · ยืนยันโครงสร้างขาลงมากขึ้น (Bearish BOS)',
        detail: 'ราคากด Lower High แล้วปิดหลุดทำ Lower Low สำเร็จ',
        direction: 'SELL',
      };
    case 'BEARISH_CHOCH_BROKEN':
      return {
        headline: 'ราคาปิดสูงกว่า Protected High · โครงสร้างขาลงเสีย (CHoCH)',
        detail: 'เตือนโครงสร้างขาลงเสียแล้ว เฝ้ารอการเกิด HL และ HH เพื่อยืนยันขาขึ้น',
        direction: 'BUY',
      };
    case 'BULLISH_BOS_CONFIRMED':
    default:
      return {
        headline: 'เกิด HL และ HH · ยืนยันโครงสร้างขาขึ้นมากขึ้น (Bullish BOS)',
        detail: 'ราคายก Higher Low แล้วปิดทะลุทำ Higher High สำเร็จ',
        direction: 'BUY',
      };
  }
}

export const MarketStructureChartView: React.FC<MarketStructureChartViewProps> = ({
  symbol,
  customPrefix,
  isWebMode = false,
  telegramSyncedReady,
  onGoToTelegram,
  onSignalDetected,
  initialTimeframe = 'M15',
}) => {
  const [activeTimeframe, setActiveTimeframe] = useState<StructureTimeframe>(initialTimeframe);
  const [feedMode, setFeedMode] = useState<'live' | 'sim'>('live');
  const [seriesState, setSeriesState] = useState(() =>
    generateInitialStructureSeries(symbol, initialTimeframe, 180)
  );
  const [isLoadingLive, setIsLoadingLive] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [feedProvider, setFeedProvider] = useState<string | null>(null);
  const [brokerSymbolLabel, setBrokerSymbolLabel] = useState('');
  const [marketState, setMarketState] = useState('');
  const [lastTickTime, setLastTickTime] = useState('');
  const [tickFlash, setTickFlash] = useState<'up' | 'down' | null>(null);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  // Server monitor configuration for Market Structure alerts
  const [msAlertEnabled, setMsAlertEnabled] = useState(true);
  const [msAlertTimeframes, setMsAlertTimeframes] = useState<StructureTimeframe[]>(['M15']);

  // Sound & Alert UX
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [soundSecondsLeft, setSoundSecondsLeft] = useState(0);
  const [mobileNotifyReady, setMobileNotifyReady] = useState(false);
  const [alertToast, setAlertToast] = useState<StructureAlertToast | null>(null);

  // Simulation playback state
  const [isPlaying, setIsPlaying] = useState(false);
  const [simTickStep, setSimTickStep] = useState(0);

  // Interactive chart zoom & pan state
  const DEFAULT_X_ZOOM = 1.0;
  const [xZoom, setXZoom] = useState(DEFAULT_X_ZOOM);
  const [yZoom, setYZoom] = useState(1);
  const [yShift, setYShift] = useState(0);
  const [freePanMode, setFreePanMode] = useState(false);
  const [viewportW, setViewportW] = useState(360);
  const [viewBarRange, setViewBarRange] = useState<{ start: number; end: number } | null>(null);

  const spec = SYMBOL_SPECS[symbol];
  const barsRef = useRef(seriesState.bars);
  barsRef.current = seriesState.bars;

  const lastNotifiedEventKeyRef = useRef<string>('');
  const seededLiveRef = useRef<boolean>(false);
  const soundIntervalRef = useRef<number | null>(null);
  const tickFlashTimerRef = useRef<number | null>(null);
  const simPlanRef = useRef<{ open: number; targetClose: number; step: number } | null>(null);
  const simStepFnRef = useRef<() => void>(() => {});

  const chartScrollRef = useRef<HTMLDivElement | null>(null);
  const userPannedChartRef = useRef(false);
  const expectedAutoScrollRef = useRef<number | null>(null);
  const xZoomRef = useRef(xZoom);
  xZoomRef.current = xZoom;
  const yZoomRef = useRef(yZoom);
  yZoomRef.current = yZoom;
  const freePanRef = useRef(freePanMode);
  freePanRef.current = freePanMode;
  const pendingZoomAnchorRef = useRef<{ barFloat: number; anchorOffsetPx: number } | null>(null);
  const viewRangeSettleTimerRef = useRef<number | null>(null);
  const visibleBarsLenRef = useRef(0);
  const pinchStateRef = useRef<{
    startDist: number;
    startZoom: number;
    anchorBarFloat: number;
    anchorOffsetPx: number;
  } | null>(null);
  const pendingPinchStateRef = useRef<{
    nextZoom: number;
    barFloat: number;
    anchorOffsetPx: number;
  } | null>(null);
  const pinchRafRef = useRef<number | null>(null);
  const freePanRafRef = useRef<number | null>(null);
  const pendingYShiftDeltaRef = useRef(0);
  const touchPanRef = useRef<{ lastX: number; lastY: number } | null>(null);
  const yZoomRafRef = useRef<number | null>(null);
  const pendingYZoomRef = useRef<number | null>(null);
  const lastPriceTapMsRef = useRef(0);

  useEffect(() => {
    void getExistingPushSubscription().then((sub) => {
      if (sub) setMobileNotifyReady(true);
    });
    return () => {
      stop10SecondSound();
      if (soundIntervalRef.current !== null) window.clearInterval(soundIntervalRef.current);
      if (tickFlashTimerRef.current !== null) window.clearTimeout(tickFlashTimerRef.current);
    };
  }, []);

  // Load server MS alert configuration
  useEffect(() => {
    let cancelled = false;
    fetch('/api/monitor/status')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || cancelled) return;
        if (typeof data.msAlertEnabled === 'boolean') {
          setMsAlertEnabled(data.msAlertEnabled);
        }
        if (Array.isArray(data.msAlertTimeframes) && data.msAlertTimeframes.length > 0) {
          setMsAlertTimeframes(data.msAlertTimeframes as StructureTimeframe[]);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const stopAudioAndTimer = useCallback(() => {
    stop10SecondSound();
    if (soundIntervalRef.current !== null) {
      window.clearInterval(soundIntervalRef.current);
      soundIntervalRef.current = null;
    }
    setSoundSecondsLeft(0);
  }, []);

  const start10sAlert = useCallback(
    (direction: 'BUY' | 'SELL') => {
      if (!soundEnabled) return;
      stopAudioAndTimer();
      play10SecondSound(direction === 'BUY' ? 'buy' : 'sell', () => {
        stopAudioAndTimer();
      });
      setSoundSecondsLeft(10);
      const endAt = Date.now() + 10000;
      soundIntervalRef.current = window.setInterval(() => {
        const rem = Math.max(0, Math.ceil((endAt - Date.now()) / 1000));
        setSoundSecondsLeft(rem);
        if (rem <= 0 && soundIntervalRef.current !== null) {
          window.clearInterval(soundIntervalRef.current);
          soundIntervalRef.current = null;
        }
      }, 250);
    },
    [soundEnabled, stopAudioAndTimer]
  );

  const emitStructureAlert = useCallback(
    (brk: StructureBreakSegment, mode: 'live' | 'sim') => {
      // Only notify for CHoCH breaks (Protected Low/High broken) OR post-CHoCH BOS confirmation (LH+LL / HL+HH)
      const isAlertable =
        brk.kind === 'CHoCH' || (brk.kind === 'BOS' && brk.confirmedFollowingLeg);
      if (!isAlertable) return;

      const key = `${mode}-${symbol}-${activeTimeframe}-${brk.breakTimestampIso}-${brk.eventCode}`;
      if (lastNotifiedEventKeyRef.current === key) return;
      lastNotifiedEventKeyRef.current = key;

      const copy = getEventHeadlineTh(brk.eventCode);
      if (mode === 'sim' || msAlertTimeframes.includes(activeTimeframe)) {
        start10sAlert(copy.direction);
      }

      const toastId = `ms-toast-${Date.now()}`;
      setAlertToast({
        id: toastId,
        mode,
        timeframe: activeTimeframe,
        eventCode: brk.eventCode,
        direction: copy.direction,
        headline: copy.headline,
        detail: copy.detail,
        price: brk.breakClose,
        level: brk.level,
        telegramDelivered: false,
        telegramMissingToken: false,
        mobileDelivered: false,
      });

      onSignalDetected({
        id: `ms-${symbol}-${activeTimeframe}-${brk.breakTimestampIso}-${brk.eventCode}`,
        timestamp: brk.breakTimeLabel,
        symbol,
        timeframe: activeTimeframe,
        signal: copy.direction,
        aoPrev: brk.level,
        aoCurr: brk.breakClose,
        price: brk.breakClose,
        pushStatus: mode === 'live' ? 'Server Monitor' : 'Sim Structure Alert',
        note: copy.headline,
        syncedToSheet: false,
      });

      void dispatchMobileSignalNotification({
        symbol,
        timeframe: activeTimeframe,
        strategy: 'MS',
        signal: copy.direction,
        aoPrev: brk.level,
        aoCurr: brk.breakClose,
        price: brk.breakClose,
        cisdLevel: brk.level,
        msEventCode: brk.eventCode,
        msRuleText: copy.headline,
        mode,
        timestampIso: brk.breakTimestampIso,
        prefix: customPrefix,
        // Live server background monitor handles live Telegram/Push dispatch on monitored timeframes
        skipServerNotify: mode === 'live',
      }).then((res) => {
        setAlertToast((curr) =>
          curr && curr.id === toastId
            ? {
                ...curr,
                telegramDelivered: res.deliveredToTelegram,
                telegramMissingToken: Boolean(res.telegramMissingToken),
                telegramError: res.telegramError,
                mobileDelivered: res.deliveredWebPushCount > 0 || res.localNotificationShown,
              }
            : curr
        );
      });
    },
    [activeTimeframe, customPrefix, msAlertTimeframes, onSignalDetected, start10sAlert, symbol]
  );

  const fetchLiveStructure = useCallback(
    async (targetSym: TradingSymbol, tf: StructureTimeframe, showSpinner = false) => {
      if (showSpinner) setIsLoadingLive(true);
      try {
        const res = await fetch(
          `/api/market/structure?symbol=${encodeURIComponent(targetSym)}&tf=${encodeURIComponent(tf)}`
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as LiveStructureResponse;
        if (!Array.isArray(data.bars) || data.bars.length === 0 || !data.detection) {
          throw new Error('ไม่พบข้อมูลโครงสร้างราคาจากเซิร์ฟเวอร์');
        }
        setSeriesState({ bars: data.bars, detection: data.detection });
        setFeedProvider(data.feedProvider ?? null);
        setBrokerSymbolLabel(data.brokerSymbol ?? '');
        setMarketState(data.marketState ?? '');
        setLiveError(null);
        setLastTickTime(
          new Date().toLocaleTimeString('th-TH', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          })
        );

        const latestClosedState =
          data.detection.barStates[data.detection.barStates.length - 1];
        const latestBrk = latestClosedState?.breakEvent ?? null;
        if (!seededLiveRef.current) {
          seededLiveRef.current = true;
          if (latestBrk) {
            lastNotifiedEventKeyRef.current = `live-${targetSym}-${tf}-${latestBrk.breakTimestampIso}-${latestBrk.eventCode}`;
          }
        } else if (latestBrk) {
          emitStructureAlert(latestBrk, 'live');
        }
      } catch (err) {
        setLiveError(err instanceof Error ? err.message : 'ดึงข้อมูลโครงสร้างตลาดไม่สำเร็จ');
      } finally {
        if (showSpinner) setIsLoadingLive(false);
      }
    },
    [emitStructureAlert]
  );

  const fetchLiveTick = useCallback(
    async (targetSym: TradingSymbol) => {
      try {
        const res = await fetch(`/api/mt5/tick?symbol=${encodeURIComponent(targetSym)}`);
        if (!res.ok) return;
        const tick = (await res.json()) as { price?: number };
        if (typeof tick.price !== 'number' || !Number.isFinite(tick.price)) return;
        const currBars = barsRef.current;
        if (currBars.length === 0) return;
        const prevClose = currBars[currBars.length - 1].close;
        if (tick.price !== prevClose) {
          setTickFlash(tick.price > prevClose ? 'up' : 'down');
          if (tickFlashTimerRef.current !== null) window.clearTimeout(tickFlashTimerRef.current);
          tickFlashTimerRef.current = window.setTimeout(() => setTickFlash(null), 500);
          setSeriesState((prev) => tickFormingStructureBar(prev.bars, tick.price!, targetSym, activeTimeframe));
        }
      } catch {
        // Ignore transient tick errors
      }
    },
    [activeTimeframe]
  );

  useEffect(() => {
    seededLiveRef.current = false;
    lastNotifiedEventKeyRef.current = '';
    setHoveredIdx(null);
    setLiveError(null);
    simPlanRef.current = null;
    setSimTickStep(0);
    userPannedChartRef.current = false;
    setYZoom(1);
    setYShift(0);
    setViewBarRange(null);

    if (feedMode === 'sim') {
      setSeriesState(generateInitialStructureSeries(symbol, activeTimeframe, 180));
      return;
    }

    void fetchLiveStructure(symbol, activeTimeframe, true);
    const barPoll = window.setInterval(() => {
      void fetchLiveStructure(symbol, activeTimeframe, false);
    }, 2500);
    const tickPoll = window.setInterval(() => {
      void fetchLiveTick(symbol);
    }, 2000);
    return () => {
      window.clearInterval(barPoll);
      window.clearInterval(tickPoll);
    };
  }, [symbol, activeTimeframe, feedMode, fetchLiveStructure, fetchLiveTick]);

  const checkNewBreaksFromStep = useCallback(
    (prevLen: number, nextResult: ReturnType<typeof generateInitialStructureSeries>) => {
      const closedStates = nextResult.detection.barStates;
      // Check newly closed bars from prevLen - 1 onward
      const startCheck = Math.max(0, prevLen - 2);
      for (let idx = startCheck; idx < closedStates.length; idx++) {
        const brk = closedStates[idx]?.breakEvent;
        if (brk) {
          emitStructureAlert(brk, 'sim');
        }
      }
    },
    [emitStructureAlert]
  );

  const handleSimAction = (forceAction?: StructureSimForceAction) => {
    unlockAudioAlert();
    simPlanRef.current = null;
    setSimTickStep(0);
    const prevBars = barsRef.current;
    const prevBreakId =
      seriesState.detection.breaks[seriesState.detection.breaks.length - 1]?.id ?? null;
    const next = appendNextStructureBar(prevBars, symbol, activeTimeframe, forceAction);
    barsRef.current = next.bars;
    setSeriesState(next);

    const nextBreak =
      next.detection.breaks[next.detection.breaks.length - 1] ?? null;
    if (nextBreak && nextBreak.id !== prevBreakId) {
      emitStructureAlert(nextBreak, 'sim');
    } else {
      checkNewBreaksFromStep(prevBars.length, next);
    }
  };

  const stepSimTick = () => {
    const currentBars = barsRef.current;
    if (currentBars.length === 0) return;
    const openBar = currentBars[currentBars.length - 1];
    if (!simPlanRef.current) {
      const delta = planNextStructureCloseDelta(openBar.timestampIso, symbol, activeTimeframe);
      simPlanRef.current = {
        open: openBar.open,
        targetClose: openBar.open + delta,
        step: 1,
      };
    }
    const plan = simPlanRef.current;
    if (plan.step < 4) {
      const fraction = plan.step === 1 ? 0.35 : plan.step === 2 ? 1.1 : 0.86;
      const intrabar = plan.open + (plan.targetClose - plan.open) * fraction;
      const ticked = tickFormingStructureBar(currentBars, intrabar, symbol, activeTimeframe);
      barsRef.current = ticked.bars;
      setSeriesState(ticked);
      setSimTickStep(plan.step);
      plan.step += 1;
      return;
    }
    const closed = finalizeStructureBarAndOpenNext(
      currentBars,
      plan.targetClose,
      symbol,
      activeTimeframe
    );
    barsRef.current = closed.bars;
    setSeriesState(closed);
    simPlanRef.current = null;
    setSimTickStep(0);
    checkNewBreaksFromStep(currentBars.length, closed);
  };

  simStepFnRef.current = stepSimTick;

  useEffect(() => {
    if (feedMode !== 'sim' || !isPlaying) return;
    const timer = window.setInterval(() => simStepFnRef.current(), 280);
    return () => window.clearInterval(timer);
  }, [feedMode, isPlaying]);

  const handleToggleMsServerEnabled = async () => {
    const next = !msAlertEnabled;
    setMsAlertEnabled(next);
    try {
      await fetch('/api/monitor/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msAlertEnabled: next }),
      });
    } catch {
      // Non-blocking sync
    }
  };

  const handleToggleMsServerTimeframe = async (tf: StructureTimeframe) => {
    const exists = msAlertTimeframes.includes(tf);
    const next = exists
      ? msAlertTimeframes.length > 1
        ? msAlertTimeframes.filter((item) => item !== tf)
        : msAlertTimeframes
      : [...msAlertTimeframes, tf];
    setMsAlertTimeframes(next);
    try {
      await fetch('/api/monitor/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msAlertTimeframes: next }),
      });
    } catch {
      // Non-blocking sync
    }
  };

  const handleEnableMobileNotify = async () => {
    try {
      await subscribeDeviceToWebPush();
      setMobileNotifyReady(true);
    } catch {
      // Handled gracefully
    }
  };

  // Slice visible bars for fast responsive SVG
  const visibleSliceCount = 480;
  const visibleStartIdx = Math.max(0, seriesState.bars.length - visibleSliceCount);
  const visibleBars = useMemo(
    () => seriesState.bars.slice(visibleStartIdx),
    [seriesState.bars, visibleStartIdx]
  );

  const visibleStructure = useMemo(() => {
    const swings = seriesState.detection.swings
      .filter((s) => s.index >= visibleStartIdx && s.index < visibleStartIdx + visibleBars.length)
      .slice(-48)
      .map((s) => ({
        ...s,
        visIdx: s.index - visibleStartIdx,
      }));
    const breaks = seriesState.detection.breaks
      .filter(
        (b) =>
          b.breakIndex >= visibleStartIdx && b.breakIndex < visibleStartIdx + visibleBars.length
      )
      .slice(-30)
      .map((b) => ({
        ...b,
        visStart: Math.max(0, b.originIndex - visibleStartIdx),
        visBreak: Math.min(visibleBars.length - 1, b.breakIndex - visibleStartIdx),
      }));
    const protLowVisIdx =
      seriesState.detection.summary.protectedLowIndex !== null
        ? Math.max(0, seriesState.detection.summary.protectedLowIndex - visibleStartIdx)
        : null;
    const protHighVisIdx =
      seriesState.detection.summary.protectedHighIndex !== null
        ? Math.max(0, seriesState.detection.summary.protectedHighIndex - visibleStartIdx)
        : null;
    return { swings, breaks, protLowVisIdx, protHighVisIdx };
  }, [seriesState.detection, visibleStartIdx, visibleBars.length]);

  const chartMetrics = useMemo(() => {
    const fallbackStart = Math.max(0, visibleBars.length - 85);
    const fallbackEnd = Math.max(0, visibleBars.length - 1);
    const winStart = viewBarRange
      ? Math.max(0, Math.min(fallbackEnd, viewBarRange.start))
      : fallbackStart;
    const winEnd = viewBarRange
      ? Math.max(winStart, Math.min(fallbackEnd, viewBarRange.end))
      : fallbackEnd;
    const windowBars = visibleBars.slice(winStart, winEnd + 1);
    const sampleBars = windowBars.length >= 4 ? windowBars : visibleBars;
    const highs = sampleBars.map((b) => b.high);
    const lows = sampleBars.map((b) => b.low);
    if (winEnd >= Math.max(0, visibleBars.length - 12)) {
      const s = seriesState.detection.summary;
      if (s.protectedLow !== null) lows.push(s.protectedLow);
      if (s.protectedHigh !== null) highs.push(s.protectedHigh);
      if (s.nextBullBosLevel !== null) highs.push(s.nextBullBosLevel);
      if (s.nextBearBosLevel !== null) lows.push(s.nextBearBosLevel);
    }
    const maxPrice = highs.length ? Math.max(...highs) : spec.basePrice + 10;
    const minPrice = lows.length ? Math.min(...lows) : spec.basePrice - 10;
    const span = maxPrice - minPrice || spec.stepSize;
    const baseTop = maxPrice + span * 0.24;
    const baseBottom = minPrice - span * 0.24;
    const mid = (baseTop + baseBottom) / 2;
    const halfSpan = Math.max(spec.stepSize, (baseTop - baseBottom) / 2);
    const effectiveHalfSpan = halfSpan / yZoom;
    const center = mid + yShift * (halfSpan * 2);
    return {
      priceTop: center + effectiveHalfSpan,
      priceBottom: center - effectiveHalfSpan,
    };
  }, [
    visibleBars,
    viewBarRange,
    seriesState.detection.summary,
    spec.basePrice,
    spec.stepSize,
    yZoom,
    yShift,
  ]);

  const SVG_SCALE = 0.78;
  const cssPriceAxisW = 68;
  const priceAxisSvgW = Math.round(cssPriceAxisW / SVG_SCALE);
  const priceH = 420;
  const plotInnerH = priceH - 34;
  const xAxisY = priceH;
  const totalH = xAxisY + 26;
  const cssTotalH = Math.round(totalH * SVG_SCALE);

  const padL = 8;
  const padR = 4;
  const slotW = 7.6 * xZoom;
  const candleW = Math.max(2, Math.min(18, 4.6 * xZoom));
  const activeCandlesW = Math.max(1, visibleBars.length) * slotW;
  const rightWhitespaceW = 145;
  const minSvgW = Math.ceil(Math.max(280, viewportW) / SVG_SCALE);
  const plotLeft = padL;
  const plotRight = Math.max(minSvgW - padR, Math.round(padL + activeCandlesW + rightWhitespaceW));
  const svgW = plotRight + padR;
  const renderedSvgW = Math.round(svgW * SVG_SCALE);

  visibleBarsLenRef.current = visibleBars.length;
  const svgGeomRef = useRef({ plotLeft, slotW, svgW, plotInnerH });
  svgGeomRef.current = { plotLeft, slotW, svgW, plotInnerH };

  const syncViewBarRangeFromEl = useCallback((el: HTMLDivElement, forceImmediate = false) => {
    const totalBars = visibleBarsLenRef.current;
    if (totalBars === 0 || el.scrollWidth <= 0) return;

    if (!forceImmediate) {
      if (viewRangeSettleTimerRef.current !== null) window.clearTimeout(viewRangeSettleTimerRef.current);
      viewRangeSettleTimerRef.current = window.setTimeout(() => {
        viewRangeSettleTimerRef.current = null;
        const currEl = chartScrollRef.current;
        if (currEl) syncViewBarRangeFromEl(currEl, true);
      }, 120);
      return;
    }

    const { plotLeft: pL, slotW: sW, svgW: sWTotal } = svgGeomRef.current;
    const cssRatio = el.scrollWidth / sWTotal || SVG_SCALE;
    const svgLeft = el.scrollLeft / cssRatio;
    const svgRight = (el.scrollLeft + el.clientWidth) / cssRatio;
    let start = Math.max(0, Math.floor((svgLeft - (pL + 6)) / sW) - 2);
    let end = Math.min(totalBars - 1, Math.ceil((svgRight - (pL + 6)) / sW) + 2);
    if (end - start < 14) {
      start = Math.max(0, totalBars - 85);
      end = Math.max(0, totalBars - 1);
    }
    setViewBarRange((prev) =>
      prev && prev.start === start && prev.end === end ? prev : { start, end }
    );
  }, []);

  useEffect(() => {
    const el = chartScrollRef.current;
    if (!el) return;
    const updateW = () => {
      const w = el.clientWidth;
      if (w > 0) setViewportW(w);
    };
    updateW();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateW);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateW);
    return () => window.removeEventListener('resize', updateW);
  }, []);

  const applyHorizontalZoom = useCallback((nextZoomRaw: number, anchorOffsetPx?: number) => {
    const el = chartScrollRef.current;
    const nextZoom = Math.max(0.25, Math.min(3.5, Number(nextZoomRaw.toFixed(4))));
    if (Math.abs(nextZoom - xZoomRef.current) < 0.0005) return;
    if (el && el.scrollWidth > 0) {
      const offsetPx = anchorOffsetPx ?? el.clientWidth * 0.5;
      const { plotLeft: pL, slotW: sW, svgW: sWTotal } = svgGeomRef.current;
      const cssRatio = el.scrollWidth / sWTotal;
      const svgXAtAnchor = (el.scrollLeft + offsetPx) / cssRatio;
      const barFloat = (svgXAtAnchor - (pL + 6)) / sW - 0.5;
      pendingZoomAnchorRef.current = { barFloat, anchorOffsetPx: offsetPx };
    }
    userPannedChartRef.current = true;
    setXZoom(nextZoom);
  }, []);

  useLayoutEffect(() => {
    const anchor = pendingZoomAnchorRef.current;
    if (!anchor) return;
    pendingZoomAnchorRef.current = null;
    const el = chartScrollRef.current;
    if (!el || el.scrollWidth <= 0) return;
    const newSvgX = plotLeft + 6 + (anchor.barFloat + 0.5) * slotW;
    const newCssX = (newSvgX / svgW) * el.scrollWidth;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const targetScroll = Math.max(0, Math.min(maxScroll, Math.round(newCssX - anchor.anchorOffsetPx)));
    expectedAutoScrollRef.current = targetScroll;
    el.scrollLeft = targetScroll;
    syncViewBarRangeFromEl(el, true);
  }, [xZoom, renderedSvgW, svgW, slotW, plotLeft, syncViewBarRangeFromEl]);

  useEffect(() => {
    const el = chartScrollRef.current;
    if (!el) return;
    let activeTouchMoveAttached = false;

    const handleTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && pinchStateRef.current) {
        if (e.cancelable) e.preventDefault();
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
        const rect = el.getBoundingClientRect();
        const midOffsetPx = (t0.clientX + t1.clientX) / 2 - rect.left;
        const nextZoom = Math.max(
          0.25,
          Math.min(
            3.5,
            Number((pinchStateRef.current.startZoom * (dist / pinchStateRef.current.startDist)).toFixed(4))
          )
        );
        pendingPinchStateRef.current = {
          nextZoom,
          barFloat: pinchStateRef.current.anchorBarFloat,
          anchorOffsetPx: midOffsetPx,
        };
        if (pinchRafRef.current === null) {
          pinchRafRef.current = window.requestAnimationFrame(() => {
            pinchRafRef.current = null;
            const p = pendingPinchStateRef.current;
            if (!p) return;
            pendingZoomAnchorRef.current = {
              barFloat: p.barFloat,
              anchorOffsetPx: p.anchorOffsetPx,
            };
            setXZoom(p.nextZoom);
          });
        }
      } else if (e.touches.length === 1 && freePanRef.current && touchPanRef.current) {
        if (e.cancelable) e.preventDefault();
        const tx = e.touches[0].clientX;
        const ty = e.touches[0].clientY;
        const dx = tx - touchPanRef.current.lastX;
        const dy = ty - touchPanRef.current.lastY;
        touchPanRef.current = { lastX: tx, lastY: ty };
        userPannedChartRef.current = true;
        el.scrollLeft -= dx;
        syncViewBarRangeFromEl(el, false);
        if (dy !== 0) {
          const deltaShift = dy / (svgGeomRef.current.plotInnerH * SVG_SCALE) / yZoomRef.current;
          pendingYShiftDeltaRef.current += deltaShift;
          if (freePanRafRef.current === null) {
            freePanRafRef.current = window.requestAnimationFrame(() => {
              freePanRafRef.current = null;
              const acc = pendingYShiftDeltaRef.current;
              pendingYShiftDeltaRef.current = 0;
              if (acc !== 0) setYShift((s) => Math.max(-2.5, Math.min(2.5, s + acc)));
            });
          }
        }
      }
    };

    const ensureTouchMove = () => {
      if (!activeTouchMoveAttached) {
        el.addEventListener('touchmove', handleTouchMove, { passive: false });
        activeTouchMoveAttached = true;
      }
    };

    const detachTouchMove = () => {
      if (activeTouchMoveAttached && !freePanRef.current) {
        el.removeEventListener('touchmove', handleTouchMove);
        activeTouchMoveAttached = false;
      }
    };

    if (freePanMode) ensureTouchMove();

    const handleTouchStart = (e: TouchEvent) => {
      expectedAutoScrollRef.current = null;
      if (e.touches.length === 2) {
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
        const rect = el.getBoundingClientRect();
        const midOffsetPx = (t0.clientX + t1.clientX) / 2 - rect.left;
        const { plotLeft: pL, slotW: sW, svgW: sWTotal } = svgGeomRef.current;
        const cssRatio = el.scrollWidth / sWTotal || SVG_SCALE;
        const svgX = (el.scrollLeft + midOffsetPx) / cssRatio;
        const barFloat = (svgX - (pL + 6)) / sW - 0.5;
        pinchStateRef.current = {
          startDist: Math.max(10, dist),
          startZoom: xZoomRef.current,
          anchorBarFloat: barFloat,
          anchorOffsetPx: midOffsetPx,
        };
        touchPanRef.current = null;
        userPannedChartRef.current = true;
        ensureTouchMove();
      } else if (e.touches.length === 1 && freePanRef.current) {
        touchPanRef.current = { lastX: e.touches[0].clientX, lastY: e.touches[0].clientY };
        ensureTouchMove();
      }
    };

    const handleTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) {
        pinchStateRef.current = null;
        detachTouchMove();
      }
      if (e.touches.length === 0) {
        touchPanRef.current = null;
      } else if (e.touches.length === 1 && freePanRef.current) {
        touchPanRef.current = { lastX: e.touches[0].clientX, lastY: e.touches[0].clientY };
      }
    };

    const handleWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.cancelable) e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cursorOffsetPx = e.clientX - rect.left;
      const factor = Math.exp(-e.deltaY * 0.008);
      applyHorizontalZoom(xZoomRef.current * factor, cursorOffsetPx);
    };

    el.addEventListener('touchstart', handleTouchStart, { passive: true });
    el.addEventListener('touchend', handleTouchEnd, { passive: true });
    el.addEventListener('touchcancel', handleTouchEnd, { passive: true });
    el.addEventListener('wheel', handleWheel, { passive: false });

    return () => {
      el.removeEventListener('touchstart', handleTouchStart);
      if (activeTouchMoveAttached) el.removeEventListener('touchmove', handleTouchMove);
      el.removeEventListener('touchend', handleTouchEnd);
      el.removeEventListener('touchcancel', handleTouchEnd);
      el.removeEventListener('wheel', handleWheel);
    };
  }, [applyHorizontalZoom, freePanMode, syncViewBarRangeFromEl]);

  useEffect(() => {
    const container = chartScrollRef.current;
    if (!container || userPannedChartRef.current || visibleBars.length === 0) return;

    const rafId = window.requestAnimationFrame(() => {
      const el = chartScrollRef.current;
      if (!el || userPannedChartRef.current) return;
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
      if (maxScroll <= 0) {
        expectedAutoScrollRef.current = null;
        syncViewBarRangeFromEl(el, true);
        return;
      }
      const { plotLeft: pL, slotW: sW, svgW: sWTotal } = svgGeomRef.current;
      const latestCandleSvgX = pL + 6 + Math.max(0, visibleBars.length - 1) * sW + sW / 2;
      const latestCandlePx = (latestCandleSvgX / sWTotal) * el.scrollWidth;
      const targetScroll = Math.max(
        0,
        Math.min(maxScroll, Math.round(latestCandlePx - el.clientWidth * 0.62))
      );
      expectedAutoScrollRef.current = targetScroll;
      el.scrollLeft = targetScroll;
      syncViewBarRangeFromEl(el, true);
    });

    return () => window.cancelAnimationFrame(rafId);
  }, [activeTimeframe, feedMode, visibleBars.length, viewportW, syncViewBarRangeFromEl]);

  const candlePaths = useMemo(() => {
    const bullWicks: string[] = [];
    const bearWicks: string[] = [];
    const bullBodies: string[] = [];
    const bearBodies: string[] = [];
    const span = chartMetrics.priceTop - chartMetrics.priceBottom || 1;
    const scaleY = (priceH - 34) / span;
    const cwStr = candleW.toFixed(1);
    const halfCw = candleW / 2;

    for (let idx = 0; idx < visibleBars.length; idx++) {
      const bar = visibleBars[idx];
      const xCenter = plotLeft + 6 + idx * slotW + slotW / 2;
      const xStr = xCenter.toFixed(1);
      const bxStr = (xCenter - halfCw).toFixed(1);
      const yHigh = 18 + (chartMetrics.priceTop - bar.high) * scaleY;
      const yLow = 18 + (chartMetrics.priceTop - bar.low) * scaleY;
      const yOpen = 18 + (chartMetrics.priceTop - bar.open) * scaleY;
      const yClose = 18 + (chartMetrics.priceTop - bar.close) * scaleY;
      const bodyTop = Math.min(yOpen, yClose);
      const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));
      const wickCmd = `M${xStr},${yHigh.toFixed(1)}V${yLow.toFixed(1)}`;
      const bodyCmd = `M${bxStr},${bodyTop.toFixed(1)}h${cwStr}v${bodyH.toFixed(1)}h-${cwStr}Z`;
      if (bar.close >= bar.open) {
        bullWicks.push(wickCmd);
        bullBodies.push(bodyCmd);
      } else {
        bearWicks.push(wickCmd);
        bearBodies.push(bodyCmd);
      }
    }
    return {
      bullWicksD: bullWicks.join(''),
      bearWicksD: bearWicks.join(''),
      bullBodiesD: bullBodies.join(''),
      bearBodiesD: bearBodies.join(''),
    };
  }, [visibleBars, plotLeft, slotW, candleW, priceH, chartMetrics]);

  const xTicks = useMemo(() => {
    const tickStep = xZoom < 0.65 ? 32 : xZoom > 1.5 ? 12 : 20;
    const ticks: Array<{ key: string; xCenter: number; label: string }> = [];
    for (let idx = 4; idx < visibleBars.length; idx += tickStep) {
      const bar = visibleBars[idx];
      ticks.push({
        key: `ms-xtick-${bar.timestampIso}-${idx}`,
        xCenter: plotLeft + 6 + idx * slotW + slotW / 2,
        label: formatMt5AxisDate(bar.timestampIso),
      });
    }
    return ticks;
  }, [visibleBars, xZoom, plotLeft, slotW]);

  const priceToY = (p: number) => {
    const ratio = (chartMetrics.priceTop - p) / (chartMetrics.priceTop - chartMetrics.priceBottom);
    return 18 + ratio * (priceH - 34);
  };

  const activeBarIdx =
    hoveredIdx !== null && visibleBars[hoveredIdx]
      ? hoveredIdx
      : Math.max(0, visibleBars.length - 1);
  const activeBar = visibleBars[activeBarIdx];
  const latestFormingBar = visibleBars[visibleBars.length - 1];
  const latestCloseY = latestFormingBar ? priceToY(latestFormingBar.close) : priceH / 2;
  const summary = seriesState.detection.summary;
  const priceTickRatios = [0.06, 0.21, 0.36, 0.51, 0.66, 0.81, 0.94];
  const priceClipId = `ms-price-clip-${symbol}-${activeTimeframe}`;

  const isStructureBroken =
    summary.ruleStatus === 'UPTREND_BROKEN_CHOCH' ||
    summary.ruleStatus === 'DOWNTREND_BROKEN_CHOCH';

  return (
    <section className="space-y-4">
      {/* Control Toolbar (Timeframe + Live/Sim + Server Auto-Monitor Status) */}
      <div className="flex flex-col gap-3 rounded-xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] p-3.5 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* Timeframe Switcher: H4 / M15 / M5 */}
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="tablist"
              aria-label="เลือก Timeframe โครงสร้างตลาด"
              className="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-900 p-1"
            >
              {STRUCTURE_TIMEFRAMES.map((tf) => {
                const isSelected = activeTimeframe === tf.id;
                return (
                  <button
                    key={tf.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    onClick={() => setActiveTimeframe(tf.id)}
                    className={`h-9 rounded-md px-3.5 font-mono text-[13px] font-semibold whitespace-nowrap shrink-0 transition-colors ${
                      isSelected
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-sky-200 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    {tf.label}
                  </button>
                );
              })}
            </div>

            {!isWebMode && (
              <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-900 p-1">
                <button
                  type="button"
                  onClick={() => {
                    setIsPlaying(false);
                    setFeedMode('live');
                  }}
                  className={`inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                    feedMode === 'live'
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  <Radio className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  กราฟจริง
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsPlaying(false);
                    setFeedMode('sim');
                  }}
                  className={`h-9 rounded-md px-3 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                    feedMode === 'sim'
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  จำลองกฎ
                </button>
              </div>
            )}
          </div>

          {/* Right controls: Server alert timeframe monitor + Sound/Push/Telegram */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleToggleMsServerEnabled()}
              aria-pressed={msAlertEnabled}
              className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors ${
                msAlertEnabled
                  ? 'border-teal-200 dark:border-teal-500/35 bg-teal-50 dark:bg-teal-950/50 text-teal-800 dark:text-teal-300'
                  : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-500 dark:text-slate-400'
              }`}
            >
              {msAlertEnabled ? (
                <ShieldCheck className="h-3.5 w-3.5" />
              ) : (
                <ShieldAlert className="h-3.5 w-3.5" />
              )}
              <span>{msAlertEnabled ? 'เตือนโครงสร้างเสีย (เปิด)' : 'เตือนโครงสร้างเสีย (ปิด)'}</span>
            </button>

            <div className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/70 p-0.5">
              {STRUCTURE_TIMEFRAMES.map((tf) => {
                const active = msAlertTimeframes.includes(tf.id);
                return (
                  <button
                    key={`ms-mon-${tf.id}`}
                    type="button"
                    onClick={() => void handleToggleMsServerTimeframe(tf.id)}
                    title={`เปิด/ปิดการแจ้งเตือน CHoCH/BOS บน ${tf.id}`}
                    className={`h-8 rounded-md px-2.5 font-mono text-[11px] font-semibold transition-colors ${
                      active
                        ? 'bg-slate-900 dark:bg-sky-600 text-white'
                        : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
                    }`}
                  >
                    {tf.label}
                  </button>
                );
              })}
            </div>

            {!isWebMode && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    unlockAudioAlert();
                    if (soundEnabled) stopAudioAndTimer();
                    setSoundEnabled((s) => !s);
                  }}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  {soundEnabled ? (
                    <Volume2 className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                  ) : (
                    <VolumeX className="h-3.5 w-3.5" />
                  )}
                  เสียง
                </button>

                <button
                  type="button"
                  onClick={() => void handleEnableMobileNotify()}
                  className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium whitespace-nowrap shrink-0 ${
                    mobileNotifyReady
                      ? 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                      : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200'
                  }`}
                >
                  <Smartphone className="h-3.5 w-3.5" />
                  {mobileNotifyReady ? 'Push เปิดแล้ว' : 'แจ้งเตือนมือถือ'}
                </button>

                <button
                  type="button"
                  onClick={onGoToTelegram}
                  className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium whitespace-nowrap shrink-0 ${
                    telegramSyncedReady
                      ? 'border-sky-200 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-950/50 text-sky-800 dark:text-sky-300'
                      : 'border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300'
                  }`}
                >
                  <Send className="h-3.5 w-3.5" />
                  {telegramSyncedReady ? 'Telegram พร้อม' : 'ตั้งค่า Telegram'}
                </button>
              </>
            )}

            {soundSecondsLeft > 0 && (
              <button
                type="button"
                onClick={stopAudioAndTimer}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-amber-600 px-3 text-xs font-medium text-white whitespace-nowrap shrink-0 hover:bg-amber-700"
              >
                <Square className="h-3.5 w-3.5" />
                หยุด ({soundSecondsLeft}s)
              </button>
            )}
          </div>
        </div>

        {/* Simulation Scenario Test Controls (shown in Sim mode, or always accessible in Studio mode) */}
        {feedMode === 'sim' ? (
          <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 dark:border-slate-800/80 pt-3">
            <button
              type="button"
              onClick={() => handleSimAction('BREAK_PROTECTED_LOW')}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-rose-600 px-3 text-xs font-semibold text-white whitespace-nowrap shrink-0 hover:bg-rose-700"
            >
              <ArrowDownRight className="h-3.5 w-3.5" />
              จำลองเสีย Protected Low (CHoCH)
            </button>
            <button
              type="button"
              onClick={() => handleSimAction('CONFIRM_LH_LL')}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-amber-500 px-3 text-xs font-semibold text-slate-950 whitespace-nowrap shrink-0 hover:bg-amber-400"
            >
              <ArrowDown className="h-3.5 w-3.5" />
              จำลอง LH + LL (ยืนยันขาลง)
            </button>
            <button
              type="button"
              onClick={() => handleSimAction('BREAK_PROTECTED_HIGH')}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-xs font-semibold text-white whitespace-nowrap shrink-0 hover:bg-emerald-700"
            >
              <ArrowUpRight className="h-3.5 w-3.5" />
              จำลองเสีย Protected High (CHoCH)
            </button>
            <button
              type="button"
              onClick={() => handleSimAction('CONFIRM_HL_HH')}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-teal-500 px-3 text-xs font-semibold text-slate-950 whitespace-nowrap shrink-0 hover:bg-teal-400"
            >
              <ArrowUp className="h-3.5 w-3.5" />
              จำลอง HL + HH (ยืนยันขาขึ้น)
            </button>
            <button
              type="button"
              onClick={() => {
                unlockAudioAlert();
                setIsPlaying((p) => !p);
              }}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0"
            >
              {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              {isPlaying ? 'หยุด' : 'เล่น'}
            </button>
            <button
              type="button"
              onClick={() => handleSimAction()}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0"
            >
              <SkipForward className="h-3.5 w-3.5" />
              ถัดไป
            </button>
            <button
              type="button"
              onClick={() => {
                setIsPlaying(false);
                stopAudioAndTimer();
                setSeriesState(generateInitialStructureSeries(symbol, activeTimeframe, 180));
              }}
              aria-label="รีเซ็ตกราฟจำลอง"
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : (
          !isWebMode && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 dark:border-slate-800/80 pt-2.5 text-xs text-slate-500 dark:text-slate-400">
              <span>
                กติกาโครงสร้าง: ขาขึ้นรักษา <strong className="text-teal-700 dark:text-teal-300">Protected Low (HL ล่าสุด)</strong> · ปิดต่ำกว่า = CHoCH โครงสร้างขาขึ้นเสีย · เกิด LH + LL = ยืนยันขาลง
              </span>
              <button
                type="button"
                onClick={() => void fetchLiveStructure(symbol, activeTimeframe, true)}
                disabled={isLoadingLive}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${isLoadingLive ? 'animate-spin' : ''}`} />
                รีเฟรช
              </button>
            </div>
          )
        )}
      </div>

      {/* 3-Key-Points Unboxed Structural Status Strip */}
      <div className="rounded-xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] px-4 py-3.5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            {summary.bias === 'BEARISH' ? (
              <>
                <div>
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    LL (จุดต่ำใหม่)
                  </div>
                  <div className="font-mono text-base font-bold tabular-nums text-rose-600 dark:text-rose-400">
                    {summary.llPrice !== null ? summary.llPrice.toFixed(spec.digits) : '-'}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    LH (จุดสูงใหม่ที่ต่ำกว่าเดิม)
                  </div>
                  <div className="font-mono text-base font-bold tabular-nums text-orange-600 dark:text-orange-300">
                    {summary.lhPrice !== null ? summary.lhPrice.toFixed(spec.digits) : '-'}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Protected High (LH ล่าสุดต้องไม่ถูกทำลาย)
                  </div>
                  <div className="font-mono text-base font-bold tabular-nums text-amber-600 dark:text-amber-300">
                    {summary.protectedHigh !== null ? summary.protectedHigh.toFixed(spec.digits) : '-'}
                  </div>
                </div>
              </>
            ) : (
              <>
                <div>
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    HH (จุดสูงใหม่)
                  </div>
                  <div className="font-mono text-base font-bold tabular-nums text-emerald-600 dark:text-emerald-400">
                    {summary.hhPrice !== null ? summary.hhPrice.toFixed(spec.digits) : '-'}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    HL (จุดต่ำใหม่ที่สูงกว่าเดิม)
                  </div>
                  <div className="font-mono text-base font-bold tabular-nums text-sky-600 dark:text-sky-300">
                    {summary.hlPrice !== null ? summary.hlPrice.toFixed(spec.digits) : '-'}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Protected Low (HL ล่าสุดต้องไม่ถูกทำลาย)
                  </div>
                  <div className="font-mono text-base font-bold tabular-nums text-teal-600 dark:text-teal-300">
                    {summary.protectedLow !== null ? summary.protectedLow.toFixed(spec.digits) : '-'}
                  </div>
                </div>
              </>
            )}
          </div>

          <div className="flex flex-col sm:items-end gap-0.5">
            <div
              className={`text-sm font-bold ${
                summary.ruleStatus === 'UPTREND_BROKEN_CHOCH'
                  ? 'text-rose-600 dark:text-rose-400'
                  : summary.ruleStatus === 'DOWNTREND_BROKEN_CHOCH'
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : summary.bias === 'BULLISH'
                  ? 'text-teal-700 dark:text-teal-300'
                  : summary.bias === 'BEARISH'
                  ? 'text-amber-700 dark:text-amber-300'
                  : 'text-slate-600 dark:text-slate-300'
              }`}
            >
              {summary.statusHeadline}
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              {summary.statusDetail}
            </div>
          </div>
        </div>
      </div>

      {/* Alert Toast Banner */}
      {alertToast && (
        <div
          className={`flex flex-wrap items-start justify-between gap-3 rounded-xl border px-4 py-3 text-xs shadow-xs ${
            alertToast.direction === 'BUY'
              ? 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/45 text-emerald-950 dark:text-emerald-100'
              : 'border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-950/45 text-rose-950 dark:text-rose-100'
          }`}
        >
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2 font-semibold text-[13px]">
              {alertToast.direction === 'BUY' ? (
                <ArrowUpRight className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <ArrowDownRight className="h-4 w-4 text-rose-600 dark:text-rose-400" />
              )}
              <span>
                {alertToast.mode === 'sim' ? '[จำลอง] ' : '[กราฟจริง] '}
                {symbol} · {alertToast.timeframe} · {alertToast.headline}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums">
              <span>
                ปิด {alertToast.price.toFixed(spec.digits)} · ระดับอ้างอิง {alertToast.level.toFixed(spec.digits)}
              </span>
              <span className="text-slate-400">·</span>
              <span className="font-sans">
                {alertToast.telegramDelivered ? (
                  <span className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-300 font-medium">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    ส่งเข้า Telegram แล้ว
                  </span>
                ) : alertToast.telegramMissingToken ? (
                  <button
                    type="button"
                    onClick={onGoToTelegram}
                    className="underline font-semibold text-rose-700 dark:text-rose-300"
                  >
                    ยังไม่ได้ตั้งค่า Telegram Bot Token
                  </button>
                ) : (
                  <span>
                    {alertToast.telegramError ||
                      (alertToast.mode === 'live'
                        ? 'เซิร์ฟเวอร์เป็นผู้ส่งแจ้งเตือนอัตโนมัติ'
                        : 'กำลังส่งเข้า Telegram...')}
                  </span>
                )}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setAlertToast(null)}
            aria-label="ปิดแถบแจ้งเตือน"
            className="rounded p-1 text-slate-500 hover:bg-black/5 dark:hover:bg-white/10"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {liveError && feedMode === 'live' && (
        <div className="rounded-lg border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-950/45 px-4 py-2.5 text-xs text-rose-800 dark:text-rose-200">
          {liveError}
        </div>
      )}

      {/* Dark MT5 Structure Chart */}
      <div className="flex flex-col rounded-2xl border border-slate-800/90 bg-[#0a101d] p-3 sm:p-4 text-slate-200 shadow-sm">
        {/* Top Readout Strip */}
        <div className="mb-2.5 flex items-start justify-between gap-2.5 border-b border-slate-800/75 px-1 pb-2.5 text-xs">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-sky-400">
                {spec.brokerLabel} · {activeTimeframe} · โครงสร้างตลาด (Swing / BOS / CHoCH)
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-slate-300">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  feedMode === 'sim'
                    ? isPlaying
                      ? 'bg-amber-400 animate-pulse'
                      : 'bg-slate-500'
                    : marketState === 'MARKET CLOSED'
                    ? 'bg-slate-500'
                    : 'bg-emerald-400 animate-pulse'
                }`}
              />
              <span className="truncate">
                {feedMode === 'sim'
                  ? isPlaying
                    ? `จำลองกำลังวิ่ง (${Math.max(1, simTickStep)}/4)`
                    : 'โหมดจำลองโครงสร้าง (H4 / M15 / M5)'
                  : marketState === 'MARKET CLOSED'
                  ? 'ตลาดปิด (ล่าสุด)'
                  : feedProvider === 'xm_bridge'
                  ? `XM MT5 Live Bridge · สด${lastTickTime ? ` · ${lastTickTime}` : ''}`
                  : feedProvider === 'cfd_ws'
                  ? `MT5 Forex CFD (${brokerSymbolLabel || spec.label}) · สด${lastTickTime ? ` · ${lastTickTime}` : ''}`
                  : `MT5 เรียลไทม์${lastTickTime ? ` · ${lastTickTime}` : ''}`}
              </span>
            </div>
            {activeBar && (
              <div className="flex flex-wrap items-center gap-2.5 font-mono text-[11px] tabular-nums">
                <span className="text-slate-400">{activeBar.timeLabel}</span>
                <span className="hidden sm:inline text-slate-400">
                  O {activeBar.open.toFixed(spec.digits)} · H {activeBar.high.toFixed(spec.digits)} · L {activeBar.low.toFixed(spec.digits)}
                </span>
                <span
                  className={`font-medium transition-colors ${
                    tickFlash === 'up'
                      ? 'text-sky-300'
                      : tickFlash === 'down'
                      ? 'text-rose-400'
                      : 'text-sky-400'
                  }`}
                >
                  C {activeBar.close.toFixed(spec.digits)}
                </span>
              </div>
            )}
          </div>

          {/* Right Bias + CHoCH / Intact Status */}
          <div className="flex shrink-0 flex-col items-end gap-1 pt-0.5">
            <div className="flex items-center gap-2">
              <span className="font-sans text-[20px] sm:text-[22px] font-bold leading-none tracking-tight text-amber-300">
                {activeTimeframe}
              </span>
              {summary.bias === 'BULLISH' ? (
                <span
                  className={`inline-flex items-center gap-1 rounded-xl border px-3 py-1.5 text-[13px] font-bold leading-none ${
                    isStructureBroken
                      ? 'border-emerald-400/50 bg-emerald-500/20 text-emerald-300'
                      : 'border-teal-400/45 bg-teal-500/18 text-teal-300'
                  }`}
                >
                  <ArrowUp className="h-4 w-4 stroke-[2.5]" />
                  <span>{isStructureBroken ? 'CHoCH ขาขึ้น' : 'ขาขึ้น (Intact)'}</span>
                </span>
              ) : summary.bias === 'BEARISH' ? (
                <span
                  className={`inline-flex items-center gap-1 rounded-xl border px-3 py-1.5 text-[13px] font-bold leading-none ${
                    isStructureBroken
                      ? 'border-rose-400/55 bg-rose-500/22 text-rose-300'
                      : 'border-amber-400/45 bg-amber-500/18 text-amber-300'
                  }`}
                >
                  <ArrowDown className="h-4 w-4 stroke-[2.5]" />
                  <span>{isStructureBroken ? 'CHoCH ขาลง' : 'ขาลง (Intact)'}</span>
                </span>
              ) : (
                <span className="inline-flex items-center rounded-xl border border-slate-700/80 bg-slate-800/80 px-3 py-1.5 text-xs font-bold leading-none text-slate-300">
                  รอ Swing
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Zoom / Stretch / Free-Pan Toolbar */}
        <div className="mb-2 flex flex-wrap items-center gap-2 px-1">
          <div className="inline-flex items-center rounded-xl border border-slate-700/70 bg-[#111a2e] p-0.5 text-xs text-slate-200">
            <button
              type="button"
              onClick={() => applyHorizontalZoom(xZoom / 1.22)}
              aria-label="ซูมออกโครงสร้างตลาด"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 hover:bg-slate-800/80 hover:text-white"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => applyHorizontalZoom(DEFAULT_X_ZOOM)}
              className="px-2 text-[11px] font-medium text-slate-300 hover:text-white"
            >
              ซูม
            </button>
            <button
              type="button"
              onClick={() => applyHorizontalZoom(xZoom * 1.22)}
              aria-label="ซูมเข้าโครงสร้างตลาด"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 hover:bg-slate-800/80 hover:text-white"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="inline-flex items-center rounded-xl border border-slate-700/70 bg-[#111a2e] p-0.5 text-xs text-slate-200">
            <button
              type="button"
              onClick={() => setYZoom((z) => Math.max(0.35, Number((z / 1.2).toFixed(3))))}
              aria-label="ลดความสูงแนวตั้ง"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 hover:bg-slate-800/80 hover:text-white"
            >
              <Minimize2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setYZoom(1);
                setYShift(0);
              }}
              className="px-2 text-[11px] font-medium text-slate-300 hover:text-white"
            >
              สูง
            </button>
            <button
              type="button"
              onClick={() => setYZoom((z) => Math.min(4.0, Number((z * 1.2).toFixed(3))))}
              aria-label="ขยายความสูงแนวตั้ง"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 hover:bg-slate-800/80 hover:text-white"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => setFreePanMode((v) => !v)}
            aria-pressed={freePanMode}
            className={`inline-flex h-9 items-center gap-1.5 rounded-xl border px-3 text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors ${
              freePanMode
                ? 'border-sky-400/60 bg-sky-500/20 text-sky-300'
                : 'border-slate-700/70 bg-[#111a2e] text-slate-200 hover:bg-slate-800/80'
            }`}
          >
            <ArrowUpDown className="h-3.5 w-3.5" />
            <span>เลื่อน ↕</span>
          </button>
        </div>

        {/* SVG Chart + Pinned Right Price Axis */}
        <div className="flex w-full items-stretch">
          <div
            ref={chartScrollRef}
            onPointerDown={(e) => {
              expectedAutoScrollRef.current = null;
              if (e.pointerType !== 'mouse' || e.button !== 0) return;
              const el = chartScrollRef.current;
              if (!el) return;
              const startX = e.clientX;
              const startScroll = el.scrollLeft;
              let lastY = e.clientY;
              const handleMove = (mv: PointerEvent) => {
                el.scrollLeft = startScroll - (mv.clientX - startX);
                if (freePanRef.current) {
                  const dy = mv.clientY - lastY;
                  lastY = mv.clientY;
                  if (dy !== 0) {
                    const deltaShift = dy / (svgGeomRef.current.plotInnerH * SVG_SCALE) / yZoomRef.current;
                    setYShift((s) => Math.max(-2.5, Math.min(2.5, s + deltaShift)));
                  }
                }
              };
              const handleUp = () => {
                window.removeEventListener('pointermove', handleMove);
                window.removeEventListener('pointerup', handleUp);
                window.removeEventListener('pointercancel', handleUp);
              };
              window.addEventListener('pointermove', handleMove);
              window.addEventListener('pointerup', handleUp);
              window.addEventListener('pointercancel', handleUp);
            }}
            onScroll={() => {
              const el = chartScrollRef.current;
              if (!el) return;
              syncViewBarRangeFromEl(el, false);
              if (
                expectedAutoScrollRef.current !== null &&
                Math.abs(el.scrollLeft - expectedAutoScrollRef.current) <= 4
              ) {
                expectedAutoScrollRef.current = null;
                return;
              }
              expectedAutoScrollRef.current = null;
              userPannedChartRef.current = true;
            }}
            className={`relative flex-1 min-w-0 overflow-x-auto overscroll-x-contain will-change-scroll cursor-grab active:cursor-grabbing ${
              freePanMode ? 'touch-none' : 'touch-pan-x touch-pan-y'
            }`}
          >
            <svg
              width={renderedSvgW}
              height={cssTotalH}
              viewBox={`0 0 ${svgW} ${totalH}`}
              onMouseMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0) return;
                const svgX = ((e.clientX - rect.left) / rect.width) * svgW;
                const idx = Math.floor((svgX - (plotLeft + 6)) / slotW);
                if (idx >= 0 && idx < visibleBars.length) {
                  setHoveredIdx((prev) => (prev === idx ? prev : idx));
                } else {
                  setHoveredIdx((prev) => (prev === null ? prev : null));
                }
              }}
              onMouseLeave={() => setHoveredIdx(null)}
              className="block max-w-none shrink-0 select-none transform-gpu"
              role="img"
              aria-label={`กราฟโครงสร้างตลาด ${symbol} Timeframe ${activeTimeframe}`}
            >
              <defs>
                <clipPath id={priceClipId}>
                  <rect x={0} y={0} width={plotRight} height={priceH} />
                </clipPath>
              </defs>
              <rect x={0} y={0} width={svgW} height={totalH} fill="#0a101d" />
              <line x1={plotLeft} y1={xAxisY} x2={plotRight} y2={xAxisY} stroke="#1e293b" strokeWidth="1" />

              <g clipPath={`url(#${priceClipId})`}>
                {priceTickRatios.map((ratio, idx) => {
                  const y = 18 + ratio * (priceH - 34);
                  return (
                    <line
                      key={`ms-grid-${idx}`}
                      x1={plotLeft}
                      y1={y}
                      x2={plotRight}
                      y2={y}
                      stroke="#162238"
                      strokeWidth="1"
                      strokeDasharray="2 4"
                      opacity={0.75}
                    />
                  );
                })}

                {/* Candlesticks */}
                {candlePaths.bullWicksD && (
                  <path d={candlePaths.bullWicksD} fill="none" stroke="#60a5fa" strokeWidth="1" />
                )}
                {candlePaths.bearWicksD && (
                  <path d={candlePaths.bearWicksD} fill="none" stroke="#94a3b8" strokeWidth="1" />
                )}
                {candlePaths.bullBodiesD && (
                  <path d={candlePaths.bullBodiesD} fill="#3b82f6" />
                )}
                {candlePaths.bearBodiesD && (
                  <path d={candlePaths.bearBodiesD} fill="#cbd5e1" />
                )}

                {/* Historical BOS / CHoCH horizontal break lines */}
                {visibleStructure.breaks.map((brk) => {
                  const yBrk = priceToY(brk.level);
                  const x1 = plotLeft + 6 + brk.visStart * slotW + slotW / 2;
                  const x2 = plotLeft + 6 + brk.visBreak * slotW + slotW / 2;
                  const isChoch = brk.kind === 'CHoCH';
                  const isBull = brk.direction === 'BULLISH';
                  const color = isChoch
                    ? isBull
                      ? '#34d399'
                      : '#fb7185'
                    : isBull
                    ? '#2dd4bf'
                    : '#f59e0b';
                  return (
                    <g key={`ms-brk-${brk.id}`}>
                      <line
                        x1={x1}
                        y1={yBrk}
                        x2={x2}
                        y2={yBrk}
                        stroke={color}
                        strokeWidth={isChoch ? '2.2' : '1.6'}
                        strokeDasharray={isChoch ? '6 3' : '4 3'}
                        opacity={0.95}
                      />
                      <text
                        x={(x1 + x2) / 2}
                        y={isBull ? yBrk - 4 : yBrk + 12}
                        textAnchor="middle"
                        fontSize="10.5"
                        fontWeight="700"
                        fill={color}
                        className="font-mono"
                      >
                        {brk.kind}
                      </text>
                    </g>
                  );
                })}

                {/* Active Protected Low / Protected High Threshold */}
                {summary.bias === 'BULLISH' && summary.protectedLow !== null && (
                  <g>
                    {(() => {
                      const yProt = priceToY(summary.protectedLow);
                      const x1 =
                        visibleStructure.protLowVisIdx !== null
                          ? plotLeft + 6 + visibleStructure.protLowVisIdx * slotW + slotW / 2
                          : plotLeft + 6;
                      const x2 = Math.min(
                        plotRight - 4,
                        plotLeft + 6 + Math.max(0, visibleBars.length - 1) * slotW + slotW * 5.5
                      );
                      return (
                        <>
                          <line x1={x1} y1={yProt} x2={x2} y2={yProt} stroke="#14b8a6" strokeWidth="2.2" />
                          <text
                            x={x2 - 2}
                            y={yProt + 13}
                            textAnchor="end"
                            fontSize="10.5"
                            fontWeight="700"
                            fill="#2dd4bf"
                            className="font-sans"
                          >
                            Protected Low {summary.protectedLow.toFixed(spec.digits)}
                          </text>
                        </>
                      );
                    })()}
                  </g>
                )}

                {summary.bias === 'BEARISH' && summary.protectedHigh !== null && (
                  <g>
                    {(() => {
                      const yProt = priceToY(summary.protectedHigh);
                      const x1 =
                        visibleStructure.protHighVisIdx !== null
                          ? plotLeft + 6 + visibleStructure.protHighVisIdx * slotW + slotW / 2
                          : plotLeft + 6;
                      const x2 = Math.min(
                        plotRight - 4,
                        plotLeft + 6 + Math.max(0, visibleBars.length - 1) * slotW + slotW * 5.5
                      );
                      return (
                        <>
                          <line x1={x1} y1={yProt} x2={x2} y2={yProt} stroke="#f59e0b" strokeWidth="2.2" />
                          <text
                            x={x2 - 2}
                            y={yProt - 5}
                            textAnchor="end"
                            fontSize="10.5"
                            fontWeight="700"
                            fill="#fbbf24"
                            className="font-sans"
                          >
                            Protected High {summary.protectedHigh.toFixed(spec.digits)}
                          </text>
                        </>
                      );
                    })()}
                  </g>
                )}

                {/* Next BOS Target Level */}
                {summary.bias === 'BULLISH' && summary.nextBullBosLevel !== null && (
                  <g>
                    {(() => {
                      const yBos = priceToY(summary.nextBullBosLevel);
                      const xStart =
                        summary.hhIndex !== null && summary.hhIndex >= visibleStartIdx
                          ? plotLeft + 6 + (summary.hhIndex - visibleStartIdx) * slotW + slotW / 2
                          : plotLeft + 6 + Math.max(0, visibleBars.length - 12) * slotW;
                      const xEnd = Math.min(
                        plotRight - 4,
                        plotLeft + 6 + Math.max(0, visibleBars.length - 1) * slotW + slotW * 4
                      );
                      return (
                        <>
                          <line
                            x1={xStart}
                            y1={yBos}
                            x2={xEnd}
                            y2={yBos}
                            stroke="#34d399"
                            strokeWidth="1.2"
                            strokeDasharray="3 4"
                            opacity={0.75}
                          />
                          <text
                            x={xEnd - 2}
                            y={yBos - 4}
                            textAnchor="end"
                            fontSize="9.5"
                            fontWeight="600"
                            fill="#34d399"
                            className="font-mono"
                          >
                            รอ BOS ขึ้น {summary.nextBullBosLevel.toFixed(spec.digits)}
                          </text>
                        </>
                      );
                    })()}
                  </g>
                )}

                {summary.bias === 'BEARISH' && summary.nextBearBosLevel !== null && (
                  <g>
                    {(() => {
                      const yBos = priceToY(summary.nextBearBosLevel);
                      const xStart =
                        summary.llIndex !== null && summary.llIndex >= visibleStartIdx
                          ? plotLeft + 6 + (summary.llIndex - visibleStartIdx) * slotW + slotW / 2
                          : plotLeft + 6 + Math.max(0, visibleBars.length - 12) * slotW;
                      const xEnd = Math.min(
                        plotRight - 4,
                        plotLeft + 6 + Math.max(0, visibleBars.length - 1) * slotW + slotW * 4
                      );
                      return (
                        <>
                          <line
                            x1={xStart}
                            y1={yBos}
                            x2={xEnd}
                            y2={yBos}
                            stroke="#fb7185"
                            strokeWidth="1.2"
                            strokeDasharray="3 4"
                            opacity={0.75}
                          />
                          <text
                            x={xEnd - 2}
                            y={yBos + 11}
                            textAnchor="end"
                            fontSize="9.5"
                            fontWeight="600"
                            fill="#fb7185"
                            className="font-mono"
                          >
                            รอ BOS ลง {summary.nextBearBosLevel.toFixed(spec.digits)}
                          </text>
                        </>
                      );
                    })()}
                  </g>
                )}

                {/* HH / HL / LH / LL Swing Markers */}
                {visibleStructure.swings.map((sw) => {
                  const xSw = plotLeft + 6 + sw.visIdx * slotW + slotW / 2;
                  const ySw = priceToY(sw.price);
                  const isHigh = sw.type === 'HIGH';
                  const fill = sw.isProtected
                    ? isHigh
                      ? '#fbbf24'
                      : '#2dd4bf'
                    : sw.label === 'HH' || sw.label === 'HL' || sw.label === 'H'
                    ? '#34d399'
                    : '#fb7185';
                  return (
                    <g key={`ms-sw-${sw.id}`}>
                      <circle
                        cx={xSw}
                        cy={ySw}
                        r={sw.isProtected ? 3.5 : 2.3}
                        fill={fill}
                        stroke="#0a101d"
                        strokeWidth="1"
                      />
                      <text
                        x={xSw}
                        y={isHigh ? ySw - 7 : ySw + 13}
                        textAnchor="middle"
                        fontSize={sw.isProtected ? '11' : '10'}
                        fontWeight="700"
                        fill={fill}
                        className="font-mono"
                      >
                        {sw.isProtected ? `${sw.label}*` : sw.label}
                      </text>
                    </g>
                  );
                })}

                {hoveredIdx !== null && visibleBars[hoveredIdx] && (
                  <g>
                    <line
                      x1={plotLeft + 6 + hoveredIdx * slotW + slotW / 2}
                      y1={0}
                      x2={plotLeft + 6 + hoveredIdx * slotW + slotW / 2}
                      y2={xAxisY}
                      stroke="#475569"
                      strokeWidth="1"
                      strokeDasharray="3 3"
                    />
                    <line
                      x1={plotLeft}
                      y1={priceToY(visibleBars[hoveredIdx].close)}
                      x2={plotRight}
                      y2={priceToY(visibleBars[hoveredIdx].close)}
                      stroke="#475569"
                      strokeWidth="1"
                      strokeDasharray="3 3"
                    />
                  </g>
                )}

                {/* Running Price Line */}
                <line
                  x1={plotLeft}
                  y1={latestCloseY}
                  x2={svgW}
                  y2={latestCloseY}
                  stroke="#64748b"
                  strokeWidth="1"
                  opacity={0.8}
                />
              </g>

              {xTicks.map((t) => (
                <g key={t.key}>
                  <line x1={t.xCenter} y1={xAxisY} x2={t.xCenter} y2={xAxisY + 4} stroke="#334155" strokeWidth="1" />
                  <text
                    x={t.xCenter}
                    y={xAxisY + 18}
                    textAnchor="middle"
                    fontSize="11.5"
                    fill="#94a3b8"
                    className="font-sans tabular-nums"
                  >
                    {t.label}
                  </text>
                </g>
              ))}

              <text x={plotLeft + 8} y={22} fontSize="14" fontWeight="700" fill="#38bdf8" className="font-sans">
                {spec.brokerLabel}
                <tspan fill="#94a3b8" fontWeight="400" fontSize="13">
                  {' '}
                  ▾ {activeTimeframe} (Market Structure)
                </tspan>
              </text>
              <text x={plotLeft + 8} y={39} fontSize="12" fill="#64748b" className="font-sans">
                HH · HL · Protected Low/High · BOS · CHoCH
              </text>
            </svg>
          </div>

          {/* Pinned Draggable Right Price Axis */}
          <svg
            width={cssPriceAxisW}
            height={cssTotalH}
            viewBox={`0 0 ${priceAxisSvgW} ${totalH}`}
            onPointerDown={(e) => {
              if (e.button !== 0 && e.pointerType === 'mouse') return;
              e.preventDefault();
              const startY = e.clientY;
              const startZoom = yZoomRef.current;
              let moved = false;
              const handleMove = (mv: PointerEvent) => {
                const dy = mv.clientY - startY;
                if (Math.abs(dy) > 3) moved = true;
                const nextZoom = Math.max(
                  0.35,
                  Math.min(4.0, Number((startZoom * Math.exp(-dy / 160)).toFixed(3)))
                );
                pendingYZoomRef.current = nextZoom;
                if (yZoomRafRef.current === null) {
                  yZoomRafRef.current = window.requestAnimationFrame(() => {
                    yZoomRafRef.current = null;
                    if (pendingYZoomRef.current !== null) setYZoom(pendingYZoomRef.current);
                  });
                }
              };
              const handleUp = () => {
                window.removeEventListener('pointermove', handleMove);
                window.removeEventListener('pointerup', handleUp);
                window.removeEventListener('pointercancel', handleUp);
                if (!moved) {
                  const now = Date.now();
                  if (now - lastPriceTapMsRef.current < 320) {
                    setYZoom(1);
                    setYShift(0);
                    lastPriceTapMsRef.current = 0;
                  } else {
                    lastPriceTapMsRef.current = now;
                  }
                }
              };
              window.addEventListener('pointermove', handleMove);
              window.addEventListener('pointerup', handleUp);
              window.addEventListener('pointercancel', handleUp);
            }}
            onDoubleClick={() => {
              setYZoom(1);
              setYShift(0);
            }}
            className="block shrink-0 select-none touch-none cursor-ns-resize"
            role="slider"
            aria-label={`แถบราคา ${symbol} ${activeTimeframe}`}
            aria-valuemin={35}
            aria-valuemax={400}
            aria-valuenow={Math.round(yZoom * 100)}
          >
            <rect x={0} y={0} width={priceAxisSvgW} height={totalH} fill="#0a101d" />
            <line x1={0.5} y1={0} x2={0.5} y2={xAxisY} stroke="#1e293b" strokeWidth="1" />
            <line x1={0} y1={xAxisY} x2={priceAxisSvgW} y2={xAxisY} stroke="#1e293b" strokeWidth="1" />
            {priceTickRatios.map((ratio, idx) => {
              const p =
                chartMetrics.priceTop - ratio * (chartMetrics.priceTop - chartMetrics.priceBottom);
              const y = 18 + ratio * (priceH - 34);
              return (
                <text
                  key={`ms-ax-${idx}`}
                  x={7}
                  y={y + 4}
                  fontSize="11.5"
                  fill="#94a3b8"
                  className="font-mono tabular-nums"
                >
                  {p.toFixed(spec.digits)}
                </text>
              );
            })}
            {latestFormingBar && (
              <g transform={`translate(2, ${Math.max(10, Math.min(priceH - 38, latestCloseY - 11))})`}>
                <rect
                  x={0}
                  y={0}
                  width={priceAxisSvgW - 5}
                  height={33}
                  rx={3}
                  fill="#1e293b"
                  stroke="#475569"
                  strokeWidth="1"
                />
                <text x={5} y={13} fontSize="12" fontWeight="700" fill="#f8fafc" className="font-mono tabular-nums">
                  {latestFormingBar.close.toFixed(spec.digits)}
                </text>
                <LiveStructureCountdownText timeframe={activeTimeframe} />
              </g>
            )}
          </svg>
        </div>
      </div>
    </section>
  );
};
