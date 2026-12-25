import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DropStore } from '../src/drop.js';
import { parseConfig, type ConfigSource } from '../src/game-config.js';
import { newSave, type Principal } from '../src/model.js';
import { starterItems } from '../src/starter.js';
import { stickerCatalogSchema } from '../src/sticker-catalog.js';
import { drawRewardStickers, drawStickerPack, setDefinition, type ConfirmedStickers } from '../src/sticker-draw.js';
import { creditStickerRewards, prepareStickerGrant, StickerService } from '../src/sticker-service.js';

const currentDocument = () => parseConfig('sticker-catalog',
  readFileSync(new URL('../config/dev/sticker-catalog.json', import.meta.url), 'utf8'), 'dev');
const document = () => {
  const config = currentDocument();
  delete config.data.independent;
  for (const set of config.data.sets) set.supplyEnabled = set.id === 'set-01';
  for (const pack of config.data.packs) {
    pack.active = pack.id === 'bronze';
    pack.setIds = pack.active ? ['set-01'] : [];
  }
  config.data.packs[0]!.rarityWeights = [1, 0, 0, 0, 0, 0];
  return config;
};
const now = '2026-12-24T10:00:00.000Z';
const principal: Principal = { provider: 'guest', subject: 'test' };

function fixture() {
  const config = document();
  config.data.enabled = true;
  const store = new Map<string, Record<string, any>>();
  const db: DropStore & { list: (player: string, prefix: string, limit: number, newestFirst: boolean) => Promise<Record<string, any>[]> } = {
    get: async (_player, sk) => structuredClone(store.get(sk)),
    list: async (_player, prefix, limit) => [...store].filter(([key]) => key.startsWith(prefix)).slice(0, limit).map(([, row]) => structuredClone(row)),
    commit: async (_player, writes) => {
      const keys = new Set<string>();
      for (const write of writes) {
        if (keys.has(write.sk) || store.get(write.sk)?.version !== write.expectedVersion) {
          const conflict = new Error();
          conflict.name = 'TransactionCanceledException';
          throw conflict;
        }
        keys.add(write.sk);
      }
      for (const write of writes) {
        if (write.delete) store.delete(write.sk);
        else store.set(write.sk, structuredClone(write.value));
      }
    },
  };
  const configs = { load: async () => structuredClone(config) } as ConfigSource;
  const service = new StickerService({ find: async () => 'p' }, db, configs, () => Date.parse(now));
  return { config, store, db, service };
}

describe('sticker catalog and pure draw', () => {
  it('has the requested independent IDs, display labels, rarity totals and DEV supply gate', () => {
    const { data } = document();
    expect([data.companions.length, data.albums.length, data.sets.length, data.stickers.length]).toEqual([23, 1, 21, 189]);
    expect(data.stickers.slice(27).map(card => card.name)).toEqual(
      Array.from({ length: 162 }, (_, i) => `${Math.floor(i / 9) + 4}-${i % 9 + 1}`));
    expect(data.stickers.slice(0, 27).every(card => /^card_set0[1-3]_0[1-9]_/.test(card.artKey))).toBe(true);
    expect(data.stickers[0]).toMatchObject({ id: 'sticker-01-01', name: 'COOL CAMEL' });
    expect(data.stickers[26]).toMatchObject({ id: 'sticker-03-09', name: 'TOO FABULOUS' });
    expect(data.stickers.every(card => card.requiredQuantity === 1) &&
      data.stickers.slice(27).every(card => card.artKey === data.companions[0]!.artKey)).toBe(true);
    expect([1, 2, 3, 4, 5, 6].map(rarity => data.stickers.filter(card => card.rarity === rarity).length)).toEqual([34, 35, 47, 45, 26, 2]);
    expect(data.sets.filter(set => set.supplyEnabled).map(set => set.id)).toEqual(['set-01']);
    expect(data.packs.map(pack => pack.cardCount)).toEqual([5, 8, 12, 16]);
    expect(data.enabled).toBe(false);
  });

  it('rejects duplicate identity, invalid references, missing cards and impossible active packs', () => {
    const { data } = document();
    for (const mutate of [
      (copy: typeof data) => copy.stickers.push(copy.stickers[0]!),
      (copy: typeof data) => copy.stickers.pop(),
      (copy: typeof data) => { copy.sets[1]!.companionId = 'unknown'; },
      (copy: typeof data) => { copy.packs[0]!.minimumRarity = 2; },
      (copy: typeof data) => { copy.packs[0]!.stickerIds.push('unknown'); },
      (copy: typeof data) => { copy.packs[0]!.allowDuplicates = false; copy.packs[0]!.cardCount = 10; },
    ]) {
      const copy = structuredClone(data);
      mutate(copy);
      expect(stickerCatalogSchema.safeParse(copy).success).toBe(false);
    }
  });

  it('uses card weights, filters by supply, handles guaranteed slots and supports deterministic no-duplicate draws', () => {
    const { data } = document();
    const bronze = data.packs[0]!;
    const baseline = drawStickerPack(data, bronze, () => 0);
    expect(baseline.stickerIds).toEqual(Array(5).fill('sticker-01-01'));
    const weighted = { ...bronze, cardWeights: { 'sticker-01-01': 0, 'sticker-01-02': 100 }, allowDuplicates: false };
    const picks = drawStickerPack(data, weighted, () => 0);
    expect(picks.stickerIds).toEqual(['sticker-01-02', 'sticker-01-03', 'sticker-01-04', 'sticker-01-05', 'sticker-01-06']);

    const card = data.stickers.find(row => row.id === 'sticker-03-08')!;
    expect(card.rarity).toBe(2);
    data.sets[2]!.supplyEnabled = true;
    const withGuarantee = { ...bronze, allowDuplicates: false, rarityWeights: [1, 1, 0, 0, 0, 0],
      stickerIds: [card.id], minimumRarity: 2 };
    expect(drawStickerPack(data, withGuarantee, () => 0).stickerIds[0]).toBe(card.id);
  });
});

describe('sticker inventory and Companion ownership', () => {
  it('initializes Camel in the starter and initializes an existing account once under contention', async () => {
    expect(starterItems(newSave(now), principal)).toContainEqual(expect.objectContaining({
      SK: 'COMPANIONS', version: 1, ownedIds: ['camel'], selectedId: 'camel',
    }));
    const { service, store } = fixture();
    const accounts = await Promise.all([service.companions(principal), service.companions(principal)]);
    expect(accounts[0]).toEqual(accounts[1]);
    expect(store.get('COMPANIONS')).toMatchObject({ version: 1, selectedId: 'camel' });
    await expect(service.select(principal, 'companion-01')).rejects.toMatchObject({ code: 'COMPANION_NOT_OWNED' });
  });

  it('caps progress, pins the first definition, grants multiple sets once and replays receipts after display ack', async () => {
    const { config, db, service } = fixture();
    const sets = config.data.sets.slice(0, 2).map(set => setDefinition(config.data, set));
    const first = 'sticker-01-01';
    async function grant(sourceId: string, stickerIds: string[], definitions = sets) {
      const confirmed: ConfirmedStickers = { packs: [{ packId: 'bronze', revision: 'frozen', stickerIds }], sets: definitions };
      const plan = await prepareStickerGrant(db, 'p', sourceId, confirmed, now);
      if (plan.writes.length) await db.commit('p', plan.writes);
      return plan;
    }
    expect((await grant('single', [first])).receipt.stickers[0]).toMatchObject({ quantity: 1, duplicates: 0, new: true });
    expect((await service.album(principal, 'set-01')).sets[0]?.stickers?.[0]).toMatchObject({ complete: true });
    expect((await grant('first', [first, first])).receipt.stickers[0])
      .toMatchObject({ added: 2, quantity: 3, requiredQuantity: 1, new: false, duplicates: 2 });
    expect((await service.album(principal, 'set-01')).sets[0]).toMatchObject({ collected: 1, required: 9, complete: false });
    await service.seen(principal, 'set-01', [first]);
    expect((await service.album(principal, 'set-01')).sets[0]?.stickers?.[0]).toMatchObject({ new: false });

    const rest = sets.flatMap(set => Object.keys(set.required).filter(id => id !== first).flatMap(id => [id, id]));
    const edited = structuredClone(sets);
    edited[0]!.required[first] = 9;
    const full = await grant('full', rest, edited);
    expect(full.receipt.completions.map(row => row.setId)).toEqual(['set-01', 'set-02']);
    expect(await service.select(principal, 'companion-02')).toEqual({ selectedId: 'companion-02' });
    expect(await service.companions(principal)).toMatchObject({ selectedId: 'companion-02',
      ownedIds: ['camel', 'companion-01', 'companion-02'] });
    expect((await grant('later', [first], edited)).receipt.completions).toEqual([]);
    expect((await service.pending(principal)).receipts).toHaveLength(4);
    await service.acknowledge(principal, 'full');
    expect((await service.pending(principal)).receipts).toHaveLength(3);
    expect(await grant('full', rest, edited)).toEqual({ writes: [], receipt: full.receipt });
    expect((await service.album(principal, 'set-01')).sets[0]).toMatchObject({ collected: 9, required: 9,
      complete: true, completion: { sourceId: 'full' } });
  });
});

describe('Phase 3 independent album', () => {
  it('keeps lower rarity and earlier sets in advanced world supply', () => {
    const { data } = currentDocument();
    expect(data.sets).toHaveLength(21);
    expect(data.stickers).toHaveLength(189);
    const advanced = drawRewardStickers(data, [['bronze', 'silver', 'gold', 'platinum']], () => 0)!;
    expect(advanced.packs.map(pack => pack.grade)).toEqual(['BRONZE', 'SILVER', 'GOLD', 'PLATINUM']);
    expect(advanced.packs[0]!.stickerIds).toEqual(Array(5).fill('sticker-01-01'));
    const platinum = advanced.packs[3]!;
    const cards = new Map(data.stickers.map(row => [row.id, row.rarity]));
    expect(cards.get(platinum.stickerIds[0]!)).toBeGreaterThanOrEqual(4);
    expect(cards.get(platinum.stickerIds[1]!)).toBe(1);
  });

  it('reconciles legacy quantities and pays the 189-card album once under concurrent reads', async () => {
    const { config, db, service, store } = fixture();
    Object.assign(config.data, currentDocument().data, { enabled: true });
    const sets = config.data.sets.map(set => setDefinition(config.data, set));
    const alreadyPaid = sets[0]!;
    const last = sets.at(-1)!;
    const missing = Object.keys(last.required).at(-1)!;
    store.set('WALLET', newSave(now).wallet);
    store.set('STICKER_SET_REWARD#' + alreadyPaid.id, { version: 1, sourceId: 'old-receipt' });
    for (const set of sets) {
      const ids = Object.keys(set.required);
      store.set('STICKER_SET#' + set.id, { version: 1,
        definition: { ...set, required: Object.fromEntries(ids.map(id => [id, 2])) },
        cards: Object.fromEntries(ids.filter(id => id !== missing).map(id => [id, { quantity: 1, firstAcquiredAt: now }])),
      });
    }
    const [album] = await Promise.all([service.album(principal), service.album(principal)]);
    expect(album.sets.reduce((sum, set) => sum + set.required, 0)).toBe(189);
    expect(album.sets.reduce((sum, set) => sum + set.collected, 0)).toBe(188);
    expect(album.albums[0]?.completion).toBeNull();
    expect(album.sets.filter(set => set.completion)).toHaveLength(20);
    expect(store.get('WALLET')?.energy).toBe(69);
    expect(store.get('STICKER_SET_REWARD#' + alreadyPaid.id)?.sourceId).toBe('old-receipt');
    expect(store.get('STICKER_SET#' + alreadyPaid.id)?.version).toBe(1);

    const frozen: ConfirmedStickers = { independent: true, sets: [last],
      albums: [{ id: config.data.albums[0]!.id, reward: config.data.albums[0]!.reward!, sets }],
      packs: [{ packId: 'bronze', revision: 'old-revision', stickerIds: [missing] }] };
    frozen.sets = [{ ...last, required: Object.fromEntries(Object.keys(last.required).map(id => [id, 2])) }];
    const plan = await prepareStickerGrant(db, 'p', 'final-grant', frozen, now);
    expect(plan.receipt.stickers[0]).toMatchObject({ quantity: 1, requiredQuantity: 1, duplicates: 0 });
    expect(plan.receipt.completions.map(set => set.setId)).toEqual([last.id]);
    expect(plan.receipt.albumCompletions).toHaveLength(1);
    const wallet = store.get('WALLET') as ReturnType<typeof newSave>['wallet'];
    const next = { ...wallet, version: wallet.version + 1 };
    creditStickerRewards(next, plan.receipt);
    await db.commit('p', [...plan.writes, { sk: 'WALLET', expectedVersion: wallet.version, value: next }]);
    expect(next.energy).toBe(80);
    const complete = await service.album(principal);
    expect(complete.sets.reduce((sum, set) => sum + set.collected, 0)).toBe(189);
    expect(complete.albums[0]?.completion).toMatchObject({ sourceId: 'final-grant' });
    expect((await prepareStickerGrant(db, 'p', 'final-grant', frozen, now)).writes).toEqual([]);
    expect(store.get('WALLET')?.energy).toBe(80);
  });

  it('credits configured set and album rewards once without granting Companions', async () => {
    const { db, store } = fixture();
    const catalog = currentDocument().data;
    const sets = catalog.sets.slice(0, 2).map(set => setDefinition(catalog, set));
    const cards = sets.flatMap(set => Object.keys(set.required).flatMap(id => [id, id]));
    const frozen: ConfirmedStickers = { independent: true, sets,
      albums: [{ id: 'evergreen', reward: { energy: 10, yallaPoint: 0 }, sets }],
      packs: [{ packId: 'gold', revision: 'frozen', stickerIds: cards }] };
    const [first, duplicate] = await Promise.all([
      prepareStickerGrant(db, 'p', 'world:first', frozen, now),
      prepareStickerGrant(db, 'p', 'world:first', frozen, now),
    ]);
    await db.commit('p', first.writes);
    await expect(db.commit('p', duplicate.writes)).rejects.toMatchObject({ name: 'TransactionCanceledException' });
    const wallet = newSave(now).wallet;
    creditStickerRewards(wallet, first.receipt);
    expect(wallet.energy).toBe(62);
    expect(first.receipt.completions).toHaveLength(2);
    expect(first.receipt.albumCompletions).toHaveLength(1);
    expect(store.has('COMPANIONS')).toBe(false);
    await expect(prepareStickerGrant(db, 'p', 'world:first', frozen, now)).resolves.toEqual({ receipt: first.receipt, writes: [] });
    const later = await prepareStickerGrant(db, 'p', 'world:later', frozen, now);
    expect(later.receipt.completions).toEqual([]);
    expect(later.receipt.albumCompletions).toEqual([]);
    expect(later.receipt.stickers[0]).toMatchObject({ quantity: 4, duplicates: 3 });
  });
});
