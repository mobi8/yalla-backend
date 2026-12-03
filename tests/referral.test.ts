import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { DynamoDropStore } from '../src/drop.js';
import { parseConfig, type ConfigSource } from '../src/game-config.js';
import { newSave, walletSchema } from '../src/model.js';
import { ReferralService } from '../src/referral.js';

it('grants multiple rewards once, retains progress while disabled and preserves receipts across tier edits', async () => {
  const now = '2026-11-30T12:00:00Z';
  const save = newSave(now);
  const player = save.profile.playerId;
  const tier = { id: randomUUID(), requiredInvites: 1, rewards: [
    { rewardType: 'Energy', rewardAmount: 4 }, { rewardType: 'Clover', rewardAmount: 3 },
  ] };
  const document = { data: { enabled: true, tiers: [tier] }, environment: 'dev', schemaVersion: 1, version: 'one' };
  const journey = readFileSync(new URL('../config/dev/journey.json', import.meta.url), 'utf8');
  const configs: ConfigSource = { load: async name => parseConfig(name, name === 'journey' ? journey : JSON.stringify(document), 'dev') };
  const credit = { _key: 'REFERRAL#QUALIFIED#existing' };
  const rows = new Map<string, Record<string, unknown>>([['WALLET', save.wallet]]);
  const store: Pick<DynamoDropStore, 'get' | 'list' | 'commit'> = {
    get: async (_, key) => structuredClone(rows.get(key)),
    list: async (_, prefix, limit) => [...rows.entries()].filter(([key]) => key.startsWith(prefix))
      .slice(0, limit).map(([, item]) => structuredClone(item)),
    commit: async (_, writes) => {
      for (const write of writes) {
        if (rows.get(write.sk)?.version !== write.expectedVersion) {
          const error = new Error('stale');
          error.name = 'TransactionCanceledException';
          throw error;
        }
      }
      for (const write of writes) rows.set(write.sk, structuredClone(write.value));
    },
  };
  const service = new ReferralService({ read: async () => ({ ...save, wallet: walletSchema.parse(rows.get('WALLET')) }) },
    store, configs, () => Date.parse(now));
  const request = { tierId: tier.id, configVersion: document.version };
  await expect(service.claim(player, request)).rejects.toMatchObject({ message: 'REFERRAL_TIER_NOT_REACHED' });
  expect(rows.get('WALLET')?.energy).toBe(50);
  rows.set('REFERRAL#CREDIT#unverified', { version: 1 });
  expect(await service.state(player)).toMatchObject({ inviteCount: 0, requiredBingoLines: 1 });

  rows.set(credit._key, credit);
  await Promise.all([service.claim(player, request), service.claim(player, request)]);
  expect(rows.get('WALLET')?.energy).toBe(54);
  expect(rows.get('FRIEND_HELP_CLOVER')?.remaining).toBe(8);
  expect(rows.get('REFERRAL#PAID#' + tier.id)).toMatchObject({ rewards: tier.rewards, requiredInvites: 1 });

  document.version = 'two';
  document.data.enabled = false;
  expect(await service.state(player)).toEqual({ enabled: false, requiredBingoLines: 1, tiers: [] });
  document.data.enabled = true;
  const newTier = { ...tier, id: randomUUID() };
  document.data.tiers = [{ ...tier, requiredInvites: 2 }, newTier];
  expect(await service.state(player)).toMatchObject({ inviteCount: 1, tiers: [
    { id: newTier.id, claimed: true }, { id: tier.id, claimed: true },
  ] });
  await service.claim(player, { tierId: newTier.id, configVersion: document.version });
  await service.claim(player, request);
  expect(rows.get('WALLET')?.energy).toBe(54);
});
