import { expect, it, vi } from 'vitest';
import { FriendInviteLinks } from '../src/friend-invite-links.js';
import type { FriendsStore, Item } from '../src/friends-store.js';

const code = 'YAL-8K2-P9Q';
const shortUrl = 'https://yalladrop.chottu.link/testABC';

function store(): FriendsStore {
  const rows = new Map<string, Item>();
  return {
    get: async key => rows.get(key.PK + '/' + key.SK),
    list: async () => [],
    commit: async writes => {
      for (const write of writes) {
        if (!('item' in write)) throw new Error('Unexpected test write');
        const key = write.item.PK + '/' + write.item.SK;
        if ((rows.get(key)?.version ?? null) !== write.expected) return false;
        rows.set(key, write.item);
      }
      return true;
    },
  };
}

it('creates one link per authenticated owner and reuses it without calling the provider again', async () => {
  const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
    status: 'success', short_url: shortUrl,
  }, { status: 201 }));
  const loadKey = vi.fn(async () => 'test-integration-key');
  const links = new FriendInviteLinks(store(), loadKey, request);
  expect(await links.create('inviter', code)).toBe(shortUrl);
  expect(await links.create('inviter', code)).toBe(shortUrl);
  expect(request).toHaveBeenCalledOnce();
  expect(loadKey).toHaveBeenCalledOnce();
  const [endpoint, options] = request.mock.calls[0]!;
  expect(endpoint).toBe('https://api2.chottulink.com/chotuCore/pa/v1/create-link');
  expect(options).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'API-KEY': 'test-integration-key' } });
  expect(JSON.parse(String(options?.body))).toMatchObject({
    domain: 'yalladrop.chottu.link', destination_url: 'https://invite.actualab.xyz/f/' + code, ios_behavior: 2,
  });
});

it('rejects an unexpected provider URL and prevents rapid repeated creates across workers', async () => {
  const db = store();
  const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
    status: 'success', short_url: 'https://yalladrop.chottu.link.example.com/s',
  }, { status: 201 }));
  let now = 0;
  const links = new FriendInviteLinks(db, async () => 'test-key', request, () => now);
  const otherWorker = new FriendInviteLinks(db, async () => 'test-key', request, () => now);
  const all = await Promise.allSettled([links.create('inviter', code), otherWorker.create('inviter', code)]);
  expect(all.every(result => result.status === 'rejected')).toBe(true);
  expect(request).toHaveBeenCalledOnce();
  now = 21_000;
  request.mockResolvedValueOnce(Response.json({ status: 'success', short_url: shortUrl }, { status: 201 }));
  expect(await otherWorker.create('inviter', code)).toBe(shortUrl);
});

it('sanitizes provider failures so integration credentials cannot escape in the public error', async () => {
  const links = new FriendInviteLinks(store(), async () => { throw new Error('sensitive credential'); });
  await expect(links.create('inviter', code)).rejects.toMatchObject({ status: 503, code: 'INVITE_LINK_UNAVAILABLE' });
});
