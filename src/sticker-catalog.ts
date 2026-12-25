import { z } from 'zod';

export const catalogId = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const label = z.string().min(1).max(128);
const weight = z.number().int().min(0).max(10000);
const rarity = z.number().int().min(1).max(6);
export const requiredStickerCopies = 1;
export const defaultCompanionId = 'camel';
export const companionKey = 'COMPANIONS';
export type CompanionState = { ownedIds: string[]; selectedId: string; version: number; updatedAt: string };

export function initialCompanions(now: string): CompanionState {
  return { ownedIds: [defaultCompanionId], selectedId: defaultCompanionId, version: 1, updatedAt: now };
}
const artwork = { name: label, artKey: label, localizationKey: label.optional() };
const ids = z.array(catalogId).max(900);
export const stickerSources = ['journey', 'daily-gifts', 'bingo', 'world'] as const;
export type StickerSource = typeof stickerSources[number];
export const stickerCompletionCurrencies = ['YallaPoint', 'Energy'] as const;
const packSchema = z.strictObject({
  ...artwork, id: catalogId, grade: z.enum(['BRONZE', 'SILVER', 'GOLD', 'PLATINUM']),
  revision: label, active: z.boolean(), cardCount: z.number().int().min(1).max(32),
  rarityWeights: z.array(weight).length(6), guaranteedSlots: z.number().int().min(0).max(32),
  minimumRarity: rarity, setIds: ids, stickerIds: ids, introductory: z.boolean(),
  allowDuplicates: z.boolean(), setWeights: z.record(catalogId, weight).optional(), cardWeights: z.record(catalogId, weight),
});
const completionReward = z.strictObject({
  energy: z.number().int().min(0).max(100000),
  yallaPoint: z.number().int().min(0).max(10000000),
});
export type StickerCompletionReward = z.infer<typeof completionReward>;
const catalogSchema = z.strictObject({
  independent: z.boolean().optional(), customRequirements: z.boolean().optional(),
  enabled: z.boolean(), skipWelcomeCostume: z.boolean(),
  companions: z.array(z.strictObject({ ...artwork, id: catalogId, active: z.boolean() })).max(101),
  albums: z.array(z.strictObject({ ...artwork, id: catalogId, public: z.boolean(), reward: completionReward.optional() })).max(20),
  sets: z.array(z.strictObject({
    ...artwork, id: catalogId, albumId: catalogId, companionId: catalogId,
    order: z.number().int().positive(), reward: completionReward.optional(), public: z.boolean(), supplyEnabled: z.boolean(),
  })).max(100),
  stickers: z.array(z.strictObject({
    ...artwork, id: catalogId, setId: catalogId, rarity, supplyEnabled: z.boolean().optional(), weight: weight.optional(), requiredQuantity: z.number().int().min(1).max(99),
  })).max(900),
  packs: z.array(packSchema).max(40),
});

export type StickerCatalog = z.infer<typeof catalogSchema>;
export type StickerPack = z.infer<typeof packSchema>;
export function stickerWeight(pack: StickerPack, card: StickerCatalog['stickers'][number]) {
  return (card.weight ?? 1) * (pack.cardWeights[card.id] ?? 1) * (pack.setWeights?.[card.setId] ?? 1);
}
export function eligibleCards(catalog: StickerCatalog, pack: StickerPack) {
  const active = new Set(catalog.sets.filter(set => set.supplyEnabled).map(set => set.id));
  return catalog.stickers.filter(card => active.has(card.setId) && card.supplyEnabled !== false &&
    (pack.setIds.includes(card.setId) || pack.stickerIds.includes(card.id)) &&
    pack.rarityWeights[card.rarity - 1]! > 0 && stickerWeight(pack, card) > 0);
}

export const stickerCatalogSchema = catalogSchema.superRefine((catalog, ctx) => {
  const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  for (const key of ['companions', 'albums', 'sets', 'stickers', 'packs'] as const) {
    const rows = catalog[key];
    if (new Set(rows.map(row => row.id)).size !== rows.length) issue(key, 'Duplicate ID');
  }
  const companions = new Map(catalog.companions.map(row => [row.id, row]));
  const albums = new Map(catalog.albums.map(row => [row.id, row]));
  const sets = new Map(catalog.sets.map(row => [row.id, row]));
  const stickers = new Map(catalog.stickers.map(row => [row.id, row]));
  if (!companions.get(defaultCompanionId)?.active) issue('companions', 'Active Camel is required');
  if (new Set(catalog.sets.map(set => set.companionId)).size !== catalog.sets.length)
    issue('sets', 'Each set must grant a distinct Companion');
  for (const set of catalog.sets) {
    if (!albums.has(set.albumId) || set.companionId === defaultCompanionId || !companions.has(set.companionId))
      issue('sets', `Invalid album or Companion for ${set.id}`);
    if (catalog.stickers.filter(card => card.setId === set.id).length !== 9)
      issue('sets', `${set.id} must contain nine cards`);
  }
  if (catalog.stickers.some(card => !sets.has(card.setId))) issue('stickers', 'Unknown set');
  for (const pack of catalog.packs) {
    if ([...pack.setIds, ...Object.keys(pack.setWeights ?? {})].some(id => !sets.has(id)) || [...pack.stickerIds, ...Object.keys(pack.cardWeights)].some(id => !stickers.has(id)))
      issue('packs', `Unknown pool reference in ${pack.id}`);
    if (pack.guaranteedSlots > pack.cardCount || !pack.rarityWeights.some(Boolean))
      issue('packs', `Invalid slots or rarity weights in ${pack.id}`);
    if (!pack.active) continue;
    const pool = eligibleCards(catalog, pack);
    const guaranteed = pool.filter(card => card.rarity >= pack.minimumRarity);
    if (pool.reduce((sum, card) => sum + stickerWeight(pack, card), 0) >= 2 ** 48)
      issue('packs', `Card weight totals exceed the draw limit in ${pack.id}`);
    if (!pool.length || (pack.guaranteedSlots > 0 && !guaranteed.length) ||
        (!pack.allowDuplicates && (pool.length < pack.cardCount || guaranteed.length < pack.guaranteedSlots)))
      issue('packs', `Pool cannot fulfill ${pack.id}`);
  }
  if (catalog.independent && catalog.sets.filter(set => set.supplyEnabled || set.public).length > 22)
    issue('sets', 'Independent album exceeds the transaction budget');
});

// Read old published documents during rollout without retaining or executing removed policies.
export function withoutStickerAddons(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { journeyPacks: _journey, sourcePolicies: _sources, ...catalog } = value as Record<string, unknown>;
  return catalog;
}
