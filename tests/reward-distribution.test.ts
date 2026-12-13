import { describe, expect, it } from 'vitest';
import { GetCommand, QueryCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { friendCodeKey } from '../src/friends.js';
import { RewardDistribution } from '../src/reward-distribution.js';
import { type ConfigSource } from '../src/game-config.js';
import { newSave } from '../src/model.js';
import { encodeWallet, playerKey } from '../src/repository.js';

const player = '830a0bd5-c53e-4560-a1b0-f708f8ee6ae2';
const stranger = '038ed762-d4cd-4aa4-8d97-53e85c386d18';
const requestId = 'cc3091c1-cea3-4f16-b486-c75a5fe39e64';
const sentAt = '2026-12-09T10:00:00.000Z';
const expiresAt = '2026-12-10T10:00:00.000Z';
const input = {
  action: 'sendReward', requestId, target: { type: 'PLAYER', playerId: player },
  reward: { type: 'ENERGY', amount: 80 }, title: 'Energy', message: 'Thanks!', expiresAt,
  operator: 'arn:aws:sts::123456789012:assumed-role/Operations/alex',
};
const configs = { load: async () => ({ schemaVersion: 1, environment: 'dev', version: 'test', contentHash: '', data: { energyCapacity: 50 } }) } as ConfigSource;
type Item = Record<string, any>;
const key = ({ PK, SK }: Item) => JSON.stringify([PK, SK]);

function setup() {
  const profile = { ...playerKey(player, 'PROFILE'), nickname: 'Camel' };
  const wallet = { ...playerKey(player, 'WALLET'), ...encodeWallet(newSave(sentAt).wallet) };
  const code = { ...friendCodeKey('YAL-V26-YDF'), player };
  const items = new Map<string, Item>([[key(profile), profile], [key(wallet), wallet], [key(code), code]]);
  const transactions: TransactWriteCommand[] = [];
  let now = Date.parse(sentAt);
  const client = { async send(command: GetCommand | QueryCommand | TransactWriteCommand) {
    if (command instanceof GetCommand) return { Item: items.get(key(command.input.Key!)) };
    if (command instanceof QueryCommand) {
      const params = command.input.ExpressionAttributeValues!;
      return { Items: [...items.values()].filter(item => item.PK === params[':pk'] &&
        (!params[':start'] || (item.SK >= params[':start'] && item.SK <= params[':end']))) };
    }
    transactions.push(command);
    const writes = command.input.TransactItems!;
    const canceled = () => { throw Object.assign(new Error(), { name: 'TransactionCanceledException' }); };
    for (const { Put, ConditionCheck } of writes) {
      if (ConditionCheck && !items.has(key(ConditionCheck.Key!))) canceled();
      if (!Put?.ConditionExpression) continue;
      const previous = items.get(key(Put.Item!));
      if (Put.ConditionExpression === 'attribute_not_exists(PK)' && previous) canceled();
      const args = Put.ExpressionAttributeValues;
      if (args?.[':version'] !== undefined && previous?.version !== args[':version']) canceled();
      if (args?.[':now'] !== undefined &&
        (previous?.assignment.claimedAt !== args[':pending'] || previous?.assignment.expiresAt <= args[':now'])) canceled();
    }
    for (const { Put, Delete } of writes) {
      if (Put) items.set(key(Put.Item!), Put.Item!);
      if (Delete) items.delete(key(Delete.Key!));
    }
    return {};
  } } as unknown as DynamoDBDocumentClient;
  return {
    service: new RewardDistribution(client, 'Players', configs, () => now),
    time: (value: string) => { now = Date.parse(value); },
    wallet: () => items.get(key(wallet)), transactions,
  };
}

describe('BO reward distribution', () => {
  it('records an idempotent send, then grants Energy above the natural cap once under concurrent claims', async () => {
    const { service, wallet, transactions, time } = setup();
    expect(await service.administer({ action: 'lookupRewardPlayer', playerId: player })).toEqual({ playerId: player, nickname: 'Camel' });
    await expect(service.administer({ action: 'lookupRewardPlayer', friendCode: ' yal-v26-ydf ' }))
      .resolves.toEqual({ playerId: player, nickname: 'Camel' });
    await expect(service.administer({ action: 'lookupRewardPlayer', friendCode: 'YAL-ABC-DEF' }))
      .rejects.toThrow('REWARD_PLAYER_NOT_FOUND');
    await expect(service.administer({ ...input, target: { type: 'PLAYER', playerId: stranger } })).rejects.toThrow('REWARD_PLAYER_NOT_FOUND');
    await expect(service.administer(input)).resolves.toMatchObject({ sentAt, status: 'PENDING', operator: input.operator });
    await expect(service.administer(input)).resolves.toMatchObject({ id: requestId, status: 'PENDING' });
    await expect(service.administer({ ...input, title: 'Different' })).rejects.toThrow('REWARD_REQUEST_CONFLICT');
    expect(transactions).toHaveLength(1);
    expect(wallet()).toMatchObject({ energy: 50, version: 1 });
    expect(await service.pending(player)).toEqual([expect.objectContaining({ rewardId: requestId, displayUntil: expiresAt })]);
    expect(await service.pending(stranger)).toEqual([]);
    await expect(service.claim(stranger, requestId)).rejects.toMatchObject({ code: 'REWARD_NOT_FOUND' });

    const claimedAt = '2026-12-09T11:05:00.000Z';
    time(claimedAt);
    await Promise.all([service.claim(player, requestId), service.claim(player, requestId), service.claim(player, requestId)]);
    expect(wallet()).toMatchObject({ energy: 130, version: 2 });
    expect(String(wallet()?.energyRechargeAnchor)).toBe('0');
    time(expiresAt);
    await service.claim(player, requestId);
    expect(wallet()?.energy).toBe(130);
    expect(await service.pending(player)).toEqual([]);
    expect(await service.administer({ action: 'rewardHistory' })).toMatchObject({ items: [
      { id: requestId, nickname: 'Camel', status: 'CLAIMED', sentAt, claimedAt, operator: input.operator },
    ] });
  });

  it('excludes rewards at the expiry boundary and retains their history', async () => {
    const { service, time, wallet } = setup();
    await service.administer(input);
    time(expiresAt);
    expect(await service.pending(player)).toEqual([]);
    await expect(service.claim(player, requestId)).rejects.toMatchObject({ code: 'REWARD_EXPIRED' });
    expect(wallet()).toMatchObject({ energy: 50, version: 1 });
    expect(await service.administer({ action: 'rewardHistory' })).toMatchObject({ items: [
      { id: requestId, status: 'EXPIRED', claimedAt: null },
    ] });
  });
});
