import { z } from 'zod';
import { rewardCatalogItemSchema, directStickerPackRewardSchema, stickerPackTypes, rewardCatalogTypes } from './reward-catalog.js';

export const dailyGiftRewardTypes = [...rewardCatalogTypes, ...stickerPackTypes] as const;
const days = z.array(z.array(z.union([rewardCatalogItemSchema, directStickerPackRewardSchema])).min(1).max(4)
  .refine(items => new Set(items.map(item => item.rewardType)).size === items.length, 'Duplicate reward type')).length(7);
const special = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).refine(id => id !== 'default'),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  days,
});

export const dailyGiftsConfigSchema = z.strictObject({
  defaultDays: days,
  specials: z.array(special).max(100),
}).superRefine(({ specials }, ctx) => {
  const ids = new Set<string>();
  const sorted = specials.map((set, index) => ({ ...set, index }))
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
  let latestEnd = '';
  for (const set of sorted) {
    if (ids.has(set.id)) ctx.addIssue({ code: 'custom', path: ['specials', set.index, 'id'], message: 'Duplicate set ID' });
    ids.add(set.id);
    if (set.endDate < set.startDate) {
      ctx.addIssue({ code: 'custom', path: ['specials', set.index, 'endDate'], message: 'End date precedes start date' });
      continue;
    }
    if (set.startDate <= latestEnd) {
      ctx.addIssue({ code: 'custom', path: ['specials', set.index, 'startDate'], message: 'Overlapping UTC reward periods' });
    }
    if (set.endDate > latestEnd) latestEnd = set.endDate;
  }
});

export function dailyGiftSet(config: z.infer<typeof dailyGiftsConfigSchema>, utcDate: string) {
  return config.specials.find(set => set.startDate <= utcDate && utcDate <= set.endDate) ??
    { id: 'default', days: config.defaultDays };
}
