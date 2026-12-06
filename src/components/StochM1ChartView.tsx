import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDownRight,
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
  type StochM1Bar,
  type StochSide,
  updateFormingBarWprOnly,
} from '../lib/stochDetector';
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

export type StochM1DirectionFilter = 'both' | 'over80_only' | 'under20_only';

interface StochM1ChartViewProps {
  customPrefix: string;
  onSignalDetected: (record: SignalLogRecord) => void;
  onGoToTelegram: () => void;
  telegramSyncedReady?: boolean | null;
  isWebMode?: boolean;
  splitRole?: 'combined_bottom';
  symbol?: TradingSymbol;
  disableAlerts?: boolean;
}

export interface T01StateSnapshot {
  activeBias: 'BUY' | 'SELL' | null;
  biasBarIso: string | null;
  biasCloseIso: string | null;
  biasCisdLevel: number | null;
  waitingReset: boolean;
  roundCount: number;
  lastAlertBarIso: string | null;
  m15StandaloneAlerts: boolean;
}

interface LiveStochFeedResponse {
  symbol: TradingSymbol;
  timeframe: 'M1';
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
  t01State?: T01StateSnapshot;
}

interface StochAlertToast {
  id: string;
  mode: 'live' | 'sim';
  side: StochSide;
  stochK: number;
  price: number;
  cisdLevel: number | null;
  t01Round: number;
  timeLabel: string;
  telegramDelivered: boolean;
  telegramMissingToken: boolean;
  telegramError?: string;
  mobileDelivered: boolean;
}

const m1AxisDateFormatter = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'Asia/Bangkok',
});

function formatM1AxisDate(timestampIso: string): string {
  const dt = new Date(timestampIso);
  if (Number.isNaN(dt.getTime())) return '';
  const parts = m1AxisDateFormatter.formatToParts(dt);
  const day = parts.find((p) => p.type === 'day')?.value || '';
  const month = parts.find((p) => p.type === 'month')?.value || '';
  const hour = parts.find((p) => p.type === 'hour')?.value || '';
  const minute = parts.find((p) => p.type === 'minute')?.value || '';
  return `${day} ${month} ${hour}:${minute}`;
}

function formatM1Countdown(): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const remaining = 60 - (nowSec % 60);
  return `00:${String(remaining === 60 ? 0 : remaining).padStart(2, '0')}`;
}

const LiveM1CountdownText: React.FC = React.memo(() => {
  const [text, setText] = useState<string>(() => formatM1Countdown());
  useEffect(() => {
    setText(formatM1Countdown());
    const id = window.setInterval(() => {
      const next = formatM1Countdown();
      setText((prev) => (prev === next ? prev : next));
    }, 1000);
    return () => window.clearInterval(id);
  }, []);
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
});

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
  disableAlerts = false,
}) => {
  const isCombinedBottom = splitRole === 'combined_bottom';
  const alertsDisabled = Boolean(disableAlerts);
  const spec = SYMBOL_SPECS[symbol];

  const [feedMode, setFeedMode] = useState<'live' | 'sim'>('live');
  const [directionFilter, setDirectionFilter] = useState<StochM1DirectionFilter>('both');
  const [seriesState, setSeriesState] = useState(() =>
    generateInitialStochM1Series(symbol)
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
  const [t01State, setT01State] = useState<T01StateSnapshot | null>(null);

  // Sim mode Step 1 (M15 CISD bias) & Rule 1/Rule 2 state
  const [simBias, setSimBias] = useState<'BUY' | 'SELL'>('BUY');
  const [simWaitingReset, setSimWaitingReset] = useState<boolean>(false);
  const [simRoundCount, setSimRoundCount] = useState<number>(0);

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
  const lastKnownClosedIsoRef = useRef<string | undefined>(undefined);
  const activeLiveSideRef = useRef<StochSide | null>(null);
  const t01StateRef = useRef<T01StateSnapshot | null>(null);
  const liveWaitingResetRef = useRef<boolean>(false);
  const liveBiasBarIsoRef = useRef<string | null>(null);
  const pendingClientAlertUntilMsRef = useRef<number>(0);
  const isFetchingLiveRef = useRef<boolean>(false);
  const onSignalDetectedRef = useRef(onSignalDetected);
  onSignalDetectedRef.current = onSignalDetected;
  const simBiasRef = useRef<'BUY' | 'SELL'>(simBias);
  simBiasRef.current = simBias;
  const simWaitingResetRef = useRef<boolean>(simWaitingReset);
  simWaitingResetRef.current = simWaitingReset;
  const simRoundCountRef = useRef<number>(simRoundCount);
  simRoundCountRef.current = simRoundCount;
  const prevRolloverBucketRef = useRef<number | null>(null);
  const fetchLiveStochFnRef = useRef<
    (opts?: { updateChart?: boolean; fresh?: boolean; showSpinner?: boolean }) => Promise<void>
  >(async () => {});
  const barsRef = useRef<StochM1Bar[]>(seriesState.bars);
  barsRef.current = seriesState.bars;

  useEffect(() => {
    const id = window.setInterval(() => {
      if (feedMode === 'live') {
        const currBucket = Math.floor(Date.now() / 60000);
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
  }, [feedMode]);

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
      if (typeof data.stochM1Enabled === 'boolean') {
        setServerStochEnabled(data.stochM1Enabled);
      }
      if (data.stochM1LastSide === 'OVER_80' || data.stochM1LastSide === 'UNDER_20') {
        setServerLastSide(data.stochM1LastSide);
        activeLiveSideRef.current = data.stochM1LastSide;
      } else if (data.stochM1LastSide === null) {
        setServerLastSide(null);
      }
      if (typeof data.stochM1LastAlertBarIso === 'string' || data.stochM1LastAlertBarIso === null) {
        setServerLastAlertBarIso(data.stochM1LastAlertBarIso);
      }
      if (data.t01State) {
        const nextT01 = data.t01State as T01StateSnapshot;
        t01StateRef.current = nextT01;
        setT01State(nextT01);
        if (liveBiasBarIsoRef.current !== nextT01.biasBarIso) {
          liveBiasBarIsoRef.current = nextT01.biasBarIso;
          liveWaitingResetRef.current = nextT01.waitingReset;
          pendingClientAlertUntilMsRef.current = 0;
        } else if (nextT01.waitingReset || Date.now() >= pendingClientAlertUntilMsRef.current) {
          liveWaitingResetRef.current = nextT01.waitingReset;
        }
      }
      if (
        data.stochM1Direction === 'both' ||
        data.stochM1Direction === 'over80_only' ||
        data.stochM1Direction === 'under20_only'
      ) {
        setDirectionFilter(data.stochM1Direction);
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
  }, [symbol]);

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
      t01Round = 1,
      cisdLevel: number | null = null,
      skipServerNotify = false
    ) => {
      if (alertsDisabled) return;
      const signal: 'BUY' | 'SELL' = side === 'OVER_80' ? 'SELL' : 'BUY';
      const condLabel =
        signal === 'BUY'
          ? 'M15 CISD ขาขึ้น + M1 WPR(70) ปิด < -80'
          : 'M15 CISD ขาลง + M1 WPR(70) ปิด > -20';
      const roundTag = t01Round > 0 ? ` รอบ ${t01Round}` : '';

      trigger10sSound(signal);

      setLatestAlertBanner(
        `${mode === 'sim' ? '[จำลอง] ' : ''}${symbol} · ${signal === 'BUY' ? '🟢 WPR ปิด -80' : '🔴 WPR ปิด -20'} (${signal}${roundTag}) · ${condLabel} (${stochK.toFixed(
          2
        )}) · ปิด ${closePrice.toFixed(spec.digits)} (${timeLabel})`
      );

      const toastId = `stoch-${mode}-${timestampIso}-${Date.now()}`;
      setSimNoticeToast(null);
      setAlertToast({
        id: toastId,
        mode,
        side,
        stochK,
        price: closePrice,
        cisdLevel,
        t01Round,
        timeLabel,
        telegramDelivered: false,
        telegramMissingToken: false,
        mobileDelivered: false,
      });

      void dispatchMobileSignalNotification({
        symbol,
        timeframe: 'M1',
        strategy: 'STOCH',
        signal,
        aoPrev: 0,
        aoCurr: 0,
        price: closePrice,
        cisdLevel,
        stochK,
        t01Round,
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
        id: `T01-M1-${symbol}-${timestampIso}-${signal}-R${t01Round}`,
        timestamp: timeStr,
        symbol,
        timeframe: 'M1',
        signal,
        aoPrev: signal === 'SELL' ? -20 : -80,
        aoCurr: stochK,
        price: closePrice,
        pushStatus: mode === 'live' ? `ท่า T01${roundTag}` : `จำลอง T01${roundTag}`,
        note: `${condLabel} (${stochK.toFixed(2)})`,
        syncedToSheet: false,
      });
    },
    [alertsDisabled, customPrefix, spec.digits, symbol, trigger10sSound]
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
          `/api/market/stoch?symbol=${encodeURIComponent(symbol)}${freshParam}`
        );
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          throw new Error(errBody.error || 'ดึงข้อมูลกราฟจริง M1 WPR(70) ไม่สำเร็จ');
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
          if (data.serverLastSide !== undefined) {
            setServerLastSide(data.serverLastSide);
            if (activeLiveSideRef.current === null && data.serverLastSide !== null) {
              activeLiveSideRef.current = data.serverLastSide;
            }
          }
          if (data.serverLastAlertBarIso !== undefined) {
            setServerLastAlertBarIso(data.serverLastAlertBarIso);
          }
          if (data.t01State) {
            setT01State(data.t01State);
            t01StateRef.current = data.t01State;
            if (liveBiasBarIsoRef.current !== data.t01State.biasBarIso) {
              liveBiasBarIsoRef.current = data.t01State.biasBarIso;
              liveWaitingResetRef.current = data.t01State.waitingReset;
              pendingClientAlertUntilMsRef.current = 0;
            } else if (
              data.t01State.waitingReset ||
              Date.now() >= pendingClientAlertUntilMsRef.current
            ) {
              liveWaitingResetRef.current = data.t01State.waitingReset;
            }
          }
        }

        // Closed bar is ALWAYS bars[length - 2]; also check [length - 3] if rollover skipped quickly
        const latestClosedBar = data.bars[data.bars.length - 2];
        const priorClosedBar = data.bars[data.bars.length - 3];
        const currT01 = data.t01State ?? t01StateRef.current;

        if (latestClosedBar) {
          const prevClosedIso = lastKnownClosedIsoRef.current;
          lastKnownClosedIsoRef.current = latestClosedBar.timestampIso;
          const isInitialSync = prevClosedIso === undefined;
          const isJustClosed = !isInitialSync && prevClosedIso !== latestClosedBar.timestampIso;

          // Step 1 + Step 2 ท่า T01: only evaluate M1 closed bars strictly AFTER M15 CISD close
          if (!alertsDisabled && !isInitialSync && currT01 && currT01.activeBias) {
            const activeBias = currT01.activeBias;
            const biasCloseMs = currT01.biasCloseIso
              ? new Date(currT01.biasCloseIso).getTime()
              : 0;
            const candidates = isJustClosed
              ? [priorClosedBar, latestClosedBar]
              : [latestClosedBar];

            for (const closedBar of candidates) {
              if (!closedBar || closedBar.stochK === null) continue;
              const barCloseMs = new Date(closedBar.timestampIso).getTime() + 60000;
              const closeAgeMin = (Date.now() - barCloseMs) / 60000;
              if (closeAgeMin < -0.5 || closeAgeMin > 2.0) continue;
              if (biasCloseMs > 0 && barCloseMs <= biasCloseMs) continue;

              const serverAlreadyAlertedThisBar =
                currT01.lastAlertBarIso === closedBar.timestampIso;

              if (activeBias === 'BUY') {
                // Rule 1 reset: M1 WPR(70) bounced > -20 silently resets cycle for Round 2 < -80
                if (closedBar.stochK > -20 && !serverAlreadyAlertedThisBar) {
                  liveWaitingResetRef.current = false;
                  continue;
                }

                if (closedBar.stochK < -80) {
                  const shouldTrigger =
                    (isJustClosed && serverAlreadyAlertedThisBar) ||
                    (!liveWaitingResetRef.current && !serverAlreadyAlertedThisBar);
                  if (!shouldTrigger) continue;

                  const key = `T01-M1-${symbol}-${closedBar.timestampIso}-BUY-${currT01.biasBarIso || ''}`;
                  if (
                    alertedLiveBarsRef.current.has(key) ||
                    globalAlertedLiveBarKeys.has(key)
                  ) {
                    continue;
                  }

                  liveWaitingResetRef.current = true;
                  pendingClientAlertUntilMsRef.current = Date.now() + 5000;
                  activeLiveSideRef.current = 'UNDER_20';
                  setServerLastSide('UNDER_20');

                  const dirMatch =
                    directionFilter === 'both' || directionFilter === 'under20_only';
                  if (dirMatch) {
                    alertedLiveBarsRef.current.add(key);
                    markGlobalAlertedLiveBarKey(key);
                    const displayRound = serverAlreadyAlertedThisBar
                      ? Math.max(1, currT01.roundCount)
                      : currT01.roundCount + 1;
                    emitStochAlert(
                      'UNDER_20',
                      closedBar.stochK,
                      closedBar.close,
                      closedBar.timeLabel,
                      closedBar.timestampIso,
                      'live',
                      displayRound,
                      currT01.biasCisdLevel,
                      serverAlreadyAlertedThisBar
                    );
                  }
                }
              } else if (activeBias === 'SELL') {
                // Rule 1 reset: M1 WPR(70) dipped < -80 silently resets cycle for Round 2 > -20
                if (closedBar.stochK < -80 && !serverAlreadyAlertedThisBar) {
                  liveWaitingResetRef.current = false;
                  continue;
                }

                if (closedBar.stochK > -20) {
                  const shouldTrigger =
                    (isJustClosed && serverAlreadyAlertedThisBar) ||
                    (!liveWaitingResetRef.current && !serverAlreadyAlertedThisBar);
                  if (!shouldTrigger) continue;

                  const key = `T01-M1-${symbol}-${closedBar.timestampIso}-SELL-${currT01.biasBarIso || ''}`;
                  if (
                    alertedLiveBarsRef.current.has(key) ||
                    globalAlertedLiveBarKeys.has(key)
                  ) {
                    continue;
                  }

                  liveWaitingResetRef.current = true;
                  pendingClientAlertUntilMsRef.current = Date.now() + 5000;
                  activeLiveSideRef.current = 'OVER_80';
                  setServerLastSide('OVER_80');

                  const dirMatch =
                    directionFilter === 'both' || directionFilter === 'over80_only';
                  if (dirMatch) {
                    alertedLiveBarsRef.current.add(key);
                    markGlobalAlertedLiveBarKey(key);
                    const displayRound = serverAlreadyAlertedThisBar
                      ? Math.max(1, currT01.roundCount)
                      : currT01.roundCount + 1;
                    emitStochAlert(
                      'OVER_80',
                      closedBar.stochK,
                      closedBar.close,
                      closedBar.timeLabel,
                      closedBar.timestampIso,
                      'live',
                      displayRound,
                      currT01.biasCisdLevel,
                      serverAlreadyAlertedThisBar
                    );
                  }
                }
              }
            }
          }
        }
      } catch (err: any) {
        if (updateChart) {
          setLiveError(err?.message || 'เชื่อมต่อฟีดกราฟจริง M1 ไม่สำเร็จ');
        }
      } finally {
        isFetchingLiveRef.current = false;
        if (updateChart) {
          setIsLoadingLive(false);
        }
      }
    },
    [alertsDisabled, directionFilter, emitStochAlert, symbol]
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
      setSeriesState(generateInitialStochM1Series(symbol));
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
        body: JSON.stringify({ stochM1Enabled: nextEnabled }),
      });
      if (res.ok) {
        const data = await res.json();
        setServerStochEnabled(Boolean(data.stochM1Enabled));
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
    try {
      if (!serverStochEnabled) {
        await fetch('/api/monitor/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ stochM1Enabled: true }),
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
          title: `เปิดแจ้งเตือน ท่า T01 (${symbol} M15 + M1) สำเร็จ`,
          body: `เซิร์ฟเวอร์พร้อมแจ้งเตือน ${symbol} เมื่อครบ Step 1 M15 CISD + Step 2 M1 WPR(70) (<-80 / >-20)`,
          tag: `stoch-mobile-ready-${Date.now()}`,
          url: `/?tab=m1&symbol=${encodeURIComponent(symbol)}`,
        });
      }

      setMobileNotifySuccess(
        `เปิดแจ้งเตือนเข้ามือถือและทดสอบส่งข้อความสำเร็จแล้ว พร้อมรับสัญญาณ ท่า T01 (${symbol})`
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
          title: `เปิดแจ้งเตือน ท่า T01 (${symbol} M15 + M1) สำเร็จ`,
          body: `เซิร์ฟเวอร์พร้อมแจ้งเตือน ${symbol} เมื่อครบ Step 1 M15 CISD + Step 2 M1 WPR(70) (<-80 / >-20)`,
          tag: `stoch-mobile-ready-${Date.now()}`,
          url: `/?tab=m1&symbol=${encodeURIComponent(symbol)}`,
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

  const handleSimBiasChange = (nextBias: 'BUY' | 'SELL') => {
    setSimBias(nextBias);
    simBiasRef.current = nextBias;
    // Rule 2: switching M15 CISD cancels previous waiting state immediately
    setSimWaitingReset(false);
    simWaitingResetRef.current = false;
    setSimRoundCount(0);
    simRoundCountRef.current = 0;
    const msg = `[จำลอง] M15 CISD สลับเป็นฝั่ง${
      nextBias === 'BUY'
        ? 'ขาขึ้น (BUY) → ยกเลิกฝั่งเดิม รอ M1 WPR(70) ปิด < -80'
        : 'ขาลง (SELL) → ยกเลิกฝั่งเดิม รอ M1 WPR(70) ปิด > -20'
    }`;
    setLatestAlertBanner(msg);
    setSimNoticeToast(msg);
  };

  const notifyIfSimClosedBarSwitched = useCallback(
    (closedBar: StochM1Bar | undefined, showResetToast = false) => {
      if (alertsDisabled) return;
      if (!closedBar || closedBar.stochK === null) return;
      const bias = simBiasRef.current;

      if (bias === 'BUY') {
        if (closedBar.stochK > -20 && simWaitingResetRef.current) {
          simWaitingResetRef.current = false;
          setSimWaitingReset(false);
          const msg = `[จำลอง] M1 WPR(70) เด้ง > -20 (${closedBar.stochK.toFixed(
            2
          )}) → รีเซ็ตสิทธิ์แล้ว รอย่อปิด < -80 รอบ ${simRoundCountRef.current + 1}`;
          setLatestAlertBanner(msg);
          if (showResetToast) setSimNoticeToast(msg);
          return;
        }
        if (closedBar.stochK < -80 && !simWaitingResetRef.current) {
          simWaitingResetRef.current = true;
          setSimWaitingReset(true);
          const nextRound = simRoundCountRef.current + 1;
          simRoundCountRef.current = nextRound;
          setSimRoundCount(nextRound);
          const dirMatch =
            directionFilter === 'both' || directionFilter === 'under20_only';
          if (dirMatch) {
            emitStochAlert(
              'UNDER_20',
              closedBar.stochK,
              closedBar.close,
              closedBar.timeLabel,
              closedBar.timestampIso,
              'sim',
              nextRound,
              null
            );
          }
        }
      } else {
        if (closedBar.stochK < -80 && simWaitingResetRef.current) {
          simWaitingResetRef.current = false;
          setSimWaitingReset(false);
          const msg = `[จำลอง] M1 WPR(70) ย่อ < -80 (${closedBar.stochK.toFixed(
            2
          )}) → รีเซ็ตสิทธิ์แล้ว รอเด้งปิด > -20 รอบ ${simRoundCountRef.current + 1}`;
          setLatestAlertBanner(msg);
          if (showResetToast) setSimNoticeToast(msg);
          return;
        }
        if (closedBar.stochK > -20 && !simWaitingResetRef.current) {
          simWaitingResetRef.current = true;
          setSimWaitingReset(true);
          const nextRound = simRoundCountRef.current + 1;
          simRoundCountRef.current = nextRound;
          setSimRoundCount(nextRound);
          const dirMatch =
            directionFilter === 'both' || directionFilter === 'over80_only';
          if (dirMatch) {
            emitStochAlert(
              'OVER_80',
              closedBar.stochK,
              closedBar.close,
              closedBar.timeLabel,
              closedBar.timestampIso,
              'sim',
              nextRound,
              null
            );
          }
        }
      }
    },
    [alertsDisabled, directionFilter, emitStochAlert]
  );

  const advanceBar = (forceTarget?: StochSide) => {
    simPlanRef.current = null;
    setSimTickStep(0);

    // Manual test buttons ("ทดสอบ > 80" / "ทดสอบ < 20") should always respond immediately:
    // If waiting for reset on the opposite bias, it performs the reset; if idle on the opposite bias, switch M15 bias to test that direction.
    if (forceTarget === 'OVER_80' && simBiasRef.current === 'BUY' && !simWaitingResetRef.current) {
      setSimBias('SELL');
      simBiasRef.current = 'SELL';
      setSimWaitingReset(false);
      simWaitingResetRef.current = false;
      setSimRoundCount(0);
      simRoundCountRef.current = 0;
    } else if (
      forceTarget === 'UNDER_20' &&
      simBiasRef.current === 'SELL' &&
      !simWaitingResetRef.current
    ) {
      setSimBias('BUY');
      simBiasRef.current = 'BUY';
      setSimWaitingReset(false);
      simWaitingResetRef.current = false;
      setSimRoundCount(0);
      simRoundCountRef.current = 0;
    }

    const prevBars = barsRef.current;
    const prevLast = prevBars[prevBars.length - 1];
    const prevLastClosedIso = prevBars[prevBars.length - 2]?.timestampIso;

    const nextResult = appendNextStochM1Bar(prevBars, symbol, forceTarget);
    barsRef.current = nextResult.bars;
    setSeriesState(nextResult);

    const endClosedIdx = nextResult.bars.length - 2;
    const latestClosed = nextResult.bars[endClosedIdx];
    if (prevLast && latestClosed) {
      triggerTickFlash(prevLast.close, latestClosed.close);
    }

    // Evaluate every newly closed bar in order so intermediate >80 / <20 bars reset Round 2 properly
    const prevClosedIdx = prevLastClosedIso
      ? nextResult.bars.findIndex((b) => b.timestampIso === prevLastClosedIso)
      : -1;
    const startIdx = prevClosedIdx >= 0 ? prevClosedIdx + 1 : endClosedIdx;
    for (let idx = startIdx; idx <= endClosedIdx; idx++) {
      const isFinalBar = idx === endClosedIdx;
      notifyIfSimClosedBarSwitched(nextResult.bars[idx], Boolean(forceTarget && isFinalBar));
    }
  };

  const stepSimTick = () => {
    const currentBars = barsRef.current;
    if (currentBars.length === 0) return;
    const openBar = currentBars[currentBars.length - 1];

    if (!simPlanRef.current) {
      const delta = planNextStochM1CloseDelta(openBar.timestampIso, symbol);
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
      const ticked = tickFormingStochM1Bar(currentBars, intrabarPrice, symbol);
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
      symbol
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
  const priceH = isCombinedBottom ? 270 : 310;
  const plotInnerH = priceH - 24;
  const stochTopY = priceTopY + priceH + 8;
  const stochH = isCombinedBottom ? 98 : 112;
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
  }, [feedMode, symbol]);

  useEffect(() => {
    setHoveredIdx(null);
    setLiveError(null);
    simPlanRef.current = null;
    setSimTickStep(0);
    setFeedProvider(null);
    setBrokerSymbolLabel('');
    setLatestAlertBanner(null);
    lastKnownClosedIsoRef.current = undefined;
    liveBiasBarIsoRef.current = null;
    liveWaitingResetRef.current = false;
    activeLiveSideRef.current = null;
    setSeriesState(generateInitialStochM1Series(symbol));
  }, [symbol]);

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

  const wprPoints = useMemo(() => {
    const pts: string[] = [];
    visibleBars.forEach((b, idx) => {
      if (b.stochK === null) return;
      const xCenter = plotLeft + 6 + idx * slotW + slotW / 2;
      const y = wprToY(b.stochK);
      pts.push(`${xCenter.toFixed(1)},${y.toFixed(1)}`);
    });
    return pts.join(' ');
  }, [visibleBars, plotLeft, slotW, stochTopY, stochH]);

  const candlePaths = useMemo(() => {
    const bullWicks: string[] = [];
    const bearWicks: string[] = [];
    const bullBodies: string[] = [];
    const bearBodies: string[] = [];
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
    }
    return {
      bullWicksD: bullWicks.join(''),
      bearWicksD: bearWicks.join(''),
      bullBodiesD: bullBodies.join(''),
      bearBodiesD: bearBodies.join(''),
    };
  }, [visibleBars, plotLeft, slotW, candleW, priceTopY, priceH, chartMetrics]);

  const xTicks = useMemo(() => {
    const tickStep = xZoom < 0.65 ? 32 : xZoom > 1.5 ? 12 : 20;
    const ticks: Array<{ key: string; xCenter: number; label: string }> = [];
    for (let idx = 4; idx < visibleBars.length; idx += tickStep) {
      const bar = visibleBars[idx];
      ticks.push({
        key: `m1-x-${bar.timestampIso}-${idx}`,
        xCenter: plotLeft + 6 + idx * slotW + slotW / 2,
        label: formatM1AxisDate(bar.timestampIso),
      });
    }
    return ticks;
  }, [visibleBars, xZoom, plotLeft, slotW]);

  const latestCloseY = latestFormingBar ? priceToY(latestFormingBar.close) : priceH / 2;
  const priceTickRatios = [0.08, 0.29, 0.5, 0.71, 0.92];
  const priceClipId = `m1-price-clip-${isCombinedBottom ? 'bottom' : 'full'}`;

  const effectiveTelegramConfigured =
    serverTelegramConfigured ?? telegramSyncedReady ?? false;

  const activeStochVal = activeBar?.stochK ?? seriesState.latestStochK;

  const effectiveDisplaySide =
    feedMode === 'live' ? serverLastSide ?? seriesState.currentSide : seriesState.currentSide;

  return (
    <section className={isCombinedBottom ? 'flex flex-col gap-4' : 'space-y-5'}>
      {/* Control Toolbar matching clean mobile/desktop layout (Studio/sim mode only; hidden on live web) */}
      {!isWebMode && (
      <div
        className={`${
          isCombinedBottom ? 'order-3 ' : ''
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
            <span className="font-medium text-slate-700 dark:text-slate-300">M1 · WPR(70)</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {feedMode === 'sim' && (
            <div className="flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-slate-900 p-1">
              <button
                type="button"
                onClick={() => handleSimBiasChange('BUY')}
                className={`h-9 rounded-lg px-3 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors ${
                  simBias === 'BUY'
                    ? 'bg-emerald-600 text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                M15 CISD ขึ้น (รอ &lt; -80)
              </button>
              <button
                type="button"
                onClick={() => handleSimBiasChange('SELL')}
                className={`h-9 rounded-lg px-3 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors ${
                  simBias === 'SELL'
                    ? 'bg-rose-600 text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                M15 CISD ลง (รอ &gt; -20)
              </button>
            </div>
          )}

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
                  unlockAudioAlert();
                  advanceBar('OVER_80');
                }}
                className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-rose-600 px-3.5 text-[13px] font-medium text-white whitespace-nowrap shrink-0 transition-colors hover:bg-rose-700"
              >
                <ArrowUpRight className="h-4 w-4" />
                ทดสอบ &gt; -20
              </button>

              <button
                type="button"
                onClick={() => {
                  unlockAudioAlert();
                  advanceBar('UNDER_20');
                }}
                className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 text-[13px] font-medium text-white whitespace-nowrap shrink-0 transition-colors hover:bg-emerald-700"
              >
                <ArrowDownRight className="h-4 w-4" />
                ทดสอบ &lt; -80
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
                  setSimWaitingReset(false);
                  simWaitingResetRef.current = false;
                  setSimRoundCount(0);
                  simRoundCountRef.current = 0;
                  stopAudioAndTimer();
                  setSeriesState(generateInitialStochM1Series(symbol));
                }}
                aria-label="รีเซ็ตกราฟ M1"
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
                aria-label="เงื่อนไขทิศทาง ท่า T01"
                value={directionFilter}
                onChange={(e) =>
                  void handleDirectionChange(e.target.value as StochM1DirectionFilter)
                }
                className="h-10 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-[13px] font-medium text-slate-700 dark:text-slate-200 focus:border-blue-600 focus:outline-none"
              >
                <option value="both">ท่า T01 ทั้ง BUY &amp; SELL</option>
                <option value="under20_only">เฉพาะ BUY (M15 ขึ้น + M1 &lt; -80)</option>
                <option value="over80_only">เฉพาะ SELL (M15 ลง + M1 &gt; -20)</option>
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
            isCombinedBottom ? 'order-2 ' : ''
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
            isCombinedBottom ? 'order-2 ' : ''
          }flex flex-wrap items-start justify-between gap-3 rounded-xl border px-4 py-3 text-xs shadow-xs ${
            alertToast.side === 'UNDER_20'
              ? 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/45 text-emerald-950 dark:text-emerald-100'
              : 'border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-950/45 text-rose-950 dark:text-rose-100'
          }`}
        >
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2 font-semibold text-[13px]">
              {alertToast.side === 'UNDER_20' ? (
                <ArrowDownRight className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
              ) : (
                <ArrowUpRight className="h-4 w-4 text-rose-700 dark:text-rose-400" />
              )}
              <span>
                {alertToast.mode === 'sim' ? '[จำลอง] ' : '[กราฟจริง] '}
                {symbol} · {alertToast.side === 'UNDER_20' ? '🟢 WPR ปิด -80' : '🔴 WPR ปิด -20'} (
                {alertToast.side === 'UNDER_20' ? 'BUY' : 'SELL'} รอบ {alertToast.t01Round}) ·{' '}
                {alertToast.side === 'UNDER_20' ? 'M15 ขึ้น + M1 < -80' : 'M15 ลง + M1 > -20'} (WPR(70){' '}
                {alertToast.stochK.toFixed(2)}) · ปิด {alertToast.price.toFixed(spec.digits)}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-[11px]">
              <span className="inline-flex items-center gap-1">
                {alertToast.telegramDelivered ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                    <span className="text-sky-800 dark:text-sky-300 font-medium">
                      ส่งเข้า Telegram (8217822307) แล้ว
                    </span>
                  </>
                ) : alertToast.telegramMissingToken ? (
                  <button
                    type="button"
                    onClick={onGoToTelegram}
                    className="inline-flex items-center gap-1 font-semibold text-rose-700 dark:text-rose-400 underline"
                  >
                    <AlertCircle className="h-3.5 w-3.5" />
                    ยังไม่ได้ใส่ Bot Token (คลิกเพื่อตั้งค่า Telegram)
                  </button>
                ) : (
                  <span className="text-slate-600 dark:text-slate-400">
                    {alertToast.telegramError || 'กำลังส่งเข้า Telegram...'}
                  </span>
                )}
              </span>
              <span className="text-slate-300 dark:text-slate-700">·</span>
              <span className="inline-flex items-center gap-1 text-slate-700 dark:text-slate-300">
                <Smartphone className="h-3.5 w-3.5" />
                {alertToast.mobileDelivered
                  ? 'เด้งแจ้งเตือนมือถือแล้ว'
                  : 'เสียงเตือน 10 วิทำงานแล้ว'}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setAlertToast(null)}
            aria-label="ปิดการแจ้งเตือน"
            className="rounded p-1 text-slate-500 dark:text-slate-400 hover:bg-black/5 dark:hover:bg-white/10 hover:text-slate-800 dark:hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {liveError && feedMode === 'live' && (
        <div
          className={`${
            isCombinedBottom ? 'order-2 ' : ''
          }rounded-lg border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-950/45 px-4 py-2.5 text-xs text-rose-800 dark:text-rose-200`}
        >
          {liveError}
        </div>
      )}

      {/* Dark MT5 Chart Container + Stoch(15,3,3) Sub-Pane */}
      <div className={isCombinedBottom ? 'order-1 flex flex-col' : undefined}>
      <div
        className={
          isCombinedBottom
            ? 'flex flex-col rounded-t-none rounded-b-2xl border border-t-0 border-neutral-800 bg-[#05080f] p-3 sm:p-4 text-neutral-200 shadow-sm'
            : 'flex flex-col rounded-2xl border border-slate-800 bg-[#05080f] p-3 sm:p-4 text-neutral-200 shadow-sm'
        }
      >
        {/* Top Telemetry Header */}
        <div className="mb-2 space-y-1.5 border-b border-neutral-900 px-1 pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="font-semibold text-[#1e90ff]">
                {symbol} · M1{!isWebMode ? ' · ท่า T01' : ''}
              </span>
              {feedMode === 'live' ? (
                <span className="inline-flex items-center gap-1.5 text-neutral-300 tabular-nums">
                  <span
                    className={`h-2 w-2 rounded-full ${
                      marketState === 'MARKET CLOSED'
                        ? 'bg-neutral-500'
                        : 'bg-emerald-400 animate-pulse'
                    }`}
                  />
                  {marketState === 'MARKET CLOSED'
                    ? 'ตลาดปิด (ล่าสุด)'
                    : feedProvider === 'xm_bridge'
                    ? `XM MT5 Bridge${isWebMode ? '' : ' · อัปเดตทุก'} 2 วิ${lastTickTime ? ` (${lastTickTime})` : ''}`
                    : feedProvider === 'cfd_ws'
                    ? `MT5 CFD${brokerSymbolLabel ? ` (${brokerSymbolLabel})` : ''}${isWebMode ? '' : ' · อัปเดตทุก'} 2 วิ${
                        lastTickTime ? ` (${lastTickTime})` : ''
                      }`
                    : `MT5 เรียลไทม์${isWebMode ? '' : ' · อัปเดตทุก'} 2 วิ${lastTickTime ? ` (${lastTickTime})` : ''}`}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-amber-300 tabular-nums">
                  <span
                    className={`h-2 w-2 rounded-full ${
                      isPlaying ? 'bg-amber-400 animate-pulse' : 'bg-neutral-500'
                    }`}
                  />
                  {isPlaying
                    ? `โหมดจำลอง (${Math.max(1, simTickStep)}/4 รอปิดแท่ง M1)`
                    : 'โหมดจำลอง ท่า T01 (M15 + M1)'}
                </span>
              )}
            </div>

            {!isWebMode && (
              <span className="font-mono text-[11px] tabular-nums">
                {feedMode === 'live' ? (
                  t01State?.activeBias === 'BUY' ? (
                    <span className="text-emerald-400">
                      Step 1: M15 CISD ขึ้น
                      {t01State.biasCisdLevel !== null
                        ? ` (${t01State.biasCisdLevel.toFixed(spec.digits)})`
                        : ''}{' '}
                      · Step 2:{' '}
                      {t01State.waitingReset
                        ? `เตือนรอบ ${t01State.roundCount} แล้ว (รอ > -20 รีเซ็ต)`
                        : `รอ M1 < -80${
                            t01State.roundCount > 0 ? ` (รอบ ${t01State.roundCount + 1})` : ''
                          }`}
                    </span>
                  ) : t01State?.activeBias === 'SELL' ? (
                    <span className="text-rose-400">
                      Step 1: M15 CISD ลง
                      {t01State.biasCisdLevel !== null
                        ? ` (${t01State.biasCisdLevel.toFixed(spec.digits)})`
                        : ''}{' '}
                      · Step 2:{' '}
                      {t01State.waitingReset
                        ? `เตือนรอบ ${t01State.roundCount} แล้ว (รอ < -80 รีเซ็ต)`
                        : `รอ M1 > -20${
                            t01State.roundCount > 0 ? ` (รอบ ${t01State.roundCount + 1})` : ''
                          }`}
                    </span>
                  ) : (
                    <span className="text-slate-400">
                      Step 1: รอ M15 ปิดยืนยัน CISD ขึ้น/ลง
                    </span>
                  )
                ) : (
                  <span className={simBias === 'BUY' ? 'text-emerald-400' : 'text-rose-400'}>
                    Sim Step 1: M15 {simBias === 'BUY' ? 'ขึ้น' : 'ลง'} · Step 2:{' '}
                    {simWaitingReset
                      ? `เตือนรอบ ${simRoundCount} แล้ว (รอ ${
                          simBias === 'BUY' ? '> -20' : '< -80'
                        } รีเซ็ต)`
                      : `รอ M1 ${simBias === 'BUY' ? '< -80' : '> -20'} (รอบ ${simRoundCount + 1})`}
                  </span>
                )}
              </span>
            )}
          </div>

          {!isWebMode && (
            <div className="flex flex-wrap items-center gap-3 font-mono text-xs tabular-nums">
              <span className="text-slate-400">{activeBar?.timeLabel || '--:--'}</span>
              <span
                className={`font-semibold transition-colors ${
                  tickFlash === 'up'
                    ? 'text-sky-400'
                    : tickFlash === 'down'
                    ? 'text-rose-400'
                    : 'text-slate-100'
                }`}
              >
                C {activeBar ? activeBar.close.toFixed(spec.digits) : '—'}
              </span>
              <span
                className={`font-semibold ${
                  activeStochVal !== null && activeStochVal > -20
                    ? 'text-rose-400'
                    : activeStochVal !== null && activeStochVal < -80
                    ? 'text-emerald-400'
                    : 'text-cyan-400'
                }`}
              >
                WPR(70) {activeStochVal !== null ? activeStochVal.toFixed(2) : '—'}
              </span>
              {activeBar?.stochSwitchSide && (
                <span
                  className={`font-semibold ${
                    activeBar.stochSwitchSide === 'OVER_80'
                      ? 'text-rose-400'
                      : 'text-emerald-400'
                  }`}
                >
                  {activeBar.stochSwitchSide === 'OVER_80'
                    ? 'สลับฝั่งปิด > -20'
                    : 'สลับฝั่งปิด < -80'}
                </span>
              )}
            </div>
          )}
        </div>

        {/* MT5 Zoom / Vertical Stretch / Free-Pan Toolbar */}
        <div className="mb-2 flex flex-wrap items-center gap-2 px-1">
          <div className="inline-flex items-center rounded-xl border border-slate-800/90 bg-[#0d1526] p-0.5 text-xs text-slate-200">
            <button
              type="button"
              onClick={() => applyHorizontalZoom(xZoom / 1.22)}
              aria-label="ซูมออก M1"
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
              aria-label="ซูมเข้า M1"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 hover:bg-slate-800/80 hover:text-white active:scale-95 transition-colors"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="inline-flex items-center rounded-xl border border-slate-800/90 bg-[#0d1526] p-0.5 text-xs text-slate-200">
            <button
              type="button"
              onClick={() =>
                setYZoom((z) => Math.max(0.35, Number((z / 1.2).toFixed(3))))
              }
              aria-label="ลดความสูงแนวตั้ง M1"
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
              aria-label="ขยายความสูงแนวตั้ง M1"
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
                ? 'border-sky-500/70 bg-sky-500/20 text-sky-300'
                : 'border-slate-800/90 bg-[#0d1526] text-slate-200 hover:bg-slate-800/80'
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
                aria-label={`กราฟแท่งเทียน ${symbol} M1 พร้อม Williams' Percent Range (70)`}
              >
                <defs>
                  <clipPath id={priceClipId}>
                    <rect x={0} y={priceTopY} width={plotRight} height={priceH} />
                  </clipPath>
                </defs>
                <rect x={0} y={0} width={svgW} height={totalH} fill="#05080f" />

                {/* Batched Candlesticks (4 SVG paths total) + Current Price Line Clipped to Price Pane */}
                <g clipPath={`url(#${priceClipId})`}>
                  {candlePaths.bullWicksD && (
                    <path
                      d={candlePaths.bullWicksD}
                      fill="none"
                      stroke="#38bdf8"
                      strokeWidth="1"
                      shapeRendering="optimizeSpeed"
                    />
                  )}
                  {candlePaths.bearWicksD && (
                    <path
                      d={candlePaths.bearWicksD}
                      fill="none"
                      stroke="#e5e7eb"
                      strokeWidth="1"
                      shapeRendering="optimizeSpeed"
                    />
                  )}
                  {candlePaths.bullBodiesD && (
                    <path
                      d={candlePaths.bullBodiesD}
                      fill="#1e88e5"
                      shapeRendering="optimizeSpeed"
                    />
                  )}
                  {candlePaths.bearBodiesD && (
                    <path
                      d={candlePaths.bearBodiesD}
                      fill="#e5e7eb"
                      shapeRendering="optimizeSpeed"
                    />
                  )}

                  {hoveredIdx !== null && visibleBars[hoveredIdx] && (
                    <g>
                      <line
                        x1={plotLeft + 6 + hoveredIdx * slotW + slotW / 2}
                        y1={priceTopY}
                        x2={plotLeft + 6 + hoveredIdx * slotW + slotW / 2}
                        y2={priceTopY + priceH}
                        stroke="#525252"
                        strokeWidth="1"
                        strokeDasharray="3 3"
                      />
                      <line
                        x1={plotLeft}
                        y1={priceToY(visibleBars[hoveredIdx].close)}
                        x2={plotRight}
                        y2={priceToY(visibleBars[hoveredIdx].close)}
                        stroke="#525252"
                        strokeWidth="1"
                        strokeDasharray="3 3"
                      />
                    </g>
                  )}

                  {/* Current Running Price Line (Single Clean Gray Line, No Spread) */}
                  {latestFormingBar && (
                    <line
                      x1={plotLeft}
                      y1={latestCloseY}
                      x2={svgW}
                      y2={latestCloseY}
                      stroke="#737373"
                      strokeWidth="1"
                      opacity={0.95}
                    />
                  )}
                </g>

                {/* Minimal Separator between Price Pane & Williams' Percent Range (70) Pane */}
                <line
                  x1={plotLeft}
                  y1={stochTopY - 4}
                  x2={plotRight}
                  y2={stochTopY - 4}
                  stroke="#1e293b"
                  strokeWidth="1"
                />

                {/* WPR(70) Zone Shading (>-20 Overbought Rose, <-80 Oversold Emerald) */}
                <rect
                  x={plotLeft}
                  y={wprToY(0)}
                  width={totalPlotW}
                  height={Math.max(0, wprToY(-20) - wprToY(0))}
                  fill="#f43f5e"
                  fillOpacity={0.11}
                />
                <rect
                  x={plotLeft}
                  y={wprToY(-80)}
                  width={totalPlotW}
                  height={Math.max(0, wprToY(-100) - wprToY(-80))}
                  fill="#10b981"
                  fillOpacity={0.11}
                />

                {/* WPR Levels: -20 (Coral Pink) & -80 (Emerald Green) Horizontal Dashed Lines */}
                {[-20, -80].map((level) => {
                  const yLvl = wprToY(level);
                  const isUpper = level === -20;
                  const lvlColor = isUpper ? '#fb7185' : '#22c55e';
                  return (
                    <line
                      key={`wpr-lvl-${level}`}
                      x1={plotLeft}
                      y1={yLvl}
                      x2={plotRight}
                      y2={yLvl}
                      stroke={lvlColor}
                      strokeWidth="1.25"
                      strokeDasharray="4 4"
                      opacity={0.85}
                    />
                  );
                })}

                {/* Williams' Percent Range (70) Solid Cyan Line matching MT5 screenshot style */}
                {wprPoints && (
                  <polyline
                    fill="none"
                    stroke="#00d8dc"
                    strokeWidth="2.4"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    points={wprPoints}
                  />
                )}

                {/* High-Contrast Side-Switch Dots ONLY on closed switch bars */}
                {visibleBars.map((bar, idx) => {
                  if (!bar.stochSwitchSide || bar.stochK === null) return null;
                  const xCenter = plotLeft + 6 + idx * slotW + slotW / 2;
                  const yDot = wprToY(bar.stochK);
                  const isOver80 = bar.stochSwitchSide === 'OVER_80';
                  const activeBias =
                    feedMode === 'live' ? t01State?.activeBias ?? null : simBias;
                  const matchesActiveBias =
                    (activeBias === 'BUY' && !isOver80) ||
                    (activeBias === 'SELL' && isOver80);
                  const dotColor = isOver80 ? '#ff2442' : '#00e676';
                  return (
                    <g key={`switch-dot-${bar.timestampIso}-${idx}`}>
                      <circle
                        cx={xCenter}
                        cy={yDot}
                        r={matchesActiveBias ? 9 : 7.5}
                        fill={dotColor}
                        fillOpacity={matchesActiveBias ? 0.34 : 0.24}
                      />
                      {matchesActiveBias && (
                        <circle
                          cx={xCenter}
                          cy={yDot}
                          r={7.2}
                          fill="none"
                          stroke={isOver80 ? '#fda4af' : '#86efac'}
                          strokeWidth="1.5"
                          opacity={0.95}
                        />
                      )}
                      <circle
                        cx={xCenter}
                        cy={yDot}
                        r={matchesActiveBias ? 5.2 : 4.5}
                        fill={dotColor}
                        stroke="#ffffff"
                        strokeWidth={matchesActiveBias ? 1.6 : 1.3}
                        opacity={1}
                      />
                    </g>
                  );
                })}

                {/* Hover vertical line inside WPR pane + Precomputed X-axis ticks */}
                {hoveredIdx !== null && visibleBars[hoveredIdx] && (
                  <line
                    x1={plotLeft + 6 + hoveredIdx * slotW + slotW / 2}
                    y1={stochTopY}
                    x2={plotLeft + 6 + hoveredIdx * slotW + slotW / 2}
                    y2={xAxisY}
                    stroke="#525252"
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
                      stroke="#525252"
                      strokeWidth="1"
                    />
                    <text
                      x={t.xCenter}
                      y={xAxisY + 18}
                      textAnchor="middle"
                      fontSize="11.5"
                      fill="#9ca3af"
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
                  stroke="#4b5563"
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
            aria-label={`แถบราคา ${symbol} M1 ลากขึ้น-ลงเพื่อยืดหดแนวตั้ง แตะ 2 ครั้งเพื่อรีเซ็ต Auto`}
            aria-valuemin={35}
            aria-valuemax={400}
            aria-valuenow={Math.round(yZoom * 100)}
          >
            <rect x={0} y={0} width={priceAxisSvgW} height={totalH} fill="#05080f" />
            <line
              x1={0.5}
              y1={priceTopY}
              x2={0.5}
              y2={xAxisY}
              stroke="#3a3a3a"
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
              stroke="#4b5563"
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
                    stroke="#525252"
                    strokeWidth="1"
                  />
                  <text
                    x={7.5}
                    y={y + 4}
                    fontSize="12"
                    fill="#9ca3af"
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
                  rx={0}
                  fill="#404040"
                  stroke="#525252"
                  strokeWidth="0.75"
                />
                <text
                  x={5}
                  y={13.5}
                  fontSize="12"
                  fontWeight="500"
                  fill="#ffffff"
                  className="font-mono tabular-nums"
                >
                  {latestFormingBar.close.toFixed(spec.digits)}
                </text>
                {feedMode === 'live' ? (
                  <LiveM1CountdownText />
                ) : (
                  <text
                    x={5}
                    y={27}
                    fontSize="11.5"
                    fill="#e5e7eb"
                    className="font-mono tabular-nums"
                  >
                    {isPlaying
                      ? `00:${String(Math.max(1, 4 - simTickStep) * 3).padStart(2, '0')}`
                      : 'SIM'}
                  </text>
                )}
              </g>
            )}

            {[-20, -80].map((level) => {
              const yLvl = wprToY(level);
              const lvlColor = level === -20 ? '#fb7185' : '#22c55e';
              return (
                <text
                  key={`wpr-axis-${level}`}
                  x={7.5}
                  y={yLvl + 3.5}
                  fontSize="11"
                  fill={lvlColor}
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
            isCombinedBottom ? 'order-4 ' : ''
          }rounded-2xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] p-4 sm:p-5 flex items-start gap-3`}
        >
          <span className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full bg-sky-500" />
          <div>
            <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              หน้ากราฟ {symbol} (ดูกราฟอย่างเดียว · ไม่ส่งแจ้งเตือน)
            </p>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              ปิดเสียงเตือน, Telegram และ Push Notification สำหรับ {symbol} แล้ว — ระบบส่งแจ้งเตือนเฉพาะ US100 เท่านั้น
            </p>
          </div>
        </div>
      ) : (
      <div
        className={`${
          isCombinedBottom ? 'order-4 ' : ''
        }rounded-2xl border border-slate-200/90 dark:border-slate-800/90 bg-white dark:bg-[#0e1525] p-4 sm:p-5 space-y-4`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-base font-semibold text-slate-900 dark:text-slate-100">
            <Smartphone className="h-4 w-4 text-slate-700 dark:text-slate-300" />
            <span>แจ้งเตือน ท่า T01 · {symbol} (M15 CISD + M1 WPR 70)</span>
          </div>
          <span className="font-mono text-xs font-medium text-slate-500 dark:text-slate-400">
            {feedMode === 'live' ? 'Live M1' : 'Sim M1'}
          </span>
        </div>

        {/* Dark Alert Status Box */}
        <div className="rounded-xl bg-[#0d1629] dark:bg-[#080d1a] dark:border dark:border-slate-800 px-4 py-4 text-sm leading-relaxed text-slate-200">
          {latestAlertBanner ? (
            latestAlertBanner
          ) : feedMode === 'live' ? (
            t01State?.activeBias === 'BUY' ? (
              t01State.waitingReset ? (
                `Step 1: M15 CISD ขาขึ้น (${
                  t01State.biasCisdLevel !== null
                    ? t01State.biasCisdLevel.toFixed(spec.digits)
                    : '-'
                }) · แจ้งเตือน BUY รอบ ${t01State.roundCount} แล้ว · กำลังรอ M1 WPR(70) เด้ง > -20 เพื่อรีเซ็ตรอบ ${
                  t01State.roundCount + 1
                }`
              ) : (
                `Step 1: M15 CISD ขาขึ้น (${
                  t01State.biasCisdLevel !== null
                    ? t01State.biasCisdLevel.toFixed(spec.digits)
                    : '-'
                }) พร้อมแล้ว · Step 2: กำลังรอแท่ง M1 ปิด WPR(70) < -80${
                  t01State.roundCount > 0 ? ` (รอบ ${t01State.roundCount + 1})` : ''
                }`
              )
            ) : t01State?.activeBias === 'SELL' ? (
              t01State.waitingReset ? (
                `Step 1: M15 CISD ขาลง (${
                  t01State.biasCisdLevel !== null
                    ? t01State.biasCisdLevel.toFixed(spec.digits)
                    : '-'
                }) · แจ้งเตือน SELL รอบ ${t01State.roundCount} แล้ว · กำลังรอ M1 WPR(70) ย่อ < -80 เพื่อรีเซ็ตรอบ ${
                  t01State.roundCount + 1
                }`
              ) : (
                `Step 1: M15 CISD ขาลง (${
                  t01State.biasCisdLevel !== null
                    ? t01State.biasCisdLevel.toFixed(spec.digits)
                    : '-'
                }) พร้อมแล้ว · Step 2: กำลังรอแท่ง M1 ปิด WPR(70) > -20${
                  t01State.roundCount > 0 ? ` (รอบ ${t01State.roundCount + 1})` : ''
                }`
              )
            ) : (
              'Step 1: กำลังรอแท่ง M15 ปิดยืนยัน CISD ขึ้นหรือลง ก่อนเปิดรอจังหวะ M1 WPR(70) < -80 / > -20'
            )
          ) : (
            `โหมดจำลอง ท่า T01 (M15 ${
              simBias === 'BUY' ? 'CISD ขึ้น → รอ M1 < -80' : 'CISD ลง → รอ M1 > -20'
            }) — กดทดสอบ < -80 หรือ > -20 เพื่อทดสอบรอบ 1, รีเซ็ต และรอบ 2`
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
              เซิร์ฟเวอร์เฝ้ากราฟ {symbol} ท่า T01 (M15 + M1) อัตโนมัติ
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
                placeholder="เช่น us100-m1-alert"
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
                  : 'แจ้งเตือนทั้ง M15 CISD จบแท่ง และ M1 WPR(70) ท่า T01 (1 ครั้งต่อฝั่ง)'}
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
