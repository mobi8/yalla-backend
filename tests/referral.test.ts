import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { DynamoDropStore } from '../src/drop.js';
import { parseConfig, type ConfigSource } from '../src/game-config.js';
import { newSave, walletSchema } from '../src/model.js';
import { ReferralService } from '../src/referral.js';

it.each(['currency', 'mixed', 'pack-only', 'bingo-box'])('grants Referral rewards only once (%s)', async mode => {
  const now = '2026-11-30T12:00:00Z';
  const save = newSave(now);
  const player = save.profile.playerId;
  const tier = { id: randomUUID(), requiredInvites: 1, rewards: [
    ...(mode === 'pack-only' ? [] : [{ rewardType: 'Energy', rewardAmount: 4 }, { rewardType: 'Clover', rewardAmount: 3 }]),
    ...(mode === 'mixed' || mode === 'pack-only' ? [{ rewardType: 'BronzeStickerPack', rewardAmount: 2 }] : []),
    ...(mode === 'bingo-box' ? [{ rewardType: 'BingoBox', rewardAmount: 2 }] : []),
    ...(mode === 'mixed' ? [{ rewardType: 'PlatinumStickerPack', rewardAmount: 1 }] : []),
  ] };
  const document = { data: { enabled: true, tiers: [tier] }, environment: 'dev', schemaVersion: 1, version: 'one' };
  const journey = readFileSync(new URL('../config/dev/journey.json', import.meta.url), 'utf8');
  const bingo = JSON.parse(readFileSync(new URL('../config/dev/bingo.json', import.meta.url), 'utf8'));
  bingo.data.rewards.find((reward: { presentationType: string }) => reward.presentationType === 'BingoBox').rewardItems = [
    { rewardType: 'Energy', rewardAmount: 10, weightBps: 5000 },
    { rewardType: 'YallaPoint', rewardAmount: 100, weightBps: 5000 },
  ];
  const stickers = JSON.parse(readFileSync(new URL('../config/dev/sticker-catalog.json', import.meta.url), 'utf8'));
  stickers.data.enabled = true;
  const configs: ConfigSource = { load: async name => parseConfig(name, name === 'journey' ? journey :
    JSON.stringify(name === 'sticker-catalog' ? stickers : name === 'bingo' ? bingo : document), 'dev') };
  const invitee = newSave(now);
  invitee.profile.nickname = 'Habibi';
  const credit = { _key: 'REFERRAL#QUALIFIED#' + invitee.profile.playerId, inviteePlayerId: invitee.profile.playerId };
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
  let rolls = 0;
  const service = new ReferralService({ read: async id => id === invitee.profile.playerId ? invitee :
    ({ ...save, wallet: walletSchema.parse(rows.get('WALLET')) }) },
    store, configs, () => Date.parse(now), mode === 'bingo-box' ? () => rolls++ % 2 === 0 ? 0 : 5000 : undefined);
  const request = { tierId: tier.id, configVersion: document.version };
  await expect(service.claim(player, request)).rejects.toMatchObject({ message: 'REFERRAL_TIER_NOT_REACHED' });
  expect(rows.get('WALLET')?.energy).toBe(50);
  rows.set('REFERRAL#CREDIT#unverified', { version: 1 });
  expect(await service.state(player)).toMatchObject({ inviteCount: 0, requiredBingoLines: 1 });

  rows.set(credit._key, credit);
  const [first, duplicate] = await Promise.all([service.claim(player, request), service.claim(player, request)]);
  const expectedEnergy = mode === 'pack-only' ? 50 : mode === 'bingo-box' ? 64 : 54;
  expect(rows.get('WALLET')?.energy).toBe(expectedEnergy);
  expect(duplicate.receipt).toEqual(first.receipt);
  expect(first.receipt).toMatchObject({ nickname: 'Habibi', inviteCount: 1 });
  if (mode === 'bingo-box') {
    expect(first.receipt).toMatchObject({
      inviteCount: 1,
      items: expect.arrayContaining([{ rewardType: 'Energy', rewardAmount: 14 }, { rewardType: 'YallaPoint', rewardAmount: 100 }]),
      bingoBoxes: [[{ rewardType: 'Energy', rewardAmount: 10 }], [{ rewardType: 'YallaPoint', rewardAmount: 100 }]],
    });
  }
  expect(rows.get('FRIEND_HELP_CLOVER')?.remaining).toBe(mode === 'pack-only' ? undefined : 8);
  const stickerKey = 'STICKER_PENDING#referral:' + tier.id;
  const pending = rows.get(stickerKey);
  if (mode === 'currency' || mode === 'bingo-box') expect(pending).toBeUndefined();
  else expect(pending).toMatchObject({ receipt: { packs: (mode === 'mixed'
    ? ['BRONZE', 'BRONZE', 'PLATINUM'] : ['BRONZE', 'BRONZE']).map(grade => ({ grade })) } });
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
  const rollsBeforeRetry = rolls;
  expect((await service.claim(player, request)).receipt).toEqual(first.receipt);
  expect(rolls).toBe(rollsBeforeRetry);
  expect(rows.get(stickerKey)).toEqual(pending);
  expect(rows.get('WALLET')?.energy).toBe(expectedEnergy);
});
