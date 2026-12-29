import { directStickerPackRewardSchema, stickerPackType, rewardBoxMaximum } from './reward-catalog.js';
import { z } from 'zod';
import { costumeId } from './costume-operations.js';
import { createHash } from 'node:crypto';
import { legacyWorlds, worldIdSchema, worldIndex } from './world-ids.js';
import type { ConfigSource } from './game-config.js';
const amount=z.number().int().min(0).max(2147483647),id=worldIdSchema,asset=z.string().min(1).max(200);
const layout=z.strictObject({anchoredPosition:z.tuple([z.number(),z.number()]).optional(),sizeDelta:z.tuple([z.number().positive(),z.number().positive()]).optional(),rotation:z.number().optional(),siblingIndex:z.number().int().min(0).max(100).optional()});
export const buildingIds=['building-1','building-2','building-3','building-4','building-5'] as const;
const prices=z.array(amount).length(4);
export const worldConfigSchema=z.strictObject({releaseId:z.string().min(1),worlds:z.array(z.strictObject({id,order:amount.min(1),displayName:z.string().min(1).max(100),enabled:z.boolean(),contentState:z.enum(['READY','PLANNED']),objectSetKey:asset.nullable(),backgroundAssetKey:asset.nullable(),thumbnailAssetKey:asset.nullable(),fallbackAssetKey:asset,fallbackObjectSetKey:asset,unlockAfterWorldId:id.nullable(),nextWorldId:id.nullable(),completionCondition:z.literal('ALL_BUILDINGS_MAX'),rewardKey:id,overrides:z.strictObject({objectSetKey:asset,backgroundAssetKey:asset}).partial()})).min(legacyWorlds.length)})
 .refine(c=>c.worlds.every(w=>w.order===worldIndex(w.id)+1 && w.order<=c.worlds.length) &&
 new Set(c.worlds.map(w=>w.id)).size===c.worlds.length,'World IDs/orders must be unique and contiguous');
export const worldBuildingsSchema=z.strictObject({releaseId:z.string().min(1),defaults:z.strictObject({initialLevel:z.literal(1),maxLevel:z.literal(5),upgradePrices:prices,buildings:z.array(z.strictObject({id:z.enum(buildingIds),displayName:z.string().min(1),order:z.number().int().min(1).max(5),purchaseCondition:z.literal('PREVIOUS_LEVEL'),levels:z.array(z.strictObject({level:z.number().int().min(1).max(5),spriteSlot:z.number().int().min(0).max(4),prefabAssetKey:asset.nullable()})).length(5).refine(v=>v.every((l,i)=>l.level===i+1)),layout:layout.nullable()})).length(5).refine(b=>new Set(b.map(v=>v.id)).size===5 && new Set(b.map(v=>v.order)).size===5)}),
 objectSets:z.record(z.string().min(1),z.strictObject({backgroundAssetKey:asset,buildings:z.array(z.array(asset.nullable()).length(5)).length(5)})),
 worldOverrides:z.partialRecord(id,z.strictObject({upgradePrices:prices.optional(),buildingOverrides:z.partialRecord(z.enum(buildingIds),z.strictObject({displayName:z.string().min(1).optional(),upgradePrices:prices.optional(),layout:layout.optional(),levelAssetKeys:z.array(asset.nullable()).length(5).optional()})).optional()}))});
export const costumeBoxIds = ['bronze', 'silver', 'gold', 'platinum'] as const;
const costumeBoxId = z.enum(costumeBoxIds);
const boxWeight = z.number().int().min(1).max(10000);
export const costumeBoxPool = z.array(z.union([
 z.strictObject({ itemId: costumeId, weight: boxWeight }),
 z.strictObject({ rewardType: stickerPackType, rewardAmount: z.number().int().min(1).max(rewardBoxMaximum), weight: boxWeight }),
])).min(1).max(1000)
 .refine(pool => new Set(pool.map(entry => 'itemId' in entry ? entry.itemId : entry.rewardType)).size === pool.length, 'Duplicate costume ID in box')
 .refine(pool => pool.reduce((sum, entry) => sum + entry.weight, 0) === 10000, 'Costume box weights must total 10,000 BPS');
const costumeBoxSchema = z.strictObject({
 energy: amount, costumePoint: amount, yallaPoint: amount, pool: costumeBoxPool,
 guaranteedStickerPacks: z.array(directStickerPackRewardSchema).max(4)
  .refine(packs => new Set(packs.map(pack => pack.rewardType)).size === packs.length, 'Duplicate guaranteed sticker pack').optional(),
});
const legacyReward = z.strictObject({
 type: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/), amount: amount.optional(), itemId: z.string().min(1).max(100).optional(),
});
const boxMapping = z.strictObject({worldId: id, boxId: costumeBoxId.optional()});
const legacyMapping = z.strictObject({worldId: id, confirmed: z.boolean(), completionRewards: z.array(legacyReward).max(20)});
export const worldRewardsSchema = z.strictObject({
 releaseId: z.string().min(1),
 boxes: z.strictObject({
  bronze: costumeBoxSchema, silver: costumeBoxSchema, gold: costumeBoxSchema,
  platinum: costumeBoxSchema.optional(),
 }).optional(),
 worlds: z.array(z.union([boxMapping, legacyMapping])).min(legacyWorlds.length),
}).superRefine((data, ctx) => {
 if (new Set(data.worlds.map(w => w.worldId)).size !== data.worlds.length)
  ctx.addIssue({code: 'custom', path: ['worlds'], message: 'Duplicate reward World ID'});
 if (data.worlds.some(row => ('confirmed' in row) === !!data.boxes))
  ctx.addIssue({code: 'custom', path: ['worlds'], message: 'Use one reward format across the world catalog'});
 if (!data.boxes?.platinum && data.worlds.some(row => 'boxId' in row && row.boxId === 'platinum'))
  ctx.addIssue({code: 'custom', path: ['boxes', 'platinum'], message: 'Platinum World Box rewards must be configured before mapping it to a world'});
});

export function validateWorldBoxMappings(worlds: {id: string; enabled: boolean}[], rewards: z.infer<typeof worldRewardsSchema>) {
 const boxByWorld = new Map(rewards.worlds.map(row => [row.worldId, 'boxId' in row ? row.boxId : undefined]));
 const missing = worlds.filter(world => world.enabled && !boxByWorld.get(world.id)).map(world => world.id);
 if (missing.length) throw new Error(`Costume box required for active worlds: ${missing.join(', ')}`);
 if (!rewards.boxes) throw new Error('Costume box definitions are required');
}
export async function loadWorldCatalog(configs:ConfigSource) {
 const [world,buildings,rewards]=await (configs.loadWorldBundle?.() ?? Promise.all([configs.load('world'),configs.load('world-buildings'),configs.load('world-rewards')]));
 if(new Set([world.data.releaseId,buildings.data.releaseId,rewards.data.releaseId]).size!==1)throw new Error('WORLD_CONFIG_RELEASE_MISMATCH');
 if(rewards.data.boxes)validateWorldBoxMappings(world.data.worlds,rewards.data);
 const rewardById=new Map(rewards.data.worlds.map(reward=>[reward.worldId,reward]));
 if(rewardById.size!==world.data.worlds.length)throw new Error('World reward catalog does not match');
 const worlds=world.data.worlds.map(w=>{
  if(w.rewardKey!==w.id || w.nextWorldId===w.id || w.unlockAfterWorldId===w.id)throw new Error('Invalid World link/reward key');
  const reward=rewardById.get(w.id);if(!reward)throw new Error('Missing World reward entry');
  const setKey=w.overrides.objectSetKey??w.objectSetKey,art=setKey?buildings.data.objectSets[setKey]:undefined;
  const fallback=buildings.data.objectSets[w.fallbackObjectSetKey];if(!fallback)throw new Error('Missing fallback object set');
  const completionRewards='completionRewards' in reward?reward.completionRewards:[];
  const boxId='boxId' in reward?reward.boxId:undefined;
  const rewardConfirmed='confirmed' in reward?reward.confirmed:!!boxId;
  const supported=completionRewards.every(r=>['ENERGY','YALLA_POINT','DIAMOND'].includes(r.type)&&r.amount!==undefined&&!r.itemId);
  const override=buildings.data.worldOverrides[w.id];
  const resolved=buildings.data.defaults.buildings.map(b=>{
   const own=override?.buildingOverrides?.[b.id];const costs=own?.upgradePrices??override?.upgradePrices??buildings.data.defaults.upgradePrices;
   return {...b,displayName:own?.displayName??b.displayName,layout:own?.layout??b.layout,levels:b.levels.map(l=>({...l,upgradeCost:l.level===5?null:costs[l.level-1],spriteAssetKey:own?.levelAssetKeys?.[l.level-1]??(art??fallback).buildings[buildingIds.indexOf(b.id)]![l.spriteSlot],fallbackSpriteAssetKey:fallback.buildings[buildingIds.indexOf(b.id)]![l.spriteSlot]}))};
  });
  const backgroundAssetKey=w.overrides.backgroundAssetKey??w.backgroundAssetKey;
  const artReady=!!art&&!!backgroundAssetKey&&!!w.thumbnailAssetKey&&w.thumbnailAssetKey!==w.fallbackAssetKey&&resolved.every(b=>b.levels.slice(1).every(l=>!!l.spriteAssetKey));
  const playable=w.enabled&&w.contentState==='READY'&&artReady&&rewardConfirmed&&supported;
  return {...w,backgroundAssetKey,playable,blockedReason:!w.enabled?'WORLD_DISABLED':w.contentState!=='READY'||!artReady?'WORLD_CONTENT_NOT_READY':!rewardConfirmed?'WORLD_REWARD_UNCONFIRMED':!supported?'WORLD_REWARD_UNSUPPORTED':null,completionRewards,...(boxId?{boxId}:{}),rewardConfirmed,buildings:resolved};
 }).sort((a,b)=>a.order-b.order);
 const byId=new Map(worlds.map(w=>[w.id,w]));
 const visited=new Set<string>();
 let current: typeof worlds[number] | undefined=byId.get(legacyWorlds[0]);
 let previous: string | null=null;
 while(current){
  if(visited.has(current.id)||current.unlockAfterWorldId!==previous)throw new Error('Invalid World chain');
  visited.add(current.id);
  previous=current.id;
  const next: string | null=current.nextWorldId;
  current=next===null?undefined:byId.get(next);
  if(next!==null&&!current)throw new Error('Unknown next World');
 }
 if(visited.size!==worlds.length)throw new Error('Disconnected World chain');
 return {releaseId:world.data.releaseId,revision:createHash('sha256').update([world.contentHash,buildings.contentHash,rewards.contentHash].join(':')).digest('hex'),
  versions:{world:world.version,buildings:buildings.version,rewards:rewards.version},hashes:{world:world.contentHash,buildings:buildings.contentHash,rewards:rewards.contentHash},boxes:rewards.data.boxes,worlds};
}
export type WorldCatalog=Awaited<ReturnType<typeof loadWorldCatalog>>;

export function completedStageCost(prices: readonly (number | null | undefined)[], level: number) {
 return prices[level - 2] ?? null;
}

export function villageRepairCost(progress: import('./model.js').Progress, building: WorldCatalog['worlds'][number]['buildings'][number]) {
 const level = progress.villageDamage?.levelsBefore?.[building.id] ?? progress.facilityLevels[buildingIds.indexOf(building.id)]!;
 const base = Math.ceil(completedStageCost(building.levels.map(stage => stage.upgradeCost), Math.max(2, level))! / 2);
 const help = progress.villageDamage?.help?.[building.id];
 return Math.max(0, base - (help?.savedYP ?? 0));
}

export function canHelpDamage(progress: import('./model.js').Progress, buildingId: typeof buildingIds[number]) {
 // Owner repair clears this marker. A new attack ID does not reset an open damage cycle.
 return progress.villageDamage?.help?.[buildingId] === undefined;
}
