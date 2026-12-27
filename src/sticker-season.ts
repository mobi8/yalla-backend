import type { DropStore, Write } from './drop.js';
import type { StickerCatalog, StickerSeason } from './sticker-catalog.js';
import type { StickerReceipt } from './sticker-service.js';
import { ApiError } from './repository.js';

export const seasonStateKey = 'STICKER_SEASON_STATE';
type SeasonCard = { quantity: number; rarity: number; firstAcquiredAt: string; seenAt?: string };
type State = {
  version: number;
  season?: StickerSeason;
  prestige: number;
  cards: Record<string, SeasonCard>;
  completed: Record<string, StickerReceipt['completions'][number]>;
  duplicates: number[];
};
type Settlement = NonNullable<StickerReceipt['seasonSettlements']>[number];

export function hasStartedSeason(catalog: StickerCatalog, now: number): boolean {
  return catalog.seasons?.some(season => Date.parse(season.startsAt) <= now) ?? false;
}

export async function prepareSeason(store: DropStore, player: string, catalog: StickerCatalog, now: string) {
  const original = await store.get(player, seasonStateKey) as State | undefined;
  const state: State = original ? structuredClone(original) : {
    version: 0, prestige: 0, cards: {}, completed: {}, duplicates: Array(6).fill(0),
  };
  const ms = Date.parse(now);
  const seasons = catalog.seasons ?? [];
  const writes: Write[] = [];
  const settlements: Settlement[] = [];
  const active = seasons.find(season => Date.parse(season.startsAt) <= ms && ms < Date.parse(season.endsAt));
  // Keep the last published policy in the player row so a closed season is still refundable.
  if (state.season) state.season = seasons.find(season => season.id === state.season!.id) ?? state.season;
  const ending = state.season;
  if (ending && ms >= Date.parse(ending.endsAt)) {
    const copies = state.duplicates.slice();
    for (const card of Object.values(state.cards)) copies[card.rarity - 1]! += card.quantity;
    const energy = copies.reduce((sum, count, i) => sum + count * ending.refundEnergyByRarity[i]!, 0);
    if (!Number.isSafeInteger(energy)) throw new ApiError(409, 'STICKER_REFUND_LIMIT');
    const settlement = { seasonId: ending.id, copies, reward: { energy, yallaPoint: 0 } };
    settlements.push(settlement);
    writes.push({ sk: `STICKER_SEASON_REFUND#${ending.id}`, value: { ...settlement, version: 1, settledAt: now } });
    delete state.season;
    state.cards = {};
    state.completed = {};
    state.duplicates = Array(6).fill(0);
    state.prestige = 0;
  }
  if (!state.season && active) state.season = active;
  return {
    original, state, settlements, writes,
    save: (): Write => ({ sk: seasonStateKey, expectedVersion: original?.version,
      value: { ...state, version: (original?.version ?? 0) + 1 } }),
  };
}

export function awardSeasonCards(
  prepared: Awaited<ReturnType<typeof prepareSeason>>, catalog: StickerCatalog, receipt: StickerReceipt, now: string,
) {
  const { state, writes } = prepared;
  const album = catalog.albums.find(row => row.public)!;
  const sets = catalog.sets.filter(row => row.public && row.albumId === album.id);
  const cards = new Map(catalog.stickers.map(card => [card.id, card]));
  const setById = new Map(sets.map(set => [set.id, set]));
  const setCards = new Map(sets.map(set => [set.id, catalog.stickers.filter(card => card.setId === set.id)]));
  const seen = new Map<string, StickerReceipt['stickers'][number]>();

  function finish(setId: string) {
    if (!state.season || state.completed[setId] || !setCards.get(setId)?.every(card => state.cards[card.id])) return;
    const completion = { setId, sourceId: receipt.sourceId, completedAt: now,
      reward: setById.get(setId)?.reward ?? { energy: 0, yallaPoint: 0 } };
    state.completed[setId] = completion;
    receipt.completions.push(completion);
    if (Object.keys(state.completed).length !== sets.length) return;
    const completed = { albumId: album.id, reward: album.reward ?? { energy: 0, yallaPoint: 0 },
      seasonId: state.season.id, prestige: state.prestige };
    (receipt.albumCompletions ??= []).push(completed);
    writes.push({ sk: `STICKER_SEASON_ALBUM#${state.season.id}#${state.prestige}`,
      value: { ...completed, version: 1, completedAt: now, sourceId: receipt.sourceId, sets: state.completed } });
    for (const card of Object.values(state.cards)) state.duplicates[card.rarity - 1]! += card.quantity - 1;
    state.prestige++;
    state.cards = {};
    state.completed = {};
  }

  // Between seasons, packs accumulate without completion rewards. Evaluate those cards on restart.
  for (const set of sets) finish(set.id);
  for (const pack of receipt.packs) for (const id of pack.stickerIds) {
    const definition = cards.get(id);
    if (!definition || !setById.has(definition.setId)) throw new ApiError(409, 'INVALID_CONFIRMED_STICKERS');
    const previous = state.cards[id];
    const quantity = (previous?.quantity ?? 0) + 1;
    const rarity = previous?.rarity ?? definition.rarity;
    state.cards[id] = { ...(previous ?? { firstAcquiredAt: now }), rarity, quantity };
    const key = `${state.prestige}:${id}`;
    const prior = seen.get(key);
    seen.set(key, { id, setId: definition.setId, rarity, artKey: definition.artKey, name: definition.name,
      localizationKey: definition.localizationKey, added: (prior?.added ?? 0) + 1,
      quantity, new: prior?.new ?? !previous, requiredQuantity: 1, duplicates: quantity - 1 });
    finish(definition.setId);
  }
  receipt.stickers = [...seen.values()];
  receipt.season = { id: state.season?.id ?? null, prestige: state.prestige };
}
