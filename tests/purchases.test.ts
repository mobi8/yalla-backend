import { readFileSync } from 'node:fs';
import { DynamoDBDocumentClient, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/game-config.js';
import { createHandler } from '../src/handler.js';
import { newSave, type Wallet } from '../src/model.js';
import { DynamoPurchaseStore, PurchaseService, purchaseKey, type PurchaseRecord, type PurchaseStore } from '../src/purchases.js';
import type { PlayerService } from '../src/service.js';

const date = Date.parse('2026-12-02T12:00:00Z');
const playerId = '11111111-1111-4111-8111-111111111111';
const secret = 'test-secret-with-at-least-thirty-two-characters';
const seed = readFileSync(new URL('../config/dev/shop.json', import.meta.url), 'utf8');
const journey = readFileSync(new URL('../config/dev/journey.json', import.meta.url), 'utf8');
const event = (changes = {}) => ({ event: {
  id: 'event-1', type: 'NON_RENEWING_PURCHASE', app_user_id: playerId, product_id: 'energy_test_01',
  transaction_id: 'test-1', store: 'TEST_STORE', environment: 'SANDBOX', purchased_at_ms: date,
  event_timestamp_ms: date, price_in_purchased_currency: 0.99, currency: 'USD', ...changes,
} });

function setup(deployment = 'dev') {
  const records = new Map<string, PurchaseRecord>();
  const events = new Set<string>();
  let wallet = newSave(new Date(date).toISOString()).wallet;
  const store = {
    get: async (key: ReturnType<typeof purchaseKey>) => structuredClone(records.get(key.SK)),
    wallet: async (id: string) => id === playerId ? structuredClone(wallet) : undefined,
    hasEvent: async (id: string) => events.has(id),
    write: vi.fn<PurchaseStore['write']>(async (key, record, previous, changes, adjustment) => {
      if (records.get(key.SK)?.revision !== previous?.revision || (changes && changes.before.version !== wallet.version) ||
          (adjustment && events.has(adjustment.id))) return false;
      records.set(key.SK, structuredClone(record));
      if (changes) wallet = structuredClone(changes.after);
      if (adjustment) events.add(adjustment.id);
      return true;
    }),
  } satisfies PurchaseStore;
  const configs = parseConfig('shop', seed, 'dev');
  configs.data.products.find(row => row.internalProductId === 'gold_01')!.testStoreProductId = 'gold_test_01';
  const service = new PurchaseService(store, {
    load: async name => parseConfig(name, name === 'journey' ? journey : JSON.stringify({ schemaVersion: 1, environment: 'dev', version: configs.version, data: configs.data }), 'dev'),
  }, deployment, async () => secret, () => date);
  return { service, store, records, events, configs, wallet: () => wallet };
}

describe('RevenueCat fulfillment', () => {
  it('authenticates the webhook before parsing and scopes receipt queries to the authenticated player', async () => {
    const { service, records } = setup();
    const handler = createHandler({} as PlayerService, async () => ({ provider: 'guest', subject: 'owner' }),
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, service, async () => playerId);
    const request = { rawPath: '/webhooks/revenuecat', requestContext: { http: { method: 'POST' } }, body: JSON.stringify(event()) };
    expect((await handler({ ...request, body: 'bad-json', headers: { authorization: 'Bearer invalid' } })).statusCode).toBe(401);
    expect(records.size).toBe(0);
    expect((await handler({ ...request, headers: { Authorization: 'Bearer ' + secret } })).statusCode).toBe(200);
    const lookup = { rawPath: '/shop/purchase-status', requestContext: { http: { method: 'GET' } },
      queryStringParameters: { store: 'test', transactionId: 'test-1' } };
    expect(JSON.parse((await handler(lookup)).body)).toEqual({ status: 'GRANTED', walletVersion: 2 });
    expect(await service.status('22222222-2222-4222-8222-222222222222', lookup.queryStringParameters)).toEqual({ status: 'PROCESSING' });
  });

  it('credits ENERGY above 50 and GOLD to YallaPoint and stores the transaction metadata', async () => {
    const { service, wallet, records } = setup();
    await service.receive(event());
    await service.receive(event({ id: 'event-2', transaction_id: 'test-gold', product_id: 'gold_test_01' }));
    expect(wallet()).toMatchObject({ energy: 150, yallaPoint: 50000, energyRechargeAnchor: '0', version: 3 });
    expect([...records.values()][0]).toMatchObject({ playerId, transactionId: 'test-1', productId: 'energy_test_01',
      store: 'TEST_STORE', amount: 0.99, currency: 'USD', purchasedAt: date, status: 'GRANTED',
      environment: 'SANDBOX', rewardType: 'ENERGY', rewardAmount: 100, configVersion: 'shop-v1' });
  });

  it('deduplicates repeated and concurrent deliveries by transaction even with distinct event IDs', async () => {
    const { service, wallet } = setup();
    await Promise.all(Array.from({ length: 12 }, (_, i) => service.receive(event({ id: 'event-' + i }))));
    await service.receive(event());
    expect(wallet()).toMatchObject({ energy: 150, version: 2 });
  });

  it('retries after a failed Wallet write and keeps the first reserved Config version and reward', async () => {
    const { service, store, records, wallet, configs } = setup();
    const original = store.write.getMockImplementation()!;
    store.write.mockImplementation(async (...args) => {
      if (args[3]) throw new Error('DynamoDB unavailable');
      return original(...args);
    });
    await expect(service.receive(event())).rejects.toThrow('DynamoDB unavailable');
    expect(wallet().energy).toBe(50);
    expect([...records.values()][0]?.status).toBe('PROCESSING');
    configs.data.products[0]!.rewardAmount = 999;
    configs.version = 'shop-v2';
    store.write.mockImplementation(original);
    await service.receive(event());
    expect(wallet().energy).toBe(150);
  });

  it('rejects unmapped products, unknown users and sandbox transactions on production', async () => {
    const dev = setup();
    await expect(dev.service.receive(event({ product_id: 'unmapped' }))).rejects.toMatchObject({ status: 422 });
    await expect(dev.service.receive(event({ app_user_id: '22222222-2222-4222-8222-222222222222' }))).rejects.toMatchObject({ status: 404 });
    for (const changes of [{}, { store: 'APP_STORE' }, { environment: 'PRODUCTION' }]) {
      const prod = setup('prod');
      await expect(prod.service.receive(event(changes))).rejects.toMatchObject({ status: 403 });
      expect(prod.wallet().energy).toBe(50);
    }
    expect(dev.records.size).toBe(0);
  });

  it('does not grant on a failed event or cancellation and links refunds without debiting', async () => {
    const { service, wallet, records, events } = setup();
    await service.receive(event({ type: 'BILLING_ISSUE' }));
    await service.receive(event({ id: 'cancel', type: 'CANCELLATION', transaction_id: 'cancelled' }));
    await service.receive(event({ transaction_id: 'cancelled' }));
    expect(wallet().energy).toBe(50);
    await service.receive(event());
    const refund = event({ id: 'refund', type: 'CANCELLATION', event_timestamp_ms: date + 10, price_in_purchased_currency: -0.99 });
    await service.receive(refund);
    await service.receive(refund);
    expect(events).toEqual(new Set(['cancel', 'refund']));
    expect(wallet().energy).toBe(150);
    expect(records.get(purchaseKey('TEST_STORE', 'SANDBOX', 'test-1').SK)).toMatchObject({ status: 'REFUNDED', walletVersion: 2 });
  });

  it('commits the Wallet and receipt in one conditional DynamoDB transaction', async () => {
    const send = vi.fn(async (_command: TransactWriteCommand) => ({}));
    const store = new DynamoPurchaseStore({ send } as unknown as DynamoDBDocumentClient, 'PlayerTable');
    const { service, records, wallet } = setup();
    await service.receive(event());
    const key = purchaseKey('TEST_STORE', 'SANDBOX', 'test-1');
    const receipt = records.get(key.SK)!;
    const before = { ...wallet(), version: 1, energy: 50 };
    await store.write(key, receipt, { ...receipt, revision: 1, status: 'PROCESSING' }, { before, after: wallet() });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0].input.TransactItems).toMatchObject([
      { Put: { Item: { ...key, status: 'GRANTED' }, ConditionExpression: 'revision = :revision' } },
      { Put: { Item: { PK: 'PLAYER#' + playerId, SK: 'WALLET', energy: 150 }, ConditionExpression: '#version = :version' } },
    ]);
  });
});
