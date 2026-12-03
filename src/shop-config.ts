import { z } from 'zod';

export const shopStoreIdFields = { ios: 'iosProductId', android: 'androidProductId', test: 'testStoreProductId' } as const;
export const shopStoreSchema = z.enum(['ios', 'android', 'test']);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const optionalSku = z.union([z.literal(''), id]);
const product = z.strictObject({
  internalProductId: id,
  iosProductId: optionalSku,
  androidProductId: optionalSku,
  testStoreProductId: optionalSku,
  rewardType: z.enum(['ENERGY', 'GOLD']),
  rewardAmount: z.number().int().positive().max(2_147_483_647),
  imageKey: id,
  displayOrder: z.number().int().min(1).max(9999),
  active: z.boolean(),
  showBonus: z.boolean().default(false),
  bonusRate: z.number().int().nonnegative().default(0),
});

export const shopConfigSchema = z.strictObject({ products: z.array(product).max(200) }).superRefine(({ products }, context) => {
  for (const field of ['internalProductId', ...Object.values(shopStoreIdFields)] as const) {
    const seen = new Set<string>();
    products.forEach((row, index) => {
      const value = row[field];
      if (value && seen.has(value))
        context.addIssue({ code: 'custom', path: ['products', index, field], message: 'Product ID must be unique within this column.' });
      if (value) seen.add(value);
    });
  }
});

export function shopCatalog(data: z.infer<typeof shopConfigSchema>, store: z.infer<typeof shopStoreSchema>) {
  return data.products.filter(row => row.active).sort((a, b) =>
    a.displayOrder - b.displayOrder || a.internalProductId.localeCompare(b.internalProductId))
    .map(row => ({
      internalProductId: row.internalProductId,
      storeProductId: row[shopStoreIdFields[store]],
      rewardType: row.rewardType,
      rewardAmount: row.rewardAmount,
      imageKey: row.imageKey,
      showBonus: row.showBonus,
      bonusRate: row.bonusRate,
    }));
}
