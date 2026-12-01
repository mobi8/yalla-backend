import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import type { FriendsStore } from './friends-store.js';
import { ApiError } from './repository.js';

const domain = 'yalladrop.chottu.link';
const inviteCode = /^YAL-[2-9A-HJ-NP-Z]{3}-[2-9A-HJ-NP-Z]{3}$/;
const unavailable = () => new ApiError(503, 'INVITE_LINK_UNAVAILABLE');

function validShortUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.origin === 'https://' + domain && !url.username && !url.password &&
      url.pathname !== '/' && !url.search && !url.hash;
  } catch { return false; }
}

export function chottuIntegrationKey(parameter: string) {
  const ssm = new SSMClient({});
  let cached: { value: string; expires: number } | undefined;
  return async () => {
    if (cached && cached.expires > Date.now()) return cached.value;
    const response = await ssm.send(new GetParameterCommand({ Name: parameter, WithDecryption: true }),
      { abortSignal: AbortSignal.timeout(3000) });
    const value = response.Parameter?.Value?.trim();
    if (!value) throw unavailable();
    cached = { value, expires: Date.now() + 60_000 };
    return value;
  };
}

export class FriendInviteLinks {
  constructor(private store: FriendsStore, private loadKey: () => Promise<string>,
    private request: typeof fetch = fetch, private clock = Date.now) {}

  async create(player: string, code: string): Promise<string> {
    if (!inviteCode.test(code)) throw unavailable();
    const key = { PK: 'PLAYER#' + player, SK: 'FRIEND_INVITE_LINK#CHOTTU' };
    const readLink = async () => {
      const row = await this.store.get(key);
      return row?.code === code && validShortUrl(row.url) ? row.url : undefined;
    };
    const row = await this.store.get(key);
    if (row?.code === code && validShortUrl(row.url)) return row.url;
    const now = this.clock();
    if (typeof row?.lockedUntil === 'number' && row.lockedUntil > now)
      throw unavailable();
    const previous = typeof row?.version === 'number' ? row.version : null;
    const version = (previous ?? 0) + 1;
    if (!await this.store.commit([{ item: { ...key, version, lockedUntil: now + 20_000 }, expected: previous }])) {
      const existing = await readLink();
      if (existing) return existing;
      throw unavailable();
    }

    try {
      const response = await this.request('https://api2.chottulink.com/chotuCore/pa/v1/create-link', {
        method: 'POST',
        headers: { 'API-KEY': await this.loadKey(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          domain, destination_url: 'https://invite.actualab.xyz/f/' + code,
          link_name: 'Yalla Journey invite ' + code, ios_behavior: 2, android_behavior: 1,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(6500),
      });
      if (response.status !== 201) throw unavailable();
      const data = await response.json() as { status?: string; short_url?: unknown };
      if (data?.status !== 'success' || !validShortUrl(data.short_url)) throw unavailable();
      if (await this.store.commit([{ item: { ...key, version: version + 1, code, url: data.short_url }, expected: version }]))
        return data.short_url;
      const existing = await readLink();
      if (existing) return existing;
      throw unavailable();
    } catch {
      // Provider/SSM exceptions can contain request metadata. Return a fixed public error.
      throw unavailable();
    }
  }
}
