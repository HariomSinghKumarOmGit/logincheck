export const TARGET_URL = 'https://1win.win/home/refill';

/**
 * Dismisses any open refill confirmation modal if visible.
 * @param {import('playwright-core').Page} page
 */
export async function dismissModalIfOpen(page) {
  const cancelBtn = page.locator('button:has-text("Cancel")').first();
  if (await cancelBtn.isVisible().catch(() => false)) {
    await cancelBtn.click().catch(() => {});
    await page.waitForTimeout(250);
  }
}

/**
 * Reads any visible toast/notification positioned in the top-right corner of the viewport.
 * @param {import('playwright-core').Page} page
 * @param {Set<string>} previousTexts
 * @returns {Promise<string | null>}
 */
export async function readTopRightToast(page, previousTexts) {
  return page.evaluate((prevList) => {
    const prev = new Set(prevList);
    const vw = window.innerWidth;
    const candidates = [];

    const all = Array.from(document.querySelectorAll('div, section, aside, p, span'));
    for (const el of all) {
      if (el.closest('[role="dialog"], [aria-modal="true"]')) continue;

      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        continue;
      }

      const rect = el.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 18 || rect.width > vw * 0.45) continue;

      const isTopRight =
        rect.top >= -5 &&
        rect.top <= 220 &&
        rect.left >= vw * 0.5 &&
        rect.right >= vw * 0.65;
      const isToastClass =
        el.getAttribute('role') === 'alert' ||
        /toast|notify|notification|alert|snackbar/i.test(String(el.className));

      if (!isTopRight && !isToastClass) continue;

      const text = el.innerText?.trim();
      if (!text || text.length > 220) continue;

      // Skip persistent page header elements and confirmation modal text
      if (
        /^Mr Khush/i.test(text) ||
        /^ID \d+$/i.test(text) ||
        text === 'Home' ||
        /do you really want to fund/i.test(text)
      ) {
        continue;
      }

      if (!prev.has(text)) {
        candidates.push(text);
      }
    }

    for (const text of candidates) {
      if (/cash limit exceeded|user not allowed|can't make deposit|cant make deposit/i.test(text)) {
        return text;
      }
    }
    return candidates[0] ?? null;
  }, Array.from(previousTexts));
}

/**
 * Captures current top-right text nodes before triggering an action so new toasts can be detected.
 * @param {import('playwright-core').Page} page
 * @returns {Promise<Set<string>>}
 */
export async function snapshotVisibleTopRightTexts(page) {
  const texts = await page.evaluate(() => {
    const vw = window.innerWidth;
    const found = [];
    const all = Array.from(document.querySelectorAll('div, section, aside, p, span'));
    for (const el of all) {
      const rect = el.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 18) continue;
      if (rect.top >= -5 && rect.top <= 220 && rect.right >= vw * 0.55) {
        const text = el.innerText?.trim();
        if (text && text.length <= 220) found.push(text);
      }
    }
    return found;
  });
  return new Set(texts);
}

/**
 * Classifies a 1win refill toast message into monitor outcomes.
 * @param {string} rawMessage
 * @returns {{ outcome: 'ALERT' | 'IGNORED' | 'OTHER'; normalized: string }}
 */
export function classifyToastMessage(rawMessage) {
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

/**
 * Attempts optional credential login on /login when CI environment secrets are configured.
 * @param {import('playwright-core').Page} page
 * @param {string} loginId
 * @param {string} password
 * @returns {Promise<boolean>}
 */
export async function attemptCredentialLogin(page, loginId, password) {
  if (!loginId || !password) return false;
  if (!page.url().includes('/login')) return true;

  const userInput = page
    .locator('input[type="email"], input[type="tel"], input[name*="login" i], input[name*="email" i], input[type="text"]')
    .first();
  const passInput = page.locator('input[type="password"]').first();

  const userVisible = await userInput.isVisible().catch(() => false);
  const passVisible = await passInput.isVisible().catch(() => false);
  if (!userVisible || !passVisible) return false;

  await userInput.fill(loginId);
  await passInput.fill(password);

  const submitBtn = page
    .locator('button[type="submit"], button:has-text("Log in"), button:has-text("Sign in"), button:has-text("Login")')
    .first();
  await submitBtn.click();

  await page.waitForTimeout(4000);
  if (!page.url().includes('/home/refill')) {
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForTimeout(1500);
  }

  return !page.url().includes('/login');
}

/**
 * Runs a single refill check for a player ID and amount on the logged-in 1win refill page.
 * @param {import('playwright-core').Page} page
 * @param {string} playerId
 * @param {number} amount
 * @param {{ loginEmail?: string; loginPassword?: string; _retriedOnAuth?: boolean }} [authOptions]
 * @returns {Promise<{ outcome: 'ALERT' | 'IGNORED' | 'OTHER' | 'ERROR' | 'AUTH_REQUIRED'; message: string }>}
 */
export async function checkSingleId(page, playerId, amount, authOptions = {}) {
  const ensureLoggedIn = async () => {
    if (!page.url().includes('/login')) return true;
    if (authOptions.loginEmail && authOptions.loginPassword) {
      return attemptCredentialLogin(page, authOptions.loginEmail, authOptions.loginPassword);
    }
    return false;
  };

  if (page.url().includes('/login')) {
    const ok = await ensureLoggedIn();
    if (!ok) {
      return {
        outcome: 'AUTH_REQUIRED',
        message: 'Session is on /login. Please sign in or sync a fresh 1win login session.',
      };
    }
  }

  if (!page.url().includes('/home/refill')) {
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1200);
    if (page.url().includes('/login')) {
      const ok = await ensureLoggedIn();
      if (!ok) {
        return {
          outcome: 'AUTH_REQUIRED',
          message: 'Redirected to /login. Please sign in or sync a fresh 1win login session.',
        };
      }
    }
  }

  await dismissModalIfOpen(page);

  const idInput = page.locator('input[placeholder="Enter player ID"]').first();
  try {
    await idInput.waitFor({ state: 'visible', timeout: 12000 });
  } catch (err) {
    if (page.url().includes('/login')) {
      const ok = await ensureLoggedIn();
      if (!ok) {
        return {
          outcome: 'AUTH_REQUIRED',
          message: 'Session expired to /login while loading refill form. Please sign in or sync a fresh 1win login session.',
        };
      }
      await idInput.waitFor({ state: 'visible', timeout: 12000 });
    } else {
      throw err;
    }
  }
  await idInput.fill('');
  await idInput.fill(playerId);

  const searchBtn = page.locator('button:has-text("Search")').first();
  await searchBtn.click();

  await page.waitForTimeout(1200);
  if (page.url().includes('/login')) {
    const ok = await ensureLoggedIn();
    if (!ok) {
      return {
        outcome: 'AUTH_REQUIRED',
        message: 'Session redirected to /login after Search. Please sign in or sync a fresh 1win login session.',
      };
    }
  }
  await searchBtn.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});

  const amountInput = page.locator('input[placeholder^="min 150"]').first();
  await amountInput.waitFor({ state: 'visible', timeout: 10000 });
  await amountInput.fill('');
  await amountInput.fill(String(amount));

  const replenishBtn = page.locator('button:has-text("Replenish")').first();
  await replenishBtn.waitFor({ state: 'visible', timeout: 6000 });
  await replenishBtn.click();

  const confirmBtn = page.locator('button:has-text("Confirm")').first();
  await confirmBtn.waitFor({ state: 'visible', timeout: 8000 });

  // Wait briefly if a refill toast from the previous ID check is still fading out,
  // so prevTexts never suppresses an identical toast for the current ID.
  const clearDeadline = Date.now() + 3000;
  while (Date.now() < clearDeadline) {
    const lingering = await readTopRightToast(page, new Set());
    if (
      !lingering ||
      !/cash limit exceeded|cash id limit|user not allowed|can't make deposit|cant make deposit|unauthorized|unauthenticated|session expired/i.test(
        lingering
      )
    ) {
      break;
    }
    await page.waitForTimeout(250);
  }

  const prevTexts = await snapshotVisibleTopRightTexts(page);
  await confirmBtn.click();

  let toastText = null;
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
  if (
    classified.outcome === 'OTHER' &&
    /\bunauthorized\b|\bunauthenticated\b|\bsession expired\b/i.test(classified.normalized)
  ) {
    if (!authOptions._retriedOnAuth) {
      await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await page.waitForTimeout(1500);
      return checkSingleId(page, playerId, amount, {
        ...authOptions,
        _retriedOnAuth: true,
      });
    }
    return {
      outcome: 'AUTH_REQUIRED',
      message: `1win returned "${classified.normalized}". Please sign in or sync a fresh 1win login session.`,
    };
  }

  return {
    outcome: classified.outcome,
    message: classified.normalized,
  };
}
