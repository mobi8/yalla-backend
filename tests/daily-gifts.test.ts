import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { DailyGiftsService } from '../src/daily-gifts.js';
import { dailyGiftSet } from '../src/daily-gifts-config.js';
import type { DropStore } from '../src/drop.js';
import { newCollection } from '../src/drop-economy.js';
import { parseConfig, type GameConfig, type ConfigName, type ConfigSource } from '../src/game-config.js';
import { newSave, type Principal, type Save } from '../src/model.js';
import type { PlayerRepository } from '../src/repository.js';

const principal: Principal = { provider: 'guest', subject: 'daily-gifts-test' };
const file = (name: ConfigName) => readFileSync(new URL(`../config/dev/${name}.json`, import.meta.url), 'utf8');
const amount = (rewardType: string, rewardAmount: number) => [{ rewardType, rewardAmount }];

function fixture() {
  const initial = '2026-12-01T23:59:59.000Z';
  let time = Date.parse(initial);
  const document = JSON.parse(file('daily-gifts'));
  const save = newSave(initial);
  const rows = new Map<string, Record<string, any>>([['WALLET', save.wallet]]);
  const overrides = new Map<ConfigName, GameConfig<ConfigName>>();
  const configs: ConfigSource = { load: async name =>
    (overrides.get(name) as GameConfig<typeof name> | undefined) ??
      parseConfig(name, name === 'daily-gifts' ? JSON.stringify(document) : file(name), 'dev') };
  const store: DropStore & { list: (owner: string, prefix: string, limit: number) => Promise<Record<string, any>[]> } = {
    get: async (_, key) => structuredClone(rows.get(key)),
    list: async (_, prefix, limit) => [...rows.keys()].filter(key => key.startsWith(prefix)).sort().slice(0, limit)
      .map(key => structuredClone(rows.get(key)!)),
    commit: async (_, writes) => {
      for (const write of writes) {
        if (rows.get(write.sk)?.version !== write.expectedVersion) {
          const conflict = new Error('stale write');
          conflict.name = 'TransactionCanceledException';
          throw conflict;
        }
      }
      for (const write of writes) {
        if (write.delete) rows.delete(write.sk);
        else rows.set(write.sk, structuredClone(write.value));
      }
    },
  };
  const players: PlayerRepository = {
    find: async () => save.profile.playerId,
    read: async () => structuredClone({ ...save, wallet: rows.get('WALLET') }) as Save,
    create: async () => {},
  };
  return { service: new DailyGiftsService(players, store, configs, () => time, () => 0), rows, configs, document, overrides,
    setTime: (now: string) => { time = Date.parse(now); } };
}

it('chooses inclusive UTC periods, falls back, and rejects overlap on a shared UTC date', async () => {
  const { document, configs } = fixture();
  const days = document.data.defaultDays;
  document.data.specials = [{ id: 'special', startDate: '2026-12-02', endDate: '2026-12-04', days }];
  const config = (await configs.load('daily-gifts')).data;
  expect(['2026-12-01', '2026-12-02', '2026-12-04', '2026-12-05'].map(date => dailyGiftSet(config, date).id))
    .toEqual(['default', 'special', 'special', 'default']);
  document.data.specials.push({ id: 'next', startDate: '2026-12-04', endDate: '2026-12-04', days });
  await expect(configs.load('daily-gifts')).rejects.toThrow('Overlapping UTC reward periods');
});

it('pays once across concurrent requests and preserves paid receipts and attendance across period changes', async () => {
  const { service, rows, document, setTime } = fixture();
  const concurrent = await Promise.all(Array.from({ length: 5 }, () => service.open(principal)));
  const first = concurrent[0]!.pending!;
  expect(concurrent.every(response => JSON.stringify(response.pending) === JSON.stringify(first))).toBe(true);
  expect(first).toMatchObject({ date: '2026-12-01', day: 1, setId: 'default', items: amount('Energy', 10) });
  expect(rows.get('WALLET')?.energy).toBe(60);

  document.data.specials = [{ id: 'special', startDate: '2026-12-02', endDate: '2026-12-04',
    days: Array.from({ length: 7 }, () => amount('Energy', 5)) }];
  setTime('2026-12-04T00:00:00Z');
  expect((await service.open(principal)).pending).toEqual(first);
  expect(rows.get('WALLET')?.energy).toBe(65);
  document.data.specials = [];
  await Promise.all([service.acknowledge(principal, first.date), service.acknowledge(principal, first.date)]);
  const second = (await service.open(principal)).pending!;
  expect(second).toMatchObject({ day: 2, setId: 'special', items: amount('Energy', 5) });
  expect(second.cards[0]).toEqual(first.items);

  expect((await service.open(principal)).pending).toEqual(second);
  await service.acknowledge(principal, first.date);
  expect((await service.open(principal)).pending).toEqual(second);
  await service.acknowledge(principal, second.date);
  expect((await service.open(principal)).pending).toBeNull();

  for (let day = 3; day <= 8; day++) {
    setTime(`2026-12-${String(day + 4).padStart(2, '0')}T00:00:00Z`);
    const { pending } = await service.open(principal);
    expect(pending).toMatchObject({ day: (day - 1) % 7 + 1, setId: 'default' });
    await service.acknowledge(principal, pending!.date);
  }
});

it('credits multiple rewards atomically and converts excess Shields using the collection config', async () => {
  const { service, rows, document, configs } = fixture();
  const camel = (await configs.load('collection')).data.camel;
  rows.set('COLLECTION', { ...newCollection('2026-12-01'), shieldCount: camel.maximumShields - 1 });
  document.data.defaultDays[0] = [...amount('Shield', 3), ...amount('Energy', 2), ...amount('Clover', 4), ...amount('Gold', 50)];
  const response = await service.open(principal);
  expect(response.pending?.items).toEqual([
    ...amount('Shield', 1), ...amount('Energy', 2 + 2 * camel.overflowRewardAmount),
    ...amount('Clover', 4), ...amount('Gold', 50),
  ]);
  expect(rows.get('COLLECTION')?.shieldCount).toBe(camel.maximumShields);
  expect(rows.get('FRIEND_HELP_CLOVER')?.remaining).toBe(9);
  expect(rows.get('WALLET')?.yallaPoint).toBe(50);
});

it('opens all five box types using their existing rules and atomically grants costume quantities', async () => {
  const { service, rows, configs, document, setTime, overrides } = fixture();
  const world = await configs.load('world-rewards');
  world.data.boxes = {
    bronze: { energy: 2, costumePoint: 3, yallaPoint: 4, pool: [{ itemId: 'camel_hat_star_cap', weight: 10000 }] },
    silver: { energy: 3, costumePoint: 4, yallaPoint: 5, pool: [{ itemId: 'camel_hat_star_cap', weight: 10000 }] },
    gold: { energy: 4, costumePoint: 5, yallaPoint: 6, pool: [{ itemId: 'camel_hat_star_cap', weight: 10000 }] },
  };
  overrides.set('world-rewards', world);
  const journey = await configs.load('journey');
  journey.data = { distancePerChest: '300', repeat: 'REPEATING', rewardType: 'Energy', rewardAmount: 11 };
  overrides.set('journey', journey);
  document.data.defaultDays[0] = [...amount('JourneyBox', 2), ...amount('BingoBox', 2), ...amount('CostumeBoxBronze', 2)];
  document.data.defaultDays[1] = [...amount('CostumeBoxSilver', 1), ...amount('CostumeBoxGold', 1)];
  const first = (await service.open(principal)).pending!;
  expect(first.cards[0]).toEqual(document.data.defaultDays[0]);
  expect(first.costumes).toEqual([{ itemId: 'camel_hat_star_cap', quantity: 2 }]);
  expect(first.items.find(item => item.rewardType === 'Energy')?.rewardAmount).toBe(46);
  expect((await service.open(principal)).pending).toEqual(first);
  expect(rows.get('COSTUME')?.quantities.camel_hat_star_cap).toBe(2);
  await service.acknowledge(principal, first.date);
  setTime('2026-12-02T00:00:00Z');
  const second = (await service.open(principal)).pending!;
  expect(second.items).toEqual([...amount('Energy', 7), ...amount('CostumePoint', 9), ...amount('YallaPoint', 11)]);
  expect(second.costumes).toEqual(first.costumes);
  expect(rows.get('COSTUME')?.quantities.camel_hat_star_cap).toBe(4);
});

it('limits box quantity during config validation', async () => {
  const { configs, document } = fixture();
  document.data.defaultDays[0] = amount('JourneyBox', 21);
  await expect(configs.load('daily-gifts')).rejects.toThrow('JourneyBox 보상 수량은 1~20');
});

it('returns the completed board on request after acknowledgement without paying again', async () => {
  const { service, rows, document } = fixture();
  const pending = (await service.open(principal)).pending!;
  await service.acknowledge(principal, pending.date);
  const wallet = rows.get('WALLET');
  document.data.defaultDays[0] = amount('Energy', 2);
  document.data.defaultDays[1] = amount('Energy', 15);

  expect(await service.open(principal)).toEqual({ pending: null });
  const response = await service.open(principal, true);
  expect(response).toMatchObject({ pending: null, board: { day: 1 } });
  expect(response.board?.cards.slice(0, 2)).toEqual([pending.items, amount('Energy', 15)]);
  expect(rows.get('WALLET')).toEqual(wallet);
});

it('defers the first Welcome attendance until Costume closes and restores one paid gift across UTC rollover', async () => {
  const { rows, service, setTime } = fixture();
  const chestKey = 'JOURNEY#CHESTS';
  rows.set('JOURNEY#WELCOME_ELIGIBLE', { version: 1 });
  expect(await service.open(principal, true)).toMatchObject({ pending: null, deferred: true, welcomeFlow: 'WELCOME' });
  expect(rows.get('WALLET')?.energy).toBe(50);

  const chest = { version: 1, welcomeClaimed: true, welcomeFlow: 'COSTUME' };
  rows.set(chestKey, chest);
  expect(await service.open(principal)).toMatchObject({ pending: null, deferred: true, welcomeFlow: 'COSTUME' });
  expect(rows.has('DAILY_GIFTS#STATE')).toBe(false);

  rows.set(chestKey, { ...chest, version: 2, welcomeFlow: 'DAILY_GIFTS' });
  const [first, replay] = await Promise.all([service.open(principal), service.open(principal)]);
  expect(first.pending).toEqual(replay.pending);
  expect(first.pending).toMatchObject({ date: '2026-12-01', day: 1, items: amount('Energy', 10) });
  expect(rows.get('WALLET')?.energy).toBe(60);
  setTime('2026-12-02T00:00:01.000Z');
  expect((await service.open(principal)).pending).toEqual(first.pending);
  expect(rows.get('WALLET')?.energy).toBe(60);
  const acks = await Promise.all(Array.from({ length: 2 }, () => service.acknowledge(principal, first.pending!.date)));
  expect(acks).toEqual(Array.from({ length: 2 }, () => ({ acknowledged: true, welcomeFlow: 'COMPLETE' })));
  expect(rows.get(chestKey)?.welcomeFlow).toBe('COMPLETE');
  expect((await service.open(principal)).pending).toMatchObject({ date: '2026-12-02', day: 2 });
});

it('keeps ordinary attendance for an account that already received the earlier Welcome Box', async () => {
  const { rows, service } = fixture();
  rows.set('JOURNEY#WELCOME_ELIGIBLE', { version: 1 });
  rows.set('JOURNEY#CHESTS', { version: 1, welcomeClaimed: true });
  expect((await service.open(principal)).pending).toMatchObject({ day: 1 });
  expect(rows.get('JOURNEY#CHESTS')?.welcomeFlow).toBeUndefined();
});

it('credits only the configured Daily Gift packs and retains the paid receipt under concurrent opens', async () => {
  const { service, rows, document, overrides } = fixture();
  const stickers = parseConfig('sticker-catalog', file('sticker-catalog'), 'dev');
  stickers.data.enabled = true;
  overrides.set('sticker-catalog', stickers);
  const journey = JSON.parse(file('journey'));
  delete journey.data.rewards;
  Object.assign(journey.data, { rewardType: 'BronzeStickerPack', rewardAmount: 1 });
  overrides.set('journey', parseConfig('journey', JSON.stringify(journey), 'dev'));
  document.data.defaultDays[0] = [...amount('JourneyBox', 2), ...amount('CostumePoint', 3)];
  const [a, b] = await Promise.all([service.open(principal, false, true), service.open(principal, false, true)]);
  expect(a.pending).toEqual(b.pending);
  expect(a.pending?.items).toEqual(expect.arrayContaining(amount('CostumePoint', 3)));
  expect(rows.get('WALLET')?.costumePoint).toBe(3);
  const receipt = rows.get('STICKER_PENDING#daily-gifts:2026-12-01')?.receipt;
  expect(receipt.packs).toHaveLength(2);
  expect(receipt.stickers.reduce((sum: number, row: { added: number }) => sum + row.added, 0)).toBe(10);
  await service.acknowledge(principal, '2026-12-01');
  expect(rows.get('STICKER_PENDING#daily-gifts:2026-12-01')?.receipt).toEqual(receipt);
});


it.each([false, true])('grants direct Daily Gift packs once (mixed rewards: %s)', async mixed => {
  const { service, rows, document, overrides } = fixture();
  const stickers = parseConfig('sticker-catalog', file('sticker-catalog'), 'dev');
  stickers.data.enabled = true;
  overrides.set('sticker-catalog', stickers);
  document.data.defaultDays[0] = [
    ...amount('BronzeStickerPack', 2),
    ...(mixed ? [...amount('GoldStickerPack', 1), ...amount('Energy', 3)] : []),
  ];
  const [first, replay] = await Promise.all([service.open(principal), service.open(principal)]);
  expect(first.pending).toEqual(replay.pending);
  expect(first.pending?.items).toEqual(document.data.defaultDays[0]);
  const pending = rows.get('STICKER_PENDING#daily-gifts:2026-12-01')?.receipt;
  expect(pending.packs.map((pack: { grade: string }) => pack.grade)).toEqual(
    mixed ? ['BRONZE', 'BRONZE', 'GOLD'] : ['BRONZE', 'BRONZE']);
  await service.acknowledge(principal, '2026-12-01');
  expect((await service.open(principal)).pending).toBeNull();
  expect(rows.get('STICKER_PENDING#daily-gifts:2026-12-01')?.receipt).toEqual(pending);
});


it('grants the configured World Box fixed packs per box through the existing attendance receipt', async () => {
  const { service, rows, document, overrides } = fixture();
  const stickers = parseConfig('sticker-catalog', file('sticker-catalog'), 'dev');
  stickers.data.enabled = true;
  overrides.set('sticker-catalog', stickers);
  const worlds = JSON.parse(file('world-rewards'));
  const box = { energy: 1, costumePoint: 0, yallaPoint: 0,
    pool: [{ itemId: 'camel_hat_star_cap', weight: 10000 }],
    guaranteedStickerPacks: [{ rewardType: 'BronzeStickerPack', rewardAmount: 1 }] };
  worlds.data.boxes = { bronze: box, silver: box, gold: box };
  worlds.data.worlds = worlds.data.worlds.map(({ worldId }: { worldId: string }) => ({ worldId }));
  overrides.set('world-rewards', parseConfig('world-rewards', JSON.stringify(worlds), 'dev'));
  document.data.defaultDays[0] = amount('CostumeBoxBronze', 2);
  const { pending } = await service.open(principal);
  expect(pending?.items).toEqual(expect.arrayContaining(amount('BronzeStickerPack', 2)));
  expect(pending?.costumes).toEqual([{ itemId: 'camel_hat_star_cap', quantity: 2 }]);
  expect(rows.get('STICKER_PENDING#daily-gifts:2026-12-01')?.receipt.packs).toHaveLength(2);
});
