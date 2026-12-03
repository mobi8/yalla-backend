import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/repository.js';
import { parseConfig, type ConfigSource } from '../src/game-config.js';
import { createHandler } from '../src/handler.js';
import type { PlayerService } from '../src/service.js';
import { shopCatalog, shopConfigSchema } from '../src/shop-config.js';

const seed = readFileSync(new URL('../config/dev/shop.json', import.meta.url), 'utf8');
const config = () => parseConfig('shop', seed, 'dev');

describe('Shop Config', () => {
  it('exposes twelve ordered products and only the selected store mapping', () => {
    const { data } = config();
    const test = shopCatalog(data, 'test');
    expect(test.filter(row => row.rewardType === 'ENERGY')).toHaveLength(6);
    expect(test.filter(row => row.rewardType === 'GOLD')).toHaveLength(6);
    expect(test.filter(row => row.storeProductId)).toEqual([
      { internalProductId: 'energy_01', storeProductId: 'energy_test_01', rewardType: 'ENERGY', rewardAmount: 100, imageKey: 'energy',
        showBonus: false, bonusRate: 0 },
    ]);
    expect(shopCatalog(data, 'ios').every(row => !row.storeProductId)).toBe(true);
    expect(shopCatalog(data, 'android').every(row => !row.storeProductId)).toBe(true);

    data.products[0]!.active = false;
    data.products[2]!.displayOrder = 1;
    expect(shopCatalog(data, 'test')[0]?.internalProductId).toBe('energy_03');
    expect(shopCatalog(data, 'test')).toHaveLength(11);
    expect(data.products[0]!.testStoreProductId).toBe('energy_test_01');
  });

  it('rejects duplicate internal and store IDs even on inactive rows, and invalid quantities', () => {
    for (const field of ['internalProductId', 'iosProductId', 'androidProductId', 'testStoreProductId'] as const) {
      const { data } = config();
      data.products[0]![field] = data.products[1]![field] = 'duplicate';
      data.products[1]!.active = false;
      expect(shopConfigSchema.safeParse(data).success).toBe(false);
    }
    for (const quantity of [0, -1, 1.5, 2_147_483_648]) {
      const { data } = config();
      data.products[0]!.rewardAmount = quantity;
      expect(shopConfigSchema.safeParse(data).success).toBe(false);
    }
  });

  it('defaults legacy fields and rejects invalid bonus values', () => {
    expect(config().data.products.every(row => !row.showBonus && row.bonusRate === 0)).toBe(true);
    for (const fields of [{ bonusRate: -1 }, { bonusRate: 1.5 }, { bonusRate: '10' }, { showBonus: 'true' }]) {
      const { data } = config();
      const products = [{ ...data.products[0], ...fields }, ...data.products.slice(1)];
      expect(shopConfigSchema.safeParse({ products }).success).toBe(false);
    }
  });

  it('serves versioned catalog data through the authenticated route', async () => {
    const load = vi.fn(async () => {
      const result = config();
      Object.assign(result.data.products[0]!, { showBonus: true, bonusRate: 25 });
      return result;
    });
    const authenticate = vi.fn(async () => ({ provider: 'guest' as const, subject: 'test-guest' }));
    const handler = createHandler({} as PlayerService, authenticate, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, { load } as unknown as ConfigSource);
    const event = { rawPath: '/shop/catalog', requestContext: { http: { method: 'GET' } },
      queryStringParameters: { store: 'test' } };
    expect(JSON.parse((await handler(event)).body)).toMatchObject({ version: 'shop-v1',
      products: [{ storeProductId: 'energy_test_01', showBonus: true, bonusRate: 25, rewardAmount: 100 }, ...Array.from({ length: 11 }, () => ({ storeProductId: '' }))] });
    expect(load).toHaveBeenCalledWith('shop');
    expect((await handler({ ...event, queryStringParameters: { store: 'unknown' } })).statusCode).toBe(400);
    authenticate.mockRejectedValueOnce(new ApiError(401, 'UNAUTHORIZED'));
    expect((await handler(event)).statusCode).toBe(401);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
