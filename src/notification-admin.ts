import { randomUUID, createHash } from 'node:crypto';
import { GetCommand, PutCommand, QueryCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { allowsNotification, notificationEvent, notificationPolicy, operationsTranslations, readNotificationPolicy, remoteActions, type NotificationEvent } from './notification-events.js';

const policyKey = { PK: 'SYSTEM#PUSH_CONFIG', SK: 'POLICY' };
const pushRule = z.strictObject({
  push: z.boolean(), title: z.string().trim().min(1).max(120), body: z.string().trim().min(1).max(500),
  fallback: z.string().trim().min(1).max(500).optional(),
  pushCooldownSeconds: z.number().int().min(0).max(86400),
  delaySeconds: z.number().int().min(0).max(900),
  minimumStolenYP: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});
const settings = z.strictObject({
  remoteEnabled: z.boolean(), events: z.record(z.enum(remoteActions), pushRule),
});
const manual = z.strictObject({
  action: z.literal('sendPush'), playerId: z.uuid(), requestId: z.uuid(), test: z.boolean(),
  eventType: z.enum(remoteActions).default('OPERATIONS'),
  title: pushRule.shape.title.optional(), body: pushRule.shape.body.optional(),
  translations: operationsTranslations.optional(),
  sendAt: z.iso.datetime().optional(),
});
export const historyPK = (playerId: string) => 'PLAYER#' + playerId;
export const deliveryPrefix = 'PUSH#HISTORY#';
export function historyKey(event: NotificationEvent, device?: string) {
  const suffix = createHash('sha256').update(event.eventId + ':' + (device ?? '')).digest('hex');
  return { PK: historyPK(event.recipientPlayerId), SK: deliveryPrefix + event.occurredAt + '#' + suffix };
}
export const isConflict = (error: unknown) => error instanceof Error && error.name === 'ConditionalCheckFailedException';
export async function loadPushPolicy(client: DynamoDBDocumentClient, table: string) {
  const base = readNotificationPolicy();
  const { Item } = await client.send(new GetCommand({ TableName: table, Key: policyKey, ConsistentRead: true }));
  if (!Item) return { policy: base, revision: 'seed' };
  const config = settings.extend({ events: z.partialRecord(z.enum(remoteActions), pushRule) }).parse(Item.settings);
  const events = { ...base.events };
  for (const action of remoteActions) {
    const override = config.events[action];
    if (override) events[action] = { ...events[action], ...override, fallback: override.fallback };
  }
  return { policy: notificationPolicy.parse({ ...base, remoteEnabled: config.remoteEnabled, events }), revision: String(Item.revision) };
}

export async function administerPush(input: unknown, client: DynamoDBDocumentClient, table: string,
  enqueue: (event: NotificationEvent) => Promise<void>, schedule: (event: NotificationEvent, time: string) => Promise<void>) {
  const operation = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('getPush') }),
    z.strictObject({ action: z.literal('savePush'), revision: z.string(), settings }),
    z.strictObject({ action: z.literal('pushHistory'), playerId: z.uuid() }),
    manual,
  ]).parse(input);
  if (operation.action === 'pushHistory') {
    const { Items } = await client.send(new QueryCommand({
      TableName: table, KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': historyPK(operation.playerId), ':prefix': deliveryPrefix },
      ProjectionExpression: 'eventId, eventType, occurredAt, #state, httpStatus, retryable, processedAt, test',
      ExpressionAttributeNames: { '#state': 'state' },
      ScanIndexForward: false, Limit: 100,
    }));
    return { items: (Items ?? []).map(item => {
      const waiting = item.state === 'QUEUED' || item.state === 'SCHEDULED';
      return waiting && Date.parse(item.occurredAt) + 3600000 < Date.now()
        ? { ...item, state: 'DELIVERY_UNCONFIRMED' } : item;
    }) };
  }
  const { policy, revision } = await loadPushPolicy(client, table);
  if (operation.action === 'getPush') {
    const events = Object.fromEntries(remoteActions.map(action => {
      const { title, body, fallback, push, pushCooldownSeconds = 0, delaySeconds = 0, minimumStolenYP } = policy.events[action];
      return [action, { title, body, fallback, push: push === true, pushCooldownSeconds, delaySeconds, minimumStolenYP }];
    }));
    return { revision, settings: { remoteEnabled: policy.remoteEnabled, events }, local: policy.events.ENERGY_FULL };
  }
  if (operation.action === 'savePush') {
    if (operation.revision !== revision) throw new Error('PUSH_CONFIG_CONFLICT');
    const next = randomUUID();
    await client.send(new PutCommand({
      TableName: table, Item: { ...policyKey, revision: next, settings: operation.settings },
      ...(revision === 'seed' ? { ConditionExpression: 'attribute_not_exists(PK)' } : {
        ConditionExpression: 'revision = :revision', ExpressionAttributeValues: { ':revision': revision },
      }),
    }));
    return { revision: next };
  }
  const now = Date.now();
  const when = operation.sendAt ? Date.parse(operation.sendAt) : now;
  if (operation.sendAt && (operation.test || when < now + 60000 || when > now + 30 * 86400000))
    throw new Error('PUSH_SCHEDULE_TIME_INVALID');
  const rule = policy.events.OPERATIONS;
  if (operation.eventType !== 'OPERATIONS' && (!operation.test || operation.title || operation.body || operation.translations))
    throw new Error('PUSH_ACTION_TEST_INVALID');
  const samples = {
    ATTACK_HIT: { buildingId: 'test', buildingName: 'Shelter' },
    ATTACK_BLOCKED: { shieldConsumed: true },
    RAID_STOLEN: { stolenYP: 100 },
    FRIEND_REPAIR: { buildingId: 'test', buildingName: 'Shelter' },
    COSTUME_GIFT_RECEIVED: { itemId: 'camel_hat_star_cap' },
    RANK_OVERTAKEN: { rank: 2, scope: 'FRIENDS', periodStartsAt: new Date(when).toISOString() },
    OPERATIONS: { title: operation.title ?? rule.title, body: operation.body ?? rule.body, test: operation.test, translations: operation.translations },
  };
  let event = notificationEvent.parse({
    eventId: operation.requestId, occurredAt: new Date(when).toISOString(), recipientPlayerId: operation.playerId,
    actorPlayerId: 'SYSTEM', actorDisplayName: ['FRIEND_REPAIR', 'COSTUME_GIFT_RECEIVED'].includes(operation.eventType)
      ? 'Sample Friend' : 'YallaDrop', eventType: operation.eventType,
    payload: samples[operation.eventType], ...(operation.test && operation.eventType !== 'OPERATIONS' ? { test: true } : {}),
  });
  if (!allowsNotification(event, policy) || policy.provider !== 'fcm') throw new Error('PUSH_DISABLED');
  // The request ID owns the job even if the same immediate request is retried in a later second.
  const requestKey = { PK: 'SYSTEM#PUSH_REQUEST', SK: operation.requestId };
  const fingerprint = JSON.stringify(operation);
  const expires = Math.floor(when / 1000) + 30 * 86400;
  try {
    await client.send(new PutCommand({ TableName: table, Item: { ...requestKey, event, fingerprint, sendAt: operation.sendAt ?? null,
      notificationExpiresAt: expires }, ConditionExpression: 'attribute_not_exists(PK)' }));
  } catch (error) {
    if (!isConflict(error)) throw error;
    const { Item } = await client.send(new GetCommand({ TableName: table, Key: requestKey, ConsistentRead: true }));
    if (!Item || Item.fingerprint !== fingerprint) throw new Error('PUSH_REQUEST_CONFLICT');
    if (Item.submitted) return { eventId: event.eventId, state: Item.sendAt ? 'SCHEDULED' : 'QUEUED' };
    event = notificationEvent.parse(Item.event);
  }
  const Key = historyKey(event);
  const update = (state: string, expected?: string) => client.send(new UpdateCommand({
    TableName: table, Key,
    UpdateExpression: 'SET #s = :state, eventId = :id, eventType = :type, occurredAt = :at, notificationExpiresAt = :expires, test = :test',
    ConditionExpression: expected ? '#s = :expected' : 'attribute_not_exists(PK)',
    ExpressionAttributeNames: { '#s': 'state' },
    ExpressionAttributeValues: { ':state': state, ':id': event.eventId, ':type': event.eventType, ':at': event.occurredAt,
      ':expires': expires, ':test': operation.test, ...(expected ? { ':expected': expected } : {}) },
  })).catch(error => { if (!isConflict(error)) throw error; });
  const state = operation.sendAt ? 'SCHEDULED' : 'QUEUED';
  await update(state);
  await update(state, 'SUBMISSION_FAILED');
  try {
    if (operation.sendAt) await schedule(event, event.occurredAt);
    else await enqueue(event);
  } catch (error) {
    await update('SUBMISSION_FAILED', state);
    throw error;
  }
  await client.send(new UpdateCommand({ TableName: table, Key: requestKey,
    UpdateExpression: 'SET submitted = :yes', ExpressionAttributeValues: { ':yes': true } }));
  return { eventId: event.eventId, state };
}
