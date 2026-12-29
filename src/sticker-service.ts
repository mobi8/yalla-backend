import { awardSeasonCards, hasStartedSeason, prepareSeason, seasonStateKey } from './sticker-season.js';
import { isDeepStrictEqual } from 'node:util';
import type { DropStore, Write } from './drop.js';
import { loadEnergyCapacity, type ConfigSource } from './game-config.js';
import { walletSchema, type Principal, type Wallet } from './model.js';
import { ApiError, decodeWallet, type PlayerRepository } from './repository.js';
import { recharge } from './drop-economy.js';
import { energyLimit } from './star-rules.js';
import { requiredStickerCopies, companionKey, initialCompanions, type CompanionState, type StickerCompletionReward, type StickerCatalog } from './sticker-catalog.js';
import { journeyStickerPrefix, setDefinition, type ConfirmedStickers, type SetDefinition } from './sticker-draw.js';

const inventoryKey = (id: string) => `STICKER_SET#${id}`;
const completionKey = (id: string) => `STICKER_SET_REWARD#${id}`;
export const stickerReceiptKey = (id: string) => `STICKER_RECEIPT#${id}`;
const pendingPrefix = 'STICKER_PENDING#';
type CardState = { quantity: number; firstAcquiredAt: string; seenAt?: string };
type Inventory = { definition: SetDefinition; cards: Record<string, CardState>; version: number };
type Completion = { setId: string; companionId?: string; reward?: StickerCompletionReward; sourceId: string; completedAt: string };

async function readStickerWallet(store: DropStore, player: string): Promise<Wallet> {
  const stored = await store.get(player, 'WALLET');
  if (!stored) throw new ApiError(404, 'PLAYER_NOT_FOUND');
  return decodeWallet(stored);
}

function requiredCopies(definition: SetDefinition, id: string) {
  return definition.customRequirements ? definition.required[id] ?? requiredStickerCopies : requiredStickerCopies;
}

function progress(definition: SetDefinition, cards: Inventory['cards']) {
  const entries = Object.keys(definition.required).map(id => {
    const card = cards[id];
    const quantity = card?.quantity ?? 0;
    return { id, ...card, quantity, requiredQuantity: requiredCopies(definition, id), new: !!card && !card.seenAt,
      complete: quantity >= requiredCopies(definition, id), duplicates: Math.max(0, quantity - requiredStickerCopies) };
  });
  const collected = entries.filter(card => card.complete).length;
  const required = entries.length;
  return { entries, collected, required, complete: collected === required };
}

async function retry<T>(action: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try { return await action(); }
    catch (error) {
      if (!(error instanceof Error) || !['TransactionCanceledException', 'ConditionalCheckFailedException'].includes(error.name)) throw error;
    }
  }
  throw new ApiError(409, 'STATE_CHANGED_RETRY_SAME_REQUEST');
}

type ReadableStore = DropStore & { list(player: string, prefix: string, limit: number, newestFirst: boolean): Promise<Record<string, any>[]> };

export class StickerService {
  constructor(private players: Pick<PlayerRepository, 'find'>, private store: ReadableStore,
    private configs: ConfigSource, private clock = Date.now) {}

  private async owner(principal: Principal) {
    const player = await this.players.find(principal);
    if (!player) throw new ApiError(404, 'PLAYER_NOT_FOUND');
    return player;
  }

  private async catalog() {
    const catalog = await this.configs.load('sticker-catalog');
    if (!catalog.data.enabled) throw new ApiError(404, 'STICKER_ALBUM_DISABLED');
    return catalog;
  }

  async companions(principal: Principal) {
    const player = await this.owner(principal);
    const { data, version } = await this.catalog();
    const state = await retry(async () => {
      const previous = await this.store.get(player, companionKey) as CompanionState | undefined;
      if (previous) return previous;
      const initial = initialCompanions(new Date(this.clock()).toISOString());
      await this.store.commit(player, [{ sk: companionKey, value: initial }]);
      return initial;
    });
    const publicAlbums = new Set(data.albums.filter(album => album.public).map(album => album.id));
    const sets = data.sets.filter(set => set.public && publicAlbums.has(set.albumId));
    return { catalogVersion: version, ownedIds: state.ownedIds, selectedId: state.selectedId,
      companions: data.companions.flatMap(companion => {
        const set = sets.find(row => row.companionId === companion.id);
        return set || state.ownedIds.includes(companion.id)
          ? [{ ...companion, ...(set && { setId: set.id }) }] : [];
      }) };
  }

  async select(principal: Principal, id: string) {
    const player = await this.owner(principal);
    const { data } = await this.catalog();
    return retry(async () => {
      const state = await this.store.get(player, companionKey) as CompanionState | undefined;
      const now = new Date(this.clock()).toISOString();
      const current = state ?? initialCompanions(now);
      if (!current.ownedIds.includes(id)) throw new ApiError(409, 'COMPANION_NOT_OWNED');
      if (!data.companions.some(companion => companion.id === id && companion.active))
        throw new ApiError(409, 'COMPANION_INACTIVE');
      if (!state || state.selectedId !== id) {
        await this.store.commit(player, [{ sk: companionKey, expectedVersion: state?.version, value: {
          ...current, selectedId: id, updatedAt: now, version: (state?.version ?? 0) + 1,
        } }]);
      }
      return { selectedId: id };
    });
  }

  async album(principal: Principal, setId?: string, includeCards = false) {
    const player = await this.owner(principal);
    const { data, version } = await this.catalog();
    const seasonal = hasStartedSeason(data, this.clock()) ? await this.seasonSnapshot(player, data) : undefined;
    const albums = data.albums.filter(album => album.public);
    const sets = data.sets.filter(set => set.public && albums.some(album => album.id === set.albumId) &&
      (!setId || set.id === setId)).sort((a, b) => a.order - b.order);
    if (setId && !sets.length) throw new ApiError(404, 'STICKER_SET_NOT_FOUND');
    const cardDefinitions = setId || includeCards ? new Map(data.stickers.map(card => [card.id, card])) : undefined;
    const readInventory = () => Promise.all(sets.map(async set => {
      const [stored, legacyCompletion] = await Promise.all([this.store.get(player, inventoryKey(set.id)) as Promise<Inventory | undefined>,
        seasonal ? undefined : this.store.get(player, completionKey(set.id)) as Promise<Completion | undefined>]);
      const completion = seasonal ? seasonal.state.completed[set.id] : legacyCompletion;
      const definition = (!data.independent && stored?.definition) || setDefinition(data, set);
      const status = progress(definition, seasonal ? seasonal.state.cards : stored?.cards ?? {});
      return { id: set.id, albumId: set.albumId, name: set.name, artKey: set.artKey, localizationKey: set.localizationKey,
        order: set.order, companionId: definition.companionId, collected: status.collected, required: status.required,
        complete: !!completion || status.complete, reward: definition.reward ?? set.reward, completion: completion ?? null,
        ...(cardDefinitions && { stickers: status.entries.map(card => ({ ...cardDefinitions.get(card.id), ...card })) }) };
    }));
    const readAlbums = () => Promise.all(albums.map(async album => ({ ...album,
      completion: seasonal ? null : await this.store.get(player, 'STICKER_ALBUM_REWARD#' + album.id) ?? null })));
    let [inventory, albumViews] = await Promise.all([readInventory(), readAlbums()]);
    if (!seasonal && !setId && data.independent && (inventory.some(set => set.complete && !set.completion) ||
      albumViews.some(album => !album.completion && inventory.some(set => set.albumId === album.id) &&
        inventory.filter(set => set.albumId === album.id).every(set => set.complete)))) {
      const definitions = sets.map(set => setDefinition(data, set));
      const result: ConfirmedStickers = { independent: true, packs: [], sets: definitions,
        albums: albums.map(album => ({ id: album.id, reward: album.reward ?? { energy: 0, yallaPoint: 0 },
          sets: definitions.filter(definition => sets.some(set => set.id === definition.id && set.albumId === album.id)) })) };
      await retry(async () => {
        const now = new Date(this.clock()).toISOString();
        const prepared = await prepareStickerGrant(this.store, player, 'collection-single-copy:' + version, result, now, true);
        if (!prepared.writes.length) return;
        const before = await readStickerWallet(this.store, player);
        const capacity = energyLimit(await loadEnergyCapacity(this.configs), before);
        const wallet = recharge(before, Date.parse(now), capacity);
        creditStickerRewards(wallet, prepared.receipt);
        if (wallet.energy >= capacity) wallet.energyRechargeAnchor = '0';
        wallet.version++;
        wallet.updatedAt = now;
        await this.store.commit(player, [...prepared.writes,
          { sk: 'WALLET', expectedVersion: before.version, value: walletSchema.parse(wallet) }]);
      });
      [inventory, albumViews] = await Promise.all([readInventory(), readAlbums()]);
    }
    return { catalogVersion: version, independent: data.independent ?? false, albums: albumViews, sets: inventory,
      ...(seasonal && { serverTime: seasonal.now, prestige: seasonal.state.prestige, season: seasonal.state.season ?? null }) };
  }

  private async seasonSnapshot(player: string, data: StickerCatalog) {
    return retry(async () => {
      const now = new Date(this.clock()).toISOString();
      const prepared = await prepareSeason(this.store, player, data, now);
      const { state, original, settlements, writes } = prepared;
      if (isDeepStrictEqual(state, original) || (!original && !state.season)) return { state, now };
      const sourceId = `season-transition:${original?.season?.id ?? 'none'}:${state.season?.id ?? 'none'}`;
      const receipt: StickerReceipt = { sourceId, packs: [], stickers: [], completions: [], seasonSettlements: settlements };
      awardSeasonCards(prepared, data, receipt, now);
      writes.push(prepared.save());
      if (settlements.length || receipt.completions.length || receipt.albumCompletions?.length) {
        const before = await readStickerWallet(this.store, player);
        const capacity = energyLimit(await loadEnergyCapacity(this.configs), before);
        const wallet = recharge(before, Date.parse(now), capacity);
        creditStickerRewards(wallet, receipt);
        if (wallet.energy >= capacity) wallet.energyRechargeAnchor = '0';
        wallet.version++;
        wallet.updatedAt = now;
        writes.push({ sk: 'WALLET', expectedVersion: before.version, value: walletSchema.parse(wallet) },
          { sk: pendingPrefix + sourceId, value: { version: 1, receipt } });
      }
      await this.store.commit(player, writes);
      return { state, now };
    });
  }

  async seen(principal: Principal, setId: string, stickerIds: string[], scope?: { seasonId: string | null; prestige: number }) {
    const player = await this.owner(principal);
    const { data } = await this.catalog();
    if (hasStartedSeason(data, this.clock())) return retry(async () => {
      const state = await this.store.get(player, seasonStateKey);
      if (!state || !scope || scope.seasonId !== (state.season?.id ?? null) || scope.prestige !== state.prestige)
        return { seen: [] };
      const seen = [...new Set(stickerIds)].filter(id =>
        data.stickers.some(card => card.id === id && card.setId === setId) && state.cards[id] && !state.cards[id].seenAt);
      for (const id of seen) state.cards[id].seenAt = new Date(this.clock()).toISOString();
      if (seen.length) await this.store.commit(player, [
        { sk: seasonStateKey, expectedVersion: state.version, value: { ...state, version: state.version + 1 } },
      ]);
      return { seen };
    });
    return retry(async () => {
      const sk = inventoryKey(setId);
      const stored = await this.store.get(player, sk) as Inventory | undefined;
      if (!stored) return { seen: [] };
      const seen = [...new Set(stickerIds)].filter(id => stored.cards[id] && !stored.cards[id]!.seenAt);
      if (seen.length) {
        const now = new Date(this.clock()).toISOString();
        const cards = { ...stored.cards };
        for (const id of seen) cards[id] = { ...cards[id]!, seenAt: now };
        await this.store.commit(player, [{ sk, expectedVersion: stored.version, value: { ...stored, cards, version: stored.version + 1 } }]);
      }
      return { seen };
    });
  }

  async pending(principal: Principal) {
    const player = await this.owner(principal);
    const catalog = await this.configs.load('sticker-catalog').catch(error => {
      if (error instanceof ApiError && error.code === 'GAME_CONFIG_UNAVAILABLE') return undefined;
      throw error;
    });
    if (catalog?.data.enabled && hasStartedSeason(catalog.data, this.clock())) await this.seasonSnapshot(player, catalog.data);
    // Read unclaimed rounds first. A claim racing this query may appear in both lists and can be safely replayed.
    const rounds = await this.store.list(player, journeyStickerPrefix, 20, false);
    const items = await this.store.list(player, pendingPrefix, 20, false);
    return { unclaimedJourneyRoundIds: rounds.map(row => row.roundId), receipts: items.map(item => item.receipt), limit: 20 };
  }

  async acknowledge(principal: Principal, sourceId: string) {
    const player = await this.owner(principal);
    return retry(async () => {
      const sk = pendingPrefix + sourceId;
      const item = await this.store.get(player, sk);
      if (item) await this.store.commit(player, [{ sk, expectedVersion: item.version, value: {}, delete: true }]);
      return { acknowledged: true };
    });
  }
}

export type StickerReceipt = {
  albumCompletions?: { albumId: string; reward: StickerCompletionReward; seasonId?: string; prestige?: number }[];
  season?: { id: string | null; prestige: number };
  seasonSettlements?: { seasonId: string; copies: number[]; reward: StickerCompletionReward }[];
  sourceId: string; packs: ConfirmedStickers['packs']; completions: Completion[];
  stickers: { id: string; setId: string; added: number; rarity?: number; artKey?: string; name?: string; localizationKey?: string; quantity: number; new: boolean; requiredQuantity: number; duplicates: number }[];
};

/** The caller commits these writes with its own source receipt and retries on conditional conflicts. */
export async function prepareStickerGrant(store: DropStore, player: string, sourceId: string,
  result: ConfirmedStickers, now: string, reconcile = false, configs?: ConfigSource): Promise<{ receipt: StickerReceipt; writes: Write[] }> {
  const previous = await store.get(player, stickerReceiptKey(sourceId));
  if (previous) {
    if (!isDeepStrictEqual(previous.result, result))
      throw new ApiError(409, 'STICKER_RECEIPT_CONFLICT');
    return { receipt: previous.receipt, writes: [] };
  }

  if (configs && !reconcile) {
    const { data } = await configs.load('sticker-catalog');
    if (hasStartedSeason(data, Date.parse(now))) {
      const prepared = await prepareSeason(store, player, data, now);
      const receipt: StickerReceipt = { sourceId, packs: result.packs, completions: [], stickers: [],
        seasonSettlements: prepared.settlements };
      awardSeasonCards(prepared, data, receipt, now);
      return { receipt, writes: [...prepared.writes, prepared.save(),
        { sk: stickerReceiptKey(sourceId), value: { version: 1, result, receipt } },
        { sk: pendingPrefix + sourceId, value: { version: 1, receipt } }] };
    }
  }

  const guardKey = 'STICKER_ALBUM_GRANT_VERSION';
  const guard = result.independent ? await store.get(player, guardKey) : undefined;
  const counts = new Map<string, number>();
  for (const pack of result.packs) for (const id of pack.stickerIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  const writes: Write[] = [];
  const receipt: StickerReceipt = { sourceId, packs: result.packs, completions: [], stickers: [] };
  const touched = new Set<string>();
  for (const snapshot of result.sets) {
    const sk = inventoryKey(snapshot.id);
    const [stored, completed] = await Promise.all([store.get(player, sk) as Promise<Inventory | undefined>,
      store.get(player, completionKey(snapshot.id))]);
    const definition = result.independent ? snapshot : stored?.definition ?? snapshot;
    const cards = { ...stored?.cards };
    for (const id of Object.keys(definition.required)) {
      const added = counts.get(id);
      if (!added) continue;
      if (touched.has(id)) throw new ApiError(409, 'STICKER_SET_DEFINITION_CHANGED');
      touched.add(id);
      const card = cards[id];
      const quantity = (card?.quantity ?? 0) + added;
      if (!Number.isSafeInteger(quantity)) throw new ApiError(409, 'STICKER_QUANTITY_LIMIT');
      cards[id] = { ...(card ?? { firstAcquiredAt: now }), quantity };
      const requiredQuantity = requiredCopies(definition, id);
      receipt.stickers.push({ id, setId: definition.id, added, quantity, ...result.cardDisplay?.[id],
        ...(result.rarities?.[id] && { rarity: result.rarities[id] }), new: !card,
        requiredQuantity: requiredCopies(definition, id), duplicates: Math.max(0, quantity - requiredStickerCopies) });
    }
    if (!reconcile && !Object.keys(definition.required).some(id => counts.has(id))) continue;
    if (!reconcile)
      writes.push({ sk, expectedVersion: stored?.version, value: { definition, cards, version: (stored?.version ?? 0) + 1 } });
    if (!completed && progress(definition, cards).complete) {
      const completion = { setId: definition.id, ...(result.independent ? { reward: definition.reward ?? snapshot.reward ?? { energy: 0, yallaPoint: 0 } }
        : { companionId: definition.companionId }), sourceId, completedAt: now };
      receipt.completions.push(completion);
      writes.push({ sk: completionKey(definition.id), value: { ...completion, definition, version: 1 } });
    }
  }
  if (touched.size !== counts.size || (!reconcile && !counts.size)) throw new ApiError(409, 'INVALID_CONFIRMED_STICKERS');

  if (result.independent) {
    receipt.albumCompletions = [];
    const completed = new Set(receipt.completions.map(row => row.setId));
    for (const album of result.albums ?? []) {
      if (!album.sets.length || (!reconcile && !album.sets.some(set => completed.has(set.id)))) continue;
      const sk = 'STICKER_ALBUM_REWARD#' + album.id;
      if (await store.get(player, sk)) continue;
      const marks = await Promise.all(album.sets.map(set => completed.has(set.id) || store.get(player, completionKey(set.id))));
      if (marks.every(Boolean)) {
        const grant = { albumId: album.id, reward: album.reward };
        receipt.albumCompletions.push(grant);
        writes.push({ sk, value: { ...grant, sourceId, completedAt: now, version: 1 } });
      }
    }
    if (reconcile && !receipt.completions.length && !receipt.albumCompletions.length)
      return { receipt, writes };
    // Serialize independent grants per player so distinct final sets cannot miss album completion.
    writes.push({ sk: guardKey, expectedVersion: guard?.version, value: { version: (guard?.version ?? 0) + 1 } });
  }
  if (!result.independent && receipt.completions.length) {
    const stored = await store.get(player, companionKey) as CompanionState | undefined;
    const current = stored ?? initialCompanions(now);
    const ownedIds = [...new Set([...current.ownedIds, ...receipt.completions.flatMap(row => row.companionId ? [row.companionId] : [])])];
    writes.push({ sk: companionKey, expectedVersion: stored?.version, value: {
      ...current, ownedIds, updatedAt: now, version: (stored?.version ?? 0) + 1,
    } });
  }
  writes.push({ sk: stickerReceiptKey(sourceId), value: { version: 1, result, receipt } },
    { sk: pendingPrefix + sourceId, value: { version: 1, receipt } });
  return { receipt, writes };
}

export async function prepareStickerGift(
  store: DropStore, configs: ConfigSource, sender: string, recipient: string, itemId: string, sourceId: string, now: string,
): Promise<{ writes: Write[]; quantity: number; setId: string }> {
  const { data } = await configs.load('sticker-catalog');
  const card = data.stickers.find(row => row.id === itemId);
  const albums = data.albums.filter(row => row.public);
  const sets = data.sets.filter(row => row.public && albums.some(album => album.id === row.albumId));
  const set = sets.find(row => row.id === card?.setId);
  if (!data.enabled || !data.independent || !card || !set) throw new ApiError(409, 'STICKER_GIFT_UNAVAILABLE');

  let debit: Write;
  let quantity: number;
  if (hasStartedSeason(data, Date.parse(now))) {
    const season = await prepareSeason(store, sender, data, now);
    if (!season.state.season || season.state.season.id !== season.original?.season?.id)
      throw new ApiError(409, 'STICKER_GIFT_SEASON_CHANGED');
    const owned = season.state.cards[itemId];
    if (!owned || owned.quantity < 2) throw new ApiError(409, 'STICKER_GIFT_NO_DUPLICATE');
    quantity = --owned.quantity;
    debit = season.save();
  } else {
    const sk = inventoryKey(set.id);
    const stored = await store.get(sender, sk) as Inventory | undefined;
    const owned = stored?.cards[itemId];
    if (!stored || !owned || owned.quantity < 2) throw new ApiError(409, 'STICKER_GIFT_NO_DUPLICATE');
    quantity = owned.quantity - 1;
    debit = { sk, expectedVersion: stored.version, value: { ...stored, version: stored.version + 1,
      cards: { ...stored.cards, [itemId]: { ...owned, quantity } } } };
  }

  const definitions = sets.map(row => setDefinition(data, row));
  const result: ConfirmedStickers = {
    independent: true, sets: [setDefinition(data, set)],
    albums: albums.map(album => ({ id: album.id, reward: album.reward ?? { energy: 0, yallaPoint: 0 },
      sets: definitions.filter(definition => sets.some(row => row.id === definition.id && row.albumId === album.id)) })),
    packs: [{ packId: 'gift', revision: 'gift', stickerIds: [itemId] }],
    cardDisplay: { [itemId]: { name: card.name, artKey: card.artKey, localizationKey: card.localizationKey } },
    rarities: { [itemId]: card.rarity },
  };
  const grant = await prepareStickerGrant(store, recipient, sourceId, result, now, false, configs);
  // The recipient gets the card directly, with the usual pending completion receipt.
  grant.receipt.packs = [];
  const writes = grant.writes.map(write => ({ ...write, owner: recipient }));
  if ([...grant.receipt.completions, ...(grant.receipt.albumCompletions ?? []), ...(grant.receipt.seasonSettlements ?? [])]
    .some(row => row.reward && (row.reward.energy > 0 || row.reward.yallaPoint > 0))) {
    const before = await readStickerWallet(store, recipient);
    const capacity = energyLimit(await loadEnergyCapacity(configs), before);
    const wallet = recharge(before, Date.parse(now), capacity);
    creditStickerRewards(wallet, grant.receipt);
    if (wallet.energy >= capacity) wallet.energyRechargeAnchor = '0';
    wallet.version++;
    wallet.updatedAt = now;
    writes.push({ sk: 'WALLET', owner: recipient, expectedVersion: before.version, value: walletSchema.parse(wallet) });
  }
  return { writes: [debit, ...writes], quantity, setId: set.id };
}

export function creditStickerRewards(wallet: Wallet, receipt: StickerReceipt | undefined) {
  for (const row of [...(receipt?.completions ?? []), ...(receipt?.albumCompletions ?? []), ...(receipt?.seasonSettlements ?? [])]) {
    if (!row.reward) continue;
    wallet.energy += row.reward.energy;
    wallet.yallaPoint += row.reward.yallaPoint;
  }
}
