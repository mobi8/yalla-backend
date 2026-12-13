import { energyLimit } from './star-rules.js';
import { loadEnergyCapacity } from './game-config.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { recharge } from './drop-economy.js';
import type { ConfigSource } from './game-config.js';
import { walletSchema, type Wallet } from './model.js';
import { ApiError, decodeWallet, encodeWallet, playerKey } from './repository.js';
import { shopStoreIdFields, shopStoreSchema } from './shop-config.js';

const transactionId = z.string().min(1).max(200).regex(/^[^\x00-\x1F\x7F]+$/);
const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);
const envelope = z.object({ event: z.object({ type: z.string() }).passthrough() });
const eventSchema = z.object({
  id: transactionId, type: z.enum(['NON_RENEWING_PURCHASE', 'CANCELLATION', 'REFUND_REVERSED']),
  app_user_id: z.uuid(), transaction_id: transactionId, product_id: z.string().min(1).max(100),
  store: z.enum(['TEST_STORE', 'APP_STORE', 'PLAY_STORE']), environment: z.enum(['SANDBOX', 'PRODUCTION']),
  purchased_at_ms: timestamp, event_timestamp_ms: timestamp,
  price_in_purchased_currency: z.number().nullable().optional(), currency: z.string().regex(/^[A-Z]{3}$/).nullable().optional(),
  cancel_reason: z.string().max(100).optional(),
});
type Event = z.infer<typeof eventSchema>;
type PurchaseStatus = 'PROCESSING' | 'GRANTED' | 'CANCELLED' | 'REFUNDED';
export interface PurchaseRecord {
  playerId: string; transactionId: string; productId: string; store: Event['store']; environment: Event['environment'];
  amount: number | null; currency: string | null; purchasedAt: number; status: PurchaseStatus; revision: number;
  rewardType?: 'ENERGY' | 'GOLD'; rewardAmount?: number; configVersion?: string; walletVersion?: number;
  adjustmentAt?: number;
}
const stores = { TEST_STORE: 'test', APP_STORE: 'ios', PLAY_STORE: 'android' } as const;
const hash = (value: string) => createHash('sha256').update(value).digest();
export const PURCHASE_PARTITION = 'SYSTEM#PURCHASES';
export const purchaseKey = (store: Event['store'], environment: Event['environment'], id: string) => ({
  PK: PURCHASE_PARTITION, SK: 'TX#' + hash(JSON.stringify([store, environment, id])).toString('hex'),
});
const eventKey = (id: string) => ({ PK: 'SYSTEM#PURCHASE_EVENTS', SK: hash(id).toString('hex') });

export interface PurchaseStore {
  get(key: ReturnType<typeof purchaseKey>): Promise<PurchaseRecord | undefined>;
  wallet(playerId: string): Promise<Wallet | undefined>;
  hasEvent(id: string): Promise<boolean>;
  write(key: ReturnType<typeof purchaseKey>, next: PurchaseRecord, previous?: PurchaseRecord,
    wallet?: { before: Wallet; after: Wallet }, adjustment?: Event): Promise<boolean>;
}

export class DynamoPurchaseStore implements PurchaseStore {
  constructor(private client: DynamoDBDocumentClient, private table: string) {}
  private async read(key: ReturnType<typeof purchaseKey>) {
    return (await this.client.send(new GetCommand({ TableName: this.table, Key: key, ConsistentRead: true }))).Item;
  }
  async get(key: ReturnType<typeof purchaseKey>) {
    const item = await this.read(key);
    if (!item) return undefined;
    const { PK, SK, ...record } = item;
    return record as PurchaseRecord;
  }
  async hasEvent(id: string) { return !!await this.read(eventKey(id)); }
  async wallet(playerId: string) {
    const [profile, wallet] = await Promise.all([this.read(playerKey(playerId, 'PROFILE')), this.read(playerKey(playerId, 'WALLET'))]);
    return profile?.playerId === playerId && wallet ? decodeWallet(wallet) : undefined;
  }
  async write(key: ReturnType<typeof purchaseKey>, next: PurchaseRecord, previous?: PurchaseRecord,
    wallet?: { before: Wallet; after: Wallet }, adjustment?: Event) {
    const writes: NonNullable<TransactWriteCommandInput['TransactItems']> = [{ Put: {
      TableName: this.table, Item: { ...key, ...next },
      ...(previous ? { ConditionExpression: 'revision = :revision', ExpressionAttributeValues: { ':revision': previous.revision } }
        : { ConditionExpression: 'attribute_not_exists(PK)' }),
    } }];
    if (wallet) writes.push({ Put: {
      TableName: this.table, Item: { ...playerKey(next.playerId, 'WALLET'), ...encodeWallet(wallet.after) },
      ConditionExpression: '#version = :version', ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':version': wallet.before.version },
    } });
    if (adjustment) writes.push({ Put: {
      TableName: this.table, Item: { ...eventKey(adjustment.id), linkedPurchase: key.SK, ...adjustment },
      ConditionExpression: 'attribute_not_exists(PK)',
    } });
    try { await this.client.send(new TransactWriteCommand({ TransactItems: writes })); return true; }
    catch (error) {
      const conflict = error as { name?: string; CancellationReasons?: { Code?: string }[] };
      if (conflict.name === 'TransactionCanceledException' && conflict.CancellationReasons?.some(
        reason => reason.Code === 'ConditionalCheckFailed' || reason.Code === 'TransactionConflict')) return false;
      throw error;
    }
  }
}

export function revenueCatSecret(parameter: string) {
  const ssm = new SSMClient({});
  let cached: { value: string; until: number } | undefined;
  return async () => {
    if (cached && cached.until > Date.now()) return cached.value;
    if (!parameter) throw new ApiError(503, 'PURCHASE_WEBHOOK_NOT_CONFIGURED');
    const result = await ssm.send(new GetParameterCommand({ Name: parameter, WithDecryption: true }),
      { abortSignal: AbortSignal.timeout(3000) });
    const value = result.Parameter?.Value;
    if (!value || value.length < 32) throw new ApiError(503, 'PURCHASE_WEBHOOK_NOT_CONFIGURED');
    cached = { value, until: Date.now() + 60_000 };
    return value;
  };
}

export class PurchaseService {
  constructor(private store: PurchaseStore, private configs: ConfigSource, private deployment: string,
    private secret: () => Promise<string>, private clock = Date.now) {}

  async authenticate(authorization?: string) {
    if (!authorization || authorization.length > 5000) throw new ApiError(401, 'UNAUTHENTICATED');
    if (!timingSafeEqual(hash(authorization), hash('Bearer ' + await this.secret())))
      throw new ApiError(401, 'UNAUTHENTICATED');
  }

  async receive(input: unknown) {
    const type = envelope.safeParse(input);
    if (!type.success) throw new ApiError(400, 'INVALID_WEBHOOK');
    const raw = type.data.event;
    if (!['NON_RENEWING_PURCHASE', 'CANCELLATION', 'REFUND_REVERSED'].includes(raw.type)) return { ignored: true };
    const parsed = eventSchema.safeParse(raw);
    if (!parsed.success) throw new ApiError(400, 'INVALID_PURCHASE_EVENT');
    const e = parsed.data;
    if (!this.allowed(e.store, e.environment)) throw new ApiError(403, 'PURCHASE_ENVIRONMENT_MISMATCH');
    const key = purchaseKey(e.store, e.environment, e.transaction_id);
    const base: PurchaseRecord = {
      playerId: e.app_user_id, transactionId: e.transaction_id, productId: e.product_id, store: e.store,
      environment: e.environment, amount: e.price_in_purchased_currency ?? null, currency: e.currency ?? null,
      purchasedAt: e.purchased_at_ms, status: 'PROCESSING', revision: 1,
    };
    const purchase = e.type === 'NON_RENEWING_PURCHASE';
    for (let attempt = 0; attempt < 8; attempt++) {
      const previous = await this.store.get(key);
      if (previous && (previous.playerId !== base.playerId || previous.productId !== base.productId))
        throw new ApiError(409, 'PURCHASE_IDENTITY_MISMATCH');
      if (purchase && previous?.status === 'GRANTED') return { status: previous.status };
      if (purchase && previous && previous.status !== 'PROCESSING') return { status: previous.status };
      if (!purchase && await this.store.hasEvent(e.id)) return { status: previous?.status };
      const before = await this.store.wallet(base.playerId);
      if (!before) throw new ApiError(404, 'PLAYER_NOT_FOUND');

      if (!purchase) {
        const next = { ...(previous ?? base), revision: (previous?.revision ?? 0) + 1 };
        // Keep the immutable Wallet receipt and apply only the latest adjustment to the display status.
        if ((next.adjustmentAt ?? -1) <= e.event_timestamp_ms) {
          next.adjustmentAt = e.event_timestamp_ms;
          next.status = e.type === 'REFUND_REVERSED' && next.walletVersion ? 'GRANTED' :
            e.cancel_reason === 'CUSTOMER_SUPPORT' || (e.price_in_purchased_currency ?? 0) < 0 ? 'REFUNDED' : 'CANCELLED';
        }
        if (await this.store.write(key, next, previous, undefined, e)) return { status: next.status };
        continue;
      }

      if (!previous) {
        const config = await this.configs.load('shop');
        const product = config.data.products.find(row => row[shopStoreIdFields[stores[e.store]]] === e.product_id);
        if (!product) throw new ApiError(422, 'PURCHASE_PRODUCT_NOT_FOUND');
        // Keep inactive mappings for delayed delivery. Pin the version and amount before attempting a Wallet write.
        const reserved = { ...base, rewardType: product.rewardType, rewardAmount: product.rewardAmount, configVersion: config.version };
        if (!await this.store.write(key, reserved)) continue;
        continue;
      }

      const now = this.clock();
      const capacity = energyLimit(await loadEnergyCapacity(this.configs),before);
      const after = recharge(before, now, capacity);
      const reward = previous.rewardAmount;
      if (!reward || !previous.rewardType) throw new Error('Incomplete purchase reservation');
      if (previous.rewardType === 'ENERGY') {
        after.energy += reward;
        if (after.energy >= capacity) after.energyRechargeAnchor = '0';
      } else after.yallaPoint += reward;
      after.updatedAt = new Date(now).toISOString();
      after.version++;
      if (!walletSchema.safeParse(after).success) throw new ApiError(503, 'PURCHASE_BALANCE_LIMIT');
      const granted = { ...previous, revision: previous.revision + 1, status: 'GRANTED' as const, walletVersion: after.version };
      if (await this.store.write(key, granted, previous, { before, after })) return { status: granted.status };
      await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1)));
    }
    throw new ApiError(503, 'PURCHASE_RETRY');
  }

  async status(playerId: string, input: unknown) {
    const parsed = z.object({ transactionId, store: shopStoreSchema }).safeParse(input);
    if (!parsed.success) throw new ApiError(400, 'INVALID_PURCHASE_QUERY');
    const store = ({ test: 'TEST_STORE', ios: 'APP_STORE', android: 'PLAY_STORE' } as const)[parsed.data.store];
    const environment = this.deployment === 'prod' ? 'PRODUCTION' : 'SANDBOX';
    if (!this.allowed(store, environment)) throw new ApiError(403, 'PURCHASE_ENVIRONMENT_MISMATCH');
    const record = await this.store.get(purchaseKey(store, environment, parsed.data.transactionId));
    if (!record || record.playerId !== playerId) return { status: 'PROCESSING' };
    return { status: record.status, walletVersion: record.walletVersion ?? null };
  }

  private allowed(store: Event['store'], environment: Event['environment']) {
    if (this.deployment === 'dev') return environment === 'SANDBOX';
    return this.deployment === 'prod' && environment === 'PRODUCTION' && store !== 'TEST_STORE';
  }
}
