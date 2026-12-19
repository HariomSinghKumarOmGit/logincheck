import crypto from 'node:crypto';

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOPIC = 'refill_alerts';

let cachedToken = null;
let cachedTokenExpiresAtMs = 0;
let cachedClientEmail = '';

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

/**
 * Parses FIREBASE_SERVICE_ACCOUNT_JSON from raw JSON or base64-encoded JSON.
 * Returns null if missing or invalid.
 */
export function parseServiceAccount(raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  if (!raw || typeof raw !== 'string') return null;
  let text = raw.trim();
  if (!text) return null;

  if (!text.startsWith('{')) {
    try {
      text = Buffer.from(text, 'base64').toString('utf8').trim();
    } catch {
      return null;
    }
  }

  try {
    const parsed = JSON.parse(text);
    const projectId = typeof parsed?.project_id === 'string' ? parsed.project_id.trim() : '';
    const clientEmail = typeof parsed?.client_email === 'string' ? parsed.client_email.trim() : '';
    const privateKeyRaw = typeof parsed?.private_key === 'string' ? parsed.private_key : '';
    const privateKey = privateKeyRaw.replace(/\\n/g, '\n').trim();

    if (!projectId || !clientEmail || !privateKey) return null;
    return { projectId, clientEmail, privateKey };
  } catch {
    return null;
  }
}

export function isFcmConfigured() {
  return Boolean(parseServiceAccount());
}

async function getOAuthAccessToken(serviceAccount) {
  const nowMs = Date.now();
  if (
    cachedToken &&
    cachedClientEmail === serviceAccount.clientEmail &&
    nowMs < cachedTokenExpiresAtMs - 60_000
  ) {
    return cachedToken;
  }

  const iat = Math.floor(nowMs / 1000);
  const exp = iat + 3600;
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: serviceAccount.clientEmail,
      scope: FCM_SCOPE,
      aud: 'https://oauth2.googleapis.com/token',
      iat,
      exp,
    })
  );

  const signingInput = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(serviceAccount.privateKey));
  const assertion = `${signingInput}.${signature}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text().catch(() => '');
    throw new Error(`FCM OAuth token exchange failed (HTTP ${tokenRes.status}): ${errText}`);
  }

  const tokenJson = await tokenRes.json();
  const accessToken = tokenJson?.access_token;
  const expiresInSec = Number(tokenJson?.expires_in) || 3600;
  if (!accessToken || typeof accessToken !== 'string') {
    throw new Error('FCM OAuth response missing access_token.');
  }

  cachedToken = accessToken;
  cachedClientEmail = serviceAccount.clientEmail;
  cachedTokenExpiresAtMs = nowMs + expiresInSec * 1000;
  return accessToken;
}

function toStringDataMap(obj) {
  const data = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    data[k] = String(v);
  }
  return data;
}

async function sendSingleFcmMessage(projectId, accessToken, messageBody) {
  const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message: messageBody }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`FCM send failed (HTTP ${res.status}): ${errText}`);
  }
  return res.json().catch(() => ({}));
}

/**
 * Sends a high-priority data-only alarm push via FCM HTTP v1.
 * Data-only guarantees Android invokes FirebaseMessagingService.onMessageReceived()
 * even when the app is backgrounded or killed, allowing it to start the real alarm service.
 *
 * Returns { skipped, sent, failed, errors } and never throws unless fatal.
 */
export async function sendFcmAlarmPush({
  title,
  body,
  alertId = '',
  playerId = '',
  amount = '',
  message = '',
  url = '/refill-monitor',
  timestamp = Date.now(),
}) {
  const serviceAccount = parseServiceAccount();
  if (!serviceAccount) {
    return { skipped: true, reason: 'FIREBASE_SERVICE_ACCOUNT_JSON not configured', sent: 0, failed: 0 };
  }

  const rawTokens = (process.env.FCM_DEVICE_TOKEN || '').trim();
  const deviceTokens = rawTokens
    ? rawTokens
        .split(/[\n,\s]+/)
        .map((t) => t.trim())
        .filter(Boolean)
    : [];

  const explicitTopic = (process.env.FIREBASE_FCM_TOPIC || '').trim();
  const topic =
    explicitTopic && explicitTopic.toLowerCase() !== 'none'
      ? explicitTopic
      : deviceTokens.length === 0
        ? DEFAULT_TOPIC
        : '';

  const targets = [
    ...deviceTokens.map((token) => ({ kind: 'token', value: token })),
    ...(topic ? [{ kind: 'topic', value: topic }] : []),
  ];

  if (targets.length === 0) {
    return { skipped: true, reason: 'No FCM topic or device token configured', sent: 0, failed: 0 };
  }

  const data = toStringDataMap({
    type: 'REFILL_ALARM',
    sound: 'default_track',
    title,
    body,
    alertId: alertId || `${Date.now()}`,
    playerId,
    amount,
    message,
    url,
    timestamp,
  });

  try {
    const accessToken = await getOAuthAccessToken(serviceAccount);
    let sent = 0;
    let failed = 0;
    const errors = [];

    for (const target of targets) {
      const fcmMessage = {
        ...(target.kind === 'token' ? { token: target.value } : { topic: target.value }),
        data,
        android: {
          priority: 'HIGH',
          ttl: '3600s',
          direct_boot_ok: true,
        },
      };

      try {
        await sendSingleFcmMessage(serviceAccount.projectId, accessToken, fcmMessage);
        sent += 1;
      } catch (err) {
        failed += 1;
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    return { skipped: false, sent, failed, topic: topic || null, tokenCount: deviceTokens.length, errors };
  } catch (err) {
    return {
      skipped: false,
      sent: 0,
      failed: targets.length,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }
}
