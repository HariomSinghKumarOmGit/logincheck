export interface FcmAlarmPayload {
  title: string;
  body: string;
  alertId?: string;
  playerId?: string;
  amount?: string | number;
  message?: string;
  url?: string;
  timestamp?: number;
}

export interface FcmSendResult {
  skipped: boolean;
  reason?: string;
  sent: number;
  failed: number;
  topic?: string | null;
  tokenCount?: number;
  errors?: string[];
}

export function isFcmConfigured(): boolean;
export function sendFcmAlarmPush(payload: FcmAlarmPayload): Promise<FcmSendResult>;
