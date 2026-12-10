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
  Globe,
  KeyRound,
  Lock,
  Pause,
  Play,
  RefreshCw,
  Save,
  Square,
  Upload,
  Volume2,
  VolumeX,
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

function playAlertChime(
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
      if (!allowCreate) return;
      void ctx.resume();
    }

    const notes = [880, 1174.66, 1318.51, 1760];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, ctx.currentTime + idx * 0.14);

      gain.gain.setValueAtTime(0.001, ctx.currentTime + idx * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.35, ctx.currentTime + idx * 0.14 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + idx * 0.14 + 0.28);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(ctx.currentTime + idx * 0.14);
      osc.stop(ctx.currentTime + idx * 0.14 + 0.3);
    });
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
  const [idsText, setIdsText] = React.useState('22187128\n2338464');
  const [amountInput, setAmountInput] = React.useState('1000');
  const [intervalInput, setIntervalInput] = React.useState('60');
  const [sessionTokenInput, setSessionTokenInput] = React.useState('');
  const [showSessionImport, setShowSessionImport] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [soundEnabled, setSoundEnabled] = React.useState(true);
  const [notifPermission, setNotifPermission] = React.useState<NotificationPermission>('default');
  const [pushStatus, setPushStatus] = React.useState<PushStatusResult | null>(null);
  const [pushBusy, setPushBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [apiError, setApiError] = React.useState<string | null>(null);

  const audioCtxRef = React.useRef<AudioContext | null>(null);
  const lastHandledAlertIdRef = React.useRef<string | null>(null);
  const initializedInputsRef = React.useRef(false);
  const inFlightRef = React.useRef(false);
  const consecutiveErrorsRef = React.useRef(0);
  const snapshotRef = React.useRef<MonitorSnapshot | null>(null);
  const pushStatusRef = React.useRef<PushStatusResult | null>(null);
  const soundEnabledRef = React.useRef(true);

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
      if (!AudioCtx) return;
      if (!audioCtxRef.current) {
        audioCtxRef.current = new AudioCtx();
      }
      if (audioCtxRef.current.state === 'suspended') {
        void audioCtxRef.current.resume();
      }
    } catch {
      // Ignore
    }
  }, []);

  const fetchSnapshot = React.useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12_000);

    try {
      const res = await fetch('/api/refill-monitor', {
        cache: 'no-store',
        signal: controller.signal,
      });
      const data = await parseJsonSafe<MonitorSnapshot & { error?: string }>(res);
      if (!res.ok || !data) {
        consecutiveErrorsRef.current += 1;
        setApiError(data?.error ?? `Monitor API returned HTTP ${res.status}.`);
        return;
      }

      consecutiveErrorsRef.current = 0;
      setApiError(null);
      setSnapshot(data);

      if (!initializedInputsRef.current) {
        initializedInputsRef.current = true;
        if (data.config.ids.length > 0) {
          setIdsText(data.config.ids.join('\n'));
        }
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
          if (soundEnabled) {
            playAlertChime(audioCtxRef);
          }
          if (!pushStatusRef.current?.isSubscribed) {
            fireBrowserNotification(
              `Cash Limit Exceeded — ID ${data.latestAlert.playerId}`,
              `Amount: ${data.latestAlert.amount} NPR — "${data.latestAlert.message}"`,
              `refill-alert-${data.latestAlert.alertId}`
            );
          }
        }
      }
    } catch {
      consecutiveErrorsRef.current += 1;
      setApiError('Unable to reach monitor API (request timed out or offline).');
    } finally {
      clearTimeout(timeoutId);
      inFlightRef.current = false;
    }
  }, [soundEnabled]);

  React.useEffect(() => {
    queueMicrotask(() => {
      void refreshPushState();
    });

    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      const snap = snapshotRef.current;
      const isActiveLocal = Boolean(snap?.running || snap?.checkingNow);
      const baseDelay = isActiveLocal ? 2500 : snap?.cloudEnabled ? 10000 : 15000;
      const backoffDelay =
        consecutiveErrorsRef.current > 0
          ? Math.min(30000, baseDelay * Math.pow(2, Math.min(2, consecutiveErrorsRef.current)))
          : baseDelay;

      pollTimer = setTimeout(async () => {
        if (!cancelled && document.visibilityState !== 'hidden') {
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
        void fetchSnapshot();
      }
    };

    const handleSwMessage = (event: MessageEvent) => {
      if (event.data?.type === 'PUSH_RECEIVED') {
        if (soundEnabledRef.current) {
          playAlertChime(audioCtxRef);
        }
        void fetchSnapshot();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSwMessage);
    }
    void init();

    return () => {
      cancelled = true;
      if (pollTimer) clearTimeout(pollTimer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
      }
    };
  }, [fetchSnapshot, refreshPushState]);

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
    if (soundEnabled) {
      playAlertChime(audioCtxRef, true);
    }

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
        setSnapshot(data);
        setFeedback({
          type: 'success',
          text: 'Chrome opened to 1win.win/home/refill. Log in there if needed, then click Start Monitoring or Sync Session to Git Server.',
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
        setSnapshot(data);
        setFeedback({
          type: 'success',
          text: 'Encrypted 1win login session synced to Postgres! GitHub Actions cron will now use it automatically.',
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
        setSnapshot(data);
        setSessionTokenInput('');
        setShowSessionImport(false);
        setFeedback({
          type: 'success',
          text: '1win session encrypted & saved to cloud database for GitHub Actions cron.',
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

  const handleSaveConfig = async () => {
    unlockAudio();
    setBusy(true);
    setFeedback(null);
    try {
      const ids = parseIdsInput(idsText);
      const amount = Number(amountInput) || 1000;
      const intervalSeconds = Math.max(10, Number(intervalInput) || 60);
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
        setSnapshot(data);
        setFeedback({
          type: 'success',
          text: `Saved ${ids.length} player ID(s), amount ${amount} NPR, every ${intervalSeconds}s.`,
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
      const data = await parseJsonSafe<MonitorSnapshot & { error?: string }>(res);
      if (!res.ok || !data) {
        setFeedback({
          type: 'error',
          text: data?.error ?? `Failed to update Git Cron status (HTTP ${res.status}).`,
        });
      } else {
        setSnapshot(data);
        setFeedback({
          type: 'success',
          text: nextEnabled
            ? 'Git Server Cron enabled. Next scheduled GitHub Actions run will check all IDs.'
            : 'Git Server Cron paused. Scheduled GitHub Actions runs will skip checks until re-enabled.',
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to update Git Cron status.',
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
      if (data?.config) setSnapshot(data);
      if (!res.ok || !data?.dispatchResult?.triggered) {
        setFeedback({
          type: 'error',
          text:
            data?.dispatchResult?.message ??
            data?.error ??
            `Unable to trigger GitHub Actions (HTTP ${res.status}).`,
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
        text: err instanceof Error ? err.message : 'Failed to trigger GitHub Actions.',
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
      const intervalSeconds = Math.max(10, Number(intervalInput) || 60);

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
        setSnapshot(data);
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
        setSnapshot(data);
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
            CASH LIMIT EXCEEDED (ALERT)
          </Badge>
        );
      case 'IGNORED':
        return <Badge variant="secondary">IGNORED (NOT ALLOWED)</Badge>;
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

  return (
    <div className="min-h-screen bg-background text-foreground">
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
            <Badge
              variant={hasCloudSession ? 'default' : 'secondary'}
              className={hasCloudSession ? 'bg-blue-600 text-white border-transparent' : ''}
            >
              {hasCloudSession ? 'Session Synced' : 'No Cloud Session'}
            </Badge>
            <Badge
              variant={cloudEnabled ? 'default' : 'outline'}
              className={cloudEnabled ? 'bg-emerald-600 text-white border-transparent' : ''}
            >
              {cloudEnabled ? 'Git Cron: Active' : 'Git Cron: Paused'}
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
                      : `Running (${(snapshot?.config.intervalSeconds ?? 60) === 60 ? '1m' : `${snapshot?.config.intervalSeconds ?? 60}s`} loop)`
                    : 'Stopped'}
                </Badge>
              </>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-6 px-4 py-8 sm:px-6">
        {snapshot?.supported === false && (
          <div className="rounded-xl border border-blue-500/40 bg-blue-500/10 px-4 py-3 text-sm text-blue-100 flex items-start gap-2.5">
            <Cloud className="h-4 w-4 text-blue-400 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-blue-50">
                Git Server Cron Mode (GitHub Actions + Postgres)
              </div>
              <p className="mt-0.5 text-blue-200/90">
                Local Chrome GUI cannot run directly on Vercel serverless functions, so automated checks run on{' '}
                <strong>GitHub Actions</strong> (<code className="font-mono text-xs">.github/workflows/refill-monitor.yml</code>) every 1 minute (continuous self-chained 14-minute loops with a 15-minute watchdog cron).
                IDs, amounts, and logs saved here sync automatically with GitHub Actions via Postgres.
              </p>
            </div>
          </div>
        )}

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
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200 flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" />
            <span>{snapshot.lastError}</span>
          </div>
        )}

        <div className="grid gap-6 lg:grid-cols-3">
          {/* Left column: Controls & Configuration */}
          <Card className="lg:col-span-1">
            <CardHeader>
              <CardTitle>Control Panel</CardTitle>
              <CardDescription>
                Configure IDs &amp; amount for both local Chrome and GitHub Actions cron runs.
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
                      Sync Login Session to Git Server
                    </Button>
                  )}
                </div>
              )}

              {/* Git Server (GitHub Actions) Controls */}
              <div className={`space-y-2 ${isSupported ? 'pt-2 border-t border-border' : ''}`}>
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>Git Server (GitHub Actions)</span>
                  <span className="font-medium">
                    {snapshot?.lastSource ? `Last: ${snapshot.lastSource}` : 'Ready'}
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
                    Run on Git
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

                <div className="space-y-2 rounded-lg border border-dashed border-border bg-muted/20 p-2.5 opacity-80">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <Lock className="h-3.5 w-3.5 text-muted-foreground" />
                      1win Login Credentials
                    </span>
                    <Badge variant="secondary" className="text-[10px]">
                      Coming soon
                    </Badge>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Save encrypted 1win email &amp; password directly in Postgres for Git Server runs.
                  </p>
                  <Input
                    type="email"
                    disabled
                    placeholder="1win email or login ID"
                    className="h-8 text-xs"
                  />
                  <Input
                    type="password"
                    disabled
                    placeholder="1win password"
                    className="h-8 text-xs"
                  />
                  <Button type="button" size="sm" variant="secondary" disabled className="w-full">
                    Save Encrypted Credentials (Coming soon)
                  </Button>
                </div>
              </div>

              <div className="space-y-1.5 pt-2 border-t border-border">
                <label className="text-xs font-medium text-muted-foreground">
                  Player IDs (one per line or comma-separated)
                </label>
                <textarea
                  rows={5}
                  value={idsText}
                  onChange={(e) => setIdsText(e.target.value)}
                  placeholder="22187128&#10;2338464"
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
                  <label className="text-xs font-medium text-muted-foreground">Interval (sec, min 10)</label>
                  <Input
                    type="number"
                    min={10}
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
                  {pushBusy ? 'Testing Push...' : 'Test Background Push + Sound'}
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
                    Notifies with sound &amp; Web Push on &ldquo;Cash limit exceeded&rdquo;; ignores &ldquo;User not allowed to make deposit&rdquo;.
                  </CardDescription>
                </div>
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
              </CardHeader>
              <CardContent>
                {!snapshot?.logs || snapshot.logs.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
                    No checks run yet. Sync your 1win session and let GitHub Actions cron run, or run locally with{' '}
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
                                {entry.source}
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
