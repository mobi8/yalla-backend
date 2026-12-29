import { z } from 'zod';
import { directStickerPackRewardSchema, rewardCatalogItemSchema, rewardCatalogTypes, stickerPackTypes } from './reward-catalog.js';

export const referralRewardTypes = [...rewardCatalogTypes, ...stickerPackTypes] as const;
export const defaultReferralBingoLines = 1;
export const maximumReferralBingoLines = 100;

export const referralTierId = z.uuid().transform(id => id.toLowerCase());
const tier = z.strictObject({
  id: referralTierId,
  requiredInvites: z.number().int().min(1).max(10000),
  rewards: z.array(z.union([rewardCatalogItemSchema, directStickerPackRewardSchema])).min(1).max(10)
    .refine(items => new Set(items.map(item => item.rewardType)).size === items.length, 'Duplicate reward ID'),
});

export const referralConfigSchema = z.strictObject({
  enabled: z.boolean(),
  requiredBingoLines: z.number().int().min(1).max(maximumReferralBingoLines).default(defaultReferralBingoLines),
  tiers: z.array(tier).max(100),
}).superRefine(({ enabled, tiers }, ctx) => {
  if (enabled && !tiers.length)
    ctx.addIssue({ code: 'custom', path: ['tiers'], message: 'Enabled referrals require at least one tier' });
  const ids = new Set<string>();
  const thresholds = new Set<number>();
  for (const [index, row] of tiers.entries()) {
    if (ids.has(row.id))
      ctx.addIssue({ code: 'custom', path: ['tiers', index, 'id'], message: 'Duplicate tier ID' });
    if (thresholds.has(row.requiredInvites))
      ctx.addIssue({ code: 'custom', path: ['tiers', index, 'requiredInvites'], message: 'Duplicate invite threshold' });
    ids.add(row.id);
    thresholds.add(row.requiredInvites);
  }
});

export const disabledReferral = { enabled: false, requiredBingoLines: defaultReferralBingoLines, tiers: [] };
