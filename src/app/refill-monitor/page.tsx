'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Bell,
  BellOff,
  CheckCircle2,
  Cloud,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Lock,
  LogIn,
  Pause,
  Play,
  RefreshCw,
  Save,
  Square,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
  disablePushNotifications,
  enablePushNotifications,
  getPushStatus,
  isPushExplicitlyDisabled,
  sendTestWebPush,
  type PushStatusResult,
} from '@/lib/push-client';

type CheckOutcome = 'ALERT' | 'IGNORED' | 'OTHER' | 'ERROR' | 'AUTH_REQUIRED';

interface CheckLogEntry {
  id: string;
  cycle: number;
  playerId: string;
  amount: number;
  outcome: CheckOutcome;
  message: string;
  source?: string;
  timestamp: string;
}

interface AlertEvent {
  alertId: string;
  playerId: string;
  amount: number;
  message: string;
  timestamp: string;
}

interface MonitorSnapshot {
  supported?: boolean;
  unsupportedReason?: string | null;
  dbConfigured?: boolean;
  cloudEnabled?: boolean;
  hasCloudSession?: boolean;
  sessionUpdatedAt?: string | null;
  lastLoginAt?: string | null;
  nextReloginAt?: string | null;
  autoReloginIntervalMinutes?: number;
  hasCloudCredentials?: boolean;
  loginHint?: string | null;
  credentialsUpdatedAt?: string | null;
  githubDispatchConfigured?: boolean;
  lastSource?: string | null;
  browserOpen: boolean;
  running: boolean;
  checkingNow: boolean;
  currentPlayerId: string | null;
  cycleCount: number;
  lastCycleAt: string | null;
  nextCycleAt: string | null;
  config: {
    ids: string[];
    amount: number;
    intervalSeconds: number;
  };
  latestAlert: AlertEvent | null;
  alertCount: number;
  logs: CheckLogEntry[];
  lastError: string | null;
}

async function parseJsonSafe<T>(res: Response): Promise<T | null> {
  const text = await res.text().catch(() => '');
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

interface ActiveAlarm {
  alertId: string;
  playerId: string;
  amount: number;
  message: string;
  startedAt: number;
  expiresAt: number;
  isTest?: boolean;
}

const ALARM_DURATION_MS = 10 * 60 * 1000; // 10 minutes
const HOOTER_INTERVAL_MS = 1400;

function createHooterWavBlobUrl(): string | null {
  if (typeof window === 'undefined' || typeof Blob === 'undefined') return null;
  const sampleRate = 22050;
  const durationSec = 1.4;
  const totalSamples = Math.floor(sampleRate * durationSec);
  const buffer = new ArrayBuffer(44 + totalSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + totalSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, totalSamples * 2, true);

  let phase = 0;
  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / sampleRate;
    let freq = 0;
    let env = 0;
    if (t < 0.45) {
      const p = t / 0.45;
      freq = 620 + (780 - 620) * p;
      env = Math.min(1, t / 0.025) * Math.min(1, (0.45 - t) / 0.04);
    } else if (t >= 0.55 && t < 1.1) {
      const lt = t - 0.55;
      const p = lt / 0.55;
      freq = 780 + (520 - 780) * p;
      env = Math.min(1, lt / 0.025) * Math.min(1, (0.55 - lt) / 0.04);
    }

    let sample = 0;
    if (freq > 0 && env > 0) {
      phase += (2 * Math.PI * freq) / sampleRate;
      const sq = Math.sin(phase) >= 0 ? 0.55 : -0.55;
      const sub = Math.sin(phase * 0.5) * 0.35;
      sample = (sq + sub) * 0.55 * env;
    }

    const int16 = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
    view.setInt16(44 + i * 2, int16, true);
  }

  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

function formatCountdown(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function playHooterPulse(
  audioCtxRef: React.MutableRefObject<AudioContext | null>,
  allowCreate = false
) {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    if (!audioCtxRef.current) {
      if (!allowCreate) return;
      audioCtxRef.current = new AudioCtx();
    }
    const ctx = audioCtxRef.current;
    if (ctx.state === 'suspended') {
      void ctx.resume();
    }

    const blasts = [
      { startOffset: 0, duration: 0.45, f1: 620, f2: 780 },
      { startOffset: 0.55, duration: 0.55, f1: 780, f2: 520 },
    ];

    blasts.forEach(({ startOffset, duration, f1, f2 }) => {
      const start = ctx.currentTime + startOffset;
      const oscA = ctx.createOscillator();
      const oscB = ctx.createOscillator();
      const gain = ctx.createGain();

      oscA.type = 'sawtooth';
      oscB.type = 'square';
      oscA.frequency.setValueAtTime(f1, start);
      oscA.frequency.linearRampToValueAtTime(f2, start + duration);
      oscB.frequency.setValueAtTime(f1 * 0.5, start);
      oscB.frequency.linearRampToValueAtTime(f2 * 0.5, start + duration);

      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.28, start + 0.03);
      gain.gain.setValueAtTime(0.28, start + duration - 0.06);
      gain.gain.exponentialRampToValueAtTime(0.001, start + duration);

      oscA.connect(gain);
      oscB.connect(gain);
      gain.connect(ctx.destination);

      oscA.start(start);
      oscB.start(start);
      oscA.stop(start + duration + 0.02);
      oscB.stop(start + duration + 0.02);
    });

    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      navigator.vibrate([300, 120, 300]);
    }
  } catch {
    // Ignore audio errors if blocked by browser autoplay policy
  }
}

function fireBrowserNotification(title: string, body: string, tag?: string) {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;

  const resolvedTag = tag ?? `refill-alert-${Date.now()}`;
  try {
    new Notification(title, {
      body,
      icon: '/icon-192x192.png',
      requireInteraction: true,
      tag: resolvedTag,
    });
  } catch {
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker.ready.then((reg) => {
        void reg.showNotification(title, {
          body,
          icon: '/icon-192x192.png',
          badge: '/icon-192x192.png',
          requireInteraction: true,
          tag: resolvedTag,
        });
      });
    }
  }
}

function parseIdsInput(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

export default function RefillMonitorPage() {
  const [snapshot, setSnapshot] = React.useState<MonitorSnapshot | null>(null);
  const [idsText, setIdsText] = React.useState('');
  const [amountInput, setAmountInput] = React.useState('1000');
  const [intervalInput, setIntervalInput] = React.useState('20');
  const [sessionTokenInput, setSessionTokenInput] = React.useState('');
  const [showSessionImport, setShowSessionImport] = React.useState(false);
  const [loginIdInput, setLoginIdInput] = React.useState('');
  const [loginPasswordInput, setLoginPasswordInput] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);
  const [isBrowserOffline, setIsBrowserOffline] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [soundEnabled, setSoundEnabled] = React.useState(true);
  const [notifPermission, setNotifPermission] = React.useState<NotificationPermission>('default');
  const [pushStatus, setPushStatus] = React.useState<PushStatusResult | null>(null);
  const [pushBusy, setPushBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [apiError, setApiError] = React.useState<string | null>(null);
  const [activeAlarm, setActiveAlarm] = React.useState<ActiveAlarm | null>(null);
  const [alarmRemainingSec, setAlarmRemainingSec] = React.useState(0);

  const audioCtxRef = React.useRef<AudioContext | null>(null);
  const lastHandledAlertIdRef = React.useRef<string | null>(null);
  const initializedInputsRef = React.useRef(false);
  const inFlightRef = React.useRef(false);
  const consecutiveErrorsRef = React.useRef(0);
  const snapshotRef = React.useRef<MonitorSnapshot | null>(null);
  const pushStatusRef = React.useRef<PushStatusResult | null>(null);
  const soundEnabledRef = React.useRef(true);
  const loginInputRef = React.useRef<HTMLInputElement | null>(null);
  const hooterAudioRef = React.useRef<HTMLAudioElement | null>(null);
  const hooterBlobUrlRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  React.useEffect(() => {
    pushStatusRef.current = pushStatus;
  }, [pushStatus]);

  React.useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  const refreshPushState = React.useCallback(async () => {
    let next = await getPushStatus('refill');
    if (
      next.supported &&
      next.permission === 'granted' &&
      next.vapidConfigured &&
      !next.isSubscribed &&
      !isPushExplicitlyDisabled('refill')
    ) {
      const synced = await enablePushNotifications({
        scope: 'refill',
        requestPermission: false,
      });
      if (synced.ok) {
        next = await getPushStatus('refill');
      }
    }
    setPushStatus(next);
    setNotifPermission(next.permission);
    return next;
  }, []);

  const unlockAudio = React.useCallback(() => {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        if (!audioCtxRef.current) {
          audioCtxRef.current = new AudioCtx();
        }
        if (audioCtxRef.current.state === 'suspended') {
          void audioCtxRef.current.resume();
        }
      }
      if (!hooterBlobUrlRef.current) {
        hooterBlobUrlRef.current = createHooterWavBlobUrl();
      }
      if (!hooterAudioRef.current && hooterBlobUrlRef.current) {
        const audio = new Audio(hooterBlobUrlRef.current);
        audio.loop = true;
        audio.preload = 'auto';
        hooterAudioRef.current = audio;
      }
    } catch {
      // Ignore
    }
  }, []);

  const startHooterAlarm = React.useCallback(
    (alert: AlertEvent, isTest = false) => {
      const now = Date.now();
      setActiveAlarm({
        alertId: alert.alertId,
        playerId: alert.playerId,
        amount: alert.amount,
        message: alert.message,
        startedAt: now,
        expiresAt: now + ALARM_DURATION_MS,
        isTest,
      });
      setAlarmRemainingSec(Math.ceil(ALARM_DURATION_MS / 1000));
    },
    []
  );

  const dismissHooterAlarm = React.useCallback(() => {
    setActiveAlarm(null);
    setAlarmRemainingSec(0);
  }, []);

  React.useEffect(() => {
    const handleFirstInteraction = () => {
      unlockAudio();
    };
    window.addEventListener('pointerdown', handleFirstInteraction, { passive: true });
    window.addEventListener('keydown', handleFirstInteraction, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', handleFirstInteraction);
      window.removeEventListener('keydown', handleFirstInteraction);
    };
  }, [unlockAudio]);

  React.useEffect(() => {
    const stopLoopingAudio = () => {
      if (hooterAudioRef.current) {
        hooterAudioRef.current.pause();
        hooterAudioRef.current.currentTime = 0;
      }
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'none';
      }
    };

    if (!activeAlarm) {
      document.title = '1win Refill Monitor';
      stopLoopingAudio();
      return;
    }

    const updateRemaining = () => {
      const remaining = Math.max(0, Math.ceil((activeAlarm.expiresAt - Date.now()) / 1000));
      setAlarmRemainingSec(remaining);
      document.title = `🚨 ALERT (${formatCountdown(remaining)}) — 1win Refill Monitor`;
      if (remaining <= 0) {
        setActiveAlarm(null);
      }
    };

    updateRemaining();

    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: activeAlarm.isTest
            ? 'Test Hooter Alarm — Refill Monitor'
            : `Refill Alert — ID ${activeAlarm.playerId}`,
          artist: '1win Refill Monitor',
          album: `${activeAlarm.amount} NPR — ${activeAlarm.message}`,
          artwork: [{ src: '/icon-192x192.png', sizes: '192x192', type: 'image/png' }],
        });
        navigator.mediaSession.setActionHandler('stop', dismissHooterAlarm);
        navigator.mediaSession.setActionHandler('pause', dismissHooterAlarm);
      } catch {
        // Ignore MediaSession errors on unsupported browsers
      }
    }

    let fallbackTimer: ReturnType<typeof setInterval> | null = null;

    if (soundEnabled) {
      unlockAudio();
      const audio = hooterAudioRef.current;
      if (audio) {
        audio.loop = true;
        audio.volume = 1;
        void audio.play().then(
          () => {
            if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
              navigator.mediaSession.playbackState = 'playing';
            }
          },
          () => {
            // Fallback to Web Audio pulse if HTMLAudio autoplay is blocked
            playHooterPulse(audioCtxRef, true);
            fallbackTimer = setInterval(() => {
              if (Date.now() >= activeAlarm.expiresAt) {
                setActiveAlarm(null);
                return;
              }
              if (soundEnabledRef.current) {
                playHooterPulse(audioCtxRef, true);
              }
            }, HOOTER_INTERVAL_MS);
          }
        );
      } else {
        playHooterPulse(audioCtxRef, true);
        fallbackTimer = setInterval(() => {
          if (Date.now() >= activeAlarm.expiresAt) {
            setActiveAlarm(null);
            return;
          }
          if (soundEnabledRef.current) {
            playHooterPulse(audioCtxRef, true);
          }
        }, HOOTER_INTERVAL_MS);
      }
    } else {
      stopLoopingAudio();
    }

    const countdownTimer = setInterval(updateRemaining, 1000);

    return () => {
      if (fallbackTimer) clearInterval(fallbackTimer);
      clearInterval(countdownTimer);
      stopLoopingAudio();
      document.title = '1win Refill Monitor';
    };
  }, [activeAlarm, soundEnabled, dismissHooterAlarm, unlockAudio]);

  const applySnapshot = React.useCallback((data: MonitorSnapshot) => {
    consecutiveErrorsRef.current = 0;
    setIsBrowserOffline(false);
    setApiError(null);
    setSnapshot(data);
  }, []);

  const fetchSnapshotOnce = React.useCallback(async (timeoutMs: number) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch('/api/refill-monitor', {
        cache: 'no-store',
        signal: controller.signal,
      });
      const data = await parseJsonSafe<MonitorSnapshot & { error?: string }>(res);
      return { res, data };
    } finally {
      clearTimeout(timeoutId);
    }
  }, []);

  const fetchSnapshot = React.useCallback(async () => {
    if (inFlightRef.current) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setIsBrowserOffline(true);
      setApiError('Browser is offline. Waiting for internet connection...');
      return;
    }

    inFlightRef.current = true;
    try {
      let attempt: { res: Response; data: (MonitorSnapshot & { error?: string }) | null } | null = null;
      let lastErr: unknown = null;

      for (let i = 0; i < 2; i += 1) {
        try {
          attempt = await fetchSnapshotOnce(20_000);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            break;
          }
          if (i === 0) {
            await new Promise((resolve) => setTimeout(resolve, 1200));
          }
        }
      }

      if (lastErr || !attempt) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          setIsBrowserOffline(true);
          setApiError('Browser is offline. Waiting for internet connection...');
          return;
        }
        consecutiveErrorsRef.current += 1;
        const isAbort = lastErr instanceof Error && lastErr.name === 'AbortError';
        setApiError(
          isAbort
            ? 'Monitor API timed out (server waking up). Retrying automatically...'
            : 'Unable to reach monitor API right now. Retrying automatically...'
        );
        return;
      }

      const { res, data } = attempt;
      if (!res.ok || !data) {
        consecutiveErrorsRef.current += 1;
        setApiError(data?.error ?? `Monitor API returned HTTP ${res.status}.`);
        return;
      }

      applySnapshot(data);

      if (!initializedInputsRef.current) {
        initializedInputsRef.current = true;
        setIdsText(data.config.ids.join('\n'));
        setAmountInput(String(data.config.amount));
        setIntervalInput(String(data.config.intervalSeconds));
      }

      if (
        data.latestAlert &&
        data.latestAlert.alertId !== lastHandledAlertIdRef.current
      ) {
        const isFirstLoad = lastHandledAlertIdRef.current === null;
        lastHandledAlertIdRef.current = data.latestAlert.alertId;

        if (!isFirstLoad) {
          startHooterAlarm(data.latestAlert);
          if (!pushStatusRef.current?.isSubscribed) {
            const lowerMsg = data.latestAlert.message.toLowerCase();
            const isLowCash =
              lowerMsg.includes('insufficient') ||
              lowerMsg.includes('not enough') ||
              lowerMsg.includes('low balance') ||
              lowerMsg.includes('less cash') ||
              lowerMsg.includes('available balance');
            fireBrowserNotification(
              isLowCash
                ? `Low Profile Cash (Ready) — ID ${data.latestAlert.playerId}`
                : `Cash Limit Exceeded — ID ${data.latestAlert.playerId}`,
              `Amount: ${data.latestAlert.amount} NPR — "${data.latestAlert.message}"`,
              `refill-alert-${data.latestAlert.alertId}`
            );
          }
        }
      }
    } finally {
      inFlightRef.current = false;
    }
  }, [applySnapshot, fetchSnapshotOnce, startHooterAlarm]);

  React.useEffect(() => {
    queueMicrotask(() => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setIsBrowserOffline(true);
      }
      void refreshPushState();
    });

    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let resumeTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      const snap = snapshotRef.current;
      const isActiveLocal = Boolean(snap?.running || snap?.checkingNow);
      const cloudPollMs = snap?.config?.intervalSeconds
        ? Math.min(10000, Math.max(2000, Math.round((snap.config.intervalSeconds * 1000) / 2)))
        : 5000;
      const baseDelay = isActiveLocal ? 2500 : snap?.cloudEnabled ? cloudPollMs : 15000;
      const backoffDelay =
        consecutiveErrorsRef.current > 0
          ? Math.min(30000, baseDelay * Math.pow(2, Math.min(2, consecutiveErrorsRef.current)))
          : baseDelay;

      pollTimer = setTimeout(async () => {
        if (!cancelled && (document.visibilityState !== 'hidden' || isActiveLocal || snap?.cloudEnabled)) {
          await fetchSnapshot();
        }
        scheduleNext();
      }, backoffDelay);
    };

    const init = async () => {
      await fetchSnapshot();
      scheduleNext();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        if (resumeTimer) clearTimeout(resumeTimer);
        resumeTimer = setTimeout(() => {
          if (!cancelled) void fetchSnapshot();
        }, 350);
      }
    };

    const handleOnline = () => {
      setIsBrowserOffline(false);
      consecutiveErrorsRef.current = 0;
      setApiError(null);
      void fetchSnapshot();
    };

    const handleOffline = () => {
      setIsBrowserOffline(true);
      setApiError('Browser is offline. Waiting for internet connection...');
    };

    const handleSwMessage = (event: MessageEvent) => {
      if (event.data?.type === 'PUSH_RECEIVED') {
        const payload = event.data?.payload as { title?: string; body?: string; type?: string } | undefined;
        if (payload?.type && payload.type !== 'TEST') {
          startHooterAlarm({
            alertId: `push-${Date.now()}`,
            playerId: snapshotRef.current?.currentPlayerId ?? 'Detected',
            amount: snapshotRef.current?.config.amount ?? 1000,
            message: payload.body ?? payload.title ?? 'Refill alert detected',
            timestamp: new Date().toISOString(),
          });
        } else if (soundEnabledRef.current) {
          playHooterPulse(audioCtxRef, true);
        }
        void fetchSnapshot();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }
    void init();

    return () => {
      cancelled = true;
      if (pollTimer) clearTimeout(pollTimer);
      if (resumeTimer) clearTimeout(resumeTimer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
    };
  }, [fetchSnapshot, refreshPushState, startHooterAlarm]);

  const handleRequestNotifications = async () => {
    unlockAudio();
    setPushBusy(true);
    setFeedback(null);
    try {
      const result = await enablePushNotifications({
        scope: 'refill',
        requestPermission: true,
      });
      await refreshPushState();
      if (!result.ok) {
        setFeedback({
          type: 'error',
          text: result.error ?? 'Failed to enable background Web Push notifications.',
        });
        return;
      }
      setFeedback({
        type: 'success',
        text: 'Background Web Push enabled! Native device notifications will appear even when this tab is closed.',
      });
    } finally {
      setPushBusy(false);
    }
  };

  const handleDisablePush = async () => {
    setPushBusy(true);
    setFeedback(null);
    try {
      await disablePushNotifications('refill');
      await refreshPushState();
      setFeedback({ type: 'success', text: 'Background Web Push disabled for this device.' });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to disable push notifications.',
      });
    } finally {
      setPushBusy(false);
    }
  };

  const handleTestAlert = async () => {
    unlockAudio();
    startHooterAlarm(
      {
        alertId: `test-${Date.now()}`,
        playerId: parseIdsInput(idsText)[0] ?? 'TEST-ID',
        amount: Number(amountInput) || 1000,
        message: 'Test hooter alarm — runs up to 10 minutes until you click Dismiss.',
        timestamp: new Date().toISOString(),
      },
      true
    );

    setPushBusy(true);
    try {
      let currentStatus = pushStatus;
      if (
        !currentStatus?.isSubscribed &&
        currentStatus?.supported &&
        currentStatus.permission === 'granted' &&
        currentStatus.vapidConfigured
      ) {
        const synced = await enablePushNotifications({
          scope: 'refill',
          requestPermission: false,
        });
        if (synced.ok) {
          currentStatus = await refreshPushState();
        }
      }

      if (currentStatus?.isSubscribed) {
        const pushRes = await sendTestWebPush({
          url: '/refill-monitor',
          endpoint: currentStatus.endpoint,
        });
        if (pushRes.ok) {
          setFeedback({
            type: 'success',
            text: `Triggered test chime + native background Web Push (${pushRes.sent} device).`,
          });
        } else {
          setFeedback({
            type: 'error',
            text: pushRes.error ?? 'Background Web Push test failed.',
          });
        }
        return;
      }

      if ('Notification' in window && Notification.permission === 'granted') {
        fireBrowserNotification(
          'Test Alert — 1win Refill Monitor',
          'In-tab notification succeeded, but background Web Push is not subscribed yet.'
        );
        setFeedback({
          type: 'error',
          text: currentStatus?.vapidConfigured === false
            ? 'In-tab alert fired, but server VAPID keys are missing so closed-tab push cannot run yet.'
            : 'In-tab alert fired, but click Enable Push to arm closed-tab background notifications.',
        });
        return;
      }

      setFeedback({
        type: 'error',
        text: 'Click Enable Push first to allow native device notifications.',
      });
    } finally {
      setPushBusy(false);
    }
  };

  const handleOpenBrowser = async () => {
    unlockAudio();
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/refill-monitor/browser', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'open' }),
      });
      const data = await parseJsonSafe<MonitorSnapshot & { error?: string }>(res);
      if (!res.ok || !data) {
        if (data?.config) setSnapshot(data);
        setFeedback({
          type: 'error',
          text: data?.error ?? `Failed to open Chrome window (HTTP ${res.status}).`,
        });
      } else {
        applySnapshot(data);
        setFeedback({
          type: 'success',
          text: 'Chrome opened to 1win.win/home/refill. Log in there if needed, then click Start Monitoring or Sync Session to Cloud.',
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to open Chrome window.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSyncLocalSession = async () => {
    unlockAudio();
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/refill-monitor/browser', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync_session' }),
      });
      const data = await parseJsonSafe<MonitorSnapshot & { error?: string }>(res);
      if (!res.ok || !data) {
        setFeedback({
          type: 'error',
          text: data?.error ?? `Failed to sync login session (HTTP ${res.status}).`,
        });
      } else {
        applySnapshot(data);
        setFeedback({
          type: 'success',
          text: 'Encrypted 1win login session synced! Cloud cron will now use it automatically.',
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to sync session.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleImportSessionToken = async () => {
    unlockAudio();
    if (!sessionTokenInput.trim()) {
      setFeedback({ type: 'error', text: 'Paste Playwright storageState JSON or base64 token first.' });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/refill-monitor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'import_session',
          sessionToken: sessionTokenInput.trim(),
        }),
      });
      const data = await parseJsonSafe<MonitorSnapshot & { error?: string }>(res);
      if (!res.ok || !data) {
        setFeedback({
          type: 'error',
          text: data?.error ?? `Failed to import session (HTTP ${res.status}).`,
        });
      } else {
        applySnapshot(data);
        setSessionTokenInput('');
        setShowSessionImport(false);
        setFeedback({
          type: 'success',
          text: '1win session encrypted & saved to cloud database for automated cron.',
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to import session.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveCredentials = async () => {
    unlockAudio();
    if (!loginIdInput.trim() || !loginPasswordInput) {
      setFeedback({
        type: 'error',
        text: 'Enter both your 1win email/login ID and password.',
      });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/refill-monitor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'save_credentials',
          loginId: loginIdInput.trim(),
          password: loginPasswordInput,
        }),
      });
      const data = await parseJsonSafe<MonitorSnapshot & { error?: string }>(res);
      if (!res.ok || !data) {
        setFeedback({
          type: 'error',
          text: data?.error ?? `Failed to save credentials (HTTP ${res.status}).`,
        });
      } else {
        applySnapshot(data);
        setLoginPasswordInput('');
        setFeedback({
          type: 'success',
          text: data.dbConfigured
            ? 'Encrypted 1win login credentials saved to Postgres! Auto-login will run if session expires.'
            : '1win credentials saved for this local session.',
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to save credentials.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleLoginWithCredentials = async () => {
    unlockAudio();
    const hasInputs = Boolean(loginIdInput.trim() && loginPasswordInput);
    const hasSaved = Boolean(snapshot?.hasCloudCredentials);
    if (!hasInputs && !hasSaved) {
      setFeedback({
        type: 'error',
        text: 'Enter your 1win email/login ID and password first.',
      });
      loginInputRef.current?.focus();
      loginInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    if ((loginIdInput.trim() && !loginPasswordInput) || (!loginIdInput.trim() && loginPasswordInput)) {
      setFeedback({
        type: 'error',
        text: 'Enter both email/login ID and password, or leave both blank to use saved credentials.',
      });
      return;
    }

    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/refill-monitor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'login_credentials',
          ...(hasInputs
            ? { loginId: loginIdInput.trim(), password: loginPasswordInput }
            : {}),
        }),
      });
      const data = await parseJsonSafe<
        MonitorSnapshot & {
          error?: string;
          loggedInLocally?: boolean;
          dispatchResult?: { triggered: boolean; message: string } | null;
        }
      >(res);

      if (!res.ok || !data) {
        setFeedback({
          type: 'error',
          text: data?.error ?? `1win login failed (HTTP ${res.status}).`,
        });
        return;
      }

      applySnapshot(data);
      setLoginPasswordInput('');

      if (data.loggedInLocally) {
        setFeedback({
          type: 'success',
          text: data.dbConfigured
            ? 'Logged into 1win in Chrome and synced fresh encrypted session to Postgres!'
            : 'Logged into 1win in local Chrome!',
        });
      } else if (data.dispatchResult) {
        setFeedback({
          type: data.dispatchResult.triggered ? 'success' : 'error',
          text: data.dispatchResult.triggered
            ? 'Credentials saved & triggered. First cycle results will appear in ~30-60s and run continuously until paused.'
            : `Credentials saved, but cloud trigger failed: ${data.dispatchResult.message}`,
        });
      } else {
        setFeedback({
          type: 'success',
          text: '1win login completed.',
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to log in with credentials.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleClearCredentials = async () => {
    unlockAudio();
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/refill-monitor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'clear_credentials' }),
      });
      const data = await parseJsonSafe<MonitorSnapshot & { error?: string }>(res);
      if (!res.ok || !data) {
        setFeedback({
          type: 'error',
          text: data?.error ?? `Failed to clear credentials (HTTP ${res.status}).`,
        });
      } else {
        applySnapshot(data);
        setLoginIdInput('');
        setLoginPasswordInput('');
        setFeedback({
          type: 'success',
          text: 'Stored 1win login credentials cleared.',
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to clear credentials.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveConfig = async () => {
    unlockAudio();
    setBusy(true);
    setFeedback(null);
    try {
      const ids = parseIdsInput(idsText);
      const amount = Number(amountInput) || 1000;
      const intervalSeconds = Math.max(5, Number(intervalInput) || 20);
      const res = await fetch('/api/refill-monitor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update_config',
          ids,
          amount,
          intervalSeconds,
        }),
      });
      const data = await parseJsonSafe<MonitorSnapshot & { error?: string }>(res);
      if (!res.ok || !data) {
        setFeedback({
          type: 'error',
          text: data?.error ?? `Failed to save settings (HTTP ${res.status}).`,
        });
      } else {
        applySnapshot(data);
        setIdsText(data.config.ids.join('\n'));
        setAmountInput(String(data.config.amount));
        setIntervalInput(String(data.config.intervalSeconds));
        setFeedback({
          type: 'success',
          text: `Saved ${data.config.ids.length} player ID(s), amount ${data.config.amount} NPR, every ${data.config.intervalSeconds}s.`,
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to save settings.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleClearLogs = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/refill-monitor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'clear_logs' }),
      });
      const data = await parseJsonSafe<MonitorSnapshot & { error?: string }>(res);
      if (!res.ok || !data) {
        setFeedback({
          type: 'error',
          text: data?.error ?? `Failed to clear logs (HTTP ${res.status}).`,
        });
      } else {
        lastHandledAlertIdRef.current = null;
        applySnapshot(data);
        setFeedback({
          type: 'success',
          text: 'Cleared check logs and reset counters.',
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to clear logs.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleCloudCron = async () => {
    unlockAudio();
    setBusy(true);
    setFeedback(null);
    const nextEnabled = !(snapshot?.cloudEnabled ?? true);
    try {
      const res = await fetch('/api/refill-monitor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'set_cloud_enabled',
          cloudEnabled: nextEnabled,
        }),
      });
      const data = await parseJsonSafe<
        MonitorSnapshot & { error?: string; dispatchResult?: { triggered: boolean; message: string } }
      >(res);
      if (!res.ok || !data) {
        setFeedback({
          type: 'error',
          text: data?.error ?? `Failed to update Cloud Cron status (HTTP ${res.status}).`,
        });
      } else {
        applySnapshot(data);
        setFeedback({
          type: 'success',
          text: nextEnabled
            ? data.dispatchResult?.triggered
              ? `Cloud Cron resumed. ${data.dispatchResult.message}`
              : 'Cloud Cron enabled. Continuous monitoring is active.'
            : 'Cloud Cron paused. Running loop will stop after the current check.',
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to update Cloud Cron status.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleTriggerGitHubRun = async () => {
    unlockAudio();
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/refill-monitor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'trigger_github' }),
      });
      const data = await parseJsonSafe<
        MonitorSnapshot & { error?: string; dispatchResult?: { triggered: boolean; message: string } }
      >(res);
      if (data?.config) applySnapshot(data);
      if (!res.ok || !data?.dispatchResult?.triggered) {
        setFeedback({
          type: 'error',
          text:
            data?.dispatchResult?.message ??
            data?.error ??
            `Unable to trigger cloud check (HTTP ${res.status}).`,
        });
      } else {
        setFeedback({
          type: 'success',
          text: data.dispatchResult.message,
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to trigger cloud check.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleStart = async () => {
    unlockAudio();
    setBusy(true);
    setFeedback(null);
    try {
      if (!isPushExplicitlyDisabled('refill')) {
        await enablePushNotifications({
          scope: 'refill',
          requestPermission: typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'default',
        });
        await refreshPushState();
      }

      const ids = parseIdsInput(idsText);
      const amount = Number(amountInput) || 1000;
      const intervalSeconds = Math.max(5, Number(intervalInput) || 20);

      const res = await fetch('/api/refill-monitor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'start',
          ids,
          amount,
          intervalSeconds,
        }),
      });
      const data = await parseJsonSafe<MonitorSnapshot & { error?: string }>(res);
      if (!res.ok || !data) {
        if (data?.config) setSnapshot(data);
        setFeedback({
          type: 'error',
          text: data?.error ?? `Failed to start monitoring (HTTP ${res.status}).`,
        });
      } else {
        applySnapshot(data);
        setIdsText(data.config.ids.join('\n'));
        setAmountInput(String(data.config.amount));
        setIntervalInput(String(data.config.intervalSeconds));
        setFeedback({
          type: 'success',
          text: 'Monitoring started. Running continuously until you click Stop.',
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to start monitoring.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/refill-monitor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'stop' }),
      });
      const data = await parseJsonSafe<MonitorSnapshot & { error?: string }>(res);
      if (!res.ok || !data) {
        setFeedback({
          type: 'error',
          text: data?.error ?? `Failed to stop monitoring (HTTP ${res.status}).`,
        });
      } else {
        applySnapshot(data);
        setFeedback({ type: 'success', text: 'Monitoring stopped.' });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to stop monitoring.',
      });
    } finally {
      setBusy(false);
    }
  };

  const renderOutcomeBadge = (outcome: CheckOutcome) => {
    switch (outcome) {
      case 'ALERT':
        return (
          <Badge className="bg-emerald-600 text-white border-transparent">
            ALERT (LIMIT / LOW CASH)
          </Badge>
        );
      case 'IGNORED':
        return <Badge variant="secondary">IGNORED (CAN&apos;T DEPOSIT)</Badge>;
      case 'AUTH_REQUIRED':
        return (
          <Badge className="bg-amber-500/20 text-amber-400 border-amber-500/30">
            LOGIN REQUIRED
          </Badge>
        );
      case 'ERROR':
        return (
          <Badge className="bg-red-500/20 text-red-400 border-red-500/30">
            ERROR
          </Badge>
        );
      default:
        return <Badge variant="outline">OTHER</Badge>;
    }
  };

  const isRunning = snapshot?.running ?? false;
  const browserOpen = snapshot?.browserOpen ?? false;
  const isSupported = snapshot?.supported ?? true;
  const cloudEnabled = snapshot?.cloudEnabled ?? true;
  const hasCloudSession = snapshot?.hasCloudSession ?? false;
  const hasCloudCredentials = snapshot?.hasCloudCredentials ?? false;
  const isAuthError = Boolean(
    snapshot?.lastError &&
      /\/login|session|unauthorized|unauthenticated|credential|auth/i.test(snapshot.lastError)
  );

  return (
    <div className="min-h-screen bg-background text-foreground">
      {activeAlarm && (
        <div
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="refill-alarm-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-2xl border-2 border-red-500 bg-card p-6 shadow-2xl shadow-red-500/30">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-red-600 text-white animate-pulse">
                  <AlertTriangle className="h-6 w-6" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h2 id="refill-alarm-title" className="text-lg font-bold text-red-500">
                      {activeAlarm.isTest ? 'Test Hooter Alarm' : 'Refill Result Detected!'}
                    </h2>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Auto-stops in <span className="font-mono font-semibold text-foreground">{formatCountdown(alarmRemainingSec)}</span> (10m max)
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={dismissHooterAlarm}
                aria-label="Dismiss alarm"
                className="h-8 w-8 text-muted-foreground hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>

            <div className="mt-4 space-y-2 rounded-xl border border-red-500/30 bg-red-500/10 p-3.5 text-sm">
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">Player ID</span>
                <span className="font-mono font-bold text-foreground">{activeAlarm.playerId}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">Amount</span>
                <span className="font-semibold text-foreground">{activeAlarm.amount} NPR</span>
              </div>
              <div className="pt-1 border-t border-red-500/20">
                <div className="text-xs text-muted-foreground">Detected Message</div>
                <div className="mt-0.5 font-medium text-foreground break-words">
                  {activeAlarm.message}
                </div>
              </div>
            </div>

            <div className="mt-5 flex flex-col sm:flex-row gap-2.5">
              <Button
                type="button"
                variant="destructive"
                onClick={dismissHooterAlarm}
                className="flex-1 gap-2 font-semibold"
              >
                <Square className="h-4 w-4" />
                Dismiss Alarm
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  unlockAudio();
                  setSoundEnabled((v) => !v);
                }}
                className="gap-2"
              >
                {soundEnabled ? (
                  <>
                    <VolumeX className="h-4 w-4" />
                    Mute Hooter
                  </>
                ) : (
                  <>
                    <Volume2 className="h-4 w-4 text-emerald-500" />
                    Unmute Hooter
                  </>
                )}
              </Button>
            </div>
          </div>
        </div>
      )}
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4 sm:px-6 gap-3">
          <div className="flex items-center gap-3">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
            >
              <ArrowLeft className="h-4 w-4" />
              Home
            </Link>
            <span className="text-border">/</span>
            <div className="flex items-center gap-2">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-600 text-white">
                <Activity className="h-4 w-4" />
              </div>
              <span className="text-base font-bold tracking-tight">1win Refill Monitor</span>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap justify-end">
            {isBrowserOffline && (
              <Badge className="gap-1 bg-red-600 text-white border-transparent">
                <WifiOff className="h-3 w-3" />
                Offline
              </Badge>
            )}
            <Badge
              variant={hasCloudSession ? 'default' : 'secondary'}
              className={hasCloudSession ? 'bg-blue-600 text-white border-transparent' : ''}
            >
              {hasCloudSession ? 'Session Synced' : 'No Cloud Session'}
            </Badge>
            <Badge
              variant={hasCloudCredentials ? 'default' : 'secondary'}
              className={hasCloudCredentials ? 'bg-emerald-600 text-white border-transparent' : ''}
            >
              {hasCloudCredentials ? 'Login Saved' : 'No Saved Login'}
            </Badge>
            <Badge
              variant={cloudEnabled ? 'default' : 'outline'}
              className={cloudEnabled ? 'bg-emerald-600 text-white border-transparent' : ''}
            >
              {cloudEnabled
                ? `Cloud Cron: Active (${snapshot?.config.intervalSeconds ?? 20}s)`
                : 'Cloud Cron: Paused'}
            </Badge>
            {isSupported && (
              <>
                <Badge
                  variant={browserOpen ? 'default' : 'secondary'}
                  className={browserOpen ? 'bg-emerald-600 text-white border-transparent' : ''}
                >
                  {browserOpen ? 'Chrome Open' : 'Chrome Closed'}
                </Badge>
                <Badge
                  variant={isRunning ? 'default' : 'outline'}
                  className={isRunning ? 'bg-emerald-600 text-white border-transparent' : ''}
                >
                  {isRunning
                    ? snapshot?.checkingNow
                      ? 'Checking...'
                      : `Running (${(snapshot?.config.intervalSeconds ?? 20) === 60 ? '1m' : `${snapshot?.config.intervalSeconds ?? 20}s`} loop)`
                    : 'Stopped'}
                </Badge>
              </>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-6 px-4 py-8 sm:px-6">
        {apiError && (
          <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-red-400 shrink-0" />
              <span>{apiError}</span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void fetchSnapshot()}
              className="gap-1.5 shrink-0"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Retry
            </Button>
          </div>
        )}

        {feedback && (
          <div
            className={`rounded-xl border px-4 py-3 text-sm flex items-center gap-2 ${
              feedback.type === 'error'
                ? 'border-red-500/40 bg-red-500/10 text-red-200'
                : 'border-border bg-card text-foreground'
            }`}
          >
            {feedback.type === 'error' ? (
              <AlertTriangle className="h-4 w-4 text-red-400 shrink-0" />
            ) : (
              <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
            )}
            <span>{feedback.text}</span>
          </div>
        )}

        {snapshot?.lastError && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" />
              <span>{snapshot.lastError}</span>
            </div>
            {isAuthError && (
              <Button
                type="button"
                size="sm"
                onClick={() => void handleLoginWithCredentials()}
                disabled={busy}
                className="gap-1.5 bg-amber-500 text-black hover:bg-amber-400 shrink-0"
              >
                <LogIn className="h-3.5 w-3.5" />
                {hasCloudCredentials || (loginIdInput.trim() && loginPasswordInput)
                  ? 'Re-Login to 1win Now'
                  : 'Enter 1win Login'}
              </Button>
            )}
          </div>
        )}

        <div className="grid gap-6 lg:grid-cols-3">
          {/* Left column: Controls & Configuration */}
          <Card className="lg:col-span-1">
            <CardHeader>
              <CardTitle>Control Panel</CardTitle>
              <CardDescription>
                Configure IDs &amp; amount for both local Chrome and cloud cron runs.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {isSupported && (
                <div className="flex flex-col gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleOpenBrowser}
                    disabled={busy}
                    className="w-full justify-start gap-2"
                  >
                    <Globe className="h-4 w-4" />
                    {browserOpen ? 'Focus Login Chrome Window' : 'Open Login Chrome Window'}
                  </Button>

                  {!isRunning ? (
                    <Button
                      type="button"
                      onClick={handleStart}
                      disabled={busy}
                      className="w-full gap-2 bg-emerald-600 text-white hover:bg-emerald-700"
                    >
                      <Play className="h-4 w-4" />
                      Start Local Monitoring
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="destructive"
                      onClick={handleStop}
                      disabled={busy}
                      className="w-full gap-2"
                    >
                      <Square className="h-4 w-4" />
                      Stop Local Monitoring
                    </Button>
                  )}

                  {snapshot?.dbConfigured && (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={handleSyncLocalSession}
                      disabled={busy}
                      className="w-full justify-start gap-2"
                    >
                      <Upload className="h-4 w-4" />
                      Sync Login Session to Cloud
                    </Button>
                  )}
                </div>
              )}

              {/* Cloud Worker Cron Controls */}
              <div className={`space-y-2 ${isSupported ? 'pt-2 border-t border-border' : ''}`}>
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>Cloud Worker Cron</span>
                  <span className="font-medium">
                    {snapshot?.lastSource
                      ? `Last: ${snapshot.lastSource === 'github-actions' ? 'cloud' : snapshot.lastSource}`
                      : 'Ready'}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Button
                    type="button"
                    variant={cloudEnabled ? 'outline' : 'default'}
                    size="sm"
                    onClick={handleToggleCloudCron}
                    disabled={busy || !snapshot?.dbConfigured}
                    className="gap-1.5"
                  >
                    {cloudEnabled ? (
                      <>
                        <Pause className="h-3.5 w-3.5" />
                        Pause Cron
                      </>
                    ) : (
                      <>
                        <Play className="h-3.5 w-3.5" />
                        Resume Cron
                      </>
                    )}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleTriggerGitHubRun}
                    disabled={busy}
                    className="gap-1.5"
                  >
                    <Cloud className="h-3.5 w-3.5" />
                    Run Now
                  </Button>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowSessionImport((v) => !v)}
                  className="w-full justify-start gap-1.5 text-xs"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  {showSessionImport ? 'Hide Session Token Import' : 'Import 1win Session Token'}
                </Button>
                {showSessionImport && (
                  <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-2.5">
                    <textarea
                      rows={3}
                      value={sessionTokenInput}
                      onChange={(e) => setSessionTokenInput(e.target.value)}
                      placeholder="Paste base64 or JSON from `npm run refill:export-session`"
                      className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-ring"
                    />
                    <Button
                      type="button"
                      size="sm"
                      onClick={handleImportSessionToken}
                      disabled={busy}
                      className="w-full"
                    >
                      Save Encrypted Session
                    </Button>
                  </div>
                )}

                <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <Lock className="h-3.5 w-3.5 text-muted-foreground" />
                      1win Login Credentials
                    </span>
                    <Badge
                      variant={hasCloudCredentials ? 'default' : 'secondary'}
                      className={`text-[10px] ${
                        hasCloudCredentials ? 'bg-emerald-600 text-white border-transparent' : ''
                      }`}
                    >
                      {hasCloudCredentials ? 'Saved · Auto-Login 40m' : 'Not Saved'}
                    </Badge>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {hasCloudCredentials && snapshot?.loginHint
                      ? `Encrypted credentials saved for ${snapshot.loginHint}. Automatically re-logins every ${snapshot.autoReloginIntervalMinutes ?? 40} minutes to keep your session active.`
                      : 'Log in once with your 1win email/ID & password — credentials are saved encrypted and auto-relogin every 40 minutes to stay in session.'}
                  </p>
                  {hasCloudCredentials && (snapshot?.lastLoginAt || snapshot?.nextReloginAt) && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-500/20 bg-emerald-500/5 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                      <span>
                        Last login:{' '}
                        <strong className="text-foreground">
                          {snapshot.lastLoginAt
                            ? new Date(snapshot.lastLoginAt).toLocaleTimeString()
                            : '—'}
                        </strong>
                      </span>
                      <span>
                        Next auto-login:{' '}
                        <strong className="text-emerald-400">
                          {snapshot.nextReloginAt
                            ? new Date(snapshot.nextReloginAt).toLocaleTimeString()
                            : 'Every 40m'}
                        </strong>
                      </span>
                    </div>
                  )}
                  <Input
                    ref={loginInputRef}
                    type="text"
                    autoComplete="username"
                    value={loginIdInput}
                    onChange={(e) => setLoginIdInput(e.target.value)}
                    placeholder={
                      snapshot?.loginHint
                        ? `Saved (${snapshot.loginHint}) — enter to update`
                        : '1win email or login ID'
                    }
                    className="h-8 text-xs"
                  />
                  <div className="relative">
                    <Input
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={loginPasswordInput}
                      onChange={(e) => setLoginPasswordInput(e.target.value)}
                      placeholder={
                        hasCloudCredentials
                          ? '•••••••• (saved) — enter to update'
                          : '1win password'
                      }
                      className="h-8 pr-8 text-xs"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    >
                      {showPassword ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void handleLoginWithCredentials()}
                    disabled={busy}
                    className="w-full gap-1.5 bg-emerald-600 text-white hover:bg-emerald-700"
                  >
                    <LogIn className="h-3.5 w-3.5" />
                    {loginIdInput.trim() && loginPasswordInput
                      ? 'Save & Login to 1win'
                      : hasCloudCredentials
                        ? 'Login to 1win Now'
                        : 'Save & Login to 1win'}
                  </Button>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => void handleSaveCredentials()}
                      disabled={busy || !loginIdInput.trim() || !loginPasswordInput}
                      className="flex-1 text-xs"
                    >
                      Save Only
                    </Button>
                    {hasCloudCredentials && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void handleClearCredentials()}
                        disabled={busy}
                        className="gap-1 text-xs text-red-400 hover:text-red-300"
                      >
                        <Trash2 className="h-3 w-3" />
                        Clear
                      </Button>
                    )}
                  </div>
                </div>
              </div>

              <div className="space-y-1.5 pt-2 border-t border-border">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-muted-foreground">
                    Player IDs (one per line or comma-separated)
                  </label>
                  {idsText.trim().length > 0 && (
                    <button
                      type="button"
                      onClick={() => setIdsText('')}
                      className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground transition-colors"
                    >
                      <Trash2 className="h-3 w-3" />
                      Clear
                    </button>
                  )}
                </div>
                <textarea
                  rows={5}
                  value={idsText}
                  onChange={(e) => setIdsText(e.target.value)}
                  placeholder="Enter player IDs (one per line or comma-separated)"
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">Amount (NPR)</label>
                  <Input
                    type="number"
                    min={150}
                    value={amountInput}
                    onChange={(e) => setAmountInput(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-1">
                    <label className="text-xs font-medium text-muted-foreground">Interval (sec, min 5)</label>
                    {snapshot?.config?.intervalSeconds !== undefined && (
                      <span className="text-[11px] text-muted-foreground">
                        Synced: {snapshot.config.intervalSeconds}s
                      </span>
                    )}
                  </div>
                  <Input
                    type="number"
                    min={5}
                    value={intervalInput}
                    onChange={(e) => setIntervalInput(e.target.value)}
                  />
                </div>
              </div>

              <Button
                type="button"
                variant="secondary"
                onClick={handleSaveConfig}
                disabled={busy}
                className="w-full gap-2"
              >
                <Save className="h-4 w-4" />
                Save IDs &amp; Settings
              </Button>

              <div className="space-y-2 pt-2 border-t border-border">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>Device Notifications</span>
                  <span className="font-medium uppercase">
                    {pushStatus?.isSubscribed
                      ? `PUSH ACTIVE (${pushStatus.deviceCount})`
                      : notifPermission}
                  </span>
                </div>
                {pushStatus && !pushStatus.supported && (
                  <p className="text-[11px] text-amber-400">
                    {pushStatus.unsupportedReason ?? 'Web Push requires HTTPS or http://localhost.'}
                  </p>
                )}
                {pushStatus && pushStatus.supported && !pushStatus.vapidConfigured && (
                  <p className="text-[11px] text-amber-400">
                    VAPID keys missing on server (set NEXT_PUBLIC_VAPID_PUBLIC_KEY &amp; VAPID_PRIVATE_KEY).
                  </p>
                )}
                <div className="grid grid-cols-2 gap-2">
                  {pushStatus?.isSubscribed ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={pushBusy}
                      onClick={() => void handleDisablePush()}
                      className="gap-1.5"
                    >
                      <BellOff className="h-3.5 w-3.5 text-emerald-500" />
                      {pushBusy ? 'Updating...' : 'Disable Push'}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={pushBusy}
                      onClick={() => void handleRequestNotifications()}
                      className="gap-1.5"
                    >
                      <Bell className="h-3.5 w-3.5" />
                      {pushBusy ? 'Enabling...' : 'Enable Push'}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      unlockAudio();
                      setSoundEnabled((v) => !v);
                    }}
                    className="gap-1.5"
                  >
                    {soundEnabled ? (
                      <>
                        <Volume2 className="h-3.5 w-3.5 text-emerald-500" />
                        Sound On
                      </>
                    ) : (
                      <>
                        <VolumeX className="h-3.5 w-3.5 text-muted-foreground" />
                        Sound Off
                      </>
                    )}
                  </Button>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pushBusy}
                  onClick={() => void handleTestAlert()}
                  className="w-full text-xs"
                >
                  {pushBusy ? 'Testing Push...' : 'Test 10m Hooter + Push'}
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* Right column: Status & Live Logs */}
          <div className="space-y-6 lg:col-span-2">
            <div className="grid gap-4 sm:grid-cols-4">
              <Card>
                <CardContent className="pt-5">
                  <div className="text-xs text-muted-foreground">Cycles Run</div>
                  <div className="mt-1 text-2xl font-bold">{snapshot?.cycleCount ?? 0}</div>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="pt-5">
                  <div className="text-xs text-muted-foreground">Alerts Found</div>
                  <div className="mt-1 text-2xl font-bold text-emerald-500">
                    {snapshot?.alertCount ?? 0}
                  </div>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="pt-5">
                  <div className="text-xs text-muted-foreground">Active ID</div>
                  <div className="mt-1 text-lg font-semibold font-mono truncate">
                    {snapshot?.currentPlayerId ?? '—'}
                  </div>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="pt-5">
                  <div className="text-xs text-muted-foreground">Last Run</div>
                  <div className="mt-1 text-sm font-medium">
                    {snapshot?.lastCycleAt
                      ? new Date(snapshot.lastCycleAt).toLocaleTimeString()
                      : '—'}
                  </div>
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardHeader className="flex flex-row items-center justify-between">
                <div>
                  <CardTitle>Live Check Results</CardTitle>
                  <CardDescription>
                    Alerts with sound &amp; Web Push on &ldquo;Cash limit exceeded&rdquo; or low profile cash (&ldquo;Insufficient funds&rdquo; / &ldquo;Not enough balance&rdquo;); ignores &ldquo;User not allowed to make deposit&rdquo;.
                  </CardDescription>
                </div>
                <div className="flex items-center gap-1">
                  {snapshot?.logs && snapshot.logs.length > 0 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={handleClearLogs}
                      disabled={busy}
                      className="gap-1.5 text-muted-foreground hover:text-foreground"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Clear Logs
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void fetchSnapshot()}
                    className="gap-1.5"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Refresh
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                {!snapshot?.logs || snapshot.logs.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
                    No checks run yet. Sync your 1win session and let Cloud Cron run, or run locally with{' '}
                    <strong>Open Login Chrome Window</strong> + <strong>Start Local Monitoring</strong>.
                  </div>
                ) : (
                  <div className="space-y-2.5 max-h-[520px] overflow-y-auto pr-1">
                    {snapshot.logs.map((entry) => (
                      <div
                        key={entry.id}
                        className={`rounded-lg border p-3 text-sm flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 ${
                          entry.outcome === 'ALERT'
                            ? 'border-emerald-500/50 bg-emerald-500/10'
                            : 'border-border bg-card'
                        }`}
                      >
                        <div className="space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-mono font-semibold">{entry.playerId}</span>
                            <span className="text-xs text-muted-foreground">
                              Cycle #{entry.cycle} · {entry.amount} NPR
                            </span>
                            {entry.source && (
                              <Badge variant="outline" className="text-[10px] uppercase">
                                {entry.source === 'github-actions' ? 'cloud' : entry.source}
                              </Badge>
                            )}
                            {renderOutcomeBadge(entry.outcome)}
                          </div>
                          <div className="text-xs text-muted-foreground">{entry.message}</div>
                        </div>
                        <div className="text-xs text-muted-foreground whitespace-nowrap">
                          {new Date(entry.timestamp).toLocaleTimeString()}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </div>
      </main>
    </div>
  );
}
