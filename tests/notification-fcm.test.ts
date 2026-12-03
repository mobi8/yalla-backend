import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { expect, it, vi } from 'vitest';
import { administerPush, historyKey, loadPushPolicy } from '../src/notification-admin.js';
import { deviceInput, deviceKey, installationKey, NotificationDevices } from '../src/notification-devices.js';
import { notificationEvent, notificationMessage, notificationPolicy } from '../src/notification-events.js';
import { fcmClient } from '../src/notification-fcm.js';
import { worker } from '../src/notification-worker.js';

const seed = readFileSync('config/dev/notifications.json', 'utf8');
const policy = notificationPolicy.parse(JSON.parse(seed));
const player = 'd73ac596-a7b2-48dc-b5cf-c6af3c42fcf1';
const deviceId = '36a5d78f-75e9-45e3-adbb-05fc972988b3';
const occurredAt = '2026-12-03T10:00:00.000Z';
const raid = notificationEvent.parse({ eventId: 'receipt', eventType: 'RAID_STOLEN', occurredAt,
  actorPlayerId: 'actor', actorDisplayName: 'Rival', recipientPlayerId: player, payload: { stolenYP: 100 } });
const conflict = () => Object.assign(new Error(), { name: 'ConditionalCheckFailedException' });

it('keeps FCM tokens case-sensitive and moves installation ownership atomically across accounts', async () => {
  const oldPlayer = randomUUID();
  const oldDevice = { ...deviceKey(oldPlayer, deviceId), revision: 'original', tokenHash: 'oldHash', active: true };
  const send = vi.fn(async command => {
    if (!(command instanceof GetCommand)) return {};
    if (command.input.Key?.PK === installationKey(deviceId).PK) return { Item: { player: oldPlayer, revision: 'original' } };
    if (command.input.Key?.PK === oldDevice.PK) return { Item: oldDevice };
    return {};
  });
  const devices = new NotificationDevices({ send } as unknown as DynamoDBDocumentClient, 'players', { find: async () => player });
  const token = 'A3z:ValidMixedCaseToken_123';
  await devices.register({ provider: 'guest', subject: 'subject' }, deviceInput.parse({ deviceId, token, provider: 'fcm', platform: 'ios' }));
  const transaction = send.mock.calls.map(([command]) => command).find(command => command instanceof TransactWriteCommand);
  const changes = transaction!.input.TransactItems!;
  expect(changes[0]?.Put?.Item).toMatchObject({ token, provider: 'fcm', platform: 'ios',
    tokenHash: createHash('sha256').update('fcm:' + token).digest('hex'), active: true });
  expect(changes.slice(3).map(change => change.Delete?.Key)).toEqual([deviceKey(oldPlayer, deviceId), { PK: 'SYSTEM#PUSH_TOKEN', SK: 'oldHash' }]);
});

it('uses a cached short-lived OAuth token and invalidates only explicitly unregistered FCM devices', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ access_token: 'access', expires_in: 3600 }))
    .mockResolvedValueOnce(Response.json({ error: { details: [{ errorCode: 'UNREGISTERED' }] } }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ error: {} }, { status: 404 }))
    .mockRejectedValueOnce(new Error('response lost'));
  const send = fcmClient(JSON.stringify({ project_id: 'yalla-dev', client_email: 'worker@example.com', private_key: privateKey }), request);
  const message = notificationMessage(raid, policy);
  await expect(send('token', raid, message)).resolves.toBe(410);
  await expect(send('token', raid, message)).resolves.toBe(404);
  await expect(send('token', raid, message)).resolves.toBe(0);
  expect(request.mock.calls[0]?.[0]).toBe('https://oauth2.googleapis.com/token');
  const authorized = request.mock.calls[1]!;
  expect(authorized[0]).toBe('https://fcm.googleapis.com/v1/projects/yalla-dev/messages:send');
  expect(authorized[1]?.headers).toMatchObject({ Authorization: 'Bearer access' });
  expect(JSON.parse(String(authorized[1]?.body)).message).toMatchObject({ notification: message,
    data: { eventId: 'receipt', recipientPlayerId: player, eventType: 'RAID_STOLEN' } });
});

it.each([
  raid,
  notificationEvent.parse({ ...raid, eventType: 'FRIEND_REPAIR', payload: { buildingId: 'building-1', buildingName: 'Shelter' } }),
  notificationEvent.parse({ ...raid, eventType: 'COSTUME_GIFT_RECEIVED', payload: { itemId: 'camel_hat_star_cap' } }),
])('deduplicates FCM delivery for $eventType and skips APNs registrations', async (event) => {
  const device = { ...deviceKey(player, deviceId), deviceId, provider: 'fcm', token: 'caseSensitive',
    active: true, revision: 'r1' };
  const deliveryKey = historyKey(event, deviceId);
  const dynamo = new Map();
  const commands = vi.fn(async command => {
    const { Key, Item, ExpressionAttributeValues } = command.input;
    if (command instanceof QueryCommand) return { Items: [device, { ...device, provider: 'apns', environment: 'sandbox' }] };
    if (command instanceof GetCommand) {
      if (Key.PK === 'SYSTEM#PUSH_INSTALLATION') return { Item: { player, revision: 'r1' } };
      if (Key.SK === device.SK) return { Item: device };
      return { Item: dynamo.get(Key.SK) };
    }
    if (command instanceof PutCommand) {
      if (dynamo.has(Item.SK)) throw conflict();
      dynamo.set(Item.SK, Item);
    }
    if (command instanceof UpdateCommand) dynamo.set(Key.SK,
      { ...dynamo.get(Key.SK), state: ExpressionAttributeValues[':state'] });
    return {};
  });
  const send = vi.fn().mockResolvedValue(200);
  const events = { ...policy.events, [event.eventType]: { ...policy.events[event.eventType], push: true } };
  const deliver = worker({ send: commands } as unknown as DynamoDBDocumentClient, 'players', { ...policy, remoteEnabled: true, events }, send, 'deliveries');
  await deliver(event);
  await deliver(event);
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[0]).toBe('caseSensitive');
  expect(dynamo.get(deliveryKey.SK)).toMatchObject({ state: 'ACCEPTED', eventType: event.eventType });
});

it('allows a labeled Action test while production pushes are disabled and reuses the request on retry', async () => {
  vi.stubEnv('NOTIFICATION_CONFIG', seed);
  try {
    const requestId = randomUUID();
    let request: Record<string, unknown> | undefined;
    const commands = vi.fn(async command => {
      if (command instanceof GetCommand) return command.input.Key?.SK === requestId ? { Item: request } : {};
      if (command instanceof PutCommand) {
        if (request) throw conflict();
        request = command.input.Item;
      }
      if (command instanceof UpdateCommand && command.input.Key?.SK === requestId) request!.submitted = true;
      return {};
    });
    const enqueue = vi.fn(), schedule = vi.fn();
    const client = { send: commands } as unknown as DynamoDBDocumentClient;
    const input = { action: 'sendPush', playerId: player, requestId, test: true, eventType: 'RAID_STOLEN' };
    const first = await administerPush(input, client, 'deliveries', enqueue, schedule);
    expect(await administerPush(input, client, 'deliveries', enqueue, schedule)).toEqual(first);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(schedule).not.toHaveBeenCalled();
    expect(notificationMessage(enqueue.mock.calls[0]?.[0], policy).title).toBe('[TEST] Your coins were stolen!');
    await expect(administerPush({ ...input, requestId: randomUUID(), eventType: 'OPERATIONS', test: false },
      client, 'deliveries', enqueue, schedule)).rejects.toThrow('PUSH_DISABLED');
  } finally { vi.unstubAllEnvs(); }
});

it('schedules an enabled operations message with its selected copy and exact UTC time', async () => {
  vi.stubEnv('NOTIFICATION_CONFIG', JSON.stringify({ ...policy, remoteEnabled: true,
    events: { ...policy.events, OPERATIONS: { ...policy.events.OPERATIONS, push: true } } }));
  try {
    const requestId = randomUUID();
    const sendAt = new Date(Date.now() + 120000).toISOString();
    const commands = vi.fn(async () => ({}));
    const enqueue = vi.fn(), schedule = vi.fn();
    const client = { send: commands } as unknown as DynamoDBDocumentClient;
    const result = await administerPush({ action: 'sendPush', playerId: player, requestId,
      test: false, title: 'Maintenance', body: 'We will be back soon.', sendAt }, client, 'deliveries', enqueue, schedule);
    expect(result).toEqual({ eventId: requestId, state: 'SCHEDULED' });
    expect(enqueue).not.toHaveBeenCalled();
    expect(schedule).toHaveBeenCalledWith(expect.objectContaining({ occurredAt: sendAt, eventType: 'OPERATIONS',
      recipientPlayerId: player, payload: { title: 'Maintenance', body: 'We will be back soon.', test: false } }), sendAt);
  } finally { vi.unstubAllEnvs(); }
});

it('preserves a previously saved BO policy and exposes both new test actions', async () => {
  vi.stubEnv('NOTIFICATION_CONFIG', seed);
  try {
    const original = { remoteEnabled: true, events: {
      ATTACK_HIT: { title: 'Custom', body: 'Saved template', push: false, delaySeconds: 11, pushCooldownSeconds: 23 },
    } };
    const send = vi.fn(async command => command instanceof GetCommand && command.input.Key?.SK === 'POLICY'
      ? { Item: { revision: 'saved', settings: original } } : {});
    const client = { send } as unknown as DynamoDBDocumentClient;
    const loaded = await loadPushPolicy(client, 'deliveries');
    expect(loaded.revision).toBe('saved');
    expect(loaded.policy).toMatchObject({ remoteEnabled: true, events: original.events });
    expect(loaded.policy.events.FRIEND_REPAIR.push).toBe(false);
    expect(loaded.policy.events.COSTUME_GIFT_RECEIVED.push).toBe(false);
    const enqueue = vi.fn(), schedule = vi.fn();
    const expected = { FRIEND_REPAIR: 'Sample Friend helped repair your Shelter!',
      COSTUME_GIFT_RECEIVED: 'Sample Friend sent you a costume gift!' };
    for (const eventType of Object.keys(expected) as (keyof typeof expected)[]) {
      await administerPush({ action: 'sendPush', playerId: player, requestId: randomUUID(), test: true, eventType },
        client, 'deliveries', enqueue, schedule);
      const event = enqueue.mock.lastCall?.[0];
      expect(event).toMatchObject({ eventType, test: true, recipientPlayerId: player });
      expect(notificationMessage(event, loaded.policy)).toMatchObject({ title: expect.stringMatching(/^\[TEST\]/), body: expected[eventType] });
    }
    expect(schedule).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});
