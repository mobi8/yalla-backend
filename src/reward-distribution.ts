import { energyLimit } from './star-rules.js';
import { friendCode, friendCodeKey } from './friends.js';
import { GetCommand, QueryCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { recharge } from './drop-economy.js';
import { loadEnergyCapacity, type ConfigSource } from './game-config.js';
import { walletSchema } from './model.js';
import { ApiError, decodeWallet, encodeWallet, playerKey } from './repository.js';

export const rewardId = z.uuid();
const historyPK = 'SYSTEM#REWARD_DISTRIBUTION';
const pendingPrefix = 'REWARD#PENDING#';
const assignmentKey = (player: string, id: string) => playerKey(player, 'REWARD#ASSIGNMENT#' + id);
const reward = z.strictObject({ type: z.literal('ENERGY'), amount: z.number().int().min(1).max(2147483647) });
const target = z.strictObject({ type: z.literal('PLAYER'), playerId: z.uuid() });
const send = z.strictObject({
  action: z.literal('sendReward'), requestId: rewardId, target, reward,
  title: z.string().trim().min(1).max(120), message: z.string().trim().min(1).max(500),
  expiresAt: z.iso.datetime(), operator: z.string().trim().min(1).max(2048),
});
const inputSchema = z.discriminatedUnion('action', [
  send, z.strictObject({ action: z.literal('lookupRewardPlayer'), playerId: z.uuid().optional(), friendCode: friendCode.optional() })
    .refine(value => Boolean(value.playerId) !== Boolean(value.friendCode)),
  z.strictObject({ action: z.literal('rewardHistory'), cursor: z.string().regex(/^\d{4}-[0-9T:.Z-]+#[0-9a-f-]{36}$/i).max(70).optional() }),
]);
type Assignment = Pick<z.infer<typeof send>, 'target' | 'reward' | 'title' | 'message' | 'expiresAt' | 'operator'> & {
  id: string; sentAt: string; claimedAt: string | null;
};
const historyKey = (row: Assignment) => ({ PK: historyPK, SK: row.sentAt + '#' + row.id });
const pendingKey = (row: Assignment) => playerKey(row.target.playerId, pendingPrefix + row.expiresAt + '#' + row.id);
const status = (row: Assignment, now: string) => row.claimedAt ? 'CLAIMED' : row.expiresAt <= now ? 'EXPIRED' : 'PENDING';
const retryable = (error: unknown) => error instanceof Error && error.name === 'TransactionCanceledException';
const publicReward = ({ id, reward, title, message, sentAt, expiresAt }: Assignment) =>
  ({ eventId: 'REWARD:' + id, rewardId: id, type: 'REWARD_DISTRIBUTION', reward, title, message, occurredAt: sentAt, displayUntil: expiresAt });

export class RewardDistribution {
  constructor(private client: DynamoDBDocumentClient, private table: string, private configs: ConfigSource,
    private clock = Date.now) {}

  private async get(Key: { PK: string; SK: string }) {
    return (await this.client.send(new GetCommand({ TableName: this.table, Key, ConsistentRead: true }))).Item;
  }

  async administer(input: unknown) {
    const operation = inputSchema.parse(input);
    const now = new Date(this.clock()).toISOString();
    if (operation.action === 'lookupRewardPlayer') {
      const playerId = operation.playerId?.toLowerCase() ??
        (await this.get(friendCodeKey(operation.friendCode!)))?.player;
      if (!z.uuid().safeParse(playerId).success) throw new Error('REWARD_PLAYER_NOT_FOUND');
      const profile = await this.get(playerKey(playerId, 'PROFILE'));
      if (!profile) throw new Error('REWARD_PLAYER_NOT_FOUND');
      return { playerId, nickname: profile.nickname ?? null };
    }
    if (operation.action === 'rewardHistory') {
      const { Items, LastEvaluatedKey } = await this.client.send(new QueryCommand({
        TableName: this.table, KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': historyPK },
        ConsistentRead: true, ScanIndexForward: false, Limit: 50,
        ExclusiveStartKey: operation.cursor ? { PK: historyPK, SK: operation.cursor } : undefined,
      }));
      const assignments = (Items ?? []).map(item => item.assignment as Assignment);
      const playerIds = new Set(assignments.map(row => row.target.playerId));
      const nicknames = new Map(await Promise.all([...playerIds].map(async playerId => {
        const profile = await this.get(playerKey(playerId, 'PROFILE'));
        return [playerId, profile?.nickname ?? null] as const;
      })));
      return { items: assignments.map(assignment => ({
        ...assignment, nickname: nicknames.get(assignment.target.playerId) ?? null, status: status(assignment, now),
      })), nextCursor: LastEvaluatedKey?.SK ?? null };
    }

    const { action, requestId, ...payload } = operation;
    const player = payload.target.playerId;
    const key = assignmentKey(player, requestId);
    const fingerprint = JSON.stringify(payload);
    const accepted = async () => {
      const current = await this.get(key);
      if (!current) return;
      if (current.fingerprint !== fingerprint) throw new Error('REWARD_REQUEST_CONFLICT');
      const assignment: Assignment = current.assignment;
      return { ...assignment, status: status(assignment, now) };
    };
    const existing = await accepted();
    if (existing) return existing;
    const expiresAt = new Date(payload.expiresAt).toISOString();
    if (expiresAt <= now) throw new Error('REWARD_EXPIRY_INVALID');
    const profileKey = playerKey(player, 'PROFILE');
    if (!await this.get(profileKey)) throw new Error('REWARD_PLAYER_NOT_FOUND');

    const assignment: Assignment = { ...payload, expiresAt, id: requestId, sentAt: now, claimedAt: null };
    const put = (Item: Record<string, unknown>) => ({ Put: {
      TableName: this.table, Item, ConditionExpression: 'attribute_not_exists(PK)',
    } });
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.table, Key: profileKey, ConditionExpression: 'attribute_exists(PK)' } },
        put({ ...key, assignment, fingerprint }),
        put({ ...historyKey(assignment), assignment }),
        put({ ...pendingKey(assignment), assignment, activityExpiresAt: Math.ceil(Date.parse(expiresAt) / 1000) }),
      ] }));
      return { ...assignment, status: 'PENDING' };
    } catch (error) {
      if (retryable(error)) {
        const prior = await accepted();
        if (prior) return prior;
      }
      throw error;
    }
  }

  async pending(player: string) {
    const now = new Date(this.clock()).toISOString();
    const events = [];
    let cursor: Record<string, any> | undefined;
    do {
      const page = await this.client.send(new QueryCommand({
        TableName: this.table, KeyConditionExpression: 'PK = :pk AND SK BETWEEN :start AND :end',
        ExpressionAttributeValues: { ':pk': playerKey(player, '').PK, ':start': pendingPrefix + now + '~', ':end': pendingPrefix + '~' },
        ConsistentRead: true, ExclusiveStartKey: cursor,
      }));
      for (const item of page.Items ?? []) events.push(publicReward(item.assignment));
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    return events.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  }

  async claim(player: string, id: string) {
    const key = assignmentKey(player, id);
    const walletKey = playerKey(player, 'WALLET');
    let baseCapacity: number | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const row = await this.get(key);
      if (!row) throw new ApiError(404, 'REWARD_NOT_FOUND');
      const assignment: Assignment = row.assignment;
      if (assignment.claimedAt) return;
      const storedWallet = await this.get(walletKey);
      if (!storedWallet) throw new ApiError(404, 'PLAYER_NOT_FOUND');
      const before = decodeWallet(storedWallet);
      baseCapacity ??= await loadEnergyCapacity(this.configs);
      const capacity = energyLimit(baseCapacity,before);
      const time = this.clock();
      const now = new Date(time).toISOString();
      if (assignment.expiresAt <= now) throw new ApiError(409, 'REWARD_EXPIRED');
      const wallet = recharge(before, time, capacity);
      wallet.energy += assignment.reward.amount;
      if (wallet.energy > 2147483647) throw new ApiError(409, 'REWARD_BALANCE_LIMIT');
      if (wallet.energy >= capacity) wallet.energyRechargeAnchor = '0';
      wallet.version++;
      wallet.updatedAt = now;
      const claimed = { ...assignment, claimedAt: now };
      try {
        await this.client.send(new TransactWriteCommand({ TransactItems: [
          { Put: { TableName: this.table, Item: { ...walletKey, ...encodeWallet(walletSchema.parse(wallet)) },
            ConditionExpression: '#v = :version', ExpressionAttributeNames: { '#v': 'version' },
            ExpressionAttributeValues: { ':version': before.version } } },
          { Put: { TableName: this.table, Item: { ...key, fingerprint: row.fingerprint, assignment: claimed },
            ConditionExpression: '#assignment.#claimed = :pending AND #assignment.#expires > :now',
            ExpressionAttributeNames: { '#assignment': 'assignment', '#claimed': 'claimedAt', '#expires': 'expiresAt' },
            ExpressionAttributeValues: { ':pending': null, ':now': now } } },
          { Put: { TableName: this.table, Item: { ...historyKey(assignment), assignment: claimed } } },
          { Delete: { TableName: this.table, Key: pendingKey(assignment) } },
        ] }));
        return;
      } catch (error) {
        if (!retryable(error)) throw error;
        if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1)));
      }
    }
    throw new ApiError(503, 'RETRY_SAME_REQUEST');
  }
}
