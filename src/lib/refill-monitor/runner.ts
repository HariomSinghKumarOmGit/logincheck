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
  dispatchRefillAlertNotifications,
  getCloudRefillCredentials,
  getCloudRefillState,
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
        'Local Chrome GUI is unavailable on Vercel serverless hosting. Use Git Server Cron (GitHub Actions) below to run checks automatically in the cloud, or run `npm run dev` locally at http://localhost:3000/refill-monitor.',
    };
  }
  return { supported: true, reason: null };
}

function getGitHubRepoSlug(): string | null {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  if (process.env.VERCEL_GIT_REPO_OWNER && process.env.VERCEL_GIT_REPO_SLUG) {
    return `${process.env.VERCEL_GIT_REPO_OWNER}/${process.env.VERCEL_GIT_REPO_SLUG}`;
  }
  return 'HariomSinghKumarOmGit/logincheck';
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
          typeof raw.intervalSeconds === 'number' && raw.intervalSeconds >= 10 ? raw.intervalSeconds : 60,
      };
    }
  } catch {
    // Fallback to defaults if saved file is unreadable
  }
  return {
    ids: ['22187128', '2338464'],
    amount: 1000,
    intervalSeconds: 60,
  };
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
      config: loadSavedConfig(),
      latestAlert: null,
      alertCount: 0,
      logs: [],
      lastError: null,
      localCredentials: null,
      lastFreshLoginAtMs: 0,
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
    return {
      supported: false,
      unsupportedReason: support.reason,
      dbConfigured,
      cloudEnabled: cloud?.cloudEnabled ?? true,
      hasCloudSession: cloud?.hasCloudSession ?? false,
      sessionUpdatedAt: cloud?.sessionUpdatedAt ?? null,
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
      lastError: cloud?.lastError ?? null,
    };
  }

  // On local desktop, prefer live in-memory loop state when active, falling back to cloud logs if empty
  const useLocalLogs = state.logs.length > 0 || !cloud;
  return {
    supported: true,
    unsupportedReason: null,
    dbConfigured,
    cloudEnabled: cloud?.cloudEnabled ?? true,
    hasCloudSession: cloud?.hasCloudSession ?? false,
    sessionUpdatedAt: cloud?.sessionUpdatedAt ?? null,
    hasCloudCredentials: Boolean(cloud?.hasCloudCredentials || state.localCredentials),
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
    lastError: state.lastError ?? cloud?.lastError ?? null,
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
    partial.intervalSeconds >= 10
      ? Math.round(partial.intervalSeconds)
      : state.config.intervalSeconds;

  state.config = {
    ids: nextIds,
    amount: nextAmount,
    intervalSeconds: nextInterval,
  };
  saveLocalConfig(state.config);

  if (isDatabaseConfigured()) {
    await saveCloudRefillConfig({
      ids: nextIds,
      amount: nextAmount,
      intervalSeconds: nextInterval,
      cloudEnabled: partial.cloudEnabled,
    }).catch((err) => {
      console.error('[RefillMonitor] Failed to sync config to DB:', err);
    });
  }

  return state.config;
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

  context.on('close', () => {
    const s = getState();
    s.context = null;
    s.page = null;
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

  return getMonitorSnapshot();
}

export async function closeLoginBrowser(): Promise<MonitorSnapshot> {
  await stopMonitorLoop();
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

  if (isDatabaseConfigured()) {
    await saveCloudRefillCredentials({ loginId, password });
  }

  return getMonitorSnapshot();
}

export async function clearMonitorCredentials(): Promise<MonitorSnapshot> {
  const state = getState();
  state.localCredentials = null;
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
    state.lastFreshLoginAtMs = Date.now();
  } else if (state.lastFreshLoginAtMs === 0) {
    state.lastFreshLoginAtMs = Date.now();
  }

  if (isDatabaseConfigured() && state.context) {
    const storageState = await state.context.storageState();
    await saveCloudRefillSession(JSON.stringify(storageState));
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
      message:
        'Set GITHUB_TOKEN (with actions:write permission) in Vercel environment variables to trigger GitHub Actions from this button, or run the workflow manually in GitHub Actions.',
    };
  }

  const branch = process.env.GITHUB_BRANCH || 'main';
  const dispatchUrl = `https://api.github.com/repos/${repo}/actions/workflows/refill-monitor.yml/dispatches`;
  const requestInit: RequestInit = {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ref: branch,
      inputs: {
        loop_duration_seconds: '840',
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
    const errText = await res.text().catch(() => '');
    return {
      triggered: false,
      message: `GitHub Actions dispatch failed (HTTP ${res.status}): ${errText || res.statusText || 'Transient GitHub API error'}`,
    };
  }

  return {
    triggered: true,
    message: `Triggered GitHub Actions workflow on ${repo} (${branch}). First cycle results will appear in ~30-60s and continue every 1m.`,
  };
}

async function runCycle(): Promise<void> {
  const state = getState();
  if (!state.running || state.checkingNow) return;

  if (!state.page || state.page.isClosed()) {
    state.running = false;
    state.lastError = 'Chrome window is not open. Click "Open Login Chrome Window" first.';
    return;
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
        state.lastFreshLoginAtMs = Date.now();
        if (isDatabaseConfigured() && state.context) {
          const freshState = await state.context.storageState().catch(() => null);
          if (freshState) {
            await saveCloudRefillSession(JSON.stringify(freshState)).catch(() => {});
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
            state.lastFreshLoginAtMs = Date.now();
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
          state.lastFreshLoginAtMs = Date.now();
          if (isDatabaseConfigured() && state.context) {
            const freshState = await state.context.storageState().catch(() => null);
            if (freshState) {
              await saveCloudRefillSession(JSON.stringify(freshState)).catch(() => {});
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
      const delayMs = Math.max(5_000, state.config.intervalSeconds * 1000 - cycleDurationMs);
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
