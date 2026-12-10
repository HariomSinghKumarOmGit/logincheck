import crypto from 'node:crypto';
import type { AccountCredentials } from '@/types/database';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

function getEncryptionKey(): Buffer {
  const raw = process.env.CREDENTIALS_ENCRYPTION_KEY;
  if (!raw) {
    throw new Error('CREDENTIALS_ENCRYPTION_KEY environment variable is not configured.');
  }

  // Support 64-char hex or base64-encoded 32-byte key
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }

  const base64Buf = Buffer.from(raw, 'base64');
  if (base64Buf.length === 32) {
    return base64Buf;
  }

  throw new Error(
    'CREDENTIALS_ENCRYPTION_KEY must be a 64-character hex string or base64-encoded 32-byte key.'
  );
}

/**
 * Encrypts an arbitrary UTF-8 string at rest using AES-256-GCM.
 */
export function encryptText(plaintext: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // Format: v1:<iv_base64>:<tag_base64>:<ciphertext_base64>
  return `v1:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts a v1 AES-256-GCM payload on the server only.
 */
export function decryptText(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted payload format.');
  }

  const [, ivB64, tagB64, dataB64] = parts;
  const key = getEncryptionKey();
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const encrypted = Buffer.from(dataB64, 'base64');

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Encrypts sensitive account credentials at rest using AES-256-GCM.
 */
export function encryptCredentials(credentials: AccountCredentials): string {
  return encryptText(JSON.stringify(credentials));
}

/**
 * Decrypts account credentials on the server only. Never expose output to client responses or logs.
 */
export function decryptCredentials(payload: string | null | undefined): AccountCredentials | null {
  if (!payload) return null;
  return JSON.parse(decryptText(payload)) as AccountCredentials;
}
