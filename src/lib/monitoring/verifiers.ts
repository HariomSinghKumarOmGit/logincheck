import { decryptCredentials } from '@/lib/crypto';
import type {
  AccountCredentials,
  AccountStatus,
  MonitoredAccountWithCredentials,
  VerificationMethod,
} from '@/types/database';

export interface VerificationResult {
  status: Extract<AccountStatus, 'ACTIVE' | 'BLOCKED' | 'UNKNOWN'>;
  httpStatus: number | null;
  responseTimeMs: number;
  message: string;
  retryable: boolean;
}

export interface VerificationStrategy {
  readonly method: VerificationMethod;
  verify(
    account: MonitoredAccountWithCredentials,
    credentials: AccountCredentials | null,
    timeoutMs: number
  ): Promise<VerificationResult>;
}

function buildAuthHeaders(credentials: AccountCredentials | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'AccountPulse-Monitor/1.0',
  };

  if (!credentials) return headers;

  if (credentials.bearerToken) {
    headers['Authorization'] = `Bearer ${credentials.bearerToken}`;
  } else if (credentials.username && credentials.password) {
    const basic = Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64');
    headers['Authorization'] = `Basic ${basic}`;
  }

  if (credentials.apiKey) {
    headers['X-API-Key'] = credentials.apiKey;
  }

  if (credentials.customHeaders) {
    for (const [k, v] of Object.entries(credentials.customHeaders)) {
      headers[k] = v;
    }
  }

  return headers;
}

function buildTargetUrl(baseUrl: string, accountIdentifier: string): string {
  const url = new URL(baseUrl);
  if (!url.searchParams.has('account_id')) {
    url.searchParams.set('account_id', accountIdentifier);
  }
  return url.toString();
}

function parseJsonStatus(
  data: Record<string, unknown>,
  metadata: Record<string, unknown>
): Extract<AccountStatus, 'ACTIVE' | 'BLOCKED' | 'UNKNOWN'> {
  const field = typeof metadata.statusField === 'string' ? metadata.statusField : 'status';
  const activeVal = typeof metadata.activeValue === 'string' ? metadata.activeValue.toUpperCase() : 'ACTIVE';
  const blockedVal = typeof metadata.blockedValue === 'string' ? metadata.blockedValue.toUpperCase() : 'BLOCKED';

  const rawValue = data[field];
  if (typeof rawValue === 'string') {
    const normalized = rawValue.trim().toUpperCase();
    if (normalized === activeVal || normalized === 'ACTIVE' || normalized === 'OK' || normalized === 'ENABLED') {
      return 'ACTIVE';
    }
    if (
      normalized === blockedVal ||
      normalized === 'BLOCKED' ||
      normalized === 'SUSPENDED' ||
      normalized === 'LOCKED' ||
      normalized === 'DISABLED'
    ) {
      return 'BLOCKED';
    }
  }

  if (typeof data.active === 'boolean') {
    return data.active ? 'ACTIVE' : 'BLOCKED';
  }
  if (typeof data.blocked === 'boolean') {
    return data.blocked ? 'BLOCKED' : 'ACTIVE';
  }

  return 'UNKNOWN';
}

class JsonApiStrategy implements VerificationStrategy {
  readonly method = 'json_api' as const;

  async verify(
    account: MonitoredAccountWithCredentials,
    credentials: AccountCredentials | null,
    timeoutMs: number
  ): Promise<VerificationResult> {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const target = buildTargetUrl(account.target_url, account.account_identifier);
      const response = await fetch(target, {
        method: 'GET',
        headers: buildAuthHeaders(credentials),
        signal: controller.signal,
        cache: 'no-store',
      });

      const responseTimeMs = Date.now() - start;

      if (response.status >= 500 || response.status === 429) {
        return {
          status: 'UNKNOWN',
          httpStatus: response.status,
          responseTimeMs,
          message: `Upstream temporary status HTTP ${response.status}`,
          retryable: true,
        };
      }

      if (response.status === 403 || response.status === 423) {
        return {
          status: 'BLOCKED',
          httpStatus: response.status,
          responseTimeMs,
          message: `Authorized API returned HTTP ${response.status} (blocked/locked)`,
          retryable: false,
        };
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.includes('application/json')) {
        return {
          status: 'UNKNOWN',
          httpStatus: response.status,
          responseTimeMs,
          message: `Unexpected non-JSON response (HTTP ${response.status})`,
          retryable: response.status >= 500,
        };
      }

      const json = (await response.json()) as Record<string, unknown>;
      const parsed = parseJsonStatus(json, account.metadata ?? {});

      return {
        status: parsed,
        httpStatus: response.status,
        responseTimeMs,
        message:
          parsed === 'UNKNOWN'
            ? 'Ambiguous JSON payload from verification endpoint'
            : `Verified ${parsed} via JSON API`,
        retryable: parsed === 'UNKNOWN',
      };
    } catch (err: unknown) {
      const responseTimeMs = Date.now() - start;
      const isAbort = err instanceof Error && err.name === 'AbortError';
      return {
        status: 'UNKNOWN',
        httpStatus: null,
        responseTimeMs,
        message: isAbort
          ? `Request timed out after ${timeoutMs}ms`
          : `Network error: ${err instanceof Error ? err.message : 'Unknown error'}`,
        retryable: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

class HttpStatusStrategy implements VerificationStrategy {
  readonly method = 'http_status' as const;

  async verify(
    account: MonitoredAccountWithCredentials,
    credentials: AccountCredentials | null,
    timeoutMs: number
  ): Promise<VerificationResult> {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const target = buildTargetUrl(account.target_url, account.account_identifier);
      const response = await fetch(target, {
        method: 'GET',
        headers: buildAuthHeaders(credentials),
        signal: controller.signal,
        cache: 'no-store',
      });

      const responseTimeMs = Date.now() - start;

      if (response.ok) {
        return {
          status: 'ACTIVE',
          httpStatus: response.status,
          responseTimeMs,
          message: `HTTP ${response.status} OK`,
          retryable: false,
        };
      }

      if (response.status === 403 || response.status === 423) {
        return {
          status: 'BLOCKED',
          httpStatus: response.status,
          responseTimeMs,
          message: `HTTP ${response.status} Blocked/Locked`,
          retryable: false,
        };
      }

      return {
        status: 'UNKNOWN',
        httpStatus: response.status,
        responseTimeMs,
        message: `HTTP ${response.status} inconclusive`,
        retryable: response.status >= 500 || response.status === 429,
      };
    } catch (err: unknown) {
      const responseTimeMs = Date.now() - start;
      const isAbort = err instanceof Error && err.name === 'AbortError';
      return {
        status: 'UNKNOWN',
        httpStatus: null,
        responseTimeMs,
        message: isAbort
          ? `Request timed out after ${timeoutMs}ms`
          : `Network error: ${err instanceof Error ? err.message : 'Unknown error'}`,
        retryable: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

class CustomWebhookStrategy implements VerificationStrategy {
  readonly method = 'custom_webhook' as const;

  async verify(
    account: MonitoredAccountWithCredentials,
    credentials: AccountCredentials | null,
    timeoutMs: number
  ): Promise<VerificationResult> {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const headers = buildAuthHeaders(credentials);
      headers['Content-Type'] = 'application/json';

      const response = await fetch(account.target_url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          account_identifier: account.account_identifier,
          checked_at: new Date().toISOString(),
        }),
        signal: controller.signal,
        cache: 'no-store',
      });

      const responseTimeMs = Date.now() - start;
      if (!response.ok) {
        return {
          status: 'UNKNOWN',
          httpStatus: response.status,
          responseTimeMs,
          message: `Webhook returned HTTP ${response.status}`,
          retryable: response.status >= 500 || response.status === 429,
        };
      }

      const json = (await response.json()) as Record<string, unknown>;
      const parsed = parseJsonStatus(json, account.metadata ?? {});

      return {
        status: parsed,
        httpStatus: response.status,
        responseTimeMs,
        message: `Webhook verified ${parsed}`,
        retryable: parsed === 'UNKNOWN',
      };
    } catch (err: unknown) {
      const responseTimeMs = Date.now() - start;
      return {
        status: 'UNKNOWN',
        httpStatus: null,
        responseTimeMs,
        message: err instanceof Error ? err.message : 'Webhook request failed',
        retryable: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

const strategies: Record<VerificationMethod, VerificationStrategy> = {
  json_api: new JsonApiStrategy(),
  http_status: new HttpStatusStrategy(),
  custom_webhook: new CustomWebhookStrategy(),
};

export async function verifyAccountStatus(
  account: MonitoredAccountWithCredentials,
  timeoutMs: number
): Promise<VerificationResult> {
  let credentials: AccountCredentials | null = null;
  if (account.encrypted_credentials) {
    try {
      credentials = decryptCredentials(account.encrypted_credentials);
    } catch {
      return {
        status: 'UNKNOWN',
        httpStatus: null,
        responseTimeMs: 0,
        message: 'Failed to decrypt stored credentials on server',
        retryable: false,
      };
    }
  }

  const strategy = strategies[account.verification_method] ?? strategies.json_api;
  return strategy.verify(account, credentials, timeoutMs);
}
