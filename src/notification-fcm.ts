import { createSign } from 'node:crypto';
import { z } from 'zod';
import type { NotificationEvent } from './notification-events.js';

const credentials = z.object({
  project_id: z.string().regex(/^[a-z][a-z0-9-]+$/),
  client_email: z.email(),
  private_key: z.string().min(1),
});
const tokenUrl = 'https://oauth2.googleapis.com/token';
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function fcmClient(secret: string, request = fetch) {
  const account = credentials.parse(JSON.parse(secret));
  let cached: { access_token: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;
  async function exchange() {
    const now = Math.floor(Date.now() / 1000);
    const claim = encode({ iss: account.client_email, aud: tokenUrl, iat: now, exp: now + 3600,
      scope: 'https://www.googleapis.com/auth/firebase.messaging' });
    const jwt = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + claim;
    const assertion = jwt + '.' + createSign('RSA-SHA256').update(jwt).sign(account.private_key, 'base64url');
    const response = await request(tokenUrl, {
      method: 'POST', signal: AbortSignal.timeout(5000),
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    });
    if (!response.ok) throw new Error('FCM_OAUTH_FAILED');
    const parsed = z.object({ access_token: z.string(), expires_in: z.number() }).parse(await response.json());
    cached = { access_token: parsed.access_token, expiresAt: now + parsed.expires_in - 60 };
    return cached.access_token;
  }
  async function accessToken() {
    if (cached && cached.expiresAt > Date.now() / 1000) return cached.access_token;
    return pending ??= exchange().finally(() => { pending = undefined; });
  }
  return async (token: string, event: NotificationEvent, notification: { title: string; body: string }) => {
    const access = await accessToken();
    const response = await request(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
      method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + access },
      body: JSON.stringify({ message: { token, notification,
        data: { eventId: event.eventId, eventType: event.eventType, recipientPlayerId: event.recipientPlayerId },
        android: { ttl: '3600s' }, apns: { headers: { 'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600) } },
      } }),
    }).catch(() => undefined);
    if (!response) return 0; // Provider acceptance is unknown. Do not retry.
    if (response.ok) return 200;
    const body = await response.json().catch(() => undefined);
    const unregistered = response.status === 404 && Array.isArray(body?.error?.details) &&
      body.error.details.some((detail: {errorCode?: string}) => detail?.errorCode === 'UNREGISTERED');
    return unregistered ? 410 : response.status;
  };
}
