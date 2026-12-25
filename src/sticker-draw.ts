import { requiredStickerCopies, eligibleCards, stickerWeight, type StickerCatalog, type StickerPack, type StickerCompletionReward } from './sticker-catalog.js';

export type SetDefinition = {
  id: string; companionId: string; reward?: StickerCompletionReward; required: Record<string, number>; customRequirements?: true;
};
export type ConfirmedPack = { packId: string; revision: string; stickerIds: string[]; grade?: StickerPack['grade']; boxIndex?: number;
  name?: string; artKey?: string; localizationKey?: string };

export type ConfirmedStickers = { packs: ConfirmedPack[]; sets: SetDefinition[]; independent?: true; rarities?: Record<string, number>;
  cardDisplay?: Record<string, { artKey: string; name: string; localizationKey?: string }>;
  albums?: { id: string; reward: StickerCompletionReward; sets: SetDefinition[] }[];
};

export function setDefinition(catalog: StickerCatalog, set: StickerCatalog['sets'][number]): SetDefinition {
  return { id: set.id, companionId: set.companionId, ...(catalog.independent && { reward: set.reward ?? { energy: 0, yallaPoint: 0 } }), ...(catalog.customRequirements && { customRequirements: true as const }), required: Object.fromEntries(
    catalog.stickers.filter(card => card.setId === set.id).map(card => [card.id, catalog.customRequirements ? card.requiredQuantity : requiredStickerCopies])) };
}

function weighted<T>(items: readonly T[], weight: (item: T) => number, roll: (max: number) => number): T {
  const total = items.reduce((sum, item) => sum + weight(item), 0);
  let ticket = roll(total);
  if (!Number.isInteger(ticket) || ticket < 0 || ticket >= total) throw new RangeError('INVALID_STICKER_ROLL');
  return items.find(item => (ticket -= weight(item)) < 0)!;
}

/** Draw constrained slots first so unrestricted draws cannot exhaust a no-duplicates guarantee. */
export function compileStickerPack(catalog: StickerCatalog, pack: StickerPack) {
  if (!pack.active) throw new RangeError('STICKER_PACK_INACTIVE');
  const eligible = eligibleCards(catalog, pack);
  const normal = [...new Set(eligible.map(card => card.rarity))].map(rarity => ({
    rarity, cards: eligible.filter(card => card.rarity === rarity),
  }));
  const guaranteed = normal.filter(group => group.rarity >= pack.minimumRarity);
  return (roll: (max: number) => number): ConfirmedPack => {
    const seen = new Set<string>();
    const stickerIds = Array.from({ length: pack.cardCount }, (_, slot) => {
      const groups = slot < pack.guaranteedSlots ? guaranteed : normal;
      const candidates = pack.allowDuplicates ? groups : groups
        .map(group => ({ ...group, cards: group.cards.filter(card => !seen.has(card.id)) }))
        .filter(group => group.cards.length);
      const group = weighted(candidates, value => pack.rarityWeights[value.rarity - 1]!, roll);
      const card = weighted(group.cards, value => stickerWeight(pack, value), roll);
      seen.add(card.id);
      return card.id;
    });
    return { packId: pack.id, revision: pack.revision, grade: pack.grade, stickerIds,
      ...(pack.name !== pack.grade && { name: pack.name }),
      ...(pack.artKey !== 'camel-placeholder' && { artKey: pack.artKey }),
      ...(pack.localizationKey && pack.localizationKey !== `sticker-album.${pack.id}.name` &&
        { localizationKey: pack.localizationKey }) };
  };
}

export function drawStickerPack(catalog: StickerCatalog, pack: StickerPack, roll: (max: number) => number): ConfirmedPack {
  return compileStickerPack(catalog, pack)(roll);
}

export const journeyStickerPrefix = 'JOURNEY#STICKER_PACKS#';

export function drawRewardStickers(catalog: StickerCatalog, configured: readonly string[][],
  roll: (max: number) => number): ConfirmedStickers | undefined {
  const draws = new Map<string, ReturnType<typeof compileStickerPack>>();
  const packs = configured.flatMap((packIds, boxIndex) => packIds.map(packId => {
    let draw = draws.get(packId);
    if (!draw) {
      draw = compileStickerPack(catalog, catalog.packs.find(row => row.id === packId)!);
      draws.set(packId, draw);
    }
    return { ...draw(roll), boxIndex };
  }));
  if (!packs.length) return undefined;
  const ids = new Set(packs.flatMap(pack => pack.stickerIds));
  const setIds = new Set(catalog.stickers.filter(card => ids.has(card.id)).map(card => card.setId));
  return { packs, sets: catalog.sets.filter(set => setIds.has(set.id)).map(set => setDefinition(catalog, set)),
    ...(catalog.independent && { independent: true as const,
      rarities: Object.fromEntries(catalog.stickers.filter(card => ids.has(card.id)).map(card => [card.id, card.rarity])),
      cardDisplay: Object.fromEntries(catalog.stickers.filter(card => ids.has(card.id) && card.artKey !== 'camel-placeholder')
        .map(card => [card.id, { name: card.name, artKey: card.artKey, ...(card.localizationKey && { localizationKey: card.localizationKey }) }])),
      albums: catalog.albums.filter(album => album.public && catalog.sets.some(set => set.albumId === album.id && setIds.has(set.id)))
        .map(album => ({ id: album.id, reward: album.reward ?? { energy: 0, yallaPoint: 0 },
          sets: catalog.sets.filter(set => set.albumId === album.id && set.public).map(set => setDefinition(catalog, set)) })) }) };
}
