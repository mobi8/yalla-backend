import { GameConfigs, type ConfigSource } from './game-config.js';
import { localeSchema } from './localization-config.js';
import { historyKey, loadPushPolicy } from './notification-admin.js';
import { fcmClient } from './notification-fcm.js';
import { installationKey } from './notification-devices.js';
import { createHash, randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand, type QueryCommandInput, type QueryCommandOutput } from '@aws-sdk/lib-dynamodb';
import { allowsNotification, notificationEvent, notificationMessage, readNotificationPolicy, type NotificationEvent } from './notification-events.js';
import { apnsClient } from './notification-apns.js';

const conflict = (error:unknown) => error instanceof Error && error.name === 'ConditionalCheckFailedException';
const digest = (value:string) => createHash('sha256').update(value).digest('hex');
type QueueRecord={messageId:string;body:string};
type Send = ReturnType<typeof apnsClient>;
export async function dispatchBatch(records:QueueRecord[], process:(event:NotificationEvent)=>Promise<void>) {
  const batchItemFailures=[];
  for (const record of records) {
    try { await process(notificationEvent.parse(JSON.parse(record.body))); }
    catch { batchItemFailures.push({itemIdentifier:record.messageId}); }
  }
  return {batchItemFailures};
}

export function worker(client:DynamoDBDocumentClient, table:string, policy:ReturnType<typeof readNotificationPolicy>,
  send?:Send, deliveryTable=table, configs?: ConfigSource) {
  return async (event:NotificationEvent) => {
    const rule = policy.events[event.eventType];
    const fcm = policy.provider === 'fcm';
    const PK = 'PLAYER#'+event.recipientPlayerId;
    const now = Math.floor(Date.now()/1000);
    const test = event.test || (event.eventType === 'OPERATIONS' && event.payload.test);
    const manual = event.eventType === 'OPERATIONS' || test;
    const metadata = { eventId: event.eventId, eventType: event.eventType, occurredAt: event.occurredAt,
      notificationExpiresAt: now+30*86400, ...(test ? { test: true } : {}) };
    const summary = async (state: string) => {
      if (!fcm) return;
      const Key = historyKey(event);
      try {
        await client.send(new PutCommand({TableName:deliveryTable,Item:{...Key,...metadata,state,processedAt:new Date().toISOString()},
          ConditionExpression:'attribute_not_exists(PK) OR #state IN (:queued,:scheduled,:failed)',
          ExpressionAttributeNames:{'#state':'state'},
          ExpressionAttributeValues:{':queued':'QUEUED',':scheduled':'SCHEDULED',':failed':'SUBMISSION_FAILED'}}));
      } catch (error) { if (!conflict(error)) throw error; }
    };
    if (!allowsNotification(event,policy) || !send) {
      if (manual) await summary('DISABLED');
      return;
    }
    const eligible = (device:Record<string,unknown>) => device.active && (fcm
      ? device.provider === 'fcm' : device.provider !== 'fcm' && device.environment === policy.apns.environment);
    const devices=[];
    let cursor: QueryCommandInput['ExclusiveStartKey'];
    do {
      const page: QueryCommandOutput = await client.send(new QueryCommand({TableName:table,ConsistentRead:true,ExclusiveStartKey:cursor,
        KeyConditionExpression:'PK = :pk AND begins_with(SK,:device)',ExpressionAttributeValues:{':pk':PK,':device':'PUSH#DEVICE#'}}));
      devices.push(...page.Items ?? []);
      cursor=page.LastEvaluatedKey;
    } while (cursor);
    if (!devices.some(eligible)) { await summary('NO_DEVICE'); return; }
    if (rule.pushCooldownSeconds && !test) {
      try {
        await client.send(new PutCommand({TableName:deliveryTable,Item:{PK,SK:'PUSH#COOLDOWN#'+event.eventType,
          eventId:event.eventId,until:now+rule.pushCooldownSeconds,notificationExpiresAt:now+rule.pushCooldownSeconds},
          ConditionExpression:'attribute_not_exists(PK) OR #until <= :now OR eventId = :id',
          ExpressionAttributeNames:{'#until':'until'},ExpressionAttributeValues:{':now':now,':id':event.eventId}}));
      } catch (error) {if (conflict(error)) { await summary('COOLDOWN'); return; } throw error;}
    }
    const localizedMessage = async () => {
      if (!configs) return notificationMessage(event, policy);
      try {
        const { Item } = await client.send(new GetCommand({ TableName: table, Key: { PK, SK: 'PROFILE' } }));
        const locale = localeSchema.safeParse(Item?.preferredLocale);
        if (locale.success && locale.data !== 'en') {
          const document = await configs.load('localization');
          return notificationMessage(event, policy, { config: document.data, locale: locale.data });
        }
      } catch (error) {
        console.warn('Notification localization unavailable', error instanceof Error ? error.name : 'UnknownError');
      }
      return notificationMessage(event, policy);
    };
    const message = await localizedMessage();
    const result = await Promise.allSettled(devices.map(async device => {
      if (!eligible(device)) return;
      const Key = fcm ? historyKey(event, device.deviceId) : {PK,SK:'PUSH#DELIVERY#'+digest(event.eventId+':APNS:'+device.deviceId)};
      const claim=randomUUID();
      try {
        await client.send(new PutCommand({TableName:deliveryTable,Item:{...Key,...metadata,state:'PROCESSING',claim,leaseUntil:now+90},
          ConditionExpression:'attribute_not_exists(PK) OR (#state = :failed AND retryable = :yes)',
          ExpressionAttributeNames:{'#state':'state'},ExpressionAttributeValues:{':failed':'FAILED',':yes':true}}));
      } catch (error) {
        if (!conflict(error)) throw error;
        const {Item}=await client.send(new GetCommand({TableName:deliveryTable,Key,ConsistentRead:true}));
        if (Item?.state==='PROCESSING') {
          if (Item.leaseUntil >= now) throw new Error('PUSH_BUSY');
          await client.send(new UpdateCommand({TableName:deliveryTable,Key,ConditionExpression:'claim = :claim AND #state = :processing',
            UpdateExpression:'SET #state = :unknown, processedAt = :at',ExpressionAttributeNames:{'#state':'state'},
            ExpressionAttributeValues:{':claim':Item.claim,':processing':'PROCESSING',':unknown':'UNKNOWN',':at':new Date().toISOString()}}));
        }
        return;
      }
      const finish = (state:string, retryable:boolean, status:number) => client.send(new UpdateCommand({TableName:deliveryTable,Key,
        ConditionExpression:'claim = :claim',UpdateExpression:'SET #state = :state, retryable = :retry, httpStatus = :status, processedAt = :at',
        ExpressionAttributeNames:{'#state':'state'},ExpressionAttributeValues:{':claim':claim,':state':state,':retry':retryable,':status':status,':at':new Date().toISOString()}}));
      const {Item:latest}=await client.send(new GetCommand({TableName:table,Key:{PK,SK:device.SK},ConsistentRead:true}));
      const {Item:installation}=await client.send(new GetCommand({TableName:table,Key:installationKey(device.deviceId),ConsistentRead:true}));
      if (!latest?.active || latest.revision !== device.revision ||
          installation?.player!==event.recipientPlayerId || installation.revision!==device.revision) {await finish('SKIPPED',false,0);return;}
      let status;
      try {status=await send(device.token,event,message);}
      catch {
        if (fcm) { await finish('FAILED',true,0); throw new Error('FCM_AUTH_RETRY'); }
        await finish('UNKNOWN',false,0);
        return;
      }
      if (status === 0) { await finish('UNKNOWN',false,0); return; }
      if (status===200) {await finish('ACCEPTED',false,status);return;}
      if (status===410) {
        try {await client.send(new UpdateCommand({TableName:table,Key:{PK,SK:device.SK},ConditionExpression:'revision = :revision',
          UpdateExpression:'SET active = :false',ExpressionAttributeValues:{':revision':device.revision,':false':false}}));}
        catch (error) {if(!conflict(error)) throw error;}
      }
      const retryable=status===429 || status>=500;
      await finish('FAILED',retryable,status);
      if (retryable) throw new Error('PUSH_RETRY');
    }));
    if (result.some(item=>item.status==='rejected')) throw new Error('PUSH_BATCH_RETRY');
    if (manual) await summary('PROCESSED');
  };
}

const localizationConfigs = new GameConfigs();

let fcmCache: { secret: string; send: Send } | undefined;

export async function handler(input:{Records:QueueRecord[]}) {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const table = process.env.PUSH_DELIVERY_TABLE!;
  const { policy } = await loadPushPolicy(client, table);
  const sdk='@aws-sdk/client-ssm';
  const readSecret = async (name: string | undefined) => {
    const {SSMClient,GetParameterCommand}=await import(sdk);
    return (await new SSMClient({}).send(new GetParameterCommand({Name:name,WithDecryption:true}))).Parameter?.Value;
  };
  let send: Send | undefined;
  if (policy.provider === 'fcm') {
    // Resolve once per batch, only if a device is actually eligible for delivery.
    let sender: Promise<Send> | undefined;
    send = async (...args) => {
      sender ??= readSecret(process.env.FCM_PARAMETER).then(secret => {
        if (!secret) throw new Error('FCM_CREDENTIALS_MISSING');
        if (!fcmCache || fcmCache.secret !== secret) fcmCache = { secret, send: fcmClient(secret) };
        return fcmCache.send;
      });
      return (await sender)(...args);
    };
  } else if (policy.remoteEnabled && policy.apns.teamId && policy.apns.keyId && policy.apns.bundleId) {
    try {
      const secret = await readSecret(process.env.APNS_PARAMETER);
      if (secret) send = apnsClient(policy.apns,secret);
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'ParameterNotFound') throw error;
    }
  }
  return dispatchBatch(input.Records,worker(client,process.env.PLAYER_TABLE!,policy,send,table,localizationConfigs));
}
