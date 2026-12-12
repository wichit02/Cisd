import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowDownRight,
  ArrowUp,
  ArrowUpRight,
  ArrowUpDown,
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
  type LastStochSwitchInfo,
  type M30CisdBias,
  type StochM1Bar,
  type StochSide,
  type StochTimeframe,
  updateFormingBarWprOnly,
} from '../lib/stochDetector';
import {
  detectSwingTrendStructure,
  type SwingLevelSegment,
} from '../lib/swingTrendDetector';
import {
  appendNextStochM1Bar,
  finalizeStochM1BarAndOpenNext,
  generateInitialStochM1Series,
  planNextStochM1CloseDelta,
  tickFormingStochM1Bar,
} from '../lib/stochM1Simulator';
import type { SignalLogRecord } from '../lib/sheetsApi';
import {
  play10SecondSound,
  stop10SecondSound,
  unlockAudioAlert,
} from '../lib/audioAlert';
import {
  dispatchMobileSignalNotification,
  getExistingPushSubscription,
  sendTestWebPush,
  showLocalMobileNotification,
  subscribeDeviceToWebPush,
} from '../lib/webPushClient';

export type StochM1DirectionFilter = 'both' | 'below50_only' | 'above50_only';

interface StochM1ChartViewProps {
  customPrefix: string;
  onSignalDetected: (record: SignalLogRecord) => void;
  onGoToTelegram: () => void;
  telegramSyncedReady?: boolean | null;
  isWebMode?: boolean;
  splitRole?: 'combined_middle' | 'combined_bottom';
  symbol?: TradingSymbol;
  timeframe?: StochTimeframe;
  disableAlerts?: boolean;
}

interface LiveStochFeedResponse {
  symbol: TradingSymbol;
  timeframe: StochTimeframe;
  source: string;
  feedProvider?: 'xm_bridge' | 'cfd_ws' | 'yahoo_fallback';
  brokerSymbol?: string;
  xmBridgeConnected?: boolean;
  cfdWsConnected?: boolean;
  marketState: string;
  fetchedAt: string;
  bars: StochM1Bar[];
  currentSide: StochSide | null;
  serverLastSide: StochSide | null;
  serverLastAlertBarIso: string | null;
  latestStochK: number | null;
  latestClosedStochK: number | null;
  lastSwitchInfo: LastStochSwitchInfo | null;
  m30CisdTrend?: M30CisdBias;
  m30CisdLevel?: number | null;
  m30CisdBarIso?: string | null;
}

interface StochAlertToast {
  id: string;
  mode: 'live' | 'sim';
  side: StochSide;
  stochK: number;
  price: number;
  timeLabel: string;
  m30Trend?: M30CisdBias;
  telegramDelivered: boolean;
  telegramMissingToken: boolean;
  telegramError?: string;
  mobileDelivered: boolean;
}

const m5AxisDateFormatter = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'Asia/Bangkok',
});

function formatM5AxisDate(timestampIso: string): string {
  const dt = new Date(timestampIso);
  if (Number.isNaN(dt.getTime())) return '';
  const parts = m5AxisDateFormatter.formatToParts(dt);
  const day = parts.find((p) => p.type === 'day')?.value || '';
  const month = parts.find((p) => p.type === 'month')?.value || '';
  const hour = parts.find((p) => p.type === 'hour')?.value || '';
  const minute = parts.find((p) => p.type === 'minute')?.value || '';
  return `${day} ${month} ${hour}:${minute}`;
}

function formatWprCountdown(bucketSeconds: number): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const rem = bucketSeconds - (nowSec % bucketSeconds);
  const display = rem === bucketSeconds ? 0 : rem;
  const mins = Math.floor(display / 60);
  const secs = display % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

const LiveWprCountdownText: React.FC<{ bucketSeconds: number }> = React.memo(
  ({ bucketSeconds }) => {
    const [text, setText] = useState<string>(() => formatWprCountdown(bucketSeconds));
    useEffect(() => {
      setText(formatWprCountdown(bucketSeconds));
      const id = window.setInterval(() => {
        const next = formatWprCountdown(bucketSeconds);
        setText((prev) => (prev === next ? prev : next));
      }, 1000);
      return () => window.clearInterval(id);
    }, [bucketSeconds]);
    return (
      <text
        x={5}
        y={27}
        fontSize="11.5"
        fill="#e5e7eb"
        className="font-mono tabular-nums"
      >
        {text}
      </text>
    );
  }
);

const globalAlertedLiveBarKeys = new Set<string>();

function markGlobalAlertedLiveBarKey(key: string) {
  globalAlertedLiveBarKeys.add(key);
  if (globalAlertedLiveBarKeys.size > 200) {
    const first = globalAlertedLiveBarKeys.values().next().value;
    if (first) globalAlertedLiveBarKeys.delete(first);
  }
}

export const StochM1ChartView: React.FC<StochM1ChartViewProps> = ({
  customPrefix,
  onSignalDetected,
  onGoToTelegram,
  telegramSyncedReady,
  isWebMode = false,
  splitRole,
  symbol = 'US100',
  timeframe = 'M5',
  disableAlerts = false,
}) => {
  const reactInstanceId = useId().replace(/:/g, '');
  const isCombinedBottom = splitRole === 'combined_bottom';
  const isStacked = splitRole === 'combined_middle' || splitRole === 'combined_bottom';
  const isM1 = timeframe === 'M1';
  const alertsDisabled = Boolean(disableAlerts);
  const bucketSeconds = isM1 ? 60 : 300;
  const spec = SYMBOL_SPECS[symbol];

  const [feedMode, setFeedMode] = useState<'live' | 'sim'>('live');
  const [directionFilter, setDirectionFilter] = useState<StochM1DirectionFilter>('both');
  const [liveM30Trend, setLiveM30Trend] = useState<M30CisdBias>(null);
  const [simM30Trend, setSimM30Trend] = useState<'BUY' | 'SELL'>('BUY');
  const simM30TrendRef = useRef<'BUY' | 'SELL'>('BUY');
  simM30TrendRef.current = simM30Trend;
  const [seriesState, setSeriesState] = useState(() =>
    generateInitialStochM1Series(symbol, 360, timeframe, 'BUY')
  );
  const [marketState, setMarketState] = useState<string>('');
  const [isLoadingLive, setIsLoadingLive] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [soundSecondsLeft, setSoundSecondsLeft] = useState(0);
  const [tickFlash, setTickFlash] = useState<'up' | 'down' | null>(null);
  const [lastTickTime, setLastTickTime] = useState<string | null>(null);
  const [simTickStep, setSimTickStep] = useState(0);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [isPannedLeft, setIsPannedLeft] = useState(false);

  const [mobileNotifyReady, setMobileNotifyReady] = useState<boolean>(() =>
    typeof window !== 'undefined' &&
    'Notification' in window &&
    Notification.permission === 'granted'
  );
  const [mobileNotifyBusy, setMobileNotifyBusy] = useState(false);
  const [mobileNotifyHint, setMobileNotifyHint] = useState<string | null>(null);
  const [mobileNotifySuccess, setMobileNotifySuccess] = useState<string | null>(null);

  const [serverStochEnabled, setServerStochEnabled] = useState<boolean>(true);
  const [serverMonitoredSymbols, setServerMonitoredSymbols] = useState<TradingSymbol[]>([
    'US100',
    'XAUUSD',
  ]);
  const [serverLastSide, setServerLastSide] = useState<StochSide | null>(null);
  const [serverLastAlertBarIso, setServerLastAlertBarIso] = useState<string | null>(null);
  const [serverTelegramConfigured, setServerTelegramConfigured] = useState<boolean | null>(
    null
  );
  const [serverTelegramMode, setServerTelegramMode] = useState<'always' | 'fallback'>(
    'always'
  );
  const [serverTelegramSenderEnabled, setServerTelegramSenderEnabled] = useState<boolean>(true);
  const [serverGithubSyncActive, setServerGithubSyncActive] = useState<boolean>(false);
  const [serverLabel, setServerLabel] = useState<string>('');
  const [togglingTelegramSender, setTogglingTelegramSender] = useState<boolean>(false);
  const [serverSubscribersCount, setServerSubscribersCount] = useState<number>(0);
  const [serverLastCheckedAt, setServerLastCheckedAt] = useState<string | null>(null);
  const [togglingServerMonitor, setTogglingServerMonitor] = useState(false);

  const [ntfyTopic, setNtfyTopic] = useState('');
  const [ntfySaving, setNtfySaving] = useState(false);
  const [ntfyFeedback, setNtfyFeedback] = useState<{
    type: 'ok' | 'err';
    text: string;
  } | null>(null);

  const [feedProvider, setFeedProvider] = useState<
    'xm_bridge' | 'cfd_ws' | 'yahoo_fallback' | null
  >(null);
  const [brokerSymbolLabel, setBrokerSymbolLabel] = useState<string>('');
  const [alertToast, setAlertToast] = useState<StochAlertToast | null>(null);
  const [simNoticeToast, setSimNoticeToast] = useState<string | null>(null);
  const [latestAlertBanner, setLatestAlertBanner] = useState<string | null>(null);

  const DEFAULT_X_ZOOM = 0.45;
  const [xZoom, setXZoom] = useState<number>(DEFAULT_X_ZOOM);
  const [yZoom, setYZoom] = useState<number>(1);
  const [yShift, setYShift] = useState<number>(0);
  const [freePanMode, setFreePanMode] = useState<boolean>(false);
  const [viewportW, setViewportW] = useState<number>(360);
  const [viewBarRange, setViewBarRange] = useState<{ start: number; end: number } | null>(null);

  const countdownRef = useRef<number | null>(null);
  const tickFlashTimerRef = useRef<number | null>(null);
  const chartScrollRef = useRef<HTMLDivElement | null>(null);
  const userPannedChartRef = useRef<boolean>(false);
  const expectedAutoScrollRef = useRef<number | null>(null);
  const xZoomRef = useRef<number>(xZoom);
  xZoomRef.current = xZoom;
  const yZoomRef = useRef<number>(yZoom);
  yZoomRef.current = yZoom;
  const yShiftRef = useRef<number>(yShift);
  yShiftRef.current = yShift;
  const freePanRef = useRef<boolean>(freePanMode);
  freePanRef.current = freePanMode;
  const viewRangeSettleTimerRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const pinchRafRef = useRef<number | null>(null);
  const pendingPinchStateRef = useRef<{
    nextZoom: number;
    barFloat: number;
    anchorOffsetPx: number;
  } | null>(null);
  const freePanRafRef = useRef<number | null>(null);
  const pendingYShiftDeltaRef = useRef<number>(0);
  const yZoomRafRef = useRef<number | null>(null);
  const pendingYZoomRef = useRef<number | null>(null);
  const visibleBarsLenRef = useRef<number>(0);
  const pendingZoomAnchorRef = useRef<{ barFloat: number; anchorOffsetPx: number } | null>(null);
  const pinchStateRef = useRef<{
    startDist: number;
    startZoom: number;
    anchorBarFloat: number;
    anchorOffsetPx: number;
  } | null>(null);
  const touchPanRef = useRef<{ lastX: number; lastY: number } | null>(null);
  const lastPriceTapMsRef = useRef<number>(0);
  const simPlanRef = useRef<{ open: number; targetClose: number; step: number } | null>(null);
  const simStepFnRef = useRef<() => void>(() => {});
  const alertedLiveBarsRef = useRef<Set<string>>(new Set());
  const alertedSimBarsRef = useRef<Set<string>>(new Set());
  const lastKnownClosedIsoRef = useRef<string | undefined>(undefined);
  const activeLiveSideRef = useRef<StochSide | null>(null);
  const lastClientSyncedAlertIsoRef = useRef<string | null>(null);
  const simSideRef = useRef<StochSide | null>(seriesState.currentSide);
  const isFetchingLiveRef = useRef<boolean>(false);
  const onSignalDetectedRef = useRef(onSignalDetected);
  onSignalDetectedRef.current = onSignalDetected;
  const prevRolloverBucketRef = useRef<number | null>(null);
  const fetchLiveStochFnRef = useRef<
    (opts?: { updateChart?: boolean; fresh?: boolean; showSpinner?: boolean }) => Promise<void>
  >(async () => {});
  const barsRef = useRef<StochM1Bar[]>(seriesState.bars);
  barsRef.current = seriesState.bars;

  useEffect(() => {
    const bucketMs = bucketSeconds * 1000;
    const id = window.setInterval(() => {
      if (feedMode === 'live') {
        const currBucket = Math.floor(Date.now() / bucketMs);
        const prev = prevRolloverBucketRef.current;
        prevRolloverBucketRef.current = currBucket;
        if (prev !== null && currBucket !== prev) {
          void fetchLiveStochFnRef.current({
            updateChart: true,
            fresh: true,
          });
        }
      } else {
        prevRolloverBucketRef.current = null;
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [feedMode, bucketSeconds]);

  const stopAudioAndTimer = () => {
    stop10SecondSound();
    if (countdownRef.current !== null) {
      window.clearInterval(countdownRef.current);
      countdownRef.current = null;
    }
    setSoundSecondsLeft(0);
  };

  useEffect(() => {
    return () => {
      stopAudioAndTimer();
      if (tickFlashTimerRef.current !== null) {
        window.clearTimeout(tickFlashTimerRef.current);
      }
    };
  }, []);

  const trigger10sSound = useCallback(
    (signal: 'BUY' | 'SELL', forcePlay = false) => {
      if (alertsDisabled) return;
      if (!soundEnabled && !forcePlay) return;
      unlockAudioAlert();
      stopAudioAndTimer();
      setSoundSecondsLeft(10);
      countdownRef.current = window.setInterval(() => {
        setSoundSecondsLeft((prev) => {
          if (prev <= 1) {
            if (countdownRef.current !== null) {
              window.clearInterval(countdownRef.current);
              countdownRef.current = null;
            }
            return 0;
          }
          return prev - 1;
        });
      }, 1000);

      play10SecondSound(signal === 'BUY' ? 'buy' : 'sell', () => {
        if (countdownRef.current !== null) {
          window.clearInterval(countdownRef.current);
          countdownRef.current = null;
        }
        setSoundSecondsLeft(0);
      });
    },
    [alertsDisabled, soundEnabled]
  );

  useEffect(() => {
    if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
      void navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    void getExistingPushSubscription()
      .then((sub) => {
        if (
          sub ||
          (typeof window !== 'undefined' &&
            'Notification' in window &&
            Notification.permission === 'granted')
        ) {
          setMobileNotifyReady(true);
        }
      })
      .catch(() => {});
  }, []);

  const syncServerMonitorStatus = useCallback(async () => {
    try {
      const r = await fetch(`/api/monitor/status?symbol=${encodeURIComponent(symbol)}`);
      if (!r.ok) return;
      const data = await r.json();
      const rawEnabled = isM1 ? data.m1AlertEnabled : data.stochM1Enabled;
      if (typeof rawEnabled === 'boolean') {
        setServerStochEnabled(rawEnabled);
      }
      if (Array.isArray(data.symbols) && data.symbols.length > 0) {
        const validSyms = data.symbols
          .map((s: unknown) => String(s).toUpperCase())
          .filter((s: string): s is TradingSymbol =>
            s === 'US100' || s === 'BTCUSD' || s === 'XAUUSD'
          );
        if (validSyms.length > 0) {
          setServerMonitoredSymbols(validSyms);
        }
      }
      const rawLastSide = isM1 ? data.m1LastSide : data.stochM1LastSide;
      if (rawLastSide === 'ABOVE_50' || rawLastSide === 'BELOW_50') {
        setServerLastSide(rawLastSide);
        if (activeLiveSideRef.current === null) {
          activeLiveSideRef.current = rawLastSide;
        }
      } else if (rawLastSide === null) {
        setServerLastSide(null);
      }
      const rawLastAlertIso = isM1 ? data.m1LastAlertBarIso : data.stochM1LastAlertBarIso;
      if (typeof rawLastAlertIso === 'string' || rawLastAlertIso === null) {
        setServerLastAlertBarIso(rawLastAlertIso);
      }
      if (
        data.stochM1Direction === 'both' ||
        data.stochM1Direction === 'below50_only' ||
        data.stochM1Direction === 'above50_only'
      ) {
        setDirectionFilter(data.stochM1Direction);
      } else if (data.stochM1Direction === 'over80_only') {
        setDirectionFilter('below50_only');
      } else if (data.stochM1Direction === 'under20_only') {
        setDirectionFilter('above50_only');
      }
      if (typeof data.telegramConfigured === 'boolean') {
        setServerTelegramConfigured(data.telegramConfigured);
      }
      if (data.telegramMode === 'always' || data.telegramMode === 'fallback') {
        setServerTelegramMode(data.telegramMode);
      }
      if (typeof data.telegramSenderEnabled === 'boolean') {
        setServerTelegramSenderEnabled(data.telegramSenderEnabled);
      }
      if (typeof data.githubAutoSyncActive === 'boolean') {
        setServerGithubSyncActive(data.githubAutoSyncActive);
      }
      if (typeof data.serverLabel === 'string') {
        setServerLabel(data.serverLabel);
      }
      if (typeof data.subscribersCount === 'number') {
        setServerSubscribersCount(data.subscribersCount);
      }
      if (typeof data.lastCheckedAt === 'string') {
        setServerLastCheckedAt(data.lastCheckedAt);
      }
      if (typeof data.ntfyTopic === 'string' && data.ntfyTopic) {
        setNtfyTopic((prev) => prev || data.ntfyTopic);
      }
    } catch {
      // Ignore transient polling failures
    }
  }, [isM1, symbol]);

  useEffect(() => {
    void syncServerMonitorStatus();
    const id = window.setInterval(() => {
      void syncServerMonitorStatus();
    }, 10000);
    return () => window.clearInterval(id);
  }, [syncServerMonitorStatus]);

  const emitStochAlert = useCallback(
    (
      side: StochSide,
      stochK: number,
      closePrice: number,
      timeLabel: string,
      timestampIso: string,
      mode: 'live' | 'sim',
      skipServerNotify = false
    ) => {
      if (alertsDisabled) return;
      if (mode === 'live' && !serverMonitoredSymbols.includes(symbol)) return;
      const signal: 'BUY' | 'SELL' = side === 'BELOW_50' ? 'SELL' : 'BUY';
      const condLabel = isM1
        ? signal === 'BUY'
          ? 'CISD M30 ขาขึ้น + ย่อ < 20 ย้อนปิด > 50'
          : 'CISD M30 ขาลง + เด้ง > 80 ย้อนปิด < 50'
        : signal === 'BUY'
        ? 'CISD M30 ขาขึ้น + M5 WPR < 20 (-80)'
        : 'CISD M30 ขาลง + M5 WPR > 80 (-20)';

      trigger10sSound(signal);

      const signalTitle = isM1
        ? signal === 'SELL'
          ? '🔴 M1 SELL · CISD M30 + WPR < 50'
          : '🟢 M1 BUY · CISD M30 + WPR > 50'
        : signal === 'SELL'
        ? '🔴 M5 SELL · CISD M30 + WPR(14)'
        : '🟢 M5 BUY · CISD M30 + WPR(14)';

      setLatestAlertBanner(
        `${mode === 'sim' ? '[จำลอง] ' : ''}${symbol} · ${signalTitle} (${signal}) · ${condLabel} (${stochK.toFixed(
          2
        )}) · ปิด ${closePrice.toFixed(spec.digits)} (${timeLabel})`
      );

      const toastId = `stoch-${timeframe.toLowerCase()}-${mode}-${timestampIso}-${Date.now()}`;
      setSimNoticeToast(null);
      setAlertToast({
        id: toastId,
        mode,
        side,
        stochK,
        price: closePrice,
        timeLabel,
        m30Trend: signal,
        telegramDelivered: false,
        telegramMissingToken: false,
        mobileDelivered: false,
      });

      void dispatchMobileSignalNotification({
        symbol,
        timeframe,
        strategy: 'STOCH',
        signal,
        aoPrev: -50,
        aoCurr: stochK,
        price: closePrice,
        stochK,
        mode,
        timestampIso,
        prefix: customPrefix,
        skipServerNotify,
      }).then((result) => {
        setAlertToast((prev) =>
          prev && prev.id === toastId
            ? {
                ...prev,
                telegramDelivered: skipServerNotify
                  ? true
                  : result.deliveredToTelegram,
                telegramMissingToken: Boolean(result.telegramMissingToken),
                telegramError: result.telegramError,
                mobileDelivered:
                  result.deliveredWebPushCount > 0 || result.localNotificationShown,
              }
            : prev
        );
      });

      const timeStr = new Date(timestampIso).toLocaleString('th-TH', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });

      onSignalDetectedRef.current({
        id: `${timeframe}-WPR-${symbol}-${timestampIso}-${signal}`,
        timestamp: timeStr,
        symbol,
        timeframe,
        signal,
        aoPrev: -50,
        aoCurr: stochK,
        price: closePrice,
        pushStatus:
          mode === 'live'
            ? `${timeframe} CISD M30 + WPR`
            : `จำลอง ${timeframe} CISD M30 + WPR`,
        note: `${condLabel} (${stochK.toFixed(2)})`,
        syncedToSheet: false,
      });
    },
    [
      alertsDisabled,
      customPrefix,
      isM1,
      serverMonitoredSymbols,
      spec.digits,
      symbol,
      timeframe,
      trigger10sSound,
    ]
  );

  const fetchLiveStochBars = useCallback(
    async (options?: {
      updateChart?: boolean;
      fresh?: boolean;
      showSpinner?: boolean;
    }) => {
      const updateChart = options?.updateChart ?? true;
      const isFresh = Boolean(options?.fresh);
      if (!isFresh && isFetchingLiveRef.current) return;
      isFetchingLiveRef.current = true;
      const freshParam = isFresh ? '&fresh=1' : '';
      const showSpinner = options?.showSpinner ?? false;
      if (updateChart && (showSpinner || barsRef.current.length === 0)) {
        setIsLoadingLive(true);
      }
      if (updateChart) {
        setLiveError(null);
      }

      try {
        const res = await fetch(
          `/api/market/stoch?symbol=${encodeURIComponent(symbol)}&tf=${encodeURIComponent(
            timeframe
          )}${freshParam}`
        );
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          throw new Error(errBody.error || `ดึงข้อมูลกราฟจริง ${timeframe} WPR(14) ไม่สำเร็จ`);
        }
        const data = (await res.json()) as LiveStochFeedResponse;

        if (updateChart) {
          setSeriesState((prev) => {
            const prevLen = prev.bars.length;
            const nextLen = data.bars.length;
            if (prevLen > 0 && prevLen === nextLen) {
              const pLast = prev.bars[prevLen - 1];
              const nLast = data.bars[nextLen - 1];
              const pClosed = prev.bars[prevLen - 2];
              const nClosed = data.bars[nextLen - 2];
              if (
                pLast?.timestampIso === nLast?.timestampIso &&
                pLast?.close === nLast?.close &&
                pLast?.high === nLast?.high &&
                pLast?.low === nLast?.low &&
                pClosed?.timestampIso === nClosed?.timestampIso &&
                prev.currentSide === data.currentSide &&
                prev.latestStochK === data.latestStochK
              ) {
                return prev;
              }
            }
            return {
              bars: data.bars,
              currentSide: data.currentSide,
              latestStochK: data.latestStochK,
              latestClosedStochK: data.latestClosedStochK,
              lastSwitchInfo: data.lastSwitchInfo,
            };
          });
          setMarketState((prev) => (prev === data.marketState ? prev : data.marketState));
          if (data.feedProvider) {
            setFeedProvider((prev) => (prev === data.feedProvider ? prev : data.feedProvider!));
          }
          if (data.brokerSymbol) {
            setBrokerSymbolLabel((prev) => (prev === data.brokerSymbol ? prev : data.brokerSymbol!));
          }
          if (data.m30CisdTrend !== undefined) {
            setLiveM30Trend(data.m30CisdTrend ?? null);
          }
          if (data.serverLastSide !== undefined) {
            setServerLastSide(data.serverLastSide);
            if (activeLiveSideRef.current === null && data.serverLastSide !== null) {
              activeLiveSideRef.current = data.serverLastSide;
            }
          }
          if (data.serverLastAlertBarIso !== undefined) {
            setServerLastAlertBarIso(data.serverLastAlertBarIso);
          }
        }

        if (activeLiveSideRef.current === null) {
          activeLiveSideRef.current = data.currentSide ?? data.serverLastSide ?? null;
        }

        // Closed bar is ALWAYS bars[length - 2]; also check [length - 3] if rollover skipped quickly
        const latestClosedBar = data.bars[data.bars.length - 2];
        const priorClosedBar = data.bars[data.bars.length - 3];

        if (latestClosedBar) {
          const prevClosedIso = lastKnownClosedIsoRef.current;
          lastKnownClosedIsoRef.current = latestClosedBar.timestampIso;
          const isInitialSync = prevClosedIso === undefined;
          const isJustClosed = !isInitialSync && prevClosedIso !== latestClosedBar.timestampIso;

          // Closed-bar M5/M1 WPR(14) aligned with M30 CISD
          if (
            !alertsDisabled &&
            (timeframe === 'M5' || timeframe === 'M1') &&
            !isInitialSync &&
            serverMonitoredSymbols.includes(symbol)
          ) {
            const candidates = isJustClosed
              ? [priorClosedBar, latestClosedBar]
              : [latestClosedBar];
            const barDurationMs = isM1 ? 60000 : 5 * 60000;
            const maxAgeMin = isM1 ? 2.5 : 6.0;

            for (const closedBar of candidates) {
              if (!closedBar || closedBar.stochK === null || !closedBar.stochSignal) continue;
              const barCloseMs = new Date(closedBar.timestampIso).getTime() + barDurationMs;
              const closeAgeMin = (Date.now() - barCloseMs) / 60000;
              if (closeAgeMin < -0.5 || closeAgeMin > maxAgeMin) continue;

              const barSide: StochSide =
                closedBar.stochSignal === 'SELL' ? 'BELOW_50' : 'ABOVE_50';

              const isLatestClosed = closedBar.timestampIso === latestClosedBar.timestampIso;
              const serverAlreadyAlertedThisBar =
                isLatestClosed && data.serverLastAlertBarIso === closedBar.timestampIso;

              activeLiveSideRef.current = barSide;
              lastClientSyncedAlertIsoRef.current = closedBar.timestampIso;
              setServerLastSide(barSide);

              const key = `${timeframe}-WPR-${symbol}-${closedBar.timestampIso}-${closedBar.stochSignal}`;
              if (
                alertedLiveBarsRef.current.has(key) ||
                globalAlertedLiveBarKeys.has(key)
              ) {
                continue;
              }

              const dirMatch =
                directionFilter === 'both' ||
                (directionFilter === 'below50_only' && barSide === 'BELOW_50') ||
                (directionFilter === 'above50_only' && barSide === 'ABOVE_50');

              if (dirMatch) {
                alertedLiveBarsRef.current.add(key);
                markGlobalAlertedLiveBarKey(key);
                emitStochAlert(
                  barSide,
                  closedBar.stochK,
                  closedBar.close,
                  closedBar.timeLabel,
                  closedBar.timestampIso,
                  'live',
                  serverAlreadyAlertedThisBar
                );
              }
            }
          }
        }
      } catch (err: any) {
        if (updateChart) {
          setLiveError(err?.message || `เชื่อมต่อฟีดกราฟจริง ${timeframe} ไม่สำเร็จ`);
        }
      } finally {
        isFetchingLiveRef.current = false;
        if (updateChart) {
          setIsLoadingLive(false);
        }
      }
    },
    [
      alertsDisabled,
      directionFilter,
      emitStochAlert,
      isM1,
      serverMonitoredSymbols,
      symbol,
      timeframe,
    ]
  );

  fetchLiveStochFnRef.current = fetchLiveStochBars;

  const fetchLiveTick = useCallback(async () => {
    try {
      const res = await fetch(`/api/market/tick?symbol=${encodeURIComponent(symbol)}`);
      if (!res.ok) return;
      const tick = (await res.json()) as {
        symbol: TradingSymbol;
        price: number;
        feedProvider?: 'xm_bridge' | 'cfd_ws' | 'yahoo_fallback';
        marketState: string;
        fetchedAt: string;
      };
      if (!Number.isFinite(tick.price) || tick.price <= 0) return;

      setMarketState((prev) => (prev === tick.marketState ? prev : tick.marketState));
      if (tick.feedProvider) {
        setFeedProvider((prev) => (prev === tick.feedProvider ? prev : tick.feedProvider!));
      }
      if (!isWebMode) {
        const nextTickTimeStr = new Date(tick.fetchedAt).toLocaleTimeString('th-TH', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        });
        setLastTickTime((prev) => (prev === nextTickTimeStr ? prev : nextTickTimeStr));
      }

      setSeriesState((prev) => {
        if (prev.bars.length === 0) return prev;
        const lastBar = prev.bars[prev.bars.length - 1];
        if (!isWebMode && tick.price !== lastBar.close) {
          setTickFlash(tick.price > lastBar.close ? 'up' : 'down');
          if (tickFlashTimerRef.current !== null) {
            window.clearTimeout(tickFlashTimerRef.current);
          }
          tickFlashTimerRef.current = window.setTimeout(() => {
            setTickFlash(null);
          }, 700);
        }
        return updateFormingBarWprOnly(prev, tick.price);
      });
    } catch {
      // Transient tick error; 2s bar polling keeps state synced
    }
  }, [symbol]);

  useEffect(() => {
    if (feedMode !== 'live') return;
    void fetchLiveStochBars({ updateChart: true, showSpinner: true });
    const barPollId = window.setInterval(() => {
      void fetchLiveStochBars({ updateChart: true, showSpinner: false });
    }, 2000);
    const tickPollId = window.setInterval(() => {
      void fetchLiveTick();
    }, 2000);
    return () => {
      window.clearInterval(barPollId);
      window.clearInterval(tickPollId);
    };
  }, [feedMode, fetchLiveStochBars, fetchLiveTick]);

  const handleChangeFeedMode = (nextMode: 'live' | 'sim') => {
    setIsPlaying(false);
    setFeedMode(nextMode);
    setHoveredIdx(null);
    setLiveError(null);
    simPlanRef.current = null;
    setSimTickStep(0);
    if (nextMode === 'sim') {
      const nextSeries = generateInitialStochM1Series(
        symbol,
        360,
        timeframe,
        simM30TrendRef.current
      );
      simSideRef.current = nextSeries.currentSide;
      setSeriesState(nextSeries);
      setMarketState('');
    }
  };

  const handleDirectionChange = async (nextDir: StochM1DirectionFilter) => {
    setDirectionFilter(nextDir);
    try {
      await fetch('/api/monitor/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stochM1Direction: nextDir }),
      });
    } catch {
      // Non-blocking sync
    }
  };

  const handleToggleServerMonitor = async () => {
    const nextEnabled = !serverStochEnabled;
    setTogglingServerMonitor(true);
    try {
      const res = await fetch('/api/monitor/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          isM1 ? { m1AlertEnabled: nextEnabled } : { stochM1Enabled: nextEnabled }
        ),
      });
      if (res.ok) {
        const data = await res.json();
        setServerStochEnabled(Boolean(isM1 ? data.m1AlertEnabled : data.stochM1Enabled));
        if (typeof data.lastCheckedAt === 'string') {
          setServerLastCheckedAt(data.lastCheckedAt);
        }
      }
    } catch {
      // Ignore transient errors
    } finally {
      setTogglingServerMonitor(false);
    }
  };

  const handleToggleTelegramSender = async () => {
    const next = !serverTelegramSenderEnabled;
    setTogglingTelegramSender(true);
    try {
      const res = await fetch('/api/monitor/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ telegramSenderEnabled: next }),
      });
      if (res.ok) {
        const data = await res.json();
        setServerTelegramSenderEnabled(Boolean(data.telegramSenderEnabled));
      }
    } catch {
      // Ignore transient errors
    } finally {
      setTogglingTelegramSender(false);
    }
  };

  const handleEnableMobileNotify = async () => {
    unlockAudioAlert();
    setMobileNotifyBusy(true);
    setMobileNotifyHint(null);
    setMobileNotifySuccess(null);
    const localTitle = isM1
      ? `เปิดแจ้งเตือน M1 CISD M30 + WPR 50 (${symbol}) สำเร็จ`
      : `เปิดแจ้งเตือน M5 CISD M30 + WPR(14) (${symbol}) สำเร็จ`;
    const localBody = isM1
      ? `เซิร์ฟเวอร์พร้อมแจ้งเตือน ${symbol} M1 เมื่อย่อ < 20 แล้วย้อนปิด > 50 (ขาขึ้น) หรือเด้ง > 80 แล้วย้อนปิด < 50 (ขาลง)`
      : `เซิร์ฟเวอร์พร้อมแจ้งเตือน ${symbol} เมื่อ M30 ขาขึ้น & M5 ย่อ < 20 หรือ M30 ขาลง & M5 เด้ง > 80`;
    const targetUrl = `/?tab=${isM1 ? 't01' : 'm5'}&symbol=${encodeURIComponent(symbol)}`;
    try {
      if (!serverStochEnabled) {
        await fetch('/api/monitor/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(isM1 ? { m1AlertEnabled: true } : { stochM1Enabled: true }),
        }).catch(() => {});
        setServerStochEnabled(true);
      }

      const sub = await subscribeDeviceToWebPush();
      setMobileNotifyReady(true);

      let pushedViaServer = false;
      try {
        await sendTestWebPush(sub.endpoint);
        pushedViaServer = true;
      } catch {
        pushedViaServer = false;
      }

      if (!pushedViaServer) {
        await showLocalMobileNotification({
          title: localTitle,
          body: localBody,
          tag: `stoch-${timeframe.toLowerCase()}-mobile-ready-${Date.now()}`,
          url: targetUrl,
        });
      }

      setMobileNotifySuccess(
        `เปิดแจ้งเตือนเข้ามือถือและทดสอบส่งข้อความสำเร็จแล้ว พร้อมรับสัญญาณ ${timeframe} CISD M30 + WPR(14) (${symbol})`
      );
      void syncServerMonitorStatus();
    } catch (err: any) {
      if (
        typeof window !== 'undefined' &&
        'Notification' in window &&
        Notification.permission === 'granted'
      ) {
        setMobileNotifyReady(true);
        const shown = await showLocalMobileNotification({
          title: localTitle,
          body: localBody,
          tag: `stoch-${timeframe.toLowerCase()}-mobile-ready-${Date.now()}`,
          url: targetUrl,
        });
        if (shown) {
          setMobileNotifySuccess('ส่งแจ้งเตือนทดสอบเข้าอุปกรณ์นี้สำเร็จแล้ว');
        }
      } else {
        const insideIframe =
          typeof window !== 'undefined' && window.self !== window.top;
        setMobileNotifyHint(
          insideIframe
            ? 'หน้าเว็บกำลังเปิดอยู่ในกรอบพรีวิว (Chrome บล็อก Popup แจ้งเตือนในกรอบ) กรุณากดเปิดเต็มจอในแท็บใหม่ แล้วกดปุ่มรับแจ้งเตือนอีกครั้ง'
            : err?.message ||
                'เบราว์เซอร์นี้ยังไม่อนุญาตแจ้งเตือน (แนะนำกดอนุญาต Notification หรือรับแจ้งเตือนผ่าน Telegram)'
        );
      }
    } finally {
      setMobileNotifyBusy(false);
    }
  };

  const handleSaveAndTestNtfy = async () => {
    setNtfySaving(true);
    setNtfyFeedback(null);
    try {
      await fetch('/api/monitor/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ntfyTopic: ntfyTopic.trim() }),
      });
      if (!ntfyTopic.trim()) {
        setNtfyFeedback({ type: 'ok', text: 'ล้างค่า ntfy Topic แล้ว' });
        return;
      }
      const res = await fetch('/api/monitor/test-push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ntfyTopic: ntfyTopic.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'ส่งทดสอบ ntfy ไม่สำเร็จ');
      }
      setNtfyFeedback({ type: 'ok', text: `ส่งทดสอบเข้า ntfy (${ntfyTopic.trim()}) สำเร็จแล้ว` });
    } catch (err: any) {
      setNtfyFeedback({ type: 'err', text: err?.message || 'เชื่อมต่อ ntfy ไม่สำเร็จ' });
    } finally {
      setNtfySaving(false);
    }
  };

  const triggerTickFlash = useCallback((prevClose: number, nextClose: number) => {
    if (nextClose === prevClose) return;
    setTickFlash(nextClose > prevClose ? 'up' : 'down');
    if (tickFlashTimerRef.current !== null) {
      window.clearTimeout(tickFlashTimerRef.current);
    }
    tickFlashTimerRef.current = window.setTimeout(() => {
      setTickFlash(null);
    }, 550);
  }, []);

  const notifyIfSimClosedBarSwitched = useCallback(
    (closedBar: StochM1Bar | undefined) => {
      if (alertsDisabled) return;
      if (!closedBar || closedBar.stochK === null || !closedBar.stochSignal) return;

      const simKey = `${timeframe}-${closedBar.timestampIso}-${closedBar.stochSignal}`;
      if (alertedSimBarsRef.current.has(simKey)) return;
      alertedSimBarsRef.current.add(simKey);

      const barSide: StochSide =
        closedBar.stochSignal === 'SELL' ? 'BELOW_50' : 'ABOVE_50';
      simSideRef.current = barSide;

      const dirMatch =
        directionFilter === 'both' ||
        (directionFilter === 'below50_only' && barSide === 'BELOW_50') ||
        (directionFilter === 'above50_only' && barSide === 'ABOVE_50');
      if (dirMatch) {
        emitStochAlert(
          barSide,
          closedBar.stochK,
          closedBar.close,
          closedBar.timeLabel,
          closedBar.timestampIso,
          'sim'
        );
      }
    },
    [alertsDisabled, directionFilter, emitStochAlert, timeframe]
  );

  const advanceBar = (forceTarget?: StochSide) => {
    simPlanRef.current = null;
    setSimTickStep(0);

    let nextBias: 'BUY' | 'SELL' = simM30TrendRef.current;
    if (forceTarget === 'ABOVE_50') {
      nextBias = 'BUY';
      setSimM30Trend('BUY');
      simM30TrendRef.current = 'BUY';
    } else if (forceTarget === 'BELOW_50') {
      nextBias = 'SELL';
      setSimM30Trend('SELL');
      simM30TrendRef.current = 'SELL';
    }

    const prevBars = barsRef.current;
    const prevLast = prevBars[prevBars.length - 1];
    const prevLastClosedIso = prevBars[prevBars.length - 2]?.timestampIso;

    const nextResult = appendNextStochM1Bar(
      prevBars,
      symbol,
      forceTarget,
      timeframe,
      nextBias
    );
    barsRef.current = nextResult.bars;
    setSeriesState(nextResult);

    const endClosedIdx = nextResult.bars.length - 2;
    const latestClosed = nextResult.bars[endClosedIdx];
    if (prevLast && latestClosed) {
      triggerTickFlash(prevLast.close, latestClosed.close);
    }

    const prevClosedIdx = prevLastClosedIso
      ? nextResult.bars.findIndex((b) => b.timestampIso === prevLastClosedIso)
      : -1;
    const startIdx = prevClosedIdx >= 0 ? prevClosedIdx + 1 : endClosedIdx;
    for (let idx = startIdx; idx <= endClosedIdx; idx++) {
      notifyIfSimClosedBarSwitched(nextResult.bars[idx]);
    }
  };

  const stepSimTick = () => {
    const currentBars = barsRef.current;
    if (currentBars.length === 0) return;
    const openBar = currentBars[currentBars.length - 1];

    if (!simPlanRef.current) {
      const delta = planNextStochM1CloseDelta(openBar.timestampIso, symbol, timeframe);
      simPlanRef.current = {
        open: openBar.open,
        targetClose: openBar.open + delta,
        step: 1,
      };
    }

    const plan = simPlanRef.current;
    const delta = plan.targetClose - plan.open;

    if (plan.step < 4) {
      const fraction = plan.step === 1 ? 0.35 : plan.step === 2 ? 1.1 : 0.86;
      const intrabarPrice = plan.open + delta * fraction;
      triggerTickFlash(openBar.close, intrabarPrice);
      const ticked = tickFormingStochM1Bar(
        currentBars,
        intrabarPrice,
        symbol,
        timeframe,
        simM30TrendRef.current
      );
      barsRef.current = ticked.bars;
      setSeriesState(ticked);
      setSimTickStep(plan.step);
      plan.step += 1;
      return;
    }

    triggerTickFlash(openBar.close, plan.targetClose);
    const closedResult = finalizeStochM1BarAndOpenNext(
      currentBars,
      plan.targetClose,
      symbol,
      timeframe,
      simM30TrendRef.current
    );
    barsRef.current = closedResult.bars;
    setSeriesState(closedResult);
    simPlanRef.current = null;
    setSimTickStep(0);

    const newlyClosedBar = closedResult.bars[closedResult.bars.length - 2];
    notifyIfSimClosedBarSwitched(newlyClosedBar);
  };

  simStepFnRef.current = stepSimTick;

  useEffect(() => {
    if (feedMode !== 'sim' || !isPlaying) return;
    const timer = window.setInterval(() => {
      simStepFnRef.current();
    }, 280);
    return () => window.clearInterval(timer);
  }, [feedMode, isPlaying]);

  const visibleSliceCount = 900;
  const visibleStartIdx = Math.max(0, seriesState.bars.length - visibleSliceCount);
  const visibleBars = useMemo(
    () => seriesState.bars.slice(visibleStartIdx),
    [seriesState.bars, visibleStartIdx]
  );

  // SVG Layout: Taller vertical height than M15 for dual-pane M1 clarity, with identical horizontal scroll & pinned price scale alignment
  const SVG_SCALE = 0.78;
  const cssPriceAxisW = 68;
  const priceAxisSvgW = Math.round(cssPriceAxisW / SVG_SCALE);
  const priceTopY = 6;
  const priceH = isStacked ? 270 : 310;
  const plotInnerH = priceH - 24;
  const stochTopY = priceTopY + priceH + 8;
  const stochH = isStacked ? 98 : 112;
  const xAxisY = stochTopY + stochH;
  const totalH = xAxisY + 24;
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
  const totalPlotW = plotRight - plotLeft;
  const svgW = plotRight + padR;
  const renderedSvgW = Math.round(svgW * SVG_SCALE);

  visibleBarsLenRef.current = visibleBars.length;
  const svgGeomRef = useRef({ plotLeft, slotW, svgW, plotInnerH });
  svgGeomRef.current = { plotLeft, slotW, svgW, plotInnerH };

  // Dynamic MT5 Auto Y-axis scale across bars visible in viewport + user vertical zoom/shift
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
    const maxPrice = highs.length ? Math.max(...highs) : spec.basePrice + 10;
    const minPrice = lows.length ? Math.min(...lows) : spec.basePrice - 10;
    const span = maxPrice - minPrice || spec.stepSize;
    const baseTop = maxPrice + span * 0.2;
    const baseBottom = minPrice - span * 0.2;
    const mid = (baseTop + baseBottom) / 2;
    const halfSpan = Math.max(spec.stepSize, (baseTop - baseBottom) / 2);
    const effectiveHalfSpan = halfSpan / yZoom;
    const center = mid + yShift * (halfSpan * 2);
    return {
      priceTop: center + effectiveHalfSpan,
      priceBottom: center - effectiveHalfSpan,
    };
  }, [visibleBars, viewBarRange, spec.basePrice, spec.stepSize, yZoom, yShift]);

  const activeBar =
    hoveredIdx !== null && visibleBars[hoveredIdx]
      ? visibleBars[hoveredIdx]
      : visibleBars[visibleBars.length - 1];
  const latestFormingBar = visibleBars[visibleBars.length - 1];

  const syncViewBarRangeFromEl = useCallback((el: HTMLDivElement, forceImmediate = false) => {
    const totalBars = visibleBarsLenRef.current;
    if (totalBars === 0 || el.scrollWidth <= 0) return;

    if (!forceImmediate) {
      if (viewRangeSettleTimerRef.current !== null) {
        window.clearTimeout(viewRangeSettleTimerRef.current);
      }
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
    setViewBarRange((prev) => {
      if (prev && prev.start === start && prev.end === end) {
        return prev;
      }
      return { start, end };
    });
  }, []);

  useEffect(() => {
    return () => {
      if (viewRangeSettleTimerRef.current !== null) {
        window.clearTimeout(viewRangeSettleTimerRef.current);
      }
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
      if (pinchRafRef.current !== null) {
        window.cancelAnimationFrame(pinchRafRef.current);
      }
      if (freePanRafRef.current !== null) {
        window.cancelAnimationFrame(freePanRafRef.current);
      }
      if (yZoomRafRef.current !== null) {
        window.cancelAnimationFrame(yZoomRafRef.current);
      }
    };
  }, []);

  const syncVisibleViewportWindow = useCallback(
    (el: HTMLDivElement, forceImmediateRange = false) => {
      if (forceImmediateRange) {
        const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
        const panned = maxScroll - el.scrollLeft > 42;
        setIsPannedLeft((prev) => (prev === panned ? prev : panned));
        syncViewBarRangeFromEl(el, true);
        return;
      }
      syncViewBarRangeFromEl(el, false);
      if (scrollRafRef.current === null) {
        scrollRafRef.current = window.requestAnimationFrame(() => {
          scrollRafRef.current = null;
          const curr = chartScrollRef.current;
          if (!curr) return;
          const maxScroll = Math.max(0, curr.scrollWidth - curr.clientWidth);
          const panned = maxScroll - curr.scrollLeft > 42;
          setIsPannedLeft((prev) => (prev === panned ? prev : panned));
        });
      }
    },
    [syncViewBarRangeFromEl]
  );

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

  const applyHorizontalZoom = useCallback(
    (nextZoomRaw: number, anchorOffsetPx?: number) => {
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
    },
    []
  );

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
    syncVisibleViewportWindow(el, true);
  }, [xZoom, renderedSvgW, svgW, slotW, plotLeft, syncVisibleViewportWindow]);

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
        syncVisibleViewportWindow(el, false);
        if (dy !== 0) {
          const deltaShift = dy / (svgGeomRef.current.plotInnerH * SVG_SCALE) / yZoomRef.current;
          pendingYShiftDeltaRef.current += deltaShift;
          if (freePanRafRef.current === null) {
            freePanRafRef.current = window.requestAnimationFrame(() => {
              freePanRafRef.current = null;
              const acc = pendingYShiftDeltaRef.current;
              pendingYShiftDeltaRef.current = 0;
              if (acc !== 0) {
                setYShift((s) => Math.max(-2.5, Math.min(2.5, s + acc)));
              }
            });
          }
        }
      }
    };

    const ensureTouchMoveAttached = () => {
      if (!activeTouchMoveAttached) {
        el.addEventListener('touchmove', handleTouchMove, { passive: false });
        activeTouchMoveAttached = true;
      }
    };

    const detachTouchMoveIfIdle = () => {
      if (activeTouchMoveAttached && !freePanRef.current) {
        el.removeEventListener('touchmove', handleTouchMove);
        activeTouchMoveAttached = false;
      }
    };

    if (freePanMode) {
      ensureTouchMoveAttached();
    }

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
        ensureTouchMoveAttached();
      } else if (e.touches.length === 1 && freePanRef.current) {
        touchPanRef.current = {
          lastX: e.touches[0].clientX,
          lastY: e.touches[0].clientY,
        };
        ensureTouchMoveAttached();
      }
    };

    const handleTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) {
        pinchStateRef.current = null;
        detachTouchMoveIfIdle();
      }
      if (e.touches.length === 0) {
        touchPanRef.current = null;
      } else if (e.touches.length === 1 && freePanRef.current) {
        touchPanRef.current = {
          lastX: e.touches[0].clientX,
          lastY: e.touches[0].clientY,
        };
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
      if (activeTouchMoveAttached) {
        el.removeEventListener('touchmove', handleTouchMove);
      }
      el.removeEventListener('touchend', handleTouchEnd);
      el.removeEventListener('touchcancel', handleTouchEnd);
      el.removeEventListener('wheel', handleWheel);
    };
  }, [applyHorizontalZoom, freePanMode, syncVisibleViewportWindow]);

  useEffect(() => {
    userPannedChartRef.current = false;
    setIsPannedLeft(false);
    setYZoom(1);
    setYShift(0);
    setViewBarRange(null);
  }, [feedMode, symbol, timeframe]);

  useEffect(() => {
    setHoveredIdx(null);
    setLiveError(null);
    simPlanRef.current = null;
    setSimTickStep(0);
    setFeedProvider(null);
    setBrokerSymbolLabel('');
    setLatestAlertBanner(null);
    lastKnownClosedIsoRef.current = undefined;
    activeLiveSideRef.current = null;
    lastClientSyncedAlertIsoRef.current = null;
    alertedSimBarsRef.current.clear();
    const initSeries = generateInitialStochM1Series(
      symbol,
      360,
      timeframe,
      simM30TrendRef.current
    );
    simSideRef.current = initSeries.currentSide;
    setSeriesState(initSeries);
  }, [symbol, timeframe]);

  useEffect(() => {
    const container = chartScrollRef.current;
    if (!container || visibleBars.length === 0) return;

    const rafId = window.requestAnimationFrame(() => {
      const el = chartScrollRef.current;
      if (!el) return;
      if (userPannedChartRef.current) {
        syncVisibleViewportWindow(el, true);
        return;
      }
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
      if (maxScroll <= 0) {
        expectedAutoScrollRef.current = null;
        syncVisibleViewportWindow(el, true);
        return;
      }
      const { plotLeft: pL, slotW: sW, svgW: sWTotal } = svgGeomRef.current;
      const latestCandleSvgX =
        pL + 6 + Math.max(0, visibleBars.length - 1) * sW + sW / 2;
      const latestCandlePx = (latestCandleSvgX / sWTotal) * el.scrollWidth;
      const targetScroll = Math.max(
        0,
        Math.min(maxScroll, Math.round(latestCandlePx - el.clientWidth * 0.62))
      );
      expectedAutoScrollRef.current = targetScroll;
      el.scrollLeft = targetScroll;
      syncVisibleViewportWindow(el, true);
    });

    return () => window.cancelAnimationFrame(rafId);
  }, [feedMode, isWebMode, visibleBars.length, viewportW, syncVisibleViewportWindow]);

  const handleJumpToLatest = useCallback(() => {
    const el = chartScrollRef.current;
    if (!el) return;
    userPannedChartRef.current = false;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    expectedAutoScrollRef.current = maxScroll;
    el.scrollTo({ left: maxScroll, behavior: 'smooth' });
    setIsPannedLeft(false);
  }, []);

  const priceToY = (p: number) => {
    const ratio =
      (chartMetrics.priceTop - p) / (chartMetrics.priceTop - chartMetrics.priceBottom);
    return priceTopY + 12 + ratio * (priceH - 24);
  };

  const wprToY = (val: number) => {
    const clamped = Math.max(-100, Math.min(0, val));
    return stochTopY + 12 + ((0 - clamped) / 100) * (stochH - 20);
  };

  const wprClosedAndForming = useMemo<{
    closedPoints: string;
    formingSegment: { x1: number; y1: number; x2: number; y2: number } | null;
    above20GlowD: string;
    below80GlowD: string;
    extremeBezelD: string;
    above20RingD: string;
    below80RingD: string;
    extremeCoreD: string;
  }>(() => {
    const closedPts: string[] = [];
    const above20GlowCmds: string[] = [];
    const below80GlowCmds: string[] = [];
    const bezelCmds: string[] = [];
    const above20Cmds: string[] = [];
    const below80Cmds: string[] = [];
    const coreCmds: string[] = [];
    let lastClosedCoord: { x: number; y: number } | null = null;
    let formingSegment: { x1: number; y1: number; x2: number; y2: number } | null = null;
    const lastIdx = visibleBars.length - 1;

    const rBezel = Math.max(4.4, Math.min(5.6, slotW * 0.78));
    const rGlow = rBezel + 1.8;
    const rRing = rBezel - 0.85;
    const rCore = Math.max(1.5, rRing * 0.45);
    const circlePath = (cx: number, cy: number, r: number) => {
      const rS = r.toFixed(2);
      const dS = (r * 2).toFixed(2);
      return `M${(cx - r).toFixed(2)},${cy.toFixed(2)}a${rS},${rS} 0 1,0 ${dS},0a${rS},${rS} 0 1,0 -${dS},0`;
    };

    let above20Armed = true;
    let below80Armed = true;

    for (let idx = 0; idx < visibleBars.length; idx++) {
      const b = visibleBars[idx];
      if (b.stochK === null) continue;
      const xCenter = plotLeft + 6 + idx * slotW + slotW / 2;
      const y = wprToY(b.stochK);
      if (idx < lastIdx) {
        closedPts.push(`${xCenter.toFixed(1)},${y.toFixed(1)}`);
        lastClosedCoord = { x: xCenter, y };

        if (b.stochK <= -50) {
          above20Armed = true;
        }
        if (b.stochK >= -50) {
          below80Armed = true;
        }

        if (b.stochK > -20 && above20Armed) {
          above20Armed = false;
          above20GlowCmds.push(circlePath(xCenter, y, rGlow));
          bezelCmds.push(circlePath(xCenter, y, rBezel));
          above20Cmds.push(circlePath(xCenter, y, rRing));
          coreCmds.push(circlePath(xCenter, y, rCore));
        } else if (b.stochK < -80 && below80Armed) {
          below80Armed = false;
          below80GlowCmds.push(circlePath(xCenter, y, rGlow));
          bezelCmds.push(circlePath(xCenter, y, rBezel));
          below80Cmds.push(circlePath(xCenter, y, rRing));
          coreCmds.push(circlePath(xCenter, y, rCore));
        }
      } else if (lastClosedCoord) {
        formingSegment = {
          x1: lastClosedCoord.x,
          y1: lastClosedCoord.y,
          x2: xCenter,
          y2: y,
        };
      } else {
        closedPts.push(`${xCenter.toFixed(1)},${y.toFixed(1)}`);
      }
    }

    return {
      closedPoints: closedPts.join(' '),
      formingSegment,
      above20GlowD: above20GlowCmds.join(''),
      below80GlowD: below80GlowCmds.join(''),
      extremeBezelD: bezelCmds.join(''),
      above20RingD: above20Cmds.join(''),
      below80RingD: below80Cmds.join(''),
      extremeCoreD: coreCmds.join(''),
    };
  }, [visibleBars, plotLeft, slotW, stochTopY, stochH]);

  const candlePaths = useMemo(() => {
    const bullWicks: string[] = [];
    const bearWicks: string[] = [];
    const bullBodies: string[] = [];
    const bearBodies: string[] = [];
    const ma20Cmds: string[] = [];
    let prevHasMa = false;
    const span = chartMetrics.priceTop - chartMetrics.priceBottom || 1;
    const scaleY = (priceH - 24) / span;
    const cwStr = candleW.toFixed(1);
    const halfCw = candleW / 2;

    for (let idx = 0; idx < visibleBars.length; idx++) {
      const bar = visibleBars[idx];
      const xCenter = plotLeft + 6 + idx * slotW + slotW / 2;
      const xStr = xCenter.toFixed(1);
      const bxStr = (xCenter - halfCw).toFixed(1);
      const yHigh = priceTopY + 12 + (chartMetrics.priceTop - bar.high) * scaleY;
      const yLow = priceTopY + 12 + (chartMetrics.priceTop - bar.low) * scaleY;
      const yOpen = priceTopY + 12 + (chartMetrics.priceTop - bar.open) * scaleY;
      const yClose = priceTopY + 12 + (chartMetrics.priceTop - bar.close) * scaleY;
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

      if (typeof bar.ma20 === 'number' && Number.isFinite(bar.ma20)) {
        const yMa = priceTopY + 12 + (chartMetrics.priceTop - bar.ma20) * scaleY;
        ma20Cmds.push(`${prevHasMa ? 'L' : 'M'}${xStr},${yMa.toFixed(1)}`);
        prevHasMa = true;
      } else {
        prevHasMa = false;
      }
    }
    return {
      bullWicksD: bullWicks.join(''),
      bearWicksD: bearWicks.join(''),
      bullBodiesD: bullBodies.join(''),
      bearBodiesD: bearBodies.join(''),
      ma20PathD: ma20Cmds.join(''),
    };
  }, [visibleBars, plotLeft, slotW, candleW, priceTopY, priceH, chartMetrics]);

  // M5 Swing High / Swing Low structure (wick levels broken strictly by candle body close)
  const m5SwingStructure = useMemo(() => {
    if (isM1) return null;
    return detectSwingTrendStructure(seriesState.bars, {
      leftBars: 2,
      rightBars: 2,
      excludeLastBar: true,
    });
  }, [isM1, seriesState.bars]);

  const visibleM5SwingSegments = useMemo(() => {
    if (isM1 || !m5SwingStructure || visibleBars.length === 0) return [];
    const visLast = visibleBars.length - 1;
    const mapped: Array<SwingLevelSegment & { visStart: number; visEnd: number }> = [];
    for (const seg of m5SwingStructure.segments) {
      const rawStart = seg.originIndex - visibleStartIdx;
      const rawEnd = seg.endIndex - visibleStartIdx;
      if (rawEnd < 0 || rawStart > visLast) continue;
      mapped.push({
        ...seg,
        visStart: Math.max(0, rawStart),
        visEnd: Math.min(visLast, rawEnd),
      });
    }
    return mapped;
  }, [isM1, m5SwingStructure, visibleBars.length, visibleStartIdx]);

  // M1 directional signal arrows strictly aligned with M30 CISD bias
  const m1ArrowPaths = useMemo(() => {
    if (!isM1 || visibleBars.length < 2) {
      return { buyArrowsD: '', sellArrowsD: '' };
    }
    const buyCmds: string[] = [];
    const sellCmds: string[] = [];
    const span = chartMetrics.priceTop - chartMetrics.priceBottom || 1;
    const scaleY = (priceH - 24) / span;
    const hw = Math.max(3.6, Math.min(5.2, slotW * 0.52));
    const hh = 5.4;
    const sw = hw * 0.36;
    const totalArrowH = 10.5;
    const closedLimit = visibleBars.length - 1;

    for (let idx = 0; idx < closedLimit; idx++) {
      const bar = visibleBars[idx];
      if (!bar.stochSignal || bar.m30Bias !== bar.stochSignal) continue;
      const cx = plotLeft + 6 + idx * slotW + slotW / 2;

      if (bar.stochSignal === 'BUY') {
        const yLow = priceTopY + 12 + (chartMetrics.priceTop - bar.low) * scaleY;
        const yTip = yLow + 5;
        buyCmds.push(
          `M${cx.toFixed(1)},${yTip.toFixed(1)}` +
            `L${(cx + hw).toFixed(1)},${(yTip + hh).toFixed(1)}` +
            `H${(cx + sw).toFixed(1)}` +
            `V${(yTip + totalArrowH).toFixed(1)}` +
            `H${(cx - sw).toFixed(1)}` +
            `V${(yTip + hh).toFixed(1)}` +
            `H${(cx - hw).toFixed(1)}Z`
        );
      } else if (bar.stochSignal === 'SELL') {
        const yHigh = priceTopY + 12 + (chartMetrics.priceTop - bar.high) * scaleY;
        const yTip = yHigh - 5;
        sellCmds.push(
          `M${cx.toFixed(1)},${yTip.toFixed(1)}` +
            `L${(cx + hw).toFixed(1)},${(yTip - hh).toFixed(1)}` +
            `H${(cx + sw).toFixed(1)}` +
            `V${(yTip - totalArrowH).toFixed(1)}` +
            `H${(cx - sw).toFixed(1)}` +
            `V${(yTip - hh).toFixed(1)}` +
            `H${(cx - hw).toFixed(1)}Z`
        );
      }
    }

    return {
      buyArrowsD: buyCmds.join(''),
      sellArrowsD: sellCmds.join(''),
    };
  }, [isM1, visibleBars, plotLeft, slotW, priceTopY, priceH, chartMetrics]);

  const xTicks = useMemo(() => {
    const tickStep = xZoom < 0.65 ? 32 : xZoom > 1.5 ? 12 : 20;
    const ticks: Array<{ key: string; xCenter: number; label: string }> = [];
    for (let idx = 4; idx < visibleBars.length; idx += tickStep) {
      const bar = visibleBars[idx];
      ticks.push({
        key: `m1-x-${bar.timestampIso}-${idx}`,
        xCenter: plotLeft + 6 + idx * slotW + slotW / 2,
        label: formatM5AxisDate(bar.timestampIso),
      });
    }
    return ticks;
  }, [visibleBars, xZoom, plotLeft, slotW]);

  const latestCloseY = latestFormingBar ? priceToY(latestFormingBar.close) : priceH / 2;
  const priceTickRatios = [0.08, 0.29, 0.5, 0.71, 0.92];
  const priceClipId = `wpr-${timeframe.toLowerCase()}-clip-${reactInstanceId}`;

  const effectiveTelegramConfigured =
    serverTelegramConfigured ?? telegramSyncedReady ?? false;

  const activeStochVal = activeBar?.stochK ?? seriesState.latestStochK;

  const effectiveDisplaySide =
    feedMode === 'live' ? serverLastSide ?? seriesState.currentSide : seriesState.currentSide;

  const effectiveM30Trend: M30CisdBias =
    feedMode === 'live' ? liveM30Trend : simM30Trend;

  return (
    <section className={isStacked ? 'flex flex-col gap-4' : 'space-y-5'}>
      {/* Control Toolbar matching clean mobile/desktop layout (Studio/sim mode only; hidden on live web) */}
      {!isWebMode && (
      <div
        className={`${
          isStacked ? 'order-3 ' : ''
        }rounded-2xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] p-4 sm:p-5 space-y-3.5`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Live vs Sim Switch (M1 only) */}
          <div className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-slate-900 p-1">
            <button
              type="button"
              onClick={() => handleChangeFeedMode('live')}
              className={`inline-flex h-9 items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors ${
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
              onClick={() => handleChangeFeedMode('sim')}
              className={`h-9 rounded-lg px-3.5 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                feedMode === 'sim'
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              จำลอง
            </button>
          </div>

          <div className="flex items-center gap-2 text-[13px] text-slate-600 dark:text-slate-400">
            <span className="font-semibold text-blue-600 dark:text-blue-400">{symbol}</span>
            <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">·</span>
            <span className="font-medium text-slate-700 dark:text-slate-300">{timeframe} · WPR(14)</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {feedMode === 'live' ? (
            <button
              type="button"
              onClick={() =>
                void fetchLiveStochBars({ updateChart: true, fresh: true })
              }
              disabled={isLoadingLive}
              className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 text-[13px] font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0 transition-colors hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${isLoadingLive ? 'animate-spin' : ''}`}
              />
              รีเฟรชกราฟจริง
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  const nextTrend: 'BUY' | 'SELL' = simM30Trend === 'BUY' ? 'SELL' : 'BUY';
                  setSimM30Trend(nextTrend);
                  simM30TrendRef.current = nextTrend;
                }}
                className={`inline-flex h-10 items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors ${
                  simM30Trend === 'BUY'
                    ? 'border-emerald-300 dark:border-emerald-500/40 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                    : 'border-orange-300 dark:border-orange-500/40 bg-orange-50 dark:bg-orange-950/50 text-orange-700 dark:text-orange-300'
                }`}
              >
                M30 จำลอง: {simM30Trend === 'BUY' ? 'ขาขึ้น (BUY)' : 'ขาลง (SELL)'}
              </button>

              <button
                type="button"
                onClick={() => {
                  unlockAudioAlert();
                  advanceBar('BELOW_50');
                }}
                className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-rose-600 px-3.5 text-[13px] font-medium text-white whitespace-nowrap shrink-0 transition-colors hover:bg-rose-700"
              >
                <ArrowDownRight className="h-4 w-4" />
                {isM1 ? 'ทดสอบ SELL (M30 ลง + >80 ปิด <50)' : 'ทดสอบ SELL (M30 ลง + > 80)'}
              </button>

              <button
                type="button"
                onClick={() => {
                  unlockAudioAlert();
                  advanceBar('ABOVE_50');
                }}
                className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 text-[13px] font-medium text-white whitespace-nowrap shrink-0 transition-colors hover:bg-emerald-700"
              >
                <ArrowUpRight className="h-4 w-4" />
                {isM1 ? 'ทดสอบ BUY (M30 ขึ้น + <20 ปิด >50)' : 'ทดสอบ BUY (M30 ขึ้น + < 20)'}
              </button>

              <button
                type="button"
                onClick={() => {
                  unlockAudioAlert();
                  setIsPlaying((p) => !p);
                }}
                className={`inline-flex h-10 items-center gap-1.5 rounded-xl px-3.5 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                  isPlaying
                    ? 'bg-slate-900 dark:bg-blue-600 text-white hover:bg-slate-800 dark:hover:bg-blue-700'
                    : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                {isPlaying ? 'หยุด' : 'เล่น'}
              </button>

              <button
                type="button"
                onClick={() => {
                  unlockAudioAlert();
                  advanceBar();
                }}
                className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 text-[13px] font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap shrink-0 transition-colors hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <SkipForward className="h-3.5 w-3.5" />
                +1 แท่ง
              </button>

              <button
                type="button"
                onClick={() => {
                  setIsPlaying(false);
                  simPlanRef.current = null;
                  setSimTickStep(0);
                  stopAudioAndTimer();
                  alertedSimBarsRef.current.clear();
                  const nextSeries = generateInitialStochM1Series(
                    symbol,
                    360,
                    timeframe,
                    simM30TrendRef.current
                  );
                  simSideRef.current = nextSeries.currentSide;
                  setSeriesState(nextSeries);
                }}
                aria-label={`รีเซ็ตกราฟ ${timeframe}`}
                className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-500 dark:text-slate-400 transition-colors hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-800 dark:hover:text-slate-100"
              >
                <RotateCcw className="h-4 w-4" />
              </button>
            </>
          )}

          {!alertsDisabled && (
            <>
              <button
                type="button"
                onClick={() => {
                  unlockAudioAlert();
                  if (soundEnabled) stopAudioAndTimer();
                  setSoundEnabled((s) => !s);
                }}
                aria-label="สลับเสียงเตือน 10 วินาที"
                className={`inline-flex h-10 items-center gap-1.5 rounded-xl border px-3.5 text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                  soundEnabled
                    ? 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800'
                    : 'border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-900/50 text-slate-500 dark:text-slate-500'
                }`}
              >
                {soundEnabled ? (
                  <Volume2 className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                ) : (
                  <VolumeX className="h-4 w-4" />
                )}
                เสียง 10 วิ
              </button>

              {!isWebMode && (
                <button
                  type="button"
                  onClick={() => {
                    unlockAudioAlert();
                    setSoundEnabled(true);
                    trigger10sSound('SELL', true);
                  }}
                  className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-blue-200 dark:border-blue-500/30 bg-blue-50/70 dark:bg-blue-950/50 px-3.5 text-[13px] font-medium text-blue-700 dark:text-blue-300 whitespace-nowrap shrink-0 transition-colors hover:bg-blue-100 dark:hover:bg-blue-900/60"
                >
                  <Bell className="h-3.5 w-3.5" />
                  ทดสอบเสียง
                </button>
              )}

              <select
                aria-label={`เงื่อนไขทิศทาง ${timeframe} CISD M30 + WPR(14)`}
                value={directionFilter}
                onChange={(e) =>
                  void handleDirectionChange(e.target.value as StochM1DirectionFilter)
                }
                className="h-10 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-[13px] font-medium text-slate-700 dark:text-slate-200 focus:border-blue-600 focus:outline-none"
              >
                <option value="both">เตือน {timeframe} ตาม CISD M30 ทั้งขาขึ้น &amp; ขาลง</option>
                <option value="above50_only">
                  {isM1 ? 'เฉพาะขาขึ้น (M30 BUY + ย่อ < 20 ปิด > 50)' : 'เฉพาะขาขึ้น (M30 BUY + ย่อ < 20)'}
                </option>
                <option value="below50_only">
                  {isM1 ? 'เฉพาะขาลง (M30 SELL + เด้ง > 80 ปิด < 50)' : 'เฉพาะขาลง (M30 SELL + เด้ง > 80)'}
                </option>
              </select>

              {soundSecondsLeft > 0 && (
                <button
                  type="button"
                  onClick={stopAudioAndTimer}
                  className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-amber-600 px-3.5 text-[13px] font-medium text-white whitespace-nowrap shrink-0 transition-colors hover:bg-amber-700"
                >
                  <Square className="h-3.5 w-3.5" />
                  หยุด ({soundSecondsLeft}s)
                </button>
              )}
            </>
          )}
        </div>
      </div>
      )}

      {simNoticeToast && (
        <div
          className={`${
            isStacked ? 'order-2 ' : ''
          }flex items-center justify-between gap-3 rounded-xl border border-sky-200 dark:border-sky-500/30 bg-sky-50 dark:bg-sky-950/45 px-4 py-2.5 text-xs font-medium text-sky-900 dark:text-sky-200`}
        >
          <span>{simNoticeToast}</span>
          <button
            type="button"
            onClick={() => setSimNoticeToast(null)}
            aria-label="ปิดข้อความสถานะจำลอง"
            className="rounded p-1 text-sky-700 dark:text-sky-300 hover:bg-sky-100 dark:hover:bg-sky-900/60"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {alertToast && (
        <div
          className={`${
            isStacked ? 'order-2 ' : ''
          }relative rounded-2xl border px-4 py-3.5 text-xs shadow-sm ${
            alertToast.side === 'ABOVE_50'
              ? 'border-emerald-500/35 bg-[#1b2836] text-slate-100'
              : 'border-rose-500/35 bg-[#1b2836] text-slate-100'
          }`}
        >
          <button
            type="button"
            onClick={() => setAlertToast(null)}
            aria-label="ปิดการแจ้งเตือน"
            className="absolute right-2.5 top-2.5 rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>

          <div className="flex items-end justify-between gap-4 pr-6">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="inline-flex flex-wrap items-center gap-2 border-b-2 border-white pb-1.5 font-bold text-[14px] text-white">
                <span
                  className={`inline-block h-3.5 w-3.5 shrink-0 rounded-full shadow-xs ${
                    alertToast.side === 'ABOVE_50'
                      ? 'bg-[#15e83a] shadow-[#15e83a]/50'
                      : 'bg-[#ff7e1a] shadow-[#ff7e1a]/50'
                  }`}
                />
                <span>
                  {alertToast.mode === 'sim' ? '[จำลอง] ' : ''}
                  {isM1
                    ? alertToast.side === 'ABOVE_50'
                      ? 'M1 BUY · CISD M30 + WPR > 50'
                      : 'M1 SELL · CISD M30 + WPR < 50'
                    : alertToast.side === 'ABOVE_50'
                    ? 'M5 BUY · CISD M30 + WPR(14)'
                    : 'M5 SELL · CISD M30 + WPR(14)'}{' '}
                  · {symbol}
                </span>
              </div>

              <div className="space-y-0.5 text-[12.5px] leading-snug text-slate-100">
                <div>
                  เงื่อนไข ({timeframe}):{' '}
                  {isM1
                    ? alertToast.side === 'ABOVE_50'
                      ? 'CISD M30 ขาขึ้น + ย่อ < 20 แล้วย้อนปิด > 50 (BUY)'
                      : 'CISD M30 ขาลง + เด้ง > 80 แล้วย้อนปิด < 50 (SELL)'
                    : alertToast.side === 'ABOVE_50'
                    ? 'CISD M30 ขาขึ้น + M5 WPR < 20 (-80) ย่อตัว (BUY)'
                    : 'CISD M30 ขาลง + M5 WPR > 80 (-20) เด้งตัว (SELL)'}
                </div>
                <div>ค่า WPR(14): {alertToast.stochK.toFixed(2)}</div>
                <div>เวลาปิดแท่ง : {alertToast.timeLabel} น.</div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 pt-0.5 text-[11px]">
                <span className="inline-flex items-center gap-1">
                  {alertToast.telegramDelivered ? (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5 text-sky-400" />
                      <span className="font-medium text-sky-300">
                        ส่งเข้า Telegram (8217822307) แล้ว
                      </span>
                    </>
                  ) : alertToast.telegramMissingToken ? (
                    <button
                      type="button"
                      onClick={onGoToTelegram}
                      className="inline-flex items-center gap-1 font-semibold text-rose-400 underline"
                    >
                      <AlertCircle className="h-3.5 w-3.5" />
                      ยังไม่ได้ใส่ Bot Token (คลิกเพื่อตั้งค่า Telegram)
                    </button>
                  ) : (
                    <span className="text-slate-400">
                      {alertToast.telegramError || 'กำลังส่งเข้า Telegram...'}
                    </span>
                  )}
                </span>
                <span className="text-slate-600">·</span>
                <span className="inline-flex items-center gap-1 text-slate-300">
                  <Smartphone className="h-3.5 w-3.5" />
                  {alertToast.mobileDelivered
                    ? 'เด้งแจ้งเตือนมือถือแล้ว'
                    : 'เสียงเตือน 10 วิทำงานแล้ว'}
                </span>
              </div>
            </div>

            <img
              src={`/api/assets/logo/${encodeURIComponent(symbol)}.png`}
              alt={symbol}
              className="h-16 w-16 shrink-0 rounded-full object-contain drop-shadow-md sm:h-20 sm:w-20"
            />
          </div>
        </div>
      )}

      {liveError && feedMode === 'live' && (
        <div
          className={`${
            isStacked ? 'order-2 ' : ''
          }rounded-lg border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-950/45 px-4 py-2.5 text-xs text-rose-800 dark:text-rose-200`}
        >
          {liveError}
        </div>
      )}

      {/* Dark Modern Chart Container + Williams' Percent Range (14) Sub-Pane */}
      <div className={isStacked ? 'order-1 flex flex-col' : undefined}>
      <div
        className={
          splitRole === 'combined_middle'
            ? 'flex flex-col rounded-none border border-t-0 border-slate-800/90 border-b border-b-slate-800 bg-[#0a101d] p-3 sm:p-4 text-slate-200 shadow-sm'
            : isCombinedBottom
            ? 'flex flex-col rounded-t-none rounded-b-2xl border border-t-0 border-slate-800/90 bg-[#0a101d] p-3 sm:p-4 text-slate-200 shadow-sm'
            : 'flex flex-col rounded-2xl border border-slate-800/90 bg-[#0a101d] p-3 sm:p-4 text-slate-200 shadow-sm'
        }
      >
        {/* Top Telemetry Header + Timeframe Trend Badge */}
        <div className="mb-2.5 flex items-start justify-between gap-2.5 border-b border-slate-800/75 px-1 pb-2.5 text-xs">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-sky-400">
                {symbol} · {timeframe} · WPR(14) ·{' '}
                <span className="text-[#c87ad6]">MA(20)</span>
              </span>
              <span
                className={`font-medium text-[11px] ${
                  effectiveM30Trend === 'BUY'
                    ? 'text-emerald-300'
                    : effectiveM30Trend === 'SELL'
                    ? 'text-orange-300'
                    : 'text-slate-400'
                }`}
              >
                ·{' '}
                {effectiveM30Trend === 'BUY'
                  ? isM1
                    ? 'M30 ขาขึ้น (รอย่อ < 20 ปิด > 50 BUY)'
                    : 'M30 ขาขึ้น (รอย่อ < 20 BUY)'
                  : effectiveM30Trend === 'SELL'
                  ? isM1
                    ? 'M30 ขาลง (รอเด้ง > 80 ปิด < 50 SELL)'
                    : 'M30 ขาลง (รอเด้ง > 80 SELL)'
                  : 'รอแนว M30 CISD'}
              </span>
              {!isM1 && m5SwingStructure && (
                <span
                  className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-semibold leading-none ${
                    m5SwingStructure.currentTrend === 'BUY'
                      ? 'border-emerald-400/35 bg-emerald-500/12 text-emerald-300'
                      : m5SwingStructure.currentTrend === 'SELL'
                      ? 'border-orange-400/35 bg-orange-500/12 text-orange-300'
                      : 'border-slate-700/80 bg-slate-800/70 text-slate-300'
                  }`}
                >
                  <span>
                    เทรน M5:{' '}
                    {m5SwingStructure.currentTrend === 'BUY'
                      ? 'ขาขึ้น (ปิด > High)'
                      : m5SwingStructure.currentTrend === 'SELL'
                      ? 'ขาลง (ปิด < Low)'
                      : 'รอปิดทะลุ'}
                  </span>
                </span>
              )}
            </div>
            {feedMode === 'live' ? (
              <div className="flex items-center gap-1.5 text-slate-300 tabular-nums">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    marketState === 'MARKET CLOSED'
                      ? 'bg-slate-500'
                      : 'bg-emerald-400 animate-pulse'
                  }`}
                />
                <span className="truncate">
                  {marketState === 'MARKET CLOSED'
                    ? 'ตลาดปิด (ล่าสุด)'
                    : feedProvider === 'xm_bridge'
                    ? `XM MT5 Bridge · สด 2 วิ${lastTickTime ? ` (${lastTickTime})` : ''}`
                    : feedProvider === 'cfd_ws'
                    ? `MT5 CFD${brokerSymbolLabel ? ` (${brokerSymbolLabel})` : ''} · สด 2 วิ${
                        lastTickTime ? ` (${lastTickTime})` : ''
                      }`
                    : `MT5 เรียลไทม์ · สด 2 วิ${lastTickTime ? ` (${lastTickTime})` : ''}`}
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 text-amber-300 tabular-nums">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    isPlaying ? 'bg-amber-400 animate-pulse' : 'bg-slate-500'
                  }`}
                />
                <span>
                  {isPlaying
                    ? `โหมดจำลอง (${Math.max(1, simTickStep)}/4 รอปิดแท่ง ${timeframe})`
                    : `โหมดจำลอง ${timeframe} WPR(14)`}
                </span>
              </div>
            )}

            {!isWebMode && feedMode === 'sim' && (
              <>
                <div className="font-mono text-[11px] tabular-nums">
                  {effectiveDisplaySide === 'BELOW_50' ? (
                    <span className="text-orange-400">
                      {isM1
                        ? 'สัญญาณล่าสุด: SELL (M30 ขาลง + เด้ง > 80 ย้อนปิด < 50) · รอเด้ง > 80 รอบใหม่'
                        : 'สัญญาณล่าสุด: SELL (M30 ขาลง + เด้ง > 80) · รอย่อ < -50 เพื่อรีเซ็ตรอบ'}
                    </span>
                  ) : effectiveDisplaySide === 'ABOVE_50' ? (
                    <span className="text-emerald-400">
                      {isM1
                        ? 'สัญญาณล่าสุด: BUY (M30 ขาขึ้น + ย่อ < 20 ย้อนปิด > 50) · รอย่อ < 20 รอบใหม่'
                        : 'สัญญาณล่าสุด: BUY (M30 ขาขึ้น + ย่อ < 20) · รอเด้ง > -50 เพื่อรีเซ็ตรอบ'}
                    </span>
                  ) : (
                    <span className="text-slate-400">
                      {isM1
                        ? 'รอ M1 WPR(14) ย่อ < 20 แล้วปิด > 50 (M30 ขาขึ้น) หรือเด้ง > 80 แล้วปิด < 50 (M30 ขาลง)'
                        : 'รอ M5 WPR(14) ย่อ < 20 (ตาม M30 ขาขึ้น) หรือเด้ง > 80 (ตาม M30 ขาลง)'}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-3 font-mono text-xs tabular-nums">
                  <span className="text-slate-400">{activeBar?.timeLabel || '--:--'}</span>
                  <span
                    className={`font-semibold transition-colors ${
                      tickFlash === 'up'
                        ? 'text-sky-300'
                        : tickFlash === 'down'
                        ? 'text-orange-400'
                        : 'text-slate-100'
                    }`}
                  >
                    C {activeBar ? activeBar.close.toFixed(spec.digits) : '—'}
                  </span>
                  <span
                    className={`font-semibold ${
                      activeStochVal !== null && activeStochVal < -50
                        ? 'text-orange-400'
                        : activeStochVal !== null && activeStochVal > -50
                        ? 'text-emerald-400'
                        : 'text-sky-400'
                    }`}
                  >
                    WPR(14) {activeStochVal !== null ? activeStochVal.toFixed(2) : '—'}
                  </span>
                  {activeBar?.stochSwitchSide && (
                    <span
                      className={`font-semibold ${
                        activeBar.stochSwitchSide === 'BELOW_50'
                          ? 'text-orange-400'
                          : 'text-emerald-400'
                      }`}
                    >
                      {activeBar.stochSwitchSide === 'BELOW_50'
                        ? isM1
                          ? 'สัญญาณ SELL (M30 + <50)'
                          : 'สัญญาณ SELL (M30 + >80)'
                        : isM1
                        ? 'สัญญาณ BUY (M30 + >50)'
                        : 'สัญญาณ BUY (M30 + <20)'}
                    </span>
                  )}
                </div>
              </>
            )}
          </div>

          {/* Top-Right Timeframe + Trend Badge */}
          <div className="flex shrink-0 items-center gap-2 pt-0.5">
            <span className="font-sans text-[20px] sm:text-[22px] font-bold leading-none tracking-tight text-amber-300">
              {timeframe}
            </span>
            {(!isM1 ? m5SwingStructure?.currentTrend === 'BUY' : effectiveDisplaySide === 'ABOVE_50') ? (
              <span className="inline-flex items-center gap-1 rounded-xl border border-emerald-400/45 bg-emerald-500/18 px-3 py-1.5 text-[13px] sm:text-sm font-bold leading-none text-emerald-300 shadow-[0_0_16px_-6px_rgba(52,211,153,0.45)]">
                <ArrowUp className="h-4 w-4 stroke-[2.5]" />
                <span>ขาขึ้น</span>
              </span>
            ) : (!isM1 ? m5SwingStructure?.currentTrend === 'SELL' : effectiveDisplaySide === 'BELOW_50') ? (
              <span className="inline-flex items-center gap-1 rounded-xl border border-orange-400/45 bg-orange-500/18 px-3 py-1.5 text-[13px] sm:text-sm font-bold leading-none text-orange-300 shadow-[0_0_16px_-6px_rgba(251,146,60,0.45)]">
                <ArrowDown className="h-4 w-4 stroke-[2.5]" />
                <span>ขาลง</span>
              </span>
            ) : (
              <span className="inline-flex items-center rounded-xl border border-slate-700/80 bg-slate-800/80 px-3 py-1.5 text-xs font-bold leading-none text-slate-300">
                รอแนว
              </span>
            )}
          </div>
        </div>

        {/* MT5 Zoom / Vertical Stretch / Free-Pan Toolbar */}
        <div className="mb-2 flex flex-wrap items-center gap-2 px-1">
          <div className="inline-flex items-center rounded-xl border border-slate-700/70 bg-[#111a2e] p-0.5 text-xs text-slate-200">
            <button
              type="button"
              onClick={() => applyHorizontalZoom(xZoom / 1.22)}
              aria-label={`ซูมออก ${timeframe}`}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 hover:bg-slate-800/80 hover:text-white active:scale-95 transition-colors"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => applyHorizontalZoom(DEFAULT_X_ZOOM)}
              title="รีเซ็ตซูมแนวนอน"
              className="px-2 text-[11px] font-medium text-slate-300 hover:text-white"
            >
              ซูม
            </button>
            <button
              type="button"
              onClick={() => applyHorizontalZoom(xZoom * 1.22)}
              aria-label={`ซูมเข้า ${timeframe}`}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 hover:bg-slate-800/80 hover:text-white active:scale-95 transition-colors"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="inline-flex items-center rounded-xl border border-slate-700/70 bg-[#111a2e] p-0.5 text-xs text-slate-200">
            <button
              type="button"
              onClick={() =>
                setYZoom((z) => Math.max(0.35, Number((z / 1.2).toFixed(3))))
              }
              aria-label={`ลดความสูงแนวตั้ง ${timeframe}`}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 hover:bg-slate-800/80 hover:text-white active:scale-95 transition-colors"
            >
              <Minimize2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setYZoom(1);
                setYShift(0);
              }}
              title="รีเซ็ต Auto แนวตั้ง"
              className={`px-2 text-[11px] font-medium transition-colors ${
                Math.abs(yZoom - 1) > 0.02 || Math.abs(yShift) > 0.01
                  ? 'text-sky-300 hover:text-sky-200'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              สูง
            </button>
            <button
              type="button"
              onClick={() =>
                setYZoom((z) => Math.min(4.0, Number((z * 1.2).toFixed(3))))
              }
              aria-label={`ขยายความสูงแนวตั้ง ${timeframe}`}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 hover:bg-slate-800/80 hover:text-white active:scale-95 transition-colors"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => setFreePanMode((v) => !v)}
            aria-pressed={freePanMode}
            className={`inline-flex h-9 items-center gap-1.5 rounded-xl border px-3 text-[11px] font-medium transition-colors ${
              freePanMode
                ? 'border-sky-400/60 bg-sky-500/20 text-sky-300'
                : 'border-slate-700/70 bg-[#111a2e] text-slate-200 hover:bg-slate-800/80'
            }`}
          >
            <ArrowUpDown className="h-3.5 w-3.5" />
            <span>เลื่อน ↕</span>
          </button>
        </div>

        {/* Dual-Pane Candlestick + Stoch(15,3,3) SVG + Pinned Draggable Right Price Axis */}
        <div className="flex w-full items-stretch">
          <div className="relative flex-1 min-w-0">
            {isPannedLeft && (
              <button
                type="button"
                onClick={handleJumpToLatest}
                className="absolute right-2 top-2 z-10 inline-flex items-center gap-1 rounded-lg border border-neutral-700 bg-neutral-900/95 px-2.5 py-1 text-[11px] font-semibold text-neutral-200 shadow-sm hover:bg-neutral-800"
              >
                ล่าสุด →
              </button>
            )}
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
                      const deltaShift =
                        dy / (svgGeomRef.current.plotInnerH * SVG_SCALE) / yZoomRef.current;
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
                syncVisibleViewportWindow(el);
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
              className={`relative w-full overflow-x-auto overscroll-x-contain will-change-scroll cursor-grab active:cursor-grabbing ${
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
                aria-label={`กราฟแท่งเทียน ${symbol} M5 พร้อม Williams' Percent Range (14)`}
              >
                <defs>
                  <clipPath id={priceClipId}>
                    <rect x={0} y={priceTopY} width={plotRight} height={priceH} />
                  </clipPath>
                  <clipPath id={`${priceClipId}-wpr-above50`}>
                    <rect
                      x={0}
                      y={stochTopY - 4}
                      width={plotRight}
                      height={Math.max(0, wprToY(-50) - (stochTopY - 4))}
                    />
                  </clipPath>
                  <clipPath id={`${priceClipId}-wpr-below50`}>
                    <rect
                      x={0}
                      y={wprToY(-50)}
                      width={plotRight}
                      height={Math.max(0, xAxisY - wprToY(-50) + 4)}
                    />
                  </clipPath>
                </defs>
                <rect x={0} y={0} width={svgW} height={totalH} fill="#0a101d" />

                {/* Batched Candlesticks + Subtle Price Gridlines + Close Arrows */}
                <g clipPath={`url(#${priceClipId})`}>
                  {priceTickRatios.map((ratio, idx) => {
                    const y = priceTopY + 12 + ratio * (priceH - 24);
                    return (
                      <line
                        key={`wpr-grid-${idx}`}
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
                  {candlePaths.bullWicksD && (
                    <path
                      d={candlePaths.bullWicksD}
                      fill="none"
                      stroke="#60a5fa"
                      strokeWidth="1"
                      shapeRendering="optimizeSpeed"
                    />
                  )}
                  {candlePaths.bearWicksD && (
                    <path
                      d={candlePaths.bearWicksD}
                      fill="none"
                      stroke="#94a3b8"
                      strokeWidth="1"
                      shapeRendering="optimizeSpeed"
                    />
                  )}
                  {candlePaths.bullBodiesD && (
                    <path
                      d={candlePaths.bullBodiesD}
                      fill="#3b82f6"
                      shapeRendering="optimizeSpeed"
                    />
                  )}
                  {candlePaths.bearBodiesD && (
                    <path
                      d={candlePaths.bearBodiesD}
                      fill="#cbd5e1"
                      shapeRendering="optimizeSpeed"
                    />
                  )}
                  {/* Moving Average (Period 20, Shift 0, Simple, Apply to Close) */}
                  {candlePaths.ma20PathD && (
                    <path
                      d={candlePaths.ma20PathD}
                      fill="none"
                      stroke="#b569c2"
                      strokeWidth="2.1"
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      opacity={0.94}
                      shapeRendering="geometricPrecision"
                    />
                  )}

                  {/* M5 Swing Low / Swing High Horizontal Structure Lines (Broken Strictly by Candle Close) */}
                  {!isM1 &&
                    visibleM5SwingSegments.map((seg) => {
                      const yLvl = priceToY(seg.level);
                      const x1 = plotLeft + 6 + seg.visStart * slotW + slotW * 0.15;
                      const rawX2 = plotLeft + 6 + seg.visEnd * slotW + slotW * 0.85;
                      const x2 = seg.isActive
                        ? Math.min(plotRight - 4, rawX2 + slotW * 2.5)
                        : rawX2;
                      const lineColor = seg.kind === 'swing_low' ? '#34d399' : '#fb923c';
                      return (
                        <line
                          key={seg.id}
                          x1={x1}
                          y1={yLvl}
                          x2={Math.max(x1 + 3, x2)}
                          y2={yLvl}
                          stroke={lineColor}
                          strokeWidth={seg.isActive ? '2.5' : '2.1'}
                          strokeLinecap="round"
                          opacity={seg.isActive ? 0.96 : 0.78}
                        />
                      );
                    })}

                  {/* M1 Indicator Signal Arrows (Strictly Aligned with CISD M30 Side) */}
                  {isM1 && m1ArrowPaths.buyArrowsD && (
                    <path
                      d={m1ArrowPaths.buyArrowsD}
                      fill="#34d399"
                      stroke="#0a101d"
                      strokeWidth="0.9"
                      strokeLinejoin="round"
                      shapeRendering="geometricPrecision"
                    />
                  )}
                  {isM1 && m1ArrowPaths.sellArrowsD && (
                    <path
                      d={m1ArrowPaths.sellArrowsD}
                      fill="#fb923c"
                      stroke="#0a101d"
                      strokeWidth="0.9"
                      strokeLinejoin="round"
                      shapeRendering="geometricPrecision"
                    />
                  )}

                  {hoveredIdx !== null && visibleBars[hoveredIdx] && (
                    <g>
                      <line
                        x1={plotLeft + 6 + hoveredIdx * slotW + slotW / 2}
                        y1={priceTopY}
                        x2={plotLeft + 6 + hoveredIdx * slotW + slotW / 2}
                        y2={priceTopY + priceH}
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

                  {/* Current Running Price Line */}
                  {latestFormingBar && (
                    <line
                      x1={plotLeft}
                      y1={latestCloseY}
                      x2={svgW}
                      y2={latestCloseY}
                      stroke="#64748b"
                      strokeWidth="1"
                      opacity={0.8}
                    />
                  )}
                </g>

                {/* Minimal Separator between Price Pane & Williams' Percent Range (14) Pane */}
                <line
                  x1={plotLeft}
                  y1={stochTopY - 4}
                  x2={plotRight}
                  y2={stochTopY - 4}
                  stroke="#1e293b"
                  strokeWidth="1"
                />

                {/* WPR Levels: -20, -50, -80 Clean Slate Dashed Lines */}
                {[-20, -50, -80].map((level) => {
                  const yLvl = wprToY(level);
                  const isMid = level === -50;
                  return (
                    <line
                      key={`wpr-lvl-${level}`}
                      x1={plotLeft}
                      y1={yLvl}
                      x2={plotRight}
                      y2={yLvl}
                      stroke={isMid ? '#94a3b8' : '#475569'}
                      strokeWidth={isMid ? '1.3' : '1.1'}
                      strokeDasharray={isMid ? '5 4' : '3 4'}
                      opacity={isMid ? 0.72 : 0.62}
                    />
                  );
                })}

                {/* Closed Bars WPR(14) Line: Mint-Emerald (> -50) & Coral-Orange (< -50) */}
                {wprClosedAndForming.closedPoints && (
                  <>
                    <g clipPath={`url(#${priceClipId}-wpr-above50)`}>
                      <polyline
                        fill="none"
                        stroke="#34d399"
                        strokeWidth="2.3"
                        strokeLinejoin="round"
                        strokeLinecap="round"
                        points={wprClosedAndForming.closedPoints}
                      />
                    </g>
                    <g clipPath={`url(#${priceClipId}-wpr-below50)`}>
                      <polyline
                        fill="none"
                        stroke="#fb923c"
                        strokeWidth="2.3"
                        strokeLinejoin="round"
                        strokeLinecap="round"
                        points={wprClosedAndForming.closedPoints}
                      />
                    </g>
                  </>
                )}

                {/* Forming (Unclosed) Tip Segment */}
                {wprClosedAndForming.formingSegment && (
                  <line
                    x1={wprClosedAndForming.formingSegment.x1}
                    y1={wprClosedAndForming.formingSegment.y1}
                    x2={wprClosedAndForming.formingSegment.x2}
                    y2={wprClosedAndForming.formingSegment.y2}
                    stroke="#c084fc"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                  />
                )}

                {/* Closed Extreme Markers: High-Contrast Rose (>80) & Electric Cyan (<20) */}
                {wprClosedAndForming.above20GlowD && (
                  <path
                    d={wprClosedAndForming.above20GlowD}
                    fill="#f43f5e"
                    opacity={0.34}
                    shapeRendering="geometricPrecision"
                  />
                )}
                {wprClosedAndForming.below80GlowD && (
                  <path
                    d={wprClosedAndForming.below80GlowD}
                    fill="#22d3ee"
                    opacity={0.34}
                    shapeRendering="geometricPrecision"
                  />
                )}
                {wprClosedAndForming.extremeBezelD && (
                  <path
                    d={wprClosedAndForming.extremeBezelD}
                    fill="#0a101d"
                    shapeRendering="geometricPrecision"
                  />
                )}
                {wprClosedAndForming.above20RingD && (
                  <path
                    d={wprClosedAndForming.above20RingD}
                    fill="#f43f5e"
                    shapeRendering="geometricPrecision"
                  />
                )}
                {wprClosedAndForming.below80RingD && (
                  <path
                    d={wprClosedAndForming.below80RingD}
                    fill="#22d3ee"
                    shapeRendering="geometricPrecision"
                  />
                )}
                {wprClosedAndForming.extremeCoreD && (
                  <path
                    d={wprClosedAndForming.extremeCoreD}
                    fill="#ffffff"
                    shapeRendering="geometricPrecision"
                  />
                )}

                {/* Hover vertical line inside WPR pane + Precomputed X-axis ticks */}
                {hoveredIdx !== null && visibleBars[hoveredIdx] && (
                  <line
                    x1={plotLeft + 6 + hoveredIdx * slotW + slotW / 2}
                    y1={stochTopY}
                    x2={plotLeft + 6 + hoveredIdx * slotW + slotW / 2}
                    y2={xAxisY}
                    stroke="#475569"
                    strokeWidth="1"
                    strokeDasharray="3 3"
                  />
                )}
                {xTicks.map((t) => (
                  <g key={t.key}>
                    <line
                      x1={t.xCenter}
                      y1={xAxisY}
                      x2={t.xCenter}
                      y2={xAxisY + 4}
                      stroke="#334155"
                      strokeWidth="1"
                    />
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

                {/* Bottom X-axis line */}
                <line
                  x1={plotLeft}
                  y1={xAxisY}
                  x2={plotRight}
                  y2={xAxisY}
                  stroke="#1e293b"
                  strokeWidth="1"
                />
              </svg>
            </div>
          </div>

          {/* Pinned Right Price Scale + Stoch 80/20 Scale (Draggable Vertical Stretch + Double-Tap Auto Reset) */}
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
                    if (pendingYZoomRef.current !== null) {
                      setYZoom(pendingYZoomRef.current);
                    }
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
            aria-label={`แถบราคา ${symbol} ${timeframe} ลากขึ้น-ลงเพื่อยืดหดแนวตั้ง แตะ 2 ครั้งเพื่อรีเซ็ต Auto`}
            aria-valuemin={35}
            aria-valuemax={400}
            aria-valuenow={Math.round(yZoom * 100)}
          >
            <rect x={0} y={0} width={priceAxisSvgW} height={totalH} fill="#0a101d" />
            <line
              x1={0.5}
              y1={priceTopY}
              x2={0.5}
              y2={xAxisY}
              stroke="#1e293b"
              strokeWidth="1"
            />
            <line
              x1={0}
              y1={stochTopY - 4}
              x2={priceAxisSvgW}
              y2={stochTopY - 4}
              stroke="#1e293b"
              strokeWidth="1"
            />
            <line
              x1={0}
              y1={xAxisY}
              x2={priceAxisSvgW}
              y2={xAxisY}
              stroke="#1e293b"
              strokeWidth="1"
            />

            {priceTickRatios.map((ratio, idx) => {
              const y = priceTopY + 12 + ratio * (priceH - 24);
              const priceVal =
                chartMetrics.priceTop -
                ratio * (chartMetrics.priceTop - chartMetrics.priceBottom);
              return (
                <g key={`m1-p-tick-${idx}`}>
                  <line
                    x1={0}
                    y1={y}
                    x2={4.5}
                    y2={y}
                    stroke="#334155"
                    strokeWidth="1"
                  />
                  <text
                    x={7.5}
                    y={y + 4}
                    fontSize="12"
                    fill="#94a3b8"
                    className="font-mono tabular-nums"
                  >
                    {priceVal.toFixed(spec.digits)}
                  </text>
                </g>
              );
            })}

            {latestFormingBar && (
              <g
                transform={`translate(1, ${Math.min(
                  Math.max(latestCloseY - 12, priceTopY + 4),
                  priceH - 36
                )})`}
              >
                <rect
                  x={0}
                  y={0}
                  width={priceAxisSvgW - 3}
                  height={32}
                  rx={3}
                  fill="#172338"
                  stroke="#3b5278"
                  strokeWidth="0.9"
                />
                <text
                  x={5}
                  y={13.5}
                  fontSize="12"
                  fontWeight="600"
                  fill="#f8fafc"
                  className="font-mono tabular-nums"
                >
                  {latestFormingBar.close.toFixed(spec.digits)}
                </text>
                {feedMode === 'live' ? (
                  <LiveWprCountdownText bucketSeconds={bucketSeconds} />
                ) : (
                  <text
                    x={5}
                    y={27}
                    fontSize="11.5"
                    fill="#e2e8f0"
                    className="font-mono tabular-nums"
                  >
                    {isPlaying
                      ? `00:${String(Math.max(1, 4 - simTickStep) * 3).padStart(2, '0')}`
                      : 'SIM'}
                  </text>
                )}
              </g>
            )}

            {[-20, -50, -80].map((level) => {
              const yLvl = wprToY(level);
              const isMid = level === -50;
              return (
                <text
                  key={`wpr-axis-${level}`}
                  x={7.5}
                  y={yLvl + 3.5}
                  fontSize="11"
                  fontWeight={isMid ? '600' : '500'}
                  fill={isMid ? '#cbd5e1' : '#64748b'}
                  className="font-mono tabular-nums"
                >
                  {level.toFixed(2)}
                </text>
              );
            })}
          </svg>
        </div>
      </div>
      </div>

      {/* Bottom Alert Status Card matching reference screenshot (Studio/sim mode only; hidden on live web) */}
      {!isWebMode && (alertsDisabled ? (
        <div
          className={`${
            isStacked ? 'order-4 ' : ''
          }rounded-2xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] p-4 sm:p-5 flex items-start gap-3`}
        >
          <span className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full bg-sky-500" />
          <div>
            <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              หน้ากราฟ {symbol} {timeframe} (ดูกราฟอย่างเดียว · ไม่ส่งแจ้งเตือน)
            </p>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {`ปิดเสียงเตือน, Telegram และ Push Notification สำหรับ ${symbol} ${timeframe} แล้ว`}
            </p>
          </div>
        </div>
      ) : (
      <div
        className={`${
          isStacked ? 'order-4 ' : ''
        }rounded-2xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] p-4 sm:p-5 space-y-4`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-base font-semibold text-slate-900 dark:text-slate-100">
            <Smartphone className="h-4 w-4 text-slate-700 dark:text-slate-300" />
            <span>
              แจ้งเตือน CISD M30 + {isM1 ? 'WPR 50' : 'ย่อตัว WPR(14)'} · {symbol} ({timeframe})
            </span>
          </div>
          <span className="font-mono text-xs font-medium text-slate-500 dark:text-slate-400">
            {feedMode === 'live' ? `Live ${timeframe}` : `Sim ${timeframe}`}
          </span>
        </div>

        {/* Dark Alert Status Box */}
        <div className="rounded-xl bg-[#0d1629] dark:bg-[#080d1a] dark:border dark:border-slate-800 px-4 py-4 text-sm leading-relaxed text-slate-200">
          {latestAlertBanner ? (
            latestAlertBanner
          ) : feedMode === 'live' ? (
            effectiveM30Trend === 'BUY' ? (
              isM1 ? (
                'M30 CISD ปัจจุบัน: ขาขึ้น (BUY) — รอ M1 WPR(14) ย่อลง < -80 (20) แล้วย้อนปิด > -50 (สูงกว่า 50) เพื่อแจ้งเตือน BUY'
              ) : (
                'M30 CISD ปัจจุบัน: ขาขึ้น (BUY) — รอ M5 WPR(14) ย่อลงมาปิด < -80 (ต่ำกว่า 20) เพื่อแจ้งเตือน BUY (ย้อนผ่าน -50 ก่อนเตือนรอบถัดไป)'
              )
            ) : effectiveM30Trend === 'SELL' ? (
              isM1 ? (
                'M30 CISD ปัจจุบัน: ขาลง (SELL) — รอ M1 WPR(14) เด้งขึ้น > -20 (80) แล้วย้อนปิด < -50 (ต่ำกว่า 50) เพื่อแจ้งเตือน SELL'
              ) : (
                'M30 CISD ปัจจุบัน: ขาลง (SELL) — รอ M5 WPR(14) เด้งขึ้นมาปิด > -20 (สูงกว่า 80) เพื่อแจ้งเตือน SELL (ย้อนผ่าน -50 ก่อนเตือนรอบถัดไป)'
              )
            ) : isM1 ? (
              'กำลังรอแนว CISD M30 และสัญญาณ M1 WPR(14) ย่อ < 20 ย้อนปิด > 50 (ขาขึ้น) / เด้ง > 80 ย้อนปิด < 50 (ขาลง)'
            ) : (
              'กำลังรอแนว CISD M30 และสัญญาณ M5 WPR(14) ย่อตัว < 20 (ขาขึ้น) / > 80 (ขาลง)'
            )
          ) : isM1 ? (
            'โหมดจำลอง M1 CISD M30 + WPR 50 — สลับทิศ M30 จำลอง หรือกดทดสอบ BUY / SELL เพื่อดูการย่อแล้วย้อนปิดผ่าน 50'
          ) : (
            'โหมดจำลอง M5 CISD M30 + WPR(14) — สลับทิศ M30 จำลอง หรือกดทดสอบ BUY / SELL เพื่อดูการย่อตัวแจ้งเตือนทันที'
          )}
        </div>

        {/* Server Auto-Monitor Toggle */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <Radio
              className={`h-4 w-4 shrink-0 ${
                serverStochEnabled ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400 dark:text-slate-500'
              }`}
            />
            <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
              เซิร์ฟเวอร์เฝ้ากราฟ {symbol} {timeframe} WPR(14) อัตโนมัติ
            </span>
          </div>

          <button
            type="button"
            disabled={togglingServerMonitor}
            onClick={() => void handleToggleServerMonitor()}
            className={`shrink-0 text-xs font-semibold transition-colors disabled:opacity-50 ${
              serverStochEnabled
                ? 'text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
            }`}
          >
            {togglingServerMonitor
              ? 'กำลังสลับ...'
              : serverStochEnabled
              ? 'กำลังทำงาน'
              : 'พักชั่วคราว'}
          </button>
        </div>

        {/* Blue Mobile Push CTA */}
        <button
          type="button"
          disabled={mobileNotifyBusy}
          onClick={() => void handleEnableMobileNotify()}
          className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-60"
        >
          <Bell className="h-4 w-4 shrink-0" />
          {mobileNotifyBusy
            ? 'กำลังเชื่อมต่อแจ้งเตือนเข้ามือถือ...'
            : mobileNotifyReady
            ? 'รับแจ้งเตือนเข้ามือถือ (เปิดอยู่ · กดทดสอบ)'
            : 'รับแจ้งเตือนเข้ามือถือ (ไม่ต้องลงแอป)'}
        </button>

        {mobileNotifySuccess && (
          <div className="flex items-center gap-2 rounded-lg border border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/45 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span>{mobileNotifySuccess}</span>
          </div>
        )}

        {mobileNotifyHint && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-950/45 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
            <span>{mobileNotifyHint}</span>
            {typeof window !== 'undefined' && window.self !== window.top && (
              <a
                href={window.location.href}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-7 items-center rounded-md bg-amber-600 px-2.5 text-[11px] font-semibold text-white hover:bg-amber-700"
              >
                เปิดเต็มจอในแท็บใหม่
              </a>
            )}
          </div>
        )}

        {/* Telegram Connection Row */}
        <div className="space-y-2 pt-0.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-slate-500 dark:text-slate-400">Telegram:</span>
              <span
                className={`font-semibold ${
                  !effectiveTelegramConfigured
                    ? 'text-amber-700 dark:text-amber-400'
                    : serverTelegramSenderEnabled
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {!effectiveTelegramConfigured
                  ? 'ยังไม่ใส่ Bot Token (แชท 8217822307)'
                  : !serverTelegramSenderEnabled
                  ? 'ปิดส่งจากเครื่องนี้แล้ว (กันซ้ำ)'
                  : serverTelegramMode === 'always'
                  ? 'เชื่อมต่อแล้ว (ส่งทุกสัญญาณ)'
                  : 'เชื่อมต่อแล้ว (สำรอง)'}
              </span>
              {serverLabel && (
                <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:text-slate-300">
                  {serverLabel}
                </span>
              )}
            </div>

            <div className="flex items-center gap-3">
              {effectiveTelegramConfigured && (
                <button
                  type="button"
                  disabled={togglingTelegramSender}
                  onClick={() => void handleToggleTelegramSender()}
                  className={`inline-flex h-7 items-center rounded-md border px-2.5 text-[11px] font-semibold transition-colors disabled:opacity-50 ${
                    serverTelegramSenderEnabled
                      ? 'border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-950/45 text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/60'
                      : 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/45 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/60'
                  }`}
                >
                  {togglingTelegramSender
                    ? 'กำลังสลับ...'
                    : serverTelegramSenderEnabled
                    ? 'ปิดส่งจากเครื่องนี้'
                    : 'เปิดส่งจากเครื่องนี้'}
                </button>
              )}

              <button
                type="button"
                onClick={onGoToTelegram}
                className="inline-flex items-center gap-1 font-semibold text-blue-600 dark:text-blue-400 hover:underline"
              >
                <Send className="h-3.5 w-3.5" />
                ตั้งค่า Telegram
              </button>
            </div>
          </div>

          {effectiveTelegramConfigured && serverTelegramSenderEnabled && serverGithubSyncActive && (
            <p className="rounded-lg border border-amber-200/80 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-950/40 px-3 py-2 text-[11px] leading-relaxed text-amber-900 dark:text-amber-200">
              พบการซิงค์โค้ดขึ้น GitHub/Render อยู่ — หากเปิดเซิร์ฟเวอร์อื่น (เช่น Render หรือลิงก์แชร์) ใช้ Bot Token เดียวกันพร้อมกัน แนะนำกด <strong>&ldquo;ปิดส่งจากเครื่องนี้&rdquo;</strong> เพื่อป้องกันข้อความเข้า Telegram ซ้ำ 2 เด้ง
            </p>
          )}

          {effectiveTelegramConfigured && !serverTelegramSenderEnabled && (
            <p className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/70 px-3 py-2 text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
              เครื่องนี้ ({serverLabel || 'AI Studio'}) ปิดการส่งเข้า Telegram แล้ว — หากใน Telegram ยังมีข้อความเด้งซ้ำหรือขึ้นหัวข้อเก่า (เช่น ท่า T01) แปลว่ายังมีเซิร์ฟเวอร์ตัวอื่น (เช่น ลิงก์แชร์ Shared Link เก่า หรือ Render อีกตัว) ถือ Bot Token เดิมอยู่ แนะนำกด <strong>/revoke</strong> ขอ Token ใหม่ใน @BotFather แล้วนำมาใส่เฉพาะเซิร์ฟเวอร์หลักตัวเดียวครับ
            </p>
          )}
        </div>

        {/* Secondary Channel: ntfy */}
        <details className="border-t border-slate-100 dark:border-slate-800 pt-3 text-xs text-slate-600 dark:text-slate-400">
          <summary className="cursor-pointer select-none font-medium text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100">
            ช่องทางเสริม: ntfy (เลือกเสียง 10 วิได้)
          </summary>
          <div className="mt-3 space-y-2.5">
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                type="text"
                value={ntfyTopic}
                onChange={(e) => setNtfyTopic(e.target.value)}
                placeholder="เช่น us100-m5-wpr14"
                className="h-9 flex-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 font-mono text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-600 focus:outline-none"
              />
              <button
                type="button"
                disabled={ntfySaving}
                onClick={() => void handleSaveAndTestNtfy()}
                className="inline-flex h-9 shrink-0 items-center justify-center rounded-lg bg-slate-900 dark:bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-slate-800 dark:hover:bg-blue-700 disabled:opacity-50"
              >
                {ntfySaving ? 'กำลังส่ง...' : 'บันทึก & ทดสอบ ntfy'}
              </button>
            </div>
            {ntfyFeedback && (
              <p
                className={
                  ntfyFeedback.type === 'ok'
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-rose-700 dark:text-rose-400'
                }
              >
                {ntfyFeedback.text}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
              <span>
                {serverSubscribersCount > 0
                  ? `อุปกรณ์รับ Web Push เชื่อมต่ออยู่ ${serverSubscribersCount} เครื่อง`
                  : isM1
                  ? 'แจ้งเตือนทันทีเมื่อ M1 WPR(14) ย่อ < 20 ปิด > 50 (M30 ขาขึ้น) หรือเด้ง > 80 ปิด < 50 (M30 ขาลง)'
                  : 'แจ้งเตือนทันทีเมื่อ M5 WPR(14) ย่อตัว < 20 (ตาม M30 ขาขึ้น) หรือ > 80 (ตาม M30 ขาลง)'}
              </span>
              {serverLastCheckedAt && (
                <span className="font-mono tabular-nums">
                  สแกนล่าสุด{' '}
                  {new Date(serverLastCheckedAt).toLocaleTimeString('th-TH', {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false,
                    timeZone: 'Asia/Bangkok',
                  })}
                </span>
              )}
            </div>
          </div>
        </details>
      </div>
      ))}
    </section>
  );
};
