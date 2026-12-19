import type { NotificationType } from '@/types/database';
import { isFcmConfigured, sendFcmAlarmPush } from './fcm.mjs';

export interface NotificationDispatchContext {
  userIds: string[];
  title: string;
  message: string;
  type: NotificationType;
  accountId?: string;
  url?: string;
  alertId?: string;
  playerId?: string;
  amount?: number | string;
}

export interface NotificationChannel {
  readonly name: string;
  isEnabled(): boolean;
  send(context: NotificationDispatchContext): Promise<void>;
}

/**
 * Future-ready Telegram Bot API channel.
 * Enable by setting TELEGRAM_BOT_TOKEN and TELEGRAM_DEFAULT_CHAT_ID.
 */
export class TelegramNotificationChannel implements NotificationChannel {
  readonly name = 'telegram';

  isEnabled(): boolean {
    return Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_DEFAULT_CHAT_ID);
  }

  async send(context: NotificationDispatchContext): Promise<void> {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_DEFAULT_CHAT_ID;
    if (!token || !chatId) return;

    const text = `*${context.title}*\n${context.message}`;
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'Markdown',
      }),
    }).catch(() => {
      // Non-blocking optional channel
    });
  }
}

/**
 * Future-ready Email channel (e.g. Resend / SMTP).
 */
export class EmailNotificationChannel implements NotificationChannel {
  readonly name = 'email';

  isEnabled(): boolean {
    return Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
  }

  async send(): Promise<void> {
    // Plug in Resend/Postmark/SES SDK here when ready
  }
}

/**
 * Future-ready WhatsApp Business API channel.
 */
export class WhatsAppNotificationChannel implements NotificationChannel {
  readonly name = 'whatsapp';

  isEnabled(): boolean {
    return Boolean(process.env.WHATSAPP_API_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);
  }

  async send(): Promise<void> {
    // Plug in Meta WhatsApp Cloud API or Twilio here when ready
  }
}

/**
 * Optional native Android Alarm channel via Firebase Cloud Messaging (HTTP v1).
 * Enable by setting FIREBASE_SERVICE_ACCOUNT_JSON (and optionally FIREBASE_FCM_TOPIC or FCM_DEVICE_TOKEN).
 */
export class FcmAlarmNotificationChannel implements NotificationChannel {
  readonly name = 'fcm-alarm';

  isEnabled(): boolean {
    return isFcmConfigured();
  }

  async send(context: NotificationDispatchContext): Promise<void> {
    await sendFcmAlarmPush({
      title: context.title,
      body: context.message,
      alertId: context.alertId || `ch-${Date.now()}`,
      playerId: context.playerId || '',
      amount: context.amount ?? '',
      message: context.message,
      url: context.url ?? '/refill-monitor',
      timestamp: Date.now(),
    }).catch(() => {
      // Non-blocking optional channel
    });
  }
}

export const optionalChannels: NotificationChannel[] = [
  new FcmAlarmNotificationChannel(),
  new TelegramNotificationChannel(),
  new EmailNotificationChannel(),
  new WhatsAppNotificationChannel(),
];
