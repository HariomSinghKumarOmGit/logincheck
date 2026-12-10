'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  Activity,
  AlertTriangle,
  Bell,
  CheckCircle2,
  Globe,
  Play,
  Square,
  Volume2,
  VolumeX,
  ArrowLeft,
  Save,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';

type CheckOutcome = 'ALERT' | 'IGNORED' | 'OTHER' | 'ERROR' | 'AUTH_REQUIRED';

interface CheckLogEntry {
  id: string;
  cycle: number;
  playerId: string;
  amount: number;
  outcome: CheckOutcome;
  message: string;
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

function playAlertChime(audioCtxRef: React.MutableRefObject<AudioContext | null>) {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    if (!audioCtxRef.current) {
      audioCtxRef.current = new AudioCtx();
    }
    const ctx = audioCtxRef.current;
    if (ctx.state === 'suspended') {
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

function fireBrowserNotification(title: string, body: string) {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;

  try {
    new Notification(title, {
      body,
      requireInteraction: true,
      tag: `refill-alert-${Date.now()}`,
    });
  } catch {
    // Fallback via service worker if direct Notification constructor is restricted
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker.ready.then((reg) => {
        void reg.showNotification(title, {
          body,
          requireInteraction: true,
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
  const [busy, setBusy] = React.useState(false);
  const [soundEnabled, setSoundEnabled] = React.useState(true);
  const [notifPermission, setNotifPermission] = React.useState<NotificationPermission>('default');
  const [feedback, setFeedback] = React.useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [apiError, setApiError] = React.useState<string | null>(null);

  const audioCtxRef = React.useRef<AudioContext | null>(null);
  const lastHandledAlertIdRef = React.useRef<string | null>(null);
  const initializedInputsRef = React.useRef(false);

  const unlockAudio = React.useCallback(() => {
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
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
    try {
      const res = await fetch('/api/refill-monitor', { cache: 'no-store' });
      const data = await parseJsonSafe<MonitorSnapshot & { error?: string }>(res);
      if (!res.ok || !data) {
        setApiError(data?.error ?? `Monitor API returned HTTP ${res.status}.`);
        return;
      }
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
        const isFirstLoad = lastHandledAlertIdRef.current === null && data.cycleCount === 0;
        lastHandledAlertIdRef.current = data.latestAlert.alertId;

        if (!isFirstLoad) {
          if (soundEnabled) {
            playAlertChime(audioCtxRef);
          }
          fireBrowserNotification(
            `Cash Limit Exceeded — ID ${data.latestAlert.playerId}`,
            `Amount: ${data.latestAlert.amount} NPR — "${data.latestAlert.message}"`
          );
        }
      }
    } catch {
      setApiError('Unable to reach monitor API.');
    }
  }, [soundEnabled]);

  React.useEffect(() => {
    if (typeof window !== 'undefined' && 'Notification' in window) {
      queueMicrotask(() => setNotifPermission(Notification.permission));
    }
    const initTimer = setTimeout(() => {
      void fetchSnapshot();
    }, 0);
    const timer = setInterval(() => {
      void fetchSnapshot();
    }, 2000);
    return () => {
      clearTimeout(initTimer);
      clearInterval(timer);
    };
  }, [fetchSnapshot]);

  const handleRequestNotifications = async () => {
    unlockAudio();
    if (!('Notification' in window)) {
      setFeedback({ type: 'error', text: 'Browser notifications are not supported in this browser.' });
      return;
    }
    const perm = await Notification.requestPermission();
    setNotifPermission(perm);
    setFeedback({
      type: perm === 'granted' ? 'success' : 'error',
      text:
        perm === 'granted'
          ? 'Browser notifications enabled for this device.'
          : 'Notification permission was denied.',
    });
  };

  const handleTestAlert = () => {
    unlockAudio();
    if (soundEnabled) {
      playAlertChime(audioCtxRef);
    }
    fireBrowserNotification(
      'Test Alert — 1win Refill Monitor',
      'Cash limit exceeded notification + sound test succeeded.'
    );
    setFeedback({ type: 'success', text: 'Triggered test sound + browser notification.' });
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
          text: 'Chrome opened to 1win.win/home/refill. Log in there if needed, then click Start Monitoring.',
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

  const handleStart = async () => {
    unlockAudio();
    setBusy(true);
    setFeedback(null);
    try {
      if ('Notification' in window && Notification.permission === 'default') {
        const perm = await Notification.requestPermission();
        setNotifPermission(perm);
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

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4 sm:px-6">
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

          <div className="flex items-center gap-2">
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
              {isRunning ? (snapshot?.checkingNow ? 'Checking...' : 'Running (1m loop)') : 'Stopped'}
            </Badge>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-6 px-4 py-8 sm:px-6">
        {snapshot?.supported === false && snapshot.unsupportedReason && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200 flex items-start gap-2.5">
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-amber-100">Local Desktop Required</div>
              <p className="mt-0.5 text-amber-200/90">{snapshot.unsupportedReason}</p>
            </div>
          </div>
        )}

        {apiError && (
          <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200 flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-red-400 shrink-0" />
            <span>{apiError}</span>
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
                Open Chrome, log in once to 1win.win, and run checks every 1 minute until stopped.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-col gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleOpenBrowser}
                  disabled={busy || !isSupported}
                  className="w-full justify-start gap-2"
                >
                  <Globe className="h-4 w-4" />
                  {browserOpen ? 'Focus Login Chrome Window' : 'Open Login Chrome Window'}
                </Button>

                {!isRunning ? (
                  <Button
                    type="button"
                    onClick={handleStart}
                    disabled={busy || !isSupported}
                    className="w-full gap-2 bg-emerald-600 text-white hover:bg-emerald-700"
                  >
                    <Play className="h-4 w-4" />
                    Start Monitoring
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
                    Stop Monitoring
                  </Button>
                )}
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
                  <label className="text-xs font-medium text-muted-foreground">Interval (sec)</label>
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
                  <span className="font-medium uppercase">{notifPermission}</span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleRequestNotifications}
                    className="gap-1.5"
                  >
                    <Bell className="h-3.5 w-3.5" />
                    Enable Push
                  </Button>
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
                  onClick={handleTestAlert}
                  className="w-full text-xs"
                >
                  Test Notification + Sound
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
                  <div className="text-xs text-muted-foreground">Next Cycle</div>
                  <div className="mt-1 text-sm font-medium">
                    {snapshot?.nextCycleAt
                      ? new Date(snapshot.nextCycleAt).toLocaleTimeString()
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
                    Notifies with sound on &ldquo;Cash limit exceeded&rdquo;; ignores &ldquo;User not allowed to make deposit&rdquo;.
                  </CardDescription>
                </div>
                {snapshot?.logs && snapshot.logs.length > 0 && (
                  <Trash2 className="h-4 w-4 text-muted-foreground opacity-0" />
                )}
              </CardHeader>
              <CardContent>
                {!snapshot?.logs || snapshot.logs.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
                    No checks run yet. Click <strong>Open Login Chrome Window</strong>, sign in to
                    1win.win, and click <strong>Start Monitoring</strong>.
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
