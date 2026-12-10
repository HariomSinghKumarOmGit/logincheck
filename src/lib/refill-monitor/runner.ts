import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';

export type CheckOutcome = 'ALERT' | 'IGNORED' | 'OTHER' | 'ERROR' | 'AUTH_REQUIRED';

export interface CheckLogEntry {
  id: string;
  cycle: number;
  playerId: string;
  amount: number;
  outcome: CheckOutcome;
  message: string;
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
}

const TARGET_URL = 'https://1win.win/home/refill';
const MAX_LOGS = 150;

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
        'Chrome browser automation is unavailable on Vercel serverless hosting (no GUI display or persistent local Chrome session). Run this app locally (`npm run dev`) at http://localhost:3000/refill-monitor to open Chrome and run the monitor.',
    };
  }
  return { supported: true, reason: null };
}

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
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

function saveConfig(config: MonitorConfig): void {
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
    };
  }
  return globalForMonitor.__refillMonitorState;
}

function pushLog(entry: Omit<CheckLogEntry, 'id' | 'timestamp'>): CheckLogEntry {
  const state = getState();
  const full: CheckLogEntry = {
    ...entry,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
  };
  state.logs = [full, ...state.logs].slice(0, MAX_LOGS);
  return full;
}

export function getMonitorSnapshot(): MonitorSnapshot {
  const state = getState();
  const support = getAutomationSupport();
  return {
    supported: support.supported,
    unsupportedReason: support.reason,
    browserOpen: Boolean(state.context && state.page && !state.page.isClosed()),
    running: state.running,
    checkingNow: state.checkingNow,
    currentPlayerId: state.currentPlayerId,
    cycleCount: state.cycleCount,
    lastCycleAt: state.lastCycleAt,
    nextCycleAt: state.nextCycleAt,
    config: state.config,
    latestAlert: state.latestAlert,
    alertCount: state.alertCount,
    logs: state.logs,
    lastError: state.lastError,
  };
}

export function updateMonitorConfig(partial: Partial<MonitorConfig>): MonitorConfig {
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
  saveConfig(state.config);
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
  stopMonitorLoop();
  const state = getState();
  if (state.context) {
    await state.context.close().catch(() => {});
  }
  state.context = null;
  state.page = null;
  return getMonitorSnapshot();
}

async function dismissModalIfOpen(page: Page): Promise<void> {
  const cancelBtn = page.locator('button:has-text("Cancel")').first();
  if (await cancelBtn.isVisible().catch(() => false)) {
    await cancelBtn.click().catch(() => {});
    await page.waitForTimeout(250);
  }
}

/**
 * Reads any visible toast/notification positioned in the top-right corner of the viewport
 * (works regardless of browser window dimensions).
 */
async function readTopRightToast(page: Page, previousTexts: Set<string>): Promise<string | null> {
  return page.evaluate((prevList) => {
    const prev = new Set(prevList);
    const vw = window.innerWidth;
    const candidates: string[] = [];

    const all = Array.from(document.querySelectorAll('div, section, aside, p, span'));
    for (const el of all) {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        continue;
      }

      const rect = el.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 18) continue;

      const isTopRight = rect.top >= -5 && rect.top <= 220 && rect.right >= vw * 0.55;
      const isToastClass =
        el.getAttribute('role') === 'alert' ||
        /toast|notify|notification|alert|snackbar/i.test(String(el.className));

      if (!isTopRight && !isToastClass) continue;

      const text = (el as HTMLElement).innerText?.trim();
      if (!text || text.length > 220) continue;

      // Skip persistent page header elements in the top right (user profile, Home link)
      if (/^Mr Khush/i.test(text) || /^ID \d+$/i.test(text) || text === 'Home') continue;

      if (!prev.has(text)) {
        candidates.push(text);
      }
    }

    // Prefer exact known messages or shortest crisp toast text
    for (const text of candidates) {
      if (/cash limit exceeded|user not allowed|can't make deposit|cant make deposit/i.test(text)) {
        return text;
      }
    }
    return candidates[0] ?? null;
  }, Array.from(previousTexts));
}

async function snapshotVisibleTopRightTexts(page: Page): Promise<Set<string>> {
  const texts = await page.evaluate(() => {
    const vw = window.innerWidth;
    const found: string[] = [];
    const all = Array.from(document.querySelectorAll('div, section, aside, p, span'));
    for (const el of all) {
      const rect = el.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 18) continue;
      if (rect.top >= -5 && rect.top <= 220 && rect.right >= vw * 0.55) {
        const text = (el as HTMLElement).innerText?.trim();
        if (text && text.length <= 220) found.push(text);
      }
    }
    return found;
  });
  return new Set(texts);
}

function classifyToastMessage(rawMessage: string): { outcome: CheckOutcome; normalized: string } {
  const clean = rawMessage.replace(/\s+/g, ' ').trim();
  const lower = clean.toLowerCase();

  if (lower.includes('cash limit exceeded') || lower.includes('cash id limit')) {
    return { outcome: 'ALERT', normalized: clean };
  }

  if (
    lower.includes('user not allowed to make deposit') ||
    lower.includes("can't make deposit") ||
    lower.includes('cant make deposit')
  ) {
    return { outcome: 'IGNORED', normalized: clean };
  }

  return { outcome: 'OTHER', normalized: clean };
}

async function checkSingleId(
  page: Page,
  playerId: string,
  amount: number
): Promise<{ outcome: CheckOutcome; message: string }> {
  if (page.url().includes('/login')) {
    return {
      outcome: 'AUTH_REQUIRED',
      message: 'Session is on /login. Please sign in inside the Chrome window.',
    };
  }

  if (!page.url().includes('/home/refill')) {
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);
    if (page.url().includes('/login')) {
      return {
        outcome: 'AUTH_REQUIRED',
        message: 'Redirected to /login. Please sign in inside the Chrome window.',
      };
    }
  }

  await dismissModalIfOpen(page);

  // Step 1: Search ID
  const idInput = page.locator('input[placeholder="Enter player ID"]').first();
  await idInput.waitFor({ state: 'visible', timeout: 8000 });
  await idInput.fill('');
  await idInput.fill(playerId);

  const searchBtn = page.locator('button:has-text("Search")').first();
  await searchBtn.click();

  // Wait briefly for player lookup to settle
  await page.waitForTimeout(1200);
  await searchBtn.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});

  // Step 2: Fill amount at bottom
  const amountInput = page.locator('input[placeholder^="min 150"]').first();
  await amountInput.waitFor({ state: 'visible', timeout: 8000 });
  await amountInput.fill('');
  await amountInput.fill(String(amount));

  // Step 3: Click Replenish
  const replenishBtn = page.locator('button:has-text("Replenish")').first();
  await replenishBtn.waitFor({ state: 'visible', timeout: 5000 });
  await replenishBtn.click();

  // Step 4: Click Confirm in modal
  const confirmBtn = page.locator('button:has-text("Confirm")').first();
  await confirmBtn.waitFor({ state: 'visible', timeout: 6000 });

  const prevTexts = await snapshotVisibleTopRightTexts(page);
  await confirmBtn.click();

  // Step 5: Poll top-right toast for up to 7 seconds
  let toastText: string | null = null;
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    toastText = await readTopRightToast(page, prevTexts);
    if (toastText) break;
    await page.waitForTimeout(200);
  }

  await dismissModalIfOpen(page);

  if (!toastText) {
    return {
      outcome: 'OTHER',
      message: 'No top-right notification message detected within 7s.',
    };
  }

  const classified = classifyToastMessage(toastText);
  return {
    outcome: classified.outcome,
    message: classified.normalized,
  };
}

async function runCycle(): Promise<void> {
  const state = getState();
  if (!state.running || state.checkingNow) return;

  if (!state.page || state.page.isClosed()) {
    state.running = false;
    state.lastError = 'Chrome window is not open. Click "Open Login Browser" first.';
    return;
  }

  const ids = state.config.ids;
  if (ids.length === 0) {
    state.running = false;
    state.lastError = 'No player IDs configured.';
    return;
  }

  state.checkingNow = true;
  state.lastError = null;
  state.cycleCount += 1;
  const cycle = state.cycleCount;

  try {
    for (const playerId of ids) {
      if (!state.running) break;
      state.currentPlayerId = playerId;

      try {
        const result = await checkSingleId(state.page, playerId, state.config.amount);
        pushLog({
          cycle,
          playerId,
          amount: state.config.amount,
          outcome: result.outcome,
          message: result.message,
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
        }

        if (result.outcome === 'AUTH_REQUIRED') {
          state.lastError = result.message;
          break;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unexpected check error';
        pushLog({
          cycle,
          playerId,
          amount: state.config.amount,
          outcome: 'ERROR',
          message: msg,
        });
      }

      // Small pause between IDs so toasts don't overlap
      if (state.running) {
        await state.page.waitForTimeout(1000).catch(() => {});
      }
    }
  } finally {
    state.checkingNow = false;
    state.currentPlayerId = null;
    state.lastCycleAt = new Date().toISOString();

    if (state.running) {
      const delayMs = state.config.intervalSeconds * 1000;
      state.nextCycleAt = new Date(Date.now() + delayMs).toISOString();
      state.timer = setTimeout(() => {
        void runCycle();
      }, delayMs);
    } else {
      state.nextCycleAt = null;
    }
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

export function stopMonitorLoop(): MonitorSnapshot {
  const state = getState();
  state.running = false;
  state.nextCycleAt = null;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  return getMonitorSnapshot();
}
