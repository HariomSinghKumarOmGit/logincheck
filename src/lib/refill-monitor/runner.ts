import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';
import { isDatabaseConfigured } from '@/lib/db';
import {
  TARGET_URL,
  attemptCredentialLogin,
  checkSingleId,
  forceCredentialRelogin,
  gotoWithRetry,
  waitForAuthOrRefillReady,
} from './checker.mjs';
import type { CheckOutcome } from './types';
import {
  clearCloudRefillCredentials,
  clearCloudRefillLogs,
  dispatchRefillAlertNotifications,
  getCloudRefillCredentials,
  getCloudRefillState,
  getLastCloudStateError,
  maskLoginId,
  recordCloudRefillLog,
  saveCloudRefillConfig,
  saveCloudRefillCredentials,
  saveCloudRefillSession,
  updateCloudRefillRunMeta,
} from './store';

export type { CheckOutcome };

export interface CheckLogEntry {
  id: string;
  cycle: number;
  playerId: string;
  amount: number;
  outcome: CheckOutcome;
  message: string;
  source?: string;
  timestamp: string;
}

export interface AlertEvent {
  alertId: string;
  playerId: string;
  amount: number;
  message: string;
  timestamp: string;
}

export interface MonitorConfig {
  ids: string[];
  amount: number;
  intervalSeconds: number;
}

export interface MonitorSnapshot {
  supported: boolean;
  unsupportedReason: string | null;
  dbConfigured: boolean;
  cloudEnabled: boolean;
  hasCloudSession: boolean;
  sessionUpdatedAt: string | null;
  lastLoginAt: string | null;
  nextReloginAt: string | null;
  autoReloginIntervalMinutes: number;
  hasCloudCredentials: boolean;
  loginHint: string | null;
  credentialsUpdatedAt: string | null;
  githubDispatchConfigured: boolean;
  lastSource: string | null;
  browserOpen: boolean;
  running: boolean;
  checkingNow: boolean;
  currentPlayerId: string | null;
  cycleCount: number;
  lastCycleAt: string | null;
  nextCycleAt: string | null;
  config: MonitorConfig;
  latestAlert: AlertEvent | null;
  alertCount: number;
  logs: CheckLogEntry[];
  lastError: string | null;
}

interface InternalState {
  context: BrowserContext | null;
  page: Page | null;
  running: boolean;
  checkingNow: boolean;
  currentPlayerId: string | null;
  cycleCount: number;
  lastCycleAt: string | null;
  nextCycleAt: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  reloginTimer: ReturnType<typeof setTimeout> | null;
  reloginInFlight: boolean;
  config: MonitorConfig;
  latestAlert: AlertEvent | null;
  alertCount: number;
  logs: CheckLogEntry[];
  lastError: string | null;
  localCredentials: { loginId: string; password: string } | null;
  lastFreshLoginAtMs: number;
}

const MAX_LOGS = 150;
const RELOGIN_INTERVAL_MS = 40 * 60 * 1000;

function isServerlessRuntime(): boolean {
  return Boolean(
    process.env.VERCEL ||
      process.env.VERCEL_ENV ||
      process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.NETLIFY
  );
}

function getProfileDir(): string {
  const base = isServerlessRuntime() ? os.tmpdir() : process.cwd();
  return path.join(/*turbopackIgnore: true*/ base, '.chrome-refill-profile');
}

function getStateFile(): string {
  const base = isServerlessRuntime() ? os.tmpdir() : process.cwd();
  return path.join(/*turbopackIgnore: true*/ base, '.refill-monitor-state.json');
}

export function getAutomationSupport(): { supported: boolean; reason: string | null } {
  if (isServerlessRuntime()) {
    return {
      supported: false,
      reason:
        'Local Chrome GUI is unavailable in cloud hosting. Use Cloud Worker Cron below to run checks automatically in the cloud, or run `npm run dev` locally at http://localhost:3000/refill-monitor.',
    };
  }
  return { supported: true, reason: null };
}

function getGitHubRepoSlug(): string | null {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  if (process.env.VERCEL_GIT_REPO_OWNER && process.env.VERCEL_GIT_REPO_SLUG) {
    return `${process.env.VERCEL_GIT_REPO_OWNER}/${process.env.VERCEL_GIT_REPO_SLUG}`;
  }
  return null;
}

function isGitHubDispatchConfigured(): boolean {
  return Boolean(process.env.GITHUB_TOKEN && getGitHubRepoSlug());
}

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function findChromeExecutable(): string | undefined {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(/*turbopackIgnore: true*/ candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function loadSavedConfig(): MonitorConfig {
  try {
    const stateFile = getStateFile();
    if (fs.existsSync(/*turbopackIgnore: true*/ stateFile)) {
      const raw = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ stateFile, 'utf-8')) as Partial<MonitorConfig>;
      return {
        ids: Array.isArray(raw.ids) ? raw.ids.map(String).filter(Boolean) : ['22187128', '2338464'],
        amount: typeof raw.amount === 'number' && raw.amount > 0 ? raw.amount : 1000,
        intervalSeconds:
          typeof raw.intervalSeconds === 'number' && raw.intervalSeconds >= 5 ? raw.intervalSeconds : 20,
      };
    }
  } catch {
    // Fallback to defaults if saved file is unreadable
  }
  return {
    ids: ['22187128', '2338464'],
    amount: 1000,
    intervalSeconds: 20,
  };
}

function getLocalAuthFile(): string {
  const base = isServerlessRuntime() ? os.tmpdir() : process.cwd();
  return path.join(/*turbopackIgnore: true*/ base, '.refill-monitor-auth.json');
}

function getLocalKeyFile(): string {
  const base = isServerlessRuntime() ? os.tmpdir() : process.cwd();
  return path.join(/*turbopackIgnore: true*/ base, '.refill-monitor-key');
}

function getLocalAuthKey(): Buffer {
  const raw = process.env.CREDENTIALS_ENCRYPTION_KEY;
  if (raw) {
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      return Buffer.from(raw, 'hex');
    }
    const base64Buf = Buffer.from(raw, 'base64');
    if (base64Buf.length === 32) {
      return base64Buf;
    }
  }

  const keyFile = getLocalKeyFile();
  try {
    if (fs.existsSync(/*turbopackIgnore: true*/ keyFile)) {
      const hex = fs.readFileSync(/*turbopackIgnore: true*/ keyFile, 'utf-8').trim();
      if (/^[0-9a-fA-F]{64}$/.test(hex)) {
        return Buffer.from(hex, 'hex');
      }
    }
  } catch {
    // Regenerate key if unreadable
  }

  const key = crypto.randomBytes(32);
  try {
    fs.writeFileSync(/*turbopackIgnore: true*/ keyFile, key.toString('hex'), {
      encoding: 'utf-8',
      mode: 0o600,
    });
  } catch {
    // Non-fatal
  }
  return key;
}

function encryptLocalAuth(payload: string): string {
  const key = getLocalAuthKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptLocalAuth(payload: string): string | null {
  try {
    const parts = payload.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') return null;
    const [, ivB64, tagB64, dataB64] = parts;
    const key = getLocalAuthKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}

interface PersistedLocalAuth {
  credentialsEncrypted?: string;
  lastFreshLoginAtMs?: number;
}

function loadLocalAuthState(): {
  credentials: { loginId: string; password: string } | null;
  lastFreshLoginAtMs: number;
} {
  try {
    const file = getLocalAuthFile();
    if (!fs.existsSync(/*turbopackIgnore: true*/ file)) {
      return { credentials: null, lastFreshLoginAtMs: 0 };
    }
    const raw = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ file, 'utf-8')) as PersistedLocalAuth;
    let credentials: { loginId: string; password: string } | null = null;
    if (typeof raw.credentialsEncrypted === 'string' && raw.credentialsEncrypted) {
      const decrypted = decryptLocalAuth(raw.credentialsEncrypted);
      if (decrypted) {
        const parsed = JSON.parse(decrypted) as { loginId?: unknown; password?: unknown };
        if (
          typeof parsed.loginId === 'string' &&
          parsed.loginId.trim() &&
          typeof parsed.password === 'string' &&
          parsed.password
        ) {
          credentials = { loginId: parsed.loginId.trim(), password: parsed.password };
        }
      }
    }
    const lastFreshLoginAtMs =
      typeof raw.lastFreshLoginAtMs === 'number' && Number.isFinite(raw.lastFreshLoginAtMs)
        ? raw.lastFreshLoginAtMs
        : 0;
    return { credentials, lastFreshLoginAtMs };
  } catch {
    return { credentials: null, lastFreshLoginAtMs: 0 };
  }
}

function saveLocalAuthState(update: {
  credentials?: { loginId: string; password: string } | null;
  lastFreshLoginAtMs?: number;
}): void {
  if (isServerlessRuntime()) return;
  try {
    const file = getLocalAuthFile();
    let existing: PersistedLocalAuth = {};
    if (fs.existsSync(/*turbopackIgnore: true*/ file)) {
      existing = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ file, 'utf-8')) as PersistedLocalAuth;
    }
    if (update.credentials !== undefined) {
      if (update.credentials === null) {
        delete existing.credentialsEncrypted;
      } else {
        existing.credentialsEncrypted = encryptLocalAuth(JSON.stringify(update.credentials));
      }
    }
    if (update.lastFreshLoginAtMs !== undefined) {
      existing.lastFreshLoginAtMs = update.lastFreshLoginAtMs;
    }
    fs.writeFileSync(/*turbopackIgnore: true*/ file, JSON.stringify(existing, null, 2), {
      encoding: 'utf-8',
      mode: 0o600,
    });
  } catch {
    // Non-fatal persistence error
  }
}

function saveLocalConfig(config: MonitorConfig): void {
  try {
    fs.writeFileSync(/*turbopackIgnore: true*/ getStateFile(), JSON.stringify(config, null, 2), 'utf-8');
  } catch {
    // Non-fatal persistence error
  }
}

const globalForMonitor = globalThis as unknown as {
  __refillMonitorState?: InternalState;
};

function getState(): InternalState {
  if (!globalForMonitor.__refillMonitorState) {
    const localAuth = loadLocalAuthState();
    globalForMonitor.__refillMonitorState = {
      context: null,
      page: null,
      running: false,
      checkingNow: false,
      currentPlayerId: null,
      cycleCount: 0,
      lastCycleAt: null,
      nextCycleAt: null,
      timer: null,
      reloginTimer: null,
      reloginInFlight: false,
      config: loadSavedConfig(),
      latestAlert: null,
      alertCount: 0,
      logs: [],
      lastError: null,
      localCredentials: localAuth.credentials,
      lastFreshLoginAtMs: localAuth.lastFreshLoginAtMs,
    };
  }
  return globalForMonitor.__refillMonitorState;
}

function pushLocalLog(entry: Omit<CheckLogEntry, 'id' | 'timestamp'>): CheckLogEntry {
  const state = getState();
  const full: CheckLogEntry = {
    ...entry,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
  };
  state.logs = [full, ...state.logs].slice(0, MAX_LOGS);
  return full;
}

export async function getMonitorSnapshot(): Promise<MonitorSnapshot> {
  const state = getState();
  const support = getAutomationSupport();
  const dbConfigured = isDatabaseConfigured();
  const cloud = dbConfigured ? await getCloudRefillState() : null;
  const githubDispatchConfigured = isGitHubDispatchConfigured();

  // In serverless/cloud mode (e.g. Vercel), serve persisted Postgres state from GitHub Actions runs
  if (!support.supported) {
    const cloudLastLoginAt = cloud?.lastLoginAt ?? cloud?.sessionUpdatedAt ?? null;
    const cloudNextReloginAt =
      cloud?.hasCloudCredentials && cloudLastLoginAt
        ? new Date(new Date(cloudLastLoginAt).getTime() + RELOGIN_INTERVAL_MS).toISOString()
        : null;
    return {
      supported: false,
      unsupportedReason: support.reason,
      dbConfigured,
      cloudEnabled: cloud?.cloudEnabled ?? true,
      hasCloudSession: cloud?.hasCloudSession ?? false,
      sessionUpdatedAt: cloud?.sessionUpdatedAt ?? null,
      lastLoginAt: cloudLastLoginAt,
      nextReloginAt: cloudNextReloginAt,
      autoReloginIntervalMinutes: 40,
      hasCloudCredentials: cloud?.hasCloudCredentials ?? false,
      loginHint: cloud?.loginHint ?? null,
      credentialsUpdatedAt: cloud?.credentialsUpdatedAt ?? null,
      githubDispatchConfigured,
      lastSource: cloud?.lastSource ?? null,
      browserOpen: false,
      running: false,
      checkingNow: false,
      currentPlayerId: null,
      cycleCount: cloud?.cycleCount ?? 0,
      lastCycleAt: cloud?.lastCycleAt ?? null,
      nextCycleAt: cloud?.nextCycleAt ?? null,
      config: cloud?.config ?? state.config,
      latestAlert: cloud?.latestAlert ?? null,
      alertCount: cloud?.alertCount ?? 0,
      logs: cloud?.logs ?? [],
      lastError:
        cloud?.lastError ??
        (getLastCloudStateError() ? `Database error: ${getLastCloudStateError()}` : null),
    };
  }

  // On local desktop, sync config from Postgres if available so local and cloud stay aligned
  if (cloud?.config) {
    const changed =
      cloud.config.amount !== state.config.amount ||
      cloud.config.intervalSeconds !== state.config.intervalSeconds ||
      cloud.config.ids.join(',') !== state.config.ids.join(',');
    if (changed) {
      state.config = {
        ids: [...cloud.config.ids],
        amount: cloud.config.amount,
        intervalSeconds: cloud.config.intervalSeconds,
      };
      saveLocalConfig(state.config);
    }
  }

  // On local desktop, prefer live in-memory loop state when active, falling back to cloud logs if empty
  const useLocalLogs = state.logs.length > 0 || !cloud;
  const hasSavedCreds = Boolean(cloud?.hasCloudCredentials || state.localCredentials);
  const localLastLoginAt =
    state.lastFreshLoginAtMs > 0
      ? new Date(state.lastFreshLoginAtMs).toISOString()
      : (cloud?.lastLoginAt ?? cloud?.sessionUpdatedAt ?? null);
  const localNextReloginAt =
    hasSavedCreds && localLastLoginAt
      ? new Date(new Date(localLastLoginAt).getTime() + RELOGIN_INTERVAL_MS).toISOString()
      : null;
  return {
    supported: true,
    unsupportedReason: null,
    dbConfigured,
    cloudEnabled: cloud?.cloudEnabled ?? true,
    hasCloudSession: cloud?.hasCloudSession ?? false,
    sessionUpdatedAt: cloud?.sessionUpdatedAt ?? null,
    lastLoginAt: localLastLoginAt,
    nextReloginAt: localNextReloginAt,
    autoReloginIntervalMinutes: 40,
    hasCloudCredentials: hasSavedCreds,
    loginHint:
      cloud?.loginHint ??
      (state.localCredentials ? maskLoginId(state.localCredentials.loginId) : null),
    credentialsUpdatedAt: cloud?.credentialsUpdatedAt ?? null,
    githubDispatchConfigured,
    lastSource: state.running ? 'local' : (cloud?.lastSource ?? 'local'),
    browserOpen: Boolean(state.context && state.page && !state.page.isClosed()),
    running: state.running,
    checkingNow: state.checkingNow,
    currentPlayerId: state.currentPlayerId,
    cycleCount: state.cycleCount > 0 ? state.cycleCount : (cloud?.cycleCount ?? 0),
    lastCycleAt: state.lastCycleAt ?? cloud?.lastCycleAt ?? null,
    nextCycleAt: state.nextCycleAt ?? cloud?.nextCycleAt ?? null,
    config: state.config,
    latestAlert: state.latestAlert ?? cloud?.latestAlert ?? null,
    alertCount: state.alertCount > 0 ? state.alertCount : (cloud?.alertCount ?? 0),
    logs: useLocalLogs ? state.logs : (cloud?.logs ?? []),
    lastError:
      state.lastError ??
      cloud?.lastError ??
      (getLastCloudStateError() ? `Database error: ${getLastCloudStateError()}` : null),
  };
}

export async function updateMonitorConfig(
  partial: Partial<MonitorConfig> & { cloudEnabled?: boolean }
): Promise<MonitorConfig> {
  const state = getState();
  const nextIds = Array.isArray(partial.ids)
    ? Array.from(new Set(partial.ids.map((v) => v.trim()).filter(Boolean)))
    : state.config.ids;

  const nextAmount =
    typeof partial.amount === 'number' && Number.isFinite(partial.amount) && partial.amount > 0
      ? Math.round(partial.amount)
      : state.config.amount;

  const nextInterval =
    typeof partial.intervalSeconds === 'number' &&
    Number.isFinite(partial.intervalSeconds) &&
    partial.intervalSeconds > 0
      ? Math.max(5, Math.round(partial.intervalSeconds))
      : state.config.intervalSeconds;

  const intervalChanged = nextInterval !== state.config.intervalSeconds;

  state.config = {
    ids: nextIds,
    amount: nextAmount,
    intervalSeconds: nextInterval,
  };
  saveLocalConfig(state.config);

  if (isDatabaseConfigured()) {
    await saveCloudRefillConfig({
      ...(partial.ids !== undefined ? { ids: nextIds } : {}),
      ...(partial.amount !== undefined ? { amount: nextAmount } : {}),
      ...(partial.intervalSeconds !== undefined ? { intervalSeconds: nextInterval } : {}),
      ...(partial.cloudEnabled !== undefined ? { cloudEnabled: partial.cloudEnabled } : {}),
    }).catch((err) => {
      console.error('[RefillMonitor] Failed to sync config to DB:', err);
    });
  }

  // If local loop is waiting between cycles and the interval changed, reschedule immediately
  if (intervalChanged && state.running && !state.checkingNow && state.timer) {
    clearTimeout(state.timer);
    const lastCycleMs = state.lastCycleAt ? new Date(state.lastCycleAt).getTime() : Date.now();
    const elapsedMs = Math.max(0, Date.now() - lastCycleMs);
    const delayMs = Math.max(500, nextInterval * 1000 - elapsedMs);
    state.nextCycleAt = new Date(Date.now() + delayMs).toISOString();
    state.timer = setTimeout(() => {
      void runCycle();
    }, delayMs);
    if (isDatabaseConfigured()) {
      await updateCloudRefillRunMeta({ nextCycleAt: state.nextCycleAt }).catch(() => {});
    }
  }

  return state.config;
}

function clearAutoReloginTimer(): void {
  const state = getState();
  if (state.reloginTimer) {
    clearTimeout(state.reloginTimer);
    state.reloginTimer = null;
  }
}

function markFreshLogin(timestampMs = Date.now()): void {
  const state = getState();
  state.lastFreshLoginAtMs = timestampMs;
  saveLocalAuthState({ lastFreshLoginAtMs: timestampMs });
  scheduleAutoRelogin();
}

function scheduleAutoRelogin(): void {
  const state = getState();
  clearAutoReloginTimer();
  if (!state.context || !state.page || state.page.isClosed()) {
    return;
  }
  if (state.lastFreshLoginAtMs <= 0) {
    return;
  }
  const elapsed = Date.now() - state.lastFreshLoginAtMs;
  const delayMs = Math.max(5_000, RELOGIN_INTERVAL_MS - elapsed);
  state.reloginTimer = setTimeout(() => {
    void runScheduledAutoRelogin();
  }, delayMs);
}

async function runScheduledAutoRelogin(): Promise<void> {
  const state = getState();
  state.reloginTimer = null;

  if (!state.context || !state.page || state.page.isClosed()) {
    return;
  }

  if (state.reloginInFlight || state.checkingNow) {
    state.reloginTimer = setTimeout(() => {
      void runScheduledAutoRelogin();
    }, 15_000);
    return;
  }

  const creds = await resolveMonitorCredentials().catch(() => null);
  if (!creds?.loginId || !creds?.password) {
    return;
  }

  if (state.lastFreshLoginAtMs > 0 && Date.now() - state.lastFreshLoginAtMs < RELOGIN_INTERVAL_MS - 1_000) {
    scheduleAutoRelogin();
    return;
  }

  state.reloginInFlight = true;
  try {
    const reloginRes = await forceCredentialRelogin(state.page, creds.loginId, creds.password);
    if (reloginRes.ok) {
      markFreshLogin(Date.now());
      state.lastError = null;
      if (isDatabaseConfigured() && state.context) {
        const freshState = await state.context.storageState().catch(() => null);
        if (freshState) {
          await saveCloudRefillSession(JSON.stringify(freshState), { markFreshLogin: true }).catch(() => {});
        }
        await updateCloudRefillRunMeta({ lastError: null }).catch(() => {});
      }
    } else {
      state.lastError = reloginRes.reason || '40-minute auto-relogin failed.';
      if (isDatabaseConfigured()) {
        await updateCloudRefillRunMeta({ lastError: state.lastError }).catch(() => {});
      }
      // Retry in 2 minutes if auto-relogin failed
      state.reloginTimer = setTimeout(() => {
        void runScheduledAutoRelogin();
      }, 120_000);
    }
  } finally {
    state.reloginInFlight = false;
  }
}

/**
 * Opens a dedicated Chrome window with a persistent profile so the user can log in once
 * and keep the session active for automated checks.
 */
export async function openLoginBrowser(): Promise<MonitorSnapshot> {
  const state = getState();
  state.lastError = null;

  const support = getAutomationSupport();
  if (!support.supported) {
    state.lastError = support.reason;
    throw new Error(support.reason ?? 'Browser automation is unavailable in this environment.');
  }

  if (state.context && state.page && !state.page.isClosed()) {
    await state.page.bringToFront();
    if (!state.page.url().includes('1win.win')) {
      await state.page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
    }
    scheduleAutoRelogin();
    return getMonitorSnapshot();
  }

  const { chromium } = await import('playwright-core');
  const executablePath = findChromeExecutable();
  const context = await chromium.launchPersistentContext(getProfileDir(), {
    executablePath,
    headless: false,
    viewport: null,
    args: ['--start-maximized', '--disable-blink-features=AutomationControlled'],
  });

  await context
    .exposeFunction('__loginautoCaptureCreds', async (loginId: string, password: string) => {
      const cleanId = typeof loginId === 'string' ? loginId.trim() : '';
      if (!cleanId || typeof password !== 'string' || !password) return;
      await saveMonitorCredentials({ loginId: cleanId, password }).catch(() => {});
      markFreshLogin(Date.now());
    })
    .catch(() => {});

  await context
    .addInitScript(() => {
      if (typeof window === 'undefined') return;
      const captureIfLogin = () => {
        if (!window.location.hostname.includes('1win.win') || !window.location.pathname.includes('/login')) {
          return;
        }
        const passEl = document.querySelector<HTMLInputElement>(
          'input[autocomplete="current-password"], input[type="password"]'
        );
        const userEl = document.querySelector<HTMLInputElement>(
          'input[autocomplete="username"], input[placeholder*="Login" i], input[type="email"], input[type="tel"], input[name*="login" i], input[name*="email" i], input[type="text"]'
        );
        const loginId = userEl?.value?.trim() || '';
        const password = passEl?.value || '';
        const fn = (window as unknown as { __loginautoCaptureCreds?: (id: string, pw: string) => void })
          .__loginautoCaptureCreds;
        if (loginId && password && typeof fn === 'function') {
          fn(loginId, password);
        }
      };

      document.addEventListener('submit', captureIfLogin, true);
      document.addEventListener(
        'click',
        (e) => {
          const target = e.target as HTMLElement | null;
          if (!target) return;
          const btn = target.closest('button');
          if (btn) captureIfLogin();
        },
        true
      );
    })
    .catch(() => {});

  context.on('close', () => {
    const s = getState();
    s.context = null;
    s.page = null;
    clearAutoReloginTimer();
    if (s.running) {
      s.running = false;
      s.checkingNow = false;
      s.currentPlayerId = null;
      s.nextCycleAt = null;
      if (s.timer) {
        clearTimeout(s.timer);
        s.timer = null;
      }
      s.lastError = 'Chrome window was closed. Monitoring stopped.';
    }
  });

  const existingPages = context.pages();
  const page = existingPages[0] ?? (await context.newPage());
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
  await page.bringToFront();

  state.context = context;
  state.page = page;

  await waitForAuthOrRefillReady(page, 4000).catch(() => 'unknown');
  const creds = await resolveMonitorCredentials().catch(() => null);
  if (page.url().includes('/login') && creds?.loginId && creds?.password) {
    const loginRes = await attemptCredentialLogin(page, creds.loginId, creds.password);
    if (loginRes.ok) {
      markFreshLogin(Date.now());
      if (isDatabaseConfigured()) {
        const storageState = await context.storageState().catch(() => null);
        if (storageState) {
          await saveCloudRefillSession(JSON.stringify(storageState), { markFreshLogin: true }).catch(() => {});
        }
      }
    }
  } else if (!page.url().includes('/login')) {
    if (state.lastFreshLoginAtMs === 0) {
      markFreshLogin(Date.now());
    } else {
      scheduleAutoRelogin();
    }
  }

  return getMonitorSnapshot();
}

export async function closeLoginBrowser(): Promise<MonitorSnapshot> {
  await stopMonitorLoop();
  clearAutoReloginTimer();
  const state = getState();
  if (state.context) {
    await state.context.close().catch(() => {});
  }
  state.context = null;
  state.page = null;
  return getMonitorSnapshot();
}

/**
 * Exports storageState from the local persistent Chrome profile and saves it encrypted in Postgres
 * so GitHub Actions cron runs can reuse the authenticated 1win session.
 */
export async function syncLocalSessionToCloud(): Promise<MonitorSnapshot> {
  const support = getAutomationSupport();
  if (!support.supported) {
    throw new Error('Local Chrome profile is only available on desktop.');
  }
  if (!isDatabaseConfigured()) {
    throw new Error('POSTGRES_URL / DATABASE_URL is required to sync session to cloud DB.');
  }

  const state = getState();
  let tempContext: BrowserContext | null = null;
  let context = state.context;

  try {
    if (!context) {
      const { chromium } = await import('playwright-core');
      const executablePath = findChromeExecutable();
      tempContext = await chromium.launchPersistentContext(getProfileDir(), {
        executablePath,
        headless: true,
      });
      context = tempContext;
    }

    const storageState = await context.storageState();
    await saveCloudRefillSession(JSON.stringify(storageState));
    state.lastError = null;
  } finally {
    if (tempContext) {
      await tempContext.close().catch(() => {});
    }
  }

  return getMonitorSnapshot();
}

export async function clearMonitorLogs(): Promise<MonitorSnapshot> {
  const state = getState();
  state.logs = [];
  state.cycleCount = 0;
  state.alertCount = 0;
  state.latestAlert = null;
  state.lastError = null;
  state.lastCycleAt = null;
  state.nextCycleAt = null;
  if (isDatabaseConfigured()) {
    await clearCloudRefillLogs();
  }
  return getMonitorSnapshot();
}

export async function importCloudSession(rawSession: string): Promise<MonitorSnapshot> {
  await saveCloudRefillSession(rawSession);
  const state = getState();
  state.lastError = null;
  return getMonitorSnapshot();
}

async function resolveMonitorCredentials(): Promise<{ loginId: string; password: string } | null> {
  const state = getState();
  if (state.localCredentials?.loginId && state.localCredentials?.password) {
    return state.localCredentials;
  }
  if (isDatabaseConfigured()) {
    const dbCreds = await getCloudRefillCredentials();
    if (dbCreds) return dbCreds;
  }
  const envEmail = process.env.ONEWIN_LOGIN_EMAIL?.trim();
  const envPassword = process.env.ONEWIN_LOGIN_PASSWORD;
  if (envEmail && envPassword) {
    return { loginId: envEmail, password: envPassword };
  }
  return null;
}

export async function saveMonitorCredentials(input: {
  loginId: string;
  password: string;
}): Promise<MonitorSnapshot> {
  const loginId = input.loginId.trim();
  const password = input.password;
  if (!loginId || !password) {
    throw new Error('Both 1win email/login ID and password are required.');
  }

  const state = getState();
  state.localCredentials = { loginId, password };
  state.lastError = null;
  saveLocalAuthState({ credentials: state.localCredentials });

  if (isDatabaseConfigured()) {
    await saveCloudRefillCredentials({ loginId, password });
  }

  if (state.context && state.page && !state.page.isClosed()) {
    if (state.lastFreshLoginAtMs === 0) {
      markFreshLogin(Date.now());
    } else {
      scheduleAutoRelogin();
    }
  }

  return getMonitorSnapshot();
}

export async function clearMonitorCredentials(): Promise<MonitorSnapshot> {
  const state = getState();
  state.localCredentials = null;
  state.lastFreshLoginAtMs = 0;
  clearAutoReloginTimer();
  saveLocalAuthState({ credentials: null, lastFreshLoginAtMs: 0 });
  if (isDatabaseConfigured()) {
    await clearCloudRefillCredentials();
  }
  return getMonitorSnapshot();
}

export async function loginWithMonitorCredentials(input?: {
  loginId?: string;
  password?: string;
}): Promise<{
  snapshot: MonitorSnapshot;
  loggedInLocally: boolean;
  dispatchResult: { triggered: boolean; message: string } | null;
}> {
  if (input?.loginId?.trim() && input?.password) {
    await saveMonitorCredentials({
      loginId: input.loginId.trim(),
      password: input.password,
    });
  }

  const creds = await resolveMonitorCredentials();
  if (!creds) {
    throw new Error('Enter your 1win email/login ID and password first.');
  }

  const support = getAutomationSupport();
  if (!support.supported) {
    if (isDatabaseConfigured()) {
      await saveCloudRefillConfig({ cloudEnabled: true }).catch(() => {});
    }
    const dispatchResult = await triggerGitHubMonitorRun({ forceRun: true });
    return {
      snapshot: await getMonitorSnapshot(),
      loggedInLocally: false,
      dispatchResult,
    };
  }

  const state = getState();
  if (!state.context || !state.page || state.page.isClosed()) {
    await openLoginBrowser();
  }

  const page = state.page;
  if (!page || page.isClosed()) {
    throw new Error('Unable to open Chrome window for 1win login.');
  }

  await page.bringToFront().catch(() => {});
  await gotoWithRetry(page, TARGET_URL);
  await waitForAuthOrRefillReady(page, 5000);

  if (page.url().includes('/login')) {
    const loginRes = await attemptCredentialLogin(page, creds.loginId, creds.password);
    if (!loginRes.ok) {
      const reason = loginRes.reason || '1win login failed on /login.';
      state.lastError = reason;
      if (isDatabaseConfigured()) {
        await updateCloudRefillRunMeta({ lastError: reason });
      }
      throw new Error(reason);
    }
    markFreshLogin(Date.now());
  } else if (state.lastFreshLoginAtMs === 0) {
    markFreshLogin(Date.now());
  } else {
    scheduleAutoRelogin();
  }

  if (isDatabaseConfigured() && state.context) {
    const storageState = await state.context.storageState();
    await saveCloudRefillSession(JSON.stringify(storageState), { markFreshLogin: true });
  }

  state.lastError = null;
  if (isDatabaseConfigured()) {
    await updateCloudRefillRunMeta({ lastError: null });
  }

  return {
    snapshot: await getMonitorSnapshot(),
    loggedInLocally: true,
    dispatchResult: null,
  };
}

export async function triggerGitHubMonitorRun(options?: {
  forceRun?: boolean;
}): Promise<{ triggered: boolean; message: string }> {
  const token = process.env.GITHUB_TOKEN;
  const repo = getGitHubRepoSlug();
  if (!token || !repo) {
    return {
      triggered: false,
      message: 'Cloud worker trigger is not configured on the server.',
    };
  }

  const branch = process.env.GITHUB_BRANCH || 'main';
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };

  if (!options?.forceRun) {
    try {
      const runsRes = await fetch(
        `https://api.github.com/repos/${repo}/actions/workflows/refill-monitor.yml/runs?per_page=10`,
        { headers }
      );
      if (runsRes.ok) {
        const runsData = (await runsRes.json()) as {
          workflow_runs?: Array<{ status?: string }>;
        };
        const alreadyActive = Array.isArray(runsData.workflow_runs)
          ? runsData.workflow_runs.some((r) =>
              ['in_progress', 'queued', 'waiting', 'pending', 'requested'].includes(
                String(r?.status)
              )
            )
          : false;
        if (alreadyActive) {
          return {
            triggered: true,
            message: 'Cloud monitor is already running or queued.',
          };
        }
      }
    } catch {
      // Ignore check error and proceed with dispatch
    }
  }

  const dispatchUrl = `https://api.github.com/repos/${repo}/actions/workflows/refill-monitor.yml/dispatches`;
  const requestInit: RequestInit = {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ref: branch,
      inputs: {
        loop_duration_seconds: '18000',
        ...(options?.forceRun ? { force_run: true } : {}),
      },
    }),
  };

  let res = await fetch(dispatchUrl, requestInit);
  if (res.status >= 500) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    res = await fetch(dispatchUrl, requestInit);
  }

  if (!res.ok) {
    return {
      triggered: false,
      message: `Cloud worker trigger failed (HTTP ${res.status}). Please try again shortly.`,
    };
  }

  return {
    triggered: true,
    message: 'Triggered. First cycle results will appear in ~30-60s and run continuously until paused.',
  };
}

async function runCycle(): Promise<void> {
  const state = getState();
  if (!state.running || state.checkingNow) return;

  if (!state.page || state.page.isClosed()) {
    if (state.context) {
      try {
        state.page = await state.context.newPage();
        await gotoWithRetry(state.page, TARGET_URL);
      } catch {
        state.running = false;
        state.lastError = 'Chrome window is not open. Click "Open Login Chrome Window" first.';
        return;
      }
    } else {
      state.running = false;
      state.lastError = 'Chrome window is not open. Click "Open Login Chrome Window" first.';
      return;
    }
  }

  if (isDatabaseConfigured()) {
    const cloud = await getCloudRefillState().catch(() => null);
    if (cloud?.config) {
      state.config = {
        ids: [...cloud.config.ids],
        amount: cloud.config.amount,
        intervalSeconds: cloud.config.intervalSeconds,
      };
      saveLocalConfig(state.config);
    }
  }

  const ids = state.config.ids;
  if (ids.length === 0) {
    state.running = false;
    state.lastError = 'No player IDs configured.';
    return;
  }

  const cycleStartMs = Date.now();
  state.checkingNow = true;
  state.lastError = null;
  state.cycleCount += 1;
  const cycle = state.cycleCount;
  const creds = await resolveMonitorCredentials().catch(() => null);

  try {
    if (
      creds?.loginId &&
      creds?.password &&
      state.lastFreshLoginAtMs > 0 &&
      Date.now() - state.lastFreshLoginAtMs >= RELOGIN_INTERVAL_MS
    ) {
      const reloginRes = await forceCredentialRelogin(state.page, creds.loginId, creds.password);
      if (reloginRes.ok) {
        markFreshLogin(Date.now());
        if (isDatabaseConfigured() && state.context) {
          const freshState = await state.context.storageState().catch(() => null);
          if (freshState) {
            await saveCloudRefillSession(JSON.stringify(freshState), { markFreshLogin: true }).catch(() => {});
          }
        }
      }
    }

    for (let idx = 0; idx < ids.length; idx += 1) {
      const playerId = ids[idx];
      if (!state.running) break;
      state.currentPlayerId = playerId;

      try {
        let result = await checkSingleId(state.page, playerId, state.config.amount, {
          loginEmail: creds?.loginId,
          loginPassword: creds?.password,
        });

        if (result.outcome === 'AUTH_REQUIRED' && creds?.loginId && creds?.password) {
          const reloginRes = await forceCredentialRelogin(state.page, creds.loginId, creds.password);
          if (reloginRes.ok) {
            markFreshLogin(Date.now());
            result = await checkSingleId(state.page, playerId, state.config.amount, {
              loginEmail: creds.loginId,
              loginPassword: creds.password,
              _reauthenticated: true,
            });
          } else {
            result = {
              outcome: 'AUTH_REQUIRED',
              message: reloginRes.reason || result.message,
              reauthenticated: false,
            };
          }
        }

        if (result.reauthenticated) {
          markFreshLogin(Date.now());
          if (isDatabaseConfigured() && state.context) {
            const freshState = await state.context.storageState().catch(() => null);
            if (freshState) {
              await saveCloudRefillSession(JSON.stringify(freshState), { markFreshLogin: true }).catch(() => {});
            }
          }
        }
        pushLocalLog({
          cycle,
          playerId,
          amount: state.config.amount,
          outcome: result.outcome,
          message: result.message,
          source: 'local',
        });
        await recordCloudRefillLog({
          cycle,
          playerId,
          amount: state.config.amount,
          outcome: result.outcome,
          message: result.message,
          source: 'local',
        });

        if (result.outcome === 'ALERT') {
          state.alertCount += 1;
          state.latestAlert = {
            alertId: `${Date.now()}-${playerId}`,
            playerId,
            amount: state.config.amount,
            message: result.message,
            timestamp: new Date().toISOString(),
          };
          await dispatchRefillAlertNotifications(state.latestAlert);
        }

        if (result.outcome === 'AUTH_REQUIRED') {
          state.lastError = result.message;
          break;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unexpected check error';
        pushLocalLog({
          cycle,
          playerId,
          amount: state.config.amount,
          outcome: 'ERROR',
          message: msg,
          source: 'local',
        });
        await recordCloudRefillLog({
          cycle,
          playerId,
          amount: state.config.amount,
          outcome: 'ERROR',
          message: msg,
          source: 'local',
        });
      }

      if (state.running && idx < ids.length - 1) {
        await state.page.waitForTimeout(1000).catch(() => {});
      }
    }
  } finally {
    state.checkingNow = false;
    state.currentPlayerId = null;
    state.lastCycleAt = new Date().toISOString();

    if (state.running) {
      const cycleDurationMs = Date.now() - cycleStartMs;
      const delayMs = Math.max(500, state.config.intervalSeconds * 1000 - cycleDurationMs);
      state.nextCycleAt = new Date(Date.now() + delayMs).toISOString();
      state.timer = setTimeout(() => {
        void runCycle();
      }, delayMs);
    } else {
      state.nextCycleAt = null;
    }

    await updateCloudRefillRunMeta({
      cycleCount: state.cycleCount,
      alertCount: state.alertCount,
      lastCycleAt: state.lastCycleAt,
      nextCycleAt: state.nextCycleAt,
      lastSource: 'local',
      lastError: state.lastError,
      latestAlert: state.latestAlert,
    });
  }
}

export async function startMonitorLoop(): Promise<MonitorSnapshot> {
  const state = getState();
  state.lastError = null;

  const support = getAutomationSupport();
  if (!support.supported) {
    state.lastError = support.reason;
    throw new Error(support.reason ?? 'Browser automation is unavailable in this environment.');
  }

  if (!state.page || state.page.isClosed()) {
    await openLoginBrowser();
  }

  if (state.running) {
    return getMonitorSnapshot();
  }

  if (state.config.ids.length === 0) {
    state.lastError = 'Add at least one player ID before starting.';
    return getMonitorSnapshot();
  }

  if (state.lastFreshLoginAtMs === 0) {
    markFreshLogin(Date.now());
  } else {
    scheduleAutoRelogin();
  }

  state.running = true;
  state.nextCycleAt = new Date().toISOString();
  void runCycle();

  return getMonitorSnapshot();
}

export async function stopMonitorLoop(): Promise<MonitorSnapshot> {
  const state = getState();
  state.running = false;
  state.nextCycleAt = null;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  return getMonitorSnapshot();
}
