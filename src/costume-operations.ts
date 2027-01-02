import { z } from 'zod';
import { addedCostumeIds, costumeIds, costumeSlotPrefixes, legacyOutfitIds, retiredCostumeIds } from './costume-catalog.js';

export const wearableSlot = z.enum(['EYEWEAR', 'OUTFIT', 'HEAD', 'NECK', 'SHOES', 'BACK']);
export const costumeId = z.string().max(100).regex(/^camel_(?:hat|glasses|neck|outfit|back|shoes|tail)_[a-z0-9]+(?:_[a-z0-9]+)*$/);
const newIds: ReadonlySet<string> = new Set(addedCostumeIds);
const existingIds: ReadonlySet<string> = new Set(costumeIds);
export const requiresCostumeRegistration = (id: string) => newIds.has(id) ||
  (!existingIds.has(id) && costumeId.safeParse(id).success);

export function costumeSlot(id: string) {
  if (!costumeId.safeParse(id).success) return undefined;
  if (legacyOutfitIds.has(id)) return 'OUTFIT';
  return wearableSlot.options.find(slot => id.startsWith(costumeSlotPrefixes[slot]));
}

export const costumeIdentity = z.strictObject({
  slot: wearableSlot,
  englishName: z.string().trim().min(1).max(120).regex(/^[^<>{}\x00-\x1f]+$/),
});
export const costumeSettings = costumeIdentity.extend({
  enabled: z.boolean(),
  forSale: z.boolean(),
  rewardEnabled: z.boolean().optional(), // Accepted for existing published releases and rollback history.
  displayOrder: z.number().int().min(0).max(2147483647),
});
// Older config and inventory rows recorded the artwork slot, before OUTFIT and BACK were separate.
export function normalizeCostumeSlot(slot: string, id?: string | null) {
  if (slot === 'BODY') return id && costumeSlot(id) === 'BACK' ? 'BACK' : 'OUTFIT';
  if (slot === 'GLASS') return 'EYEWEAR';
  if (slot === 'FEET') return 'SHOES';
  return wearableSlot.options.find(value => value === slot);
}

export const costumeSettingsById = z.preprocess(input => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  return Object.fromEntries(Object.entries(input).flatMap(([id, row]) => {
    if (retiredCostumeIds.has(id) && row?.slot === 'TAIL') return [];
    return [[id, row && typeof row === 'object' && typeof row.slot === 'string'
      ? { ...row, slot: normalizeCostumeSlot(row.slot, id) } : row]];
  }));
}, z.record(costumeId, costumeSettings)
  .refine(rows => Object.entries(rows).every(([id, row]) => costumeSlot(id) === row.slot),
    'Costume registration slot does not match its ID.'));

type Operations = {
  costumes?: z.infer<typeof costumeSettingsById>;
  costumePrices?: Record<string, number>;
  removedCostumeIds?: readonly string[];
};

export function costumeRemoved(config: Operations, id: string) {
  return retiredCostumeIds.has(id) || config.removedCostumeIds?.includes(id) === true;
}

export function costumeEnabled(config: Operations, id: string) {
  if (costumeRemoved(config, id)) return false;
  const settings: Partial<Record<string, z.infer<typeof costumeSettings>>> = config.costumes ?? {};
  return settings[id]?.enabled ?? !requiresCostumeRegistration(id);
}

export function costumeSalePrices(config: Operations) {
  const settings: Partial<Record<string, z.infer<typeof costumeSettings>>> = config.costumes ?? {};
  return Object.fromEntries(Object.entries(config.costumePrices ?? {}).filter(([id]) => {
    if (costumeRemoved(config, id)) return false;
    const row = Object.hasOwn(settings, id) ? settings[id] : undefined;
    return row ? row.enabled && row.forSale : !requiresCostumeRegistration(id);
  }));
}

export function costumeRewardIssue(config: Operations, pool: readonly { itemId: string }[]) {
  const settings: Partial<Record<string, z.infer<typeof costumeSettings>>> = config.costumes ?? {};
  return pool.find(({ itemId }) => {
    // Previously published pools are migrated separately; keep legacy releases readable.
    if (retiredCostumeIds.has(itemId)) return itemId.startsWith('camel_tail_');
    if (config.removedCostumeIds?.includes(itemId)) return true;
    const row = settings[itemId];
    return row ? !row.enabled : requiresCostumeRegistration(itemId);
  })?.itemId;
}

export const costumeRegistrationSchema = z.strictObject({
  schemaVersion: z.literal(1),
  items: z.array(costumeIdentity.extend({ id: costumeId })).min(1).max(1000),
}).refine(({ items }) => new Set(items.map(item => item.id)).size === items.length &&
  items.every(item => !retiredCostumeIds.has(item.id) && requiresCostumeRegistration(item.id) && costumeSlot(item.id) === item.slot),
  'Registration must contain unique new Costume IDs with their authored slots.');

