import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ApiError, playerKey, type PlayerRepository } from './repository.js';
import type { Principal } from './model.js';

export const deviceInput = z.union([z.strictObject({deviceId:z.uuid(),token:z.string().regex(/^(?:[0-9a-fA-F]{2}){16,128}$/),
  environment:z.enum(['sandbox','production']),provider:z.literal('apns').optional()}),
  z.strictObject({deviceId:z.uuid(),token:z.string().regex(/^[A-Za-z0-9:_-]{20,4096}$/),
    provider:z.literal('fcm'),platform:z.enum(['ios','android'])})]);
const hash = (value:string) => createHash('sha256').update(value).digest('hex');
export const deviceKey = (player:string, id:string) => playerKey(player,'PUSH#DEVICE#'+id);
export const installationKey = (id:string) => ({PK:'SYSTEM#PUSH_INSTALLATION',SK:id});
const ownerKey = (digest:string) => ({PK:'SYSTEM#PUSH_TOKEN',SK:digest});
export class NotificationDevices {
  constructor(private client:DynamoDBDocumentClient,private table:string,private players:Pick<PlayerRepository,'find'>) {}
  private async identity(principal:Principal) {
    const player = await this.players.find(principal);
    if (!player) throw new ApiError(404,'PLAYER_NOT_FOUND');
    return player;
  }
  private async read(key:{PK:string;SK:string}) {
    return (await this.client.send(new GetCommand({TableName:this.table,Key:key,ConsistentRead:true}))).Item;
  }
  async register(principal:Principal,input:z.infer<typeof deviceInput>) {
    const player = await this.identity(principal);
    const key = deviceKey(player,input.deviceId);
    const fcm = input.provider === 'fcm';
    const token = fcm ? input.token : input.token.toLowerCase();
    const channel = fcm ? {provider:'fcm',platform:input.platform} : {provider:'apns',environment:input.environment};
    const tokenHash = hash((fcm ? 'fcm' : input.environment)+':'+token), owner = ownerKey(tokenHash);
    const installation = installationKey(input.deviceId);
    const [previous, currentOwner, currentInstallation] = await Promise.all([this.read(key),this.read(owner),this.read(installation)]);
    const oldInstallation = currentInstallation && currentInstallation.player !== player
      ? await this.read(deviceKey(currentInstallation.player,input.deviceId)) : undefined;
    const oldInstallationIsTokenOwner = currentOwner?.player === currentInstallation?.player &&
      currentOwner?.deviceId === input.deviceId;
    const version = crypto.randomUUID();
    const expect = (old?:Record<string,unknown>) => old
      ? {ConditionExpression:'#v = :v',ExpressionAttributeNames:{'#v':'revision'},ExpressionAttributeValues:{':v':old.revision}}
      : {ConditionExpression:'attribute_not_exists(PK)'};
    await this.client.send(new TransactWriteCommand({TransactItems:[
      {Put:{TableName:this.table,Item:{...key,token,tokenHash,...channel,deviceId:input.deviceId,revision:version,active:true},...expect(previous)}},
      {Put:{TableName:this.table,Item:{...owner,player,deviceId:input.deviceId,revision:version},...expect(currentOwner)}},
      {Put:{TableName:this.table,Item:{...installation,player,revision:version},...expect(currentInstallation)}},
      ...(currentOwner && (currentOwner.player!==player || currentOwner.deviceId!==input.deviceId) ?
        [{Delete:{TableName:this.table,Key:deviceKey(currentOwner.player,currentOwner.deviceId),...expect(currentOwner)}}] : []),
      ...(oldInstallation && !oldInstallationIsTokenOwner && oldInstallation.revision === currentInstallation?.revision ?
        [{Delete:{TableName:this.table,Key:deviceKey(currentInstallation!.player,input.deviceId),...expect(oldInstallation)}},
         {Delete:{TableName:this.table,Key:ownerKey(oldInstallation.tokenHash),...expect(oldInstallation)}}] : []),
      ...(previous && previous.tokenHash!==tokenHash ?
        [{Delete:{TableName:this.table,Key:ownerKey(previous.tokenHash),...expect(previous)}}] : []),
    ]}));
    return {deviceId:input.deviceId};
  }
  async remove(principal:Principal,id:string) {
    const player = await this.identity(principal), key = deviceKey(player,id), existing = await this.read(key);
    if (!existing) return {removed:true};
    const installation = installationKey(id), owner = await this.read(installation);
    const condition = {ConditionExpression:'#v = :v',ExpressionAttributeNames:{'#v':'revision'},ExpressionAttributeValues:{':v':existing.revision}};
    await this.client.send(new TransactWriteCommand({TransactItems:[
      {Delete:{TableName:this.table,Key:key,...condition}},
      {Delete:{TableName:this.table,Key:ownerKey(existing.tokenHash),...condition}},
      ...(owner?.revision===existing.revision ? [{Delete:{TableName:this.table,Key:installation,...condition}}] : []),
    ]}));
    return {removed:true};
  }
}
