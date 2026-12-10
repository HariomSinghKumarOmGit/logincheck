import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { chromium } from 'playwright-core';

const PROFILE_DIR = path.join(process.cwd(), '.chrome-refill-profile');
const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function findChrome() {
  return CHROME_CANDIDATES.find((p) => fs.existsSync(p));
}

function getEncryptionKey() {
  const raw = process.env.CREDENTIALS_ENCRYPTION_KEY;
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  const b64 = Buffer.from(raw, 'base64');
  return b64.length === 32 ? b64 : null;
}

function encryptText(plaintext) {
  const key = getEncryptionKey();
  if (!key) throw new Error('CREDENTIALS_ENCRYPTION_KEY is required to sync to Postgres.');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

async function main() {
  if (!fs.existsSync(PROFILE_DIR)) {
    console.error('No .chrome-refill-profile directory found. Open Chrome from /refill-monitor and sign in to 1win.win first.');
    process.exit(1);
  }

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    executablePath: findChrome(),
    headless: true,
  });

  try {
    const state = await context.storageState();
    const json = JSON.stringify(state);
    const base64 = Buffer.from(json, 'utf8').toString('base64');

    if (process.argv.includes('--sync')) {
      const dbUrl = process.env.POSTGRES_URL || process.env.DATABASE_URL;
      if (!dbUrl) {
        console.error('POSTGRES_URL or DATABASE_URL is required with --sync.');
        process.exit(1);
      }
      const isLocal = dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1');
      const pool = new Pool({
        connectionString: dbUrl,
        ssl: isLocal ? undefined : { rejectUnauthorized: false },
      });
      try {
        const encrypted = encryptText(json);
        await pool.query(
          `update public.refill_monitor_state
           set encrypted_storage_state = $1,
               session_updated_at = now(),
               last_error = null,
               updated_at = now()
           where id = 1`,
          [encrypted]
        );
        console.log('Encrypted 1win session synced directly to Postgres!');
      } finally {
        await pool.end();
      }
    } else {
      console.log('=== ONEWIN_STORAGE_STATE (base64 for GitHub Secret or UI Import) ===\n');
      console.log(base64);
      console.log('\n=== Copy the line above into GitHub Actions Secret: ONEWIN_STORAGE_STATE ===');
    }
  } finally {
    await context.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
