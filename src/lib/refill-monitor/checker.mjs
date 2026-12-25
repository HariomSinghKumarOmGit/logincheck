export const TARGET_URL = 'https://1win.win/home/refill';

const KNOWN_RESULT_REGEX =
  /cash limit exceeded|cash id limit|cash limit|insufficient funds|insufficient balance|insufficient cash|insufficient money|not enough funds|not enough balance|not enough cash|not enough money|low balance|less cash|exceeds available balance|exceeds balance|balance is insufficient|user not allowed|not allowed to make deposit|not allowed to deposit|can't make deposit|cant make deposit|cannot make deposit|can not make deposit|deposit is not allowed|deposit not allowed|deposit prohibited|deposit is prohibited|deposits are disabled|deposit disabled|user cannot deposit|unable to make deposit|unable to deposit|replenish is not allowed|replenish not allowed|user not found|player not found|user is blocked|player is blocked|unauthorized|unauthenticated|session expired|token expired|invalid token/i;

function isLoginUrl(url) {
  return String(url || '').toLowerCase().includes('/login');
}

/**
 * Navigates to a target URL with a single retry on transient network errors.
 * @param {import('playwright-core').Page} page
 * @param {string} url
 */
export async function gotoWithRetry(page, url) {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const transient =
      /ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET|ERR_TIMED_OUT|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|Timeout/i.test(
        msg
      );
    if (!transient) throw err;
    await page.waitForTimeout(1500);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  }
}

function isPointerInterceptedError(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return /intercepts pointer events/i.test(msg);
}

/**
 * Checks whether a blocking modal backdrop/overlay is currently visible on the page.
 * @param {import('playwright-core').Page} page
 * @returns {Promise<boolean>}
 */
async function hasBlockingOverlay(page) {
  return page
    .evaluate(() => {
      const candidates = document.querySelectorAll(
        '[class*="_overlay_" i], [class*="overlay" i], [role="dialog"], [aria-modal="true"]'
      );
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      for (const el of candidates) {
        if (!(el instanceof HTMLElement)) continue;
        const style = window.getComputedStyle(el);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          parseFloat(style.opacity || '1') === 0 ||
          style.pointerEvents === 'none'
        ) {
          continue;
        }
        const rect = el.getBoundingClientRect();
        // Consider it blocking if it covers a substantial portion of the viewport
        if (rect.width >= Math.max(200, vw * 0.4) && rect.height >= Math.max(200, vh * 0.4)) {
          return true;
        }
      }
      return false;
    })
    .catch(() => false);
}

/**
 * Waits briefly for any blocking overlay/modal fade-out animation to finish.
 * @param {import('playwright-core').Page} page
 * @param {number} [timeoutMs]
 */
async function waitForOverlayToClear(page, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await hasBlockingOverlay(page))) return true;
    await page.waitForTimeout(100);
  }
  return !(await hasBlockingOverlay(page));
}

/**
 * Dismisses any open refill confirmation modal or blocking overlay if visible.
 * @param {import('playwright-core').Page} page
 */
export async function dismissModalIfOpen(page) {
  const tryClickSafe = async (locator, timeout = 800) => {
    if (!(await locator.isVisible().catch(() => false))) return false;
    const clicked = await locator
      .click({ timeout })
      .then(() => true)
      .catch(() => false);
    if (clicked) {
      await waitForOverlayToClear(page, 600);
    }
    return clicked;
  };

  // 1. Standard Cancel button (refill confirmation modal)
  const cancelBtn = page.locator('button:has-text("Cancel")').first();
  if (await tryClickSafe(cancelBtn, 1200)) {
    if (!(await hasBlockingOverlay(page))) return;
  }

  // 2. Check if a blocking overlay/modal is still open
  if (!(await hasBlockingOverlay(page))) return;

  // 3. Try safe close/dismiss buttons inside modal/overlay roots
  const closeSelectors = [
    '[role="dialog"] button[aria-label*="close" i]',
    '[aria-modal="true"] button[aria-label*="close" i]',
    '[class*="_root_" i] button[aria-label*="close" i]',
    '[role="dialog"] button:has-text("Close")',
    '[aria-modal="true"] button:has-text("Close")',
    '[class*="_root_" i] button:has-text("Close")',
    '[role="dialog"] button:has-text("OK")',
    '[aria-modal="true"] button:has-text("OK")',
    '[class*="_root_" i] button:has-text("OK")',
    '[role="dialog"] button:has-text("Got it")',
    '[aria-modal="true"] button:has-text("Got it")',
    '[class*="_root_" i] button:has-text("Got it")',
    '[class*="_close_" i]',
  ];

  for (const selector of closeSelectors) {
    if (await tryClickSafe(page.locator(selector).first(), 800)) {
      if (!(await hasBlockingOverlay(page))) return;
    }
  }

  // 4. Press Escape to close keyboard-dismissible modals
  await page.keyboard.press('Escape').catch(() => {});
  if (await waitForOverlayToClear(page, 600)) return;

  // 5. Click the overlay backdrop near the corner as a last non-destructive dismissal
  const overlay = page
    .locator('[class*="_overlay_" i], [class*="overlay" i]')
    .first();
  if (await overlay.isVisible().catch(() => false)) {
    await overlay
      .click({ position: { x: 8, y: 8 }, timeout: 800 })
      .catch(() => {});
    await waitForOverlayToClear(page, 600);
  }
}

/**
 * Installs a DOM MutationObserver and WeakSet snapshot before clicking an action,
 * so newly added or updated leaf toast nodes are captured without picking up stale
 * lingering toasts or merging multiple stacked toasts together.
 * @param {import('playwright-core').Page} page
 */
export async function beginToastCapture(page) {
  await page.evaluate(() => {
    const win = /** @type {any} */ (window);
    if (win.__refillToastObserver) {
      try {
        win.__refillToastObserver.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    }

    const seen = new WeakSet();
    document.querySelectorAll('*').forEach((el) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const visible =
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        style.opacity !== '0' &&
        rect.width > 0 &&
        rect.height > 0;
      if (visible) {
        seen.add(el);
      }
    });
    win.__refillSeenEls = seen;
    win.__refillObservedToasts = [];

    const initialAlertTexts = new Map();
    document
      .querySelectorAll(
        '[role="alert"], [role="status"], [class*="toast" i], [class*="notify" i], [class*="notification" i], [class*="alert" i], [class*="snackbar" i]'
      )
      .forEach((el) => {
        initialAlertTexts.set(el, (el.textContent || '').replace(/\s+/g, ' ').trim());
      });
    win.__refillInitialAlertTexts = initialAlertTexts;

    const isExcluded = (el) => {
      if (!(el instanceof Element)) return true;
      if (el.closest('[role="dialog"], [aria-modal="true"]')) return true;
      if (el.querySelectorAll('a').length > 1 || el.querySelectorAll('a, button').length > 2) {
        return true;
      }
      if (
        el.closest('header, nav, aside, footer') &&
        !el.closest('[role="alert"], [role="status"], [class*="toast" i], [class*="snackbar" i]')
      ) {
        return true;
      }
      return false;
    };

    const isHeaderNoise = (text) =>
      !text ||
      text.length > 220 ||
      /^Mr Khush/i.test(text) ||
      /^ID \d+$/i.test(text) ||
      /^Home$/i.test(text) ||
      /^NPR\s*[\d,.\s]+$/i.test(text) ||
      /enter player id to download data/i.test(text) ||
      /^(enter player id|player id|amount|search|replenish|confirm|cancel|min \d+)$/i.test(text) ||
      /do you really want to fund/i.test(text) ||
      /Agent withdrawals|Sub-agents|Agent agreement|1wincash|©\s*20\d{2}\s*1win|\bLogout\b|24\/7 support|Contact us if you have any questions/i.test(
        text
      );

    const extractLeafMessages = (root) => {
      if (!(root instanceof Element) || isExcluded(root)) return [];
      const nodes = [root, ...Array.from(root.querySelectorAll('div, section, p, span, li'))];
      const items = [];
      for (const el of nodes) {
        if (isExcluded(el)) continue;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 30 || rect.height < 14) continue;
        const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (isHeaderNoise(text)) continue;
        items.push({ el, text, area: rect.width * rect.height });
      }
      if (items.length === 0) return [];
      items.sort((a, b) => a.area - b.area);
      const chosen = [];
      for (const item of items) {
        const containsSmaller = chosen.some((c) => item.el.contains(c.el) && c.text !== item.text);
        if (!containsSmaller) {
          chosen.push(item);
        }
      }
      return chosen.map((c) => c.text);
    };

    const looksLikeToastContainer = (el) => {
      if (!(el instanceof Element) || isExcluded(el)) return false;
      const role = el.getAttribute('role') || '';
      const cls = String(el.className || '');
      if (
        role === 'alert' ||
        role === 'status' ||
        /toast|notify|notification|snackbar/i.test(cls)
      ) {
        return true;
      }
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (
        (style.position === 'fixed' || style.position === 'sticky' || style.position === 'absolute') &&
        rect.width >= 40 &&
        rect.width <= vw * 0.55 &&
        rect.height >= 16
      ) {
        const topArea = rect.top >= -10 && rect.top <= 340 && rect.right >= vw * 0.45;
        const bottomRight = rect.bottom <= vh + 10 && rect.top >= vh * 0.55 && rect.right >= vw * 0.55;
        if (topArea || bottomRight) return true;
      }
      return false;
    };

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'childList') {
          for (const node of m.addedNodes) {
            if (!(node instanceof Element) || isExcluded(node)) continue;
            if (!looksLikeToastContainer(node)) continue;
            for (const msg of extractLeafMessages(node)) {
              win.__refillObservedToasts.push(msg);
            }
          }
        } else if (m.type === 'characterData') {
          const parent = m.target.parentElement;
          if (!parent || isExcluded(parent)) continue;
          const host =
            parent.closest(
              '[role="alert"], [role="status"], [class*="toast" i], [class*="notify" i], [class*="alert" i], [class*="snackbar" i]'
            ) || parent;
          if (!looksLikeToastContainer(host)) continue;
          const current = (host.textContent || '').replace(/\s+/g, ' ').trim();
          const prev = win.__refillInitialAlertTexts.get(host);
          if (current && current !== prev && !isHeaderNoise(current)) {
            for (const msg of extractLeafMessages(host)) {
              win.__refillObservedToasts.push(msg);
            }
          }
        }
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    win.__refillToastObserver = observer;
  });
}

/**
 * Disconnects the toast MutationObserver on the page.
 * @param {import('playwright-core').Page} page
 */
export async function endToastCapture(page) {
  await page
    .evaluate(() => {
      const win = /** @type {any} */ (window);
      if (win.__refillToastObserver) {
        win.__refillToastObserver.disconnect();
        win.__refillToastObserver = null;
      }
    })
    .catch(() => {});
}

/**
 * Picks the best toast candidate from an array of strings, prioritizing known 1win outcomes.
 * @param {string[]} candidates
 * @returns {string | null}
 */
function pickBestToastMessage(candidates) {
  const unique = [];
  const seen = new Set();
  for (const raw of candidates) {
    const clean = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    unique.push(clean);
  }
  if (unique.length === 0) return null;

  // Prefer the most recent candidate that matches a known outcome regex
  for (let i = unique.length - 1; i >= 0; i -= 1) {
    if (KNOWN_RESULT_REGEX.test(unique[i])) {
      return unique[i];
    }
  }
  return unique[unique.length - 1];
}

/**
 * Reads any newly appeared toast/notification since beginToastCapture().
 * @param {import('playwright-core').Page} page
 * @returns {Promise<string | null>}
 */
export async function readCapturedToast(page) {
  const candidates = await page.evaluate(() => {
    const win = /** @type {any} */ (window);
    const observed = Array.isArray(win.__refillObservedToasts)
      ? [...win.__refillObservedToasts]
      : [];
    const seenEls = win.__refillSeenEls instanceof WeakSet ? win.__refillSeenEls : new WeakSet();

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const domItems = [];

    const all = Array.from(document.querySelectorAll('div, section, p, span, li'));
    for (const el of all) {
      if (seenEls.has(el)) continue;
      const rawText = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!rawText || rawText.length > 260) continue;
      if (el.closest('[role="dialog"], [aria-modal="true"]')) continue;
      if (el.querySelectorAll('a').length > 1 || el.querySelectorAll('a, button').length > 2) {
        continue;
      }
      if (
        el.closest('header, nav, aside, footer') &&
        !el.closest('[role="alert"], [role="status"], [class*="toast" i], [class*="snackbar" i]')
      ) {
        continue;
      }

      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        continue;
      }

      const rect = el.getBoundingClientRect();
      if (rect.width < 30 || rect.height < 14 || rect.width > vw * 0.55) continue;

      const isTopRight =
        rect.top >= -10 && rect.top <= 340 && rect.left >= vw * 0.45 && rect.right >= vw * 0.6;
      const isTopCenter =
        rect.top >= -10 && rect.top <= 160 && rect.left >= vw * 0.2 && rect.right <= vw * 0.85;
      const isBottomRight =
        rect.bottom <= vh + 10 && rect.top >= vh * 0.55 && rect.right >= vw * 0.55;
      const isToastClass =
        el.getAttribute('role') === 'alert' ||
        el.getAttribute('role') === 'status' ||
        /toast|notify|notification|snackbar/i.test(String(el.className));

      let isFloating =
        style.position === 'fixed' || style.position === 'sticky' || style.position === 'absolute';
      if (!isFloating) {
        let ancestor = el.parentElement;
        while (ancestor && ancestor !== document.body) {
          const pos = window.getComputedStyle(ancestor).position;
          if (pos === 'fixed' || pos === 'sticky' || pos === 'absolute') {
            isFloating = true;
            break;
          }
          ancestor = ancestor.parentElement;
        }
      }

      if (!isToastClass && !(isFloating && (isTopRight || isTopCenter || isBottomRight))) continue;

      const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 220) continue;
      if (
        /^Mr Khush/i.test(text) ||
        /^ID \d+$/i.test(text) ||
        /^Home$/i.test(text) ||
        /^NPR\s*[\d,.\s]+$/i.test(text) ||
        /enter player id to download data/i.test(text) ||
        /^(enter player id|player id|amount|search|replenish|confirm|cancel|min \d+)$/i.test(text) ||
        /do you really want to fund/i.test(text) ||
        /Agent withdrawals|Sub-agents|Agent agreement|1wincash|©\s*20\d{2}\s*1win|\bLogout\b|24\/7 support|Contact us if you have any questions/i.test(
          text
        )
      ) {
        continue;
      }

      domItems.push({ el, text, area: rect.width * rect.height });
    }

    domItems.sort((a, b) => a.area - b.area);
    const chosenDom = [];
    for (const item of domItems) {
      const containsSmaller = chosenDom.some((c) => item.el.contains(c.el) && c.text !== item.text);
      if (!containsSmaller) {
        chosenDom.push(item);
      }
    }

    return [...observed, ...chosenDom.map((c) => c.text)];
  });

  return pickBestToastMessage(candidates);
}

/**
 * Reads any inline validation or form error message visible on the refill/login page.
 * @param {import('playwright-core').Page} page
 * @returns {Promise<string | null>}
 */
export async function readInlineFormError(page) {
  return page.evaluate(() => {
    const win = /** @type {any} */ (window);
    const seenEls = win.__refillSeenEls instanceof WeakSet ? win.__refillSeenEls : null;
    const candidates = [];
    const nodes = Array.from(
      document.querySelectorAll(
        '[role="alert"], [aria-live], [class*="error" i], [class*="invalid" i], [class*="danger" i], [class*="warn" i], p, span, div'
      )
    );
    for (const el of nodes) {
      const rawText = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!rawText || rawText.length > 240) continue;
      if (el.closest('[role="dialog"], [aria-modal="true"]')) continue;
      if (el.querySelector('input, button, select, textarea')) continue;
      if (
        el.closest(
          '[class*="toast" i], [class*="notify" i], [class*="notification" i], [class*="snackbar" i], header, nav, aside, footer'
        )
      ) {
        continue;
      }
      if (el.querySelectorAll('a').length > 1 || el.querySelectorAll('a, button').length > 2) {
        continue;
      }
      const style = window.getComputedStyle(el);
      if (style.position === 'fixed') continue;
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        continue;
      }
      // Check if an ancestor toast container is position: fixed
      let ancestor = el.parentElement;
      let insideFixed = false;
      while (ancestor && ancestor !== document.body) {
        if (window.getComputedStyle(ancestor).position === 'fixed') {
          insideFixed = true;
          break;
        }
        ancestor = ancestor.parentElement;
      }
      if (insideFixed) continue;

      const rect = el.getBoundingClientRect();
      if (rect.width < 20 || rect.height < 10) continue;

      const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 200) continue;
      if (
        /^Mr Khush/i.test(text) ||
        /^ID \d+$/i.test(text) ||
        text === 'Home' ||
        /Agent withdrawals|Sub-agents|Agent agreement|1wincash|©\s*20\d{2}\s*1win|\bLogout\b|24\/7 support|Contact us if you have any questions/i.test(
          text
        )
      ) {
        continue;
      }

      const cls = String(el.className || '');
      const hasErrorClass = /error|invalid|danger|warn/i.test(cls) || el.getAttribute('role') === 'alert';
      const colorMatch = style.color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      const isRedText =
        colorMatch && Number(colorMatch[1]) > 175 && Number(colorMatch[2]) < 115 && Number(colorMatch[3]) < 115;
      const matchesRefillMeaning =
        /insufficient|not enough|low balance|less cash|cash limit|not allowed|can't make deposit|cant make deposit|cannot make deposit|exceed|minimum|maximum|not found|blocked|unauthorized|session expired/i.test(
          text
        );
      const matchesAuthMeaning = /incorrect|invalid/i.test(text);

      if (matchesRefillMeaning || matchesAuthMeaning || ((hasErrorClass || isRedText) && text.length >= 6)) {
        const isFresh = seenEls ? !seenEls.has(el) : true;
        candidates.push({
          el,
          text,
          area: rect.width * rect.height,
          score: (isFresh ? 4 : 0) + (matchesRefillMeaning ? 3 : matchesAuthMeaning ? 1 : 0),
        });
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score || a.area - b.area);
    return candidates[0].text;
  });
}

/**
 * Attempts to read the visible cashier profile balance on the page if displayed.
 * @param {import('playwright-core').Page} page
 * @returns {Promise<{ amount: number; raw: string } | null>}
 */
async function readCashierBalance(page) {
  return page.evaluate(() => {
    const header = document.querySelector('header') || document.body;
    const text = (header?.innerText || '').slice(0, 600);
    const match = text.match(/(?:NPR|₹|\$|USD|EUR|RUB|INR)\s*([\d,]+(?:\.\d{1,2})?)/i);
    if (!match) return null;
    const numeric = Number(match[1].replace(/,/g, ''));
    if (!Number.isFinite(numeric)) return null;
    return { amount: numeric, raw: match[0].trim() };
  });
}

/**
 * Classifies a 1win refill toast/error message into monitor outcomes.
 * @param {string} rawMessage
 * @returns {{ outcome: 'ALERT' | 'IGNORED' | 'AUTH_REQUIRED' | 'OTHER'; normalized: string }}
 */
export function classifyToastMessage(rawMessage) {
  const clean = String(rawMessage || '').replace(/\s+/g, ' ').trim();
  const lower = clean.toLowerCase();

  if (
    /\bunauthorized\b|\bunauthenticated\b|\bsession expired\b|\btoken expired\b|\binvalid token\b|\bauthorization required\b/i.test(
      lower
    )
  ) {
    return { outcome: 'AUTH_REQUIRED', normalized: clean };
  }

  if (
    lower.includes('cash limit exceeded') ||
    lower.includes('cash id limit') ||
    lower.includes('cash limit') ||
    lower.includes('insufficient funds') ||
    lower.includes('insufficient balance') ||
    lower.includes('insufficient cash') ||
    lower.includes('insufficient money') ||
    lower.includes('not enough funds') ||
    lower.includes('not enough balance') ||
    lower.includes('not enough cash') ||
    lower.includes('not enough money') ||
    lower.includes('low balance') ||
    lower.includes('less cash') ||
    lower.includes('exceeds available balance') ||
    lower.includes('exceeds balance') ||
    lower.includes('balance is insufficient')
  ) {
    return { outcome: 'ALERT', normalized: clean };
  }

  if (
    lower.includes('user not allowed to make deposit') ||
    lower.includes('not allowed to make deposit') ||
    lower.includes('not allowed to deposit') ||
    lower.includes("can't make deposit") ||
    lower.includes('cant make deposit') ||
    lower.includes('cannot make deposit') ||
    lower.includes('can not make deposit') ||
    lower.includes('deposit is not allowed') ||
    lower.includes('deposit not allowed') ||
    lower.includes('deposit prohibited') ||
    lower.includes('deposit is prohibited') ||
    lower.includes('deposits are disabled') ||
    lower.includes('deposit disabled') ||
    lower.includes('user cannot deposit') ||
    lower.includes('unable to make deposit') ||
    lower.includes('unable to deposit') ||
    lower.includes('replenish is not allowed') ||
    lower.includes('replenish not allowed') ||
    lower.includes('user not found') ||
    lower.includes('player not found') ||
    lower.includes('user is blocked') ||
    lower.includes('player is blocked')
  ) {
    return { outcome: 'IGNORED', normalized: clean };
  }

  return { outcome: 'OTHER', normalized: clean };
}

/**
 * Extracts an error or status message from an API response JSON/text body.
 * @param {unknown} body
 * @returns {string | null}
 */
function extractMessageFromBody(body) {
  if (!body) return null;
  if (typeof body === 'string') {
    const clean = body.replace(/\s+/g, ' ').trim();
    return clean && clean.length <= 220 && !clean.startsWith('<') ? clean : null;
  }
  if (typeof body !== 'object') return null;

  const obj = /** @type {Record<string, any>} */ (body);
  const direct =
    obj.message ??
    obj.error_description ??
    obj.detail ??
    obj.msg ??
    obj.reason ??
    (typeof obj.error === 'string' ? obj.error : obj.error?.message) ??
    (Array.isArray(obj.errors) ? obj.errors[0]?.message ?? obj.errors[0] : null);

  if (typeof direct === 'string' && direct.trim()) {
    return direct.replace(/\s+/g, ' ').trim();
  }
  return null;
}

/**
 * Attaches a scoped network response tracker on Playwright Page to capture backend
 * API responses (errors/auth failures) during Search / Replenish / Confirm / Login.
 * @param {import('playwright-core').Page} page
 */
function attachApiResponseTracker(page) {
  /** @type {Array<{ url: string; method: string; status: number; message: string | null; isAuthError: boolean }>} */
  let entries = [];

  const handler = async (response) => {
    try {
      const req = response.request();
      const method = req.method();
      const url = response.url();
      if (/google-analytics|googletagmanager|doubleclick|sentry|cloudflareinsights|yandex|facebook/i.test(url)) {
        return;
      }
      if (!['POST', 'PUT', 'PATCH', 'GET'].includes(method)) return;
      if (/\.(js|css|png|jpg|jpeg|svg|woff2?|ico|webp)(\?|$)/i.test(url)) return;

      const status = response.status();
      if (status < 400 && method === 'GET') return;

      const contentType = response.headers()['content-type'] || '';
      let message = null;
      if (contentType.includes('application/json') || contentType.includes('text/plain')) {
        const text = await response.text().catch(() => '');
        if (text) {
          try {
            message = extractMessageFromBody(JSON.parse(text));
          } catch {
            message = extractMessageFromBody(text);
          }
        }
      }

      if (status === 401 || status === 403 || message || method !== 'GET') {
        const isBusinessMessage =
          Boolean(message) && ['ALERT', 'IGNORED'].includes(classifyToastMessage(message).outcome);
        entries.push({
          url,
          method,
          status,
          message,
          isAuthError: (status === 401 || status === 403) && !isBusinessMessage,
        });
      }
    } catch {
      // Ignore response parsing errors on closed/aborted requests
    }
  };

  page.on('response', handler);

  return {
    reset() {
      entries = [];
    },
    getAuthError() {
      return entries.find((e) => e.isAuthError) ?? null;
    },
    getLatestMessage() {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i].message) return entries[i].message;
      }
      return null;
    },
    getLatestError() {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i].status >= 400) return entries[i];
      }
      return null;
    },
    getLatestMutationError() {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (['POST', 'PUT', 'PATCH'].includes(entries[i].method) && entries[i].status >= 400) {
          return entries[i];
        }
      }
      return null;
    },
    hadOkMutation() {
      return entries.some((e) => ['POST', 'PUT', 'PATCH'].includes(e.method) && e.status >= 200 && e.status < 300);
    },
    detach() {
      page.off('response', handler);
    },
  };
}

/**
 * Waits briefly on an SPA route like /home/refill until either the refill input appears
 * or an auth redirect to /login settles.
 * @param {import('playwright-core').Page} page
 * @param {number} [timeoutMs]
 */
export async function waitForAuthOrRefillReady(page, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isLoginUrl(page.url())) return 'login';
    const refillVisible = await page
      .locator('input[placeholder="Enter player ID"], input[placeholder*="player ID" i]')
      .first()
      .isVisible()
      .catch(() => false);
    if (refillVisible) return 'refill';
    await page.waitForTimeout(250);
  }
  return isLoginUrl(page.url()) ? 'login' : 'unknown';
}

/**
 * Checks whether the authenticated 1win dashboard shell is currently rendered in DOM.
 * @param {import('playwright-core').Page} page
 * @returns {Promise<boolean>}
 */
export async function isAuthenticatedShellVisible(page) {
  return page
    .evaluate(() => {
      const passVisible = Array.from(document.querySelectorAll('input[type="password"]')).some(
        (el) => /** @type {HTMLElement} */ (el).offsetParent !== null
      );
      if (passVisible) return false;
      const bodyText = document.body?.innerText || '';
      return (
        /\bLogout\b/i.test(bodyText) ||
        /Agent withdrawals/i.test(bodyText) ||
        Boolean(document.querySelector('input[placeholder*="player ID" i]'))
      );
    })
    .catch(() => false);
}

/**
 * Attempts credential login on 1win.win/login and returns detailed result.
 * @param {import('playwright-core').Page} page
 * @param {string} loginId
 * @param {string} password
 * @returns {Promise<{ ok: boolean; reason?: string }>}
 */
export async function attemptCredentialLogin(page, loginId, password) {
  const cleanId = String(loginId || '').trim();
  if (!cleanId || !password) {
    return { ok: false, reason: '1win email/login ID and password are required.' };
  }

  if (!isLoginUrl(page.url())) {
    if (!page.url().includes('/home/refill')) {
      await gotoWithRetry(page, TARGET_URL).catch(() => {});
    }
    const state = await waitForAuthOrRefillReady(page, 5000);
    if (!isLoginUrl(page.url()) && (state === 'refill' || (await isAuthenticatedShellVisible(page)))) {
      return { ok: true };
    }
    if (!isLoginUrl(page.url())) {
      await gotoWithRetry(page, 'https://1win.win/login').catch(() => {});
      await waitForAuthOrRefillReady(page, 5000);
    }
  }

  const userInput = page
    .locator(
      'input[autocomplete="username"], input[placeholder*="Login" i], input[type="email"], input[type="tel"], input[name*="login" i], input[name*="email" i], input[type="text"]'
    )
    .first();
  const passInput = page.locator('input[autocomplete="current-password"], input[type="password"]').first();

  try {
    await userInput.waitFor({ state: 'visible', timeout: 8000 });
    await passInput.waitFor({ state: 'visible', timeout: 8000 });
  } catch {
    if (!isLoginUrl(page.url())) {
      await gotoWithRetry(page, TARGET_URL).catch(() => {});
      const state = await waitForAuthOrRefillReady(page, 5000);
      if (!isLoginUrl(page.url()) && (state === 'refill' || (await isAuthenticatedShellVisible(page)))) {
        return { ok: true };
      }
    }
    return {
      ok: false,
      reason: '1win login form inputs did not appear on /login. Try opening Chrome or refreshing.',
    };
  }

  const apiTracker = attachApiResponseTracker(page);
  try {
    await userInput.click({ timeout: 3000 }).catch(() => {});
    await userInput.fill('', { timeout: 5000 });
    await userInput.fill(cleanId, { timeout: 5000 });
    await passInput.click({ timeout: 3000 }).catch(() => {});
    await passInput.fill('', { timeout: 5000 });
    await passInput.fill(password, { timeout: 5000 });

    const submitBtn = page
      .locator(
        'button[type="submit"], button:has-text("Login"), button:has-text("Log in"), button:has-text("Sign in")'
      )
      .first();
    await submitBtn.waitFor({ state: 'visible', timeout: 5000 });

    await beginToastCapture(page).catch(() => {});
    apiTracker.reset();
    const submittedAt = Date.now();
    await submitBtn.click({ timeout: 5000 });

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(300);

      const shellAuthenticated = await isAuthenticatedShellVisible(page);
      if (!isLoginUrl(page.url()) || shellAuthenticated) {
        if (isLoginUrl(page.url())) {
          // Wait briefly for SPA router to finish pushing /home
          const urlDeadline = Date.now() + 3000;
          while (Date.now() < urlDeadline && isLoginUrl(page.url())) {
            await page.waitForTimeout(200);
          }
        }
        let readyState = 'unknown';
        if (!page.url().includes('/home/refill')) {
          await gotoWithRetry(page, TARGET_URL).catch(() => {});
          readyState = await waitForAuthOrRefillReady(page, 6000);
        } else {
          readyState = await waitForAuthOrRefillReady(page, 4000);
        }
        if (
          !isLoginUrl(page.url()) &&
          (readyState === 'refill' || (await isAuthenticatedShellVisible(page)))
        ) {
          return { ok: true };
        }
      }

      const challengeVisible = await page
        .evaluate(() => {
          const captchaFrame = document.querySelector(
            'iframe[src*="captcha" i], iframe[src*="turnstile" i], iframe[src*="hcaptcha" i], iframe[src*="recaptcha" i]'
          );
          if (captchaFrame) return 'CAPTCHA challenge detected on 1win login page.';
          const otpInput = document.querySelector(
            'input[name*="otp" i], input[name*="2fa" i], input[placeholder*="code" i]'
          );
          if (otpInput && /** @type {HTMLElement} */ (otpInput).offsetParent !== null) {
            return '2FA / verification code required on 1win login page.';
          }
          const bodyText = (document.body?.innerText || '').toLowerCase();
          if (/verify you are human|two-factor|verification code|enter otp/.test(bodyText)) {
            return 'Verification (CAPTCHA/2FA) required on 1win login page.';
          }
          return null;
        })
        .catch(() => null);

      if (challengeVisible) {
        return {
          ok: false,
          reason: `${challengeVisible} Complete login manually in Chrome and sync your session.`,
        };
      }

      const mutationErr = apiTracker.getLatestMutationError();
      if (mutationErr?.message) {
        return { ok: false, reason: `1win login failed: ${mutationErr.message}` };
      }

      // Give the SPA redirect 1.8s before treating DOM messages as a login error
      if (Date.now() - submittedAt >= 1800) {
        const toastErr = await readCapturedToast(page).catch(() => null);
        const inlineErr = await readInlineFormError(page).catch(() => null);
        const reason = toastErr || inlineErr;
        if (
          reason &&
          !/^(welcome|login|restore password)$/i.test(reason) &&
          !/Agent withdrawals|Sub-agents|Logout|1wincash/i.test(reason)
        ) {
          return { ok: false, reason: `1win login failed: ${reason}` };
        }
        if (mutationErr) {
          return {
            ok: false,
            reason: `1win login failed (HTTP ${mutationErr.status}). Check your 1win email/login ID and password.`,
          };
        }
      }
    }

    const finalMsg =
      apiTracker.getLatestMutationError()?.message ||
      (await readCapturedToast(page).catch(() => null)) ||
      (await readInlineFormError(page).catch(() => null));

    return {
      ok: false,
      reason:
        finalMsg && !/Agent withdrawals|Sub-agents|Logout|1wincash/i.test(finalMsg)
          ? `1win login failed: ${finalMsg}`
          : 'Still on /login after submitting credentials (check email/password or 2FA).',
    };
  } finally {
    apiTracker.detach();
    await endToastCapture(page);
    await dismissModalIfOpen(page).catch(() => {});
  }
}

/**
 * Clears the current 1win session (cookies & storage), navigates to /login,
 * and performs a fresh credential login.
 * @param {import('playwright-core').Page} page
 * @param {string} loginId
 * @param {string} password
 * @returns {Promise<{ ok: boolean; reason?: string }>}
 */
export async function forceCredentialRelogin(page, loginId, password) {
  const cleanId = String(loginId || '').trim();
  if (!cleanId || !password) {
    return { ok: false, reason: '1win email/login ID and password are required.' };
  }

  try {
    await page.context().clearCookies().catch(() => {});
    if (page.url().includes('1win.win')) {
      await page
        .evaluate(() => {
          try {
            window.localStorage.clear();
            window.sessionStorage.clear();
          } catch {
            // Ignore storage access errors
          }
        })
        .catch(() => {});
    }
    await gotoWithRetry(page, 'https://1win.win/login');
    await page
      .evaluate(() => {
        try {
          window.localStorage.clear();
          window.sessionStorage.clear();
        } catch {
          // Ignore storage access errors
        }
      })
      .catch(() => {});
    await page.context().clearCookies().catch(() => {});
    if (!isLoginUrl(page.url())) {
      await gotoWithRetry(page, 'https://1win.win/login');
    }
    await waitForAuthOrRefillReady(page, 5000);
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : 'Failed to navigate to 1win /login.',
    };
  }

  return attemptCredentialLogin(page, cleanId, password);
}

/**
 * Runs a single refill check for a player ID and amount on the logged-in 1win refill page.
 * @param {import('playwright-core').Page} page
 * @param {string} playerId
 * @param {number} amount
 * @param {{ loginEmail?: string; loginPassword?: string; _retriedOnAuth?: boolean; _retriedOnOverlay?: boolean; _reauthenticated?: boolean }} [authOptions]
 * @returns {Promise<{ outcome: 'ALERT' | 'IGNORED' | 'OTHER' | 'ERROR' | 'AUTH_REQUIRED'; message: string; reauthenticated?: boolean }>}
 */
export async function checkSingleId(page, playerId, amount, authOptions = {}) {
  let reauthenticated = Boolean(authOptions._reauthenticated);
  let lastAuthErrorReason = '';

  const ensureLoggedIn = async (force = false) => {
    if (!force && !isLoginUrl(page.url())) return true;
    if (authOptions.loginEmail && authOptions.loginPassword) {
      const loginRes = force
        ? await forceCredentialRelogin(page, authOptions.loginEmail, authOptions.loginPassword)
        : await attemptCredentialLogin(page, authOptions.loginEmail, authOptions.loginPassword);
      if (loginRes.ok) {
        reauthenticated = true;
        return true;
      }
      lastAuthErrorReason = loginRes.reason || '';
    }
    return false;
  };

  const authFail = (fallbackMsg) => ({
    outcome: /** @type {const} */ ('AUTH_REQUIRED'),
    message: lastAuthErrorReason || fallbackMsg,
    reauthenticated,
  });

  const apiTracker = attachApiResponseTracker(page);

  try {
    if (isLoginUrl(page.url())) {
      const ok = await ensureLoggedIn();
      if (!ok) {
        return authFail('Session is on /login. Enter 1win login credentials or sync a fresh session.');
      }
    }

    if (!page.url().includes('/home/refill')) {
      await gotoWithRetry(page, TARGET_URL);
      await page.waitForTimeout(1200);
      if (isLoginUrl(page.url())) {
        const ok = await ensureLoggedIn();
        if (!ok) {
          return authFail('Redirected to /login. Enter 1win login credentials or sync a fresh session.');
        }
      }
    }

    await dismissModalIfOpen(page);

    const idInput = page.locator('input[placeholder="Enter player ID"], input[placeholder*="player ID" i]').first();
    try {
      await idInput.waitFor({ state: 'visible', timeout: 12000 });
    } catch (err) {
      if (isLoginUrl(page.url())) {
        const ok = await ensureLoggedIn();
        if (!ok) {
          return authFail('Session expired to /login while loading refill form.');
        }
        await idInput.waitFor({ state: 'visible', timeout: 12000 });
      } else {
        // Reload /home/refill once if the SPA hung or rendered blank
        await gotoWithRetry(page, TARGET_URL).catch(() => {});
        await waitForAuthOrRefillReady(page, 6000);
        if (isLoginUrl(page.url())) {
          const ok = await ensureLoggedIn();
          if (!ok) {
            return authFail('Session expired to /login after reloading refill page.');
          }
        }
        await idInput.waitFor({ state: 'visible', timeout: 12000 }).catch(() => {
          throw err;
        });
      }
    }

    await idInput.fill('', { timeout: 5000 });
    await idInput.fill(playerId, { timeout: 5000 });

    const amountInput = page
      .locator('input[placeholder^="min 150"], input[placeholder*="min" i], input[type="number"]')
      .first();
    const wasAmountVisible = await amountInput.isVisible().catch(() => false);

    await beginToastCapture(page);
    apiTracker.reset();

    const searchBtn = page.locator('button:has-text("Search")').first();
    try {
      await searchBtn.click({ timeout: 5000 });
    } catch (err) {
      if (!isPointerInterceptedError(err)) throw err;
      await dismissModalIfOpen(page).catch(() => {});
      await page.waitForTimeout(200);
      try {
        await searchBtn.click({ timeout: 5000 });
      } catch (retryErr) {
        if (!isPointerInterceptedError(retryErr) || authOptions._retriedOnOverlay) {
          throw retryErr;
        }
        await gotoWithRetry(page, TARGET_URL).catch(() => {});
        await waitForAuthOrRefillReady(page, 6000);
        return checkSingleId(page, playerId, amount, {
          ...authOptions,
          _retriedOnOverlay: true,
          _reauthenticated: reauthenticated,
        });
      }
    }

    // Give the Search request / UI state a brief moment to update so stale amountInput from a prior ID isn't mistaken as resolved
    await page.waitForTimeout(wasAmountVisible ? 450 : 200);

    let searchResolved = false;
    const searchDeadline = Date.now() + 9000;
    while (Date.now() < searchDeadline) {
      if (isLoginUrl(page.url())) {
        const ok = await ensureLoggedIn();
        if (!ok) {
          return authFail('Session redirected to /login after Search.');
        }
        return checkSingleId(page, playerId, amount, {
          ...authOptions,
          _retriedOnAuth: true,
          _reauthenticated: reauthenticated,
        });
      }

      if (await amountInput.isVisible().catch(() => false)) {
        searchResolved = true;
        break;
      }

      const searchToast = await readCapturedToast(page).catch(() => null);
      const searchInline = await readInlineFormError(page).catch(() => null);
      const searchApiMsg = apiTracker.getLatestMessage();
      const authErr = apiTracker.getAuthError();

      const earlyMsg = searchToast || searchInline || searchApiMsg;
      if (earlyMsg) {
        const classified = classifyToastMessage(earlyMsg);
        if (classified.outcome === 'AUTH_REQUIRED') {
          if (!authOptions._retriedOnAuth) {
            const ok = await ensureLoggedIn(true);
            if (ok) {
              return checkSingleId(page, playerId, amount, {
                ...authOptions,
                _retriedOnAuth: true,
                _reauthenticated: reauthenticated,
              });
            }
          }
          return authFail(`1win returned "${classified.normalized}".`);
        }
        return {
          outcome: classified.outcome,
          message: classified.normalized,
          reauthenticated,
        };
      }

      if (authErr && !authOptions._retriedOnAuth) {
        const ok = await ensureLoggedIn(true);
        if (ok) {
          return checkSingleId(page, playerId, amount, {
            ...authOptions,
            _retriedOnAuth: true,
            _reauthenticated: reauthenticated,
          });
        }
        return authFail(`1win returned HTTP ${authErr.status} (${authErr.message || 'Unauthorized'}).`);
      }

      await page.waitForTimeout(250);
    }

    if (!searchResolved) {
      await amountInput.waitFor({ state: 'visible', timeout: 3000 });
    }

    await amountInput.fill('', { timeout: 5000 });
    await amountInput.fill(String(amount), { timeout: 5000 });
    await page.waitForTimeout(250);

    const replenishBtn = page.locator('button:has-text("Replenish")').first();
    await replenishBtn.waitFor({ state: 'visible', timeout: 6000 });

    // Check if Replenish stays disabled (e.g., profile cash is less than amount or inline validation error)
    let replenishEnabled = !(await replenishBtn.isDisabled().catch(() => false));
    if (!replenishEnabled) {
      await page.waitForTimeout(1000);
      replenishEnabled = !(await replenishBtn.isDisabled().catch(() => false));
    }

    if (!replenishEnabled) {
      const inlineErr = await readInlineFormError(page).catch(() => null);
      if (inlineErr) {
        const classified = classifyToastMessage(inlineErr);
        if (classified.outcome === 'AUTH_REQUIRED') {
          return authFail(`1win returned "${classified.normalized}".`);
        }
        return {
          outcome: classified.outcome,
          message: classified.normalized,
          reauthenticated,
        };
      }

      const balance = await readCashierBalance(page).catch(() => null);
      if (balance !== null && balance.amount < amount) {
        return {
          outcome: 'ALERT',
          message: `Less cash in profile (${balance.raw} available < ${amount} NPR); Replenish disabled.`,
          reauthenticated,
        };
      }

      return {
        outcome: 'OTHER',
        message: 'Replenish button is disabled for this player ID or amount.',
        reauthenticated,
      };
    }

    await beginToastCapture(page);
    apiTracker.reset();
    try {
      await replenishBtn.click({ timeout: 5000 });
    } catch (err) {
      if (!isPointerInterceptedError(err)) throw err;
      await dismissModalIfOpen(page).catch(() => {});
      await page.waitForTimeout(200);
      await replenishBtn.click({ timeout: 5000 });
    }

    const confirmBtn = page.locator('button:has-text("Confirm")').first();
    let confirmVisible = false;
    const modalDeadline = Date.now() + 8000;
    while (Date.now() < modalDeadline) {
      if (await confirmBtn.isVisible().catch(() => false)) {
        confirmVisible = true;
        break;
      }

      if (isLoginUrl(page.url())) {
        const ok = await ensureLoggedIn();
        if (!ok) return authFail('Session redirected to /login after Replenish.');
        return checkSingleId(page, playerId, amount, {
          ...authOptions,
          _retriedOnAuth: true,
          _reauthenticated: reauthenticated,
        });
      }

      const immediateToast = await readCapturedToast(page).catch(() => null);
      const immediateInline = await readInlineFormError(page).catch(() => null);
      const immediateApi = apiTracker.getLatestMessage();
      const immediateMsg = immediateToast || immediateInline || immediateApi;
      if (immediateMsg) {
        const classified = classifyToastMessage(immediateMsg);
        if (classified.outcome === 'AUTH_REQUIRED') {
          if (!authOptions._retriedOnAuth) {
            const ok = await ensureLoggedIn(true);
            if (ok) {
              return checkSingleId(page, playerId, amount, {
                ...authOptions,
                _retriedOnAuth: true,
                _reauthenticated: reauthenticated,
              });
            }
          }
          return authFail(`1win returned "${classified.normalized}".`);
        }
        return {
          outcome: classified.outcome,
          message: classified.normalized,
          reauthenticated,
        };
      }

      await page.waitForTimeout(200);
    }

    if (!confirmVisible) {
      await confirmBtn.waitFor({ state: 'visible', timeout: 2000 });
    }

    // Snapshot DOM WeakSet & attach fresh MutationObserver right before clicking Confirm.
    // This completely eliminates false misses when a toast from the previous ID is still visible!
    await beginToastCapture(page);
    apiTracker.reset();
    await confirmBtn.click({ timeout: 5000 });

    let detectedMessage = null;
    let apiFallbackMessage = null;
    let apiSeenAt = 0;

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (isLoginUrl(page.url())) {
        const ok = await ensureLoggedIn();
        if (!ok) return authFail('Session expired to /login after Confirm.');
        return checkSingleId(page, playerId, amount, {
          ...authOptions,
          _retriedOnAuth: true,
          _reauthenticated: reauthenticated,
        });
      }

      const toast = await readCapturedToast(page).catch(() => null);
      if (toast) {
        detectedMessage = toast;
        break;
      }

      const authErr = apiTracker.getAuthError();
      if (authErr) {
        apiFallbackMessage = authErr.message || 'Unauthorized';
        if (!apiSeenAt) apiSeenAt = Date.now();
      } else if (!apiFallbackMessage) {
        const apiMsg = apiTracker.getLatestMessage();
        if (apiMsg) {
          apiFallbackMessage = apiMsg;
          apiSeenAt = Date.now();
        }
      }

      // Give UI toast 700ms after API response to render clean text before falling back to API message
      if (apiFallbackMessage && apiSeenAt && Date.now() - apiSeenAt >= 700) {
        detectedMessage = apiFallbackMessage;
        break;
      }

      await page.waitForTimeout(200);
    }

    if (!detectedMessage) {
      detectedMessage =
        apiFallbackMessage ||
        (await readInlineFormError(page).catch(() => null));
    }

    if (!detectedMessage) {
      if (apiTracker.hadOkMutation()) {
        return {
          outcome: 'OTHER',
          message: 'Refill request returned HTTP 2xx with no error toast.',
          reauthenticated,
        };
      }
      return {
        outcome: 'OTHER',
        message: 'No notification message detected within 8s.',
        reauthenticated,
      };
    }

    const classified = classifyToastMessage(detectedMessage);
    if (classified.outcome === 'AUTH_REQUIRED') {
      if (!authOptions._retriedOnAuth) {
        const ok = await ensureLoggedIn(true);
        if (ok) {
          return checkSingleId(page, playerId, amount, {
            ...authOptions,
            _retriedOnAuth: true,
            _reauthenticated: reauthenticated,
          });
        }
      }
      return authFail(
        `1win returned "${classified.normalized}". Update 1win credentials or sync a fresh login session.`
      );
    }

    return {
      outcome: classified.outcome,
      message: classified.normalized,
      reauthenticated,
    };
  } finally {
    apiTracker.detach();
    await endToastCapture(page);
    await dismissModalIfOpen(page).catch(() => {});
  }
}
