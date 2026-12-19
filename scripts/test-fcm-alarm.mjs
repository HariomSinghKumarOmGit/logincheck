import fs from 'node:fs';
import { sendFcmAlarmPush } from '../src/lib/notifications/fcm.mjs';

// Optionally allow passing path to a service account JSON file as first CLI arg:
//   node scripts/test-fcm-alarm.mjs /path/to/firebase-adminsdk.json
const fileArg = process.argv[2];
if (fileArg && fs.existsSync(fileArg)) {
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON = fs.readFileSync(fileArg, 'utf8');
}

if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  console.error(
    'Usage:\n' +
      '  node scripts/test-fcm-alarm.mjs /path/to/firebase-adminsdk.json\n' +
      'OR:\n' +
      '  FIREBASE_SERVICE_ACCOUNT_JSON="$(cat key.json)" node scripts/test-fcm-alarm.mjs'
  );
  process.exit(1);
}

const result = await sendFcmAlarmPush({
  title: 'TEST ALARM — Refill Ready',
  body: 'Amount: 1000 NPR — "Test alarm from loginauto"',
  alertId: `test-${Date.now()}`,
  playerId: '22187128',
  amount: '1000',
  message: 'Test alarm triggered from CLI. Tap STOP to silence.',
  url: '/refill-monitor',
  timestamp: Date.now(),
});

console.log('FCM result:', JSON.stringify(result, null, 2));
if (result.skipped || result.failed > 0 || result.sent === 0) {
  process.exit(1);
}
