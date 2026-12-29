import type { StickerReceipt } from '../src/sticker-service.js';
import {describe,it,expect,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {newSave,type Save,type Principal,progressSchema} from '../src/model.js';
import {parseConfig,type ConfigData,type ConfigName,type ConfigSource} from '../src/game-config.js';
import {loadWorldCatalog,worldConfigSchema,worldRewardsSchema,costumeBoxIds} from '../src/world-config.js';
import {WorldService} from '../src/world.js';
import {createHandler} from '../src/handler.js';
import {FriendHelpService} from '../src/friend-help.js';
import type {FriendsStore, Key} from '../src/friends-store.js';
import {decodeProgress, playerKey} from '../src/repository.js';
import type {PlayerService} from '../src/service.js';
import {IncomingRaidService,newIncomingSchedule} from '../src/incoming-raid.js';
import {DEFAULT_BOTS} from '../src/bots-config.js';
import {DropService,type Write} from '../src/drop.js';
import type {BonusStore} from '../src/bonus.js';
import type {PlayerRepository} from '../src/repository.js';
process.env.ENVIRONMENT='dev';process.env.RESULT_POLICY='PERMISSIVE';
const principal:Principal={provider:'guest',subject:'owner'};
const read=<K extends ConfigName>(name:K)=>parseConfig(name,readFileSync(new URL(`../config/dev/${name}.json`,import.meta.url),'utf8'),'dev');
const worlds=read('world').data.worlds.map(world=>world.id);
async function fixture(world=1,allReady=false,legacy=false,roll=()=>0){
 const save=newSave('2026-11-17T00:00:00Z');save.wallet.yallaPoint=1000;save.progress.worldId=worlds[world-1]!;save.progress.highestUnlockedWorld=world-1;
 const items=new Map<string,any>([['PROFILE',save.profile],['PROGRESS',save.progress],['WALLET',save.wallet]]);
 const live=new Map<ConfigName,any>(Object.keys((await import('../src/game-config.js')).configSchemas).map(k=>[k as ConfigName,read(k as ConfigName)]));
 if(allReady){for(const w of live.get('world').data.worlds){w.enabled=true;w.contentState='READY';w.objectSetKey??='dunes';w.thumbnailAssetKey='fixture-thumbnail';}}
 if (!legacy) {
  const rewards=live.get('world-rewards').data;
  const box={energy:0,costumePoint:0,yallaPoint:100,pool:[{itemId:'camel_hat_star_cap',weight:10000}]};
  rewards.boxes=Object.fromEntries(costumeBoxIds.filter(id=>id!=='platinum').map(id=>[id,structuredClone(box)]));
  rewards.worlds=live.get('world').data.worlds.map((entry: {id:string;order:number;enabled:boolean})=>({
   worldId:entry.id,...(entry.enabled?{boxId:costumeBoxIds[(entry.order-1)%3]}:{}),
  }));
 }
 const configs:ConfigSource={load:async name=>structuredClone(live.get(name))};
 const db:BonusStore={get:async(p,sk)=>p===save.profile.playerId?structuredClone(items.get(sk)):undefined,
 list:async(_p,prefix)=>[...items].filter(([k])=>k.startsWith(prefix)).map(([k,v])=>({...structuredClone(v),_key:k})),
 commit:async(_p,writes:Write[])=>{for(const w of writes)if(w.expectedVersion===undefined?items.has(w.sk):items.get(w.sk)?.version!==w.expectedVersion){const e=new Error();e.name='TransactionCanceledException';throw e;}for(const w of writes)items.set(w.sk,structuredClone(w.value));}};
 const players:PlayerRepository={find:async p=>p.subject==='owner'?save.profile.playerId:undefined,read:async()=>structuredClone({profile:items.get('PROFILE'),wallet:items.get('WALLET'),progress:items.get('PROGRESS')}) as Save,create:async()=>{}};
 const drops=new DropService(players,db,{pick:async()=>{throw new Error();}},()=>Date.parse(save.wallet.updatedAt),undefined,configs);
 await drops.open(principal);
 const service=new WorldService(players,db,drops,configs,()=>Date.parse(save.wallet.updatedAt),
  {load:async()=>structuredClone(DEFAULT_BOTS)},roll);
 const cmd=async(id=items.get('PROGRESS').worldId)=>({requestId:randomUUID(),worldId:id,configRevision:(await service.state(principal)).catalog.revision});
 return{service,items,configs,live,db,cmd};
}
describe('World catalog and compatibility',()=>{
 it('keeps 7 names/order, 5 buildings x 5 levels, authored art and unconfirmed worlds locked',async()=>{
  const f=await fixture(),s=await f.service.state(principal);
  expect(s.catalog.worlds).toHaveLength(300);expect(s.catalog.worlds.slice(0,7).map(w=>w.id)).toEqual(['dunes','canyon','oasis','bazaar','palace','nightcity','goldentemple']);
  expect(s.currentWorld.buildings).toHaveLength(5);expect(s.currentWorld.buildings.every(b=>b.levels.length===5)).toBe(true);
  expect(s.catalog.worlds.filter(w=>w.playable)).toHaveLength(15);expect(s.worldState.levels).toEqual([1,1,1,1,1]);
  expect(s.catalog.worlds[30]!.thumbnailAssetKey).toBe(s.catalog.worlds[30]!.fallbackAssetKey);
  expect([...f.items.keys()].filter(k=>k.startsWith('WORLD#'))).toHaveLength(0);
 });
 it('rejects unconfirmed or unsupported rewards and cross-file release mismatch',async()=>{
  const f=await fixture(1,false,true);f.items.get('PROGRESS').facilityLevels=[5,5,5,5,5];
  f.live.get('world-rewards').data.worlds[0].completionRewards=[{type:'COSTUME_ITEM',amount:1,itemId:'unimplemented'}];
  await expect(f.service.execute(principal,'complete',await f.cmd())).rejects.toMatchObject({code:'WORLD_REWARD_UNSUPPORTED'});
  expect(f.items.get('WALLET').yallaPoint).toBe(1000);
  f.live.get('world-buildings').data.releaseId='other';await expect(f.service.state(principal)).rejects.toMatchObject({code:'WORLD_CONFIG_INVALID'});
 });
 it('accepts legacy schema 1 progress without resetting village, wallet or previous metadata',async()=>{
  const f=await fixture();f.items.get('PROGRESS').village=4;f.items.get('PROGRESS').facilityLevels=[2,3,1,5,4];
  const s=await f.service.state(principal);expect(s.worldState.levels).toEqual([2,3,1,5,4]);expect(s.save.progress.village).toBe(4);expect(s.save.wallet.yallaPoint).toBe(1000);
  expect(progressSchema.parse({...s.save.progress,worldId:'world-100',highestUnlockedWorld:99}).worldId).toBe('world-100');
 });
});
describe('World economy and one-way progress',()=>{
 const playerAttackId=BigInt('0xffffffffffff4fffbfffffffffffffff').toString();
 it.each([
  {attackId:'1234567890123456', withHelp:false, cost:11},
  {attackId:playerAttackId, withHelp:false, cost:11},
  {attackId:playerAttackId, withHelp:true, cost:8},
 ])('repairs saved attack $attackId through the API (friend help: $withHelp)',async({attackId,withHelp,cost})=>{
  const f=await fixture();
  const progress=f.items.get('PROGRESS');
  const owner=f.items.get('PROFILE').playerId as string;
  const buildingId='building-1';
  f.live.get('world-buildings').data.defaults.upgradePrices=[11,21,31,41];
  progress.facilityLevels=[2,1,1,1,1];
  progress.villageDamage={worldRunId:progress.worldRunId,village:progress.village,
   buildings:{[buildingId]:attackId},levelsBefore:{[buildingId]:3}};

  if(withHelp){
   const helper=newSave(progress.updatedAt);
   const helperId=helper.profile.playerId;
   const key=({PK,SK}:Key)=>PK===playerKey(owner,SK).PK ? SK : `${PK}/${SK}`;
   f.items.set(key(playerKey(helperId,'WALLET')),helper.wallet);
   f.items.set(`FRIENDS#PAIR#${[owner,helperId].sort().join('#')}/STATE`,{state:'ACCEPTED',revision:randomUUID()});
   const store:FriendsStore={
    get:async item=>structuredClone(f.items.get(key(item))),
    list:async()=>[],
    commit:async writes=>{
     for(const write of writes) if('item' in write){
      const itemKey=key(write.item);
      f.items.set(itemKey,structuredClone(itemKey==='PROGRESS'?decodeProgress(write.item):write.item));
     }
     return true;
    },
   };
   const help=new FriendHelpService(store,f.configs,()=>Date.parse(progress.updatedAt),max=>max-1);
   const requestId=randomUUID();
   const sendHelp=()=>help.route(helperId,'POST /friends/help/repair',{},()=>({targetId:owner,requestId}));
   const helped=await sendHelp();
   expect(helped).toMatchObject({event:{attackId,savedYP:3,remainingCost:8},clover:{remaining:4}});
   expect(await sendHelp()).toEqual(helped);
  }

  const handler=createHandler({} as PlayerService,async()=>principal,undefined,undefined,undefined,f.service);
  const command={...await f.cmd(),buildingId,attackId};
  const repair=(body:typeof command)=>handler({rawPath:'/worlds/repair',
   requestContext:{http:{method:'POST'}},body:JSON.stringify(body)});
  const invalid=await repair({...command,attackId:'1'.repeat(40)});
  expect(invalid.statusCode).toBe(400);
  const stale=await repair({...command,attackId:attackId.slice(0,-1)+'0'});
  expect(stale.statusCode).toBe(409);
  expect(JSON.parse(stale.body)).toEqual({error:'BUILDING_DAMAGE_CHANGED'});
  expect(f.items.get('WALLET').yallaPoint).toBe(1000);

  const results=await Promise.all([repair(command),repair(command)]);
  for(const response of results){
   expect(response.statusCode).toBe(200);
   expect(JSON.parse(response.body)).toMatchObject({result:{attackId,cost},
    worldState:{levels:[3,1,1,1,1],repairs:[]},save:{wallet:{yallaPoint:1000-cost}}});
  }
  expect((await repair({...command,requestId:randomUUID()})).statusCode).toBe(409);
  expect(f.items.get('WALLET').yallaPoint).toBe(1000-cost);
 });
 it('downgrades only an eligible building and atomically restores its lost level at half price',async()=>{
  const f=await fixture(),p=f.items.get('PROGRESS'),player=f.items.get('PROFILE').playerId;
  const now=Date.parse(p.updatedAt);
  f.live.get('world-buildings').data.defaults.upgradePrices=[11,21,31,41];
  p.facilityLevels=[3,1,1,1,1];p.village=3;p.constructionStars='2';
  f.items.set('WORLD#dunes',{version:1,worldId:'dunes',levels:[3,1,1,1,1],status:'ACTIVE'});
  f.items.set('ACTIVITY',{lastActiveAt:new Date(now-360000).toISOString()});
  const settings=structuredClone(DEFAULT_BOTS);
  settings.incomingRaid.enabled=true;settings.incomingRaid.targetOffline=true;
  settings.offlinePolicy={scheduleMinutes:15,offlineMinMinutes:5,offlineMaxHours:24,perPlayerCooldownMinutes:0,dailyLimit:null};
  const worker=new IncomingRaidService({...f.db,due:async()=>[]},{load:async()=>settings},()=>now);
  expect(await worker.execute(player)).toBe(true);
  expect(f.items.get('INCOMING#RECEIPT#0000000000000001')).toMatchObject({
   eventId:`ATTACK:${player}:1`,eventType:'ATTACK',actorType:'BOT',targetPlayerId:player,
   facilityId:'building-1',levelBefore:3,levelAfter:2,outcome:'HIT',
  });
  const hit=await f.service.state(principal);
  expect(hit.save.progress).toMatchObject({facilityLevels:[2,1,1,1,1],worldId:'dunes',village:3,worldRunId:p.worldRunId,constructionStars:'2'});
  expect(hit.worldState.levels).toEqual([2,1,1,1,1]);
  expect(hit.save.wallet.yallaPoint).toBe(1000);
  expect(hit.worldState.repairs).toEqual([{buildingId:'building-1',attackId:'1',cost:11}]);
  expect(await worker.execute(player)).toBe(false);
  const repair={...await f.cmd(),buildingId:'building-1' as const,attackId:'1'};
  const results=await Promise.all([f.service.execute(principal,'repair',repair),f.service.execute(principal,'repair',repair)]);
  for(const result of results)
   expect(result.bingo.missions.find(m=>m.missionId==='Upgrade')).toMatchObject({progress:1,completed:true});
  for(const result of results){
   expect(result.worldState.levels).toEqual([3,1,1,1,1]);
   expect(result.worldState.repairs).toEqual([]);
   expect(result.save.wallet.yallaPoint).toBe(989);
   expect(result.save.progress).toMatchObject({facilityLevels:[3,1,1,1,1],worldId:'dunes',village:3,worldRunId:p.worldRunId,constructionStars:'2'});
  }
 });
 it('quotes half the previous upgrade rounded up, blocks damaged upgrades and replays repair only once',async()=>{
  const f=await fixture(),p=f.items.get('PROGRESS');
  f.live.get('world-buildings').data.defaults.upgradePrices=[11,21,31,41];
  p.facilityLevels=[3,1,1,1,1];p.constructionStars='2';
  p.villageDamage={worldRunId:p.worldRunId,village:p.village,buildings:{'building-1':'1'}};
  const buildingId='building-1' as const;
  const command={...await f.cmd(),buildingId,attackId:'1'};
  expect((await f.service.state(principal)).worldState.repairs).toEqual([{buildingId,attackId:'1',cost:11}]);
  await expect(f.service.execute(principal,'upgrade',{...await f.cmd(),buildingId,expectedLevel:3})).rejects.toMatchObject({code:'BUILDING_DAMAGED'});
  await f.service.execute(principal,'upgrade',{...await f.cmd(),buildingId:'building-2',expectedLevel:1});
  f.items.get('WALLET').yallaPoint=10;
  await expect(f.service.execute(principal,'repair',command)).rejects.toMatchObject({code:'INSUFFICIENT_YALLA_POINT'});
  f.items.get('WALLET').yallaPoint=100;
  const [a,b]=await Promise.all([f.service.execute(principal,'repair',command),f.service.execute(principal,'repair',command)]);
  expect(a.result).toEqual(b.result);
  expect(a.save.wallet.yallaPoint).toBe(89);
  expect(b.save.progress).toMatchObject({facilityLevels:[3,2,1,1,1],constructionStars:'3'});
  expect(b.worldState.repairs).toEqual([]);
  await f.service.execute(principal,'upgrade',{...await f.cmd(),buildingId,expectedLevel:3});
 });
 it('honors a friend discount committed after the owner repair intent without charging twice',async()=>{
  const f=await fixture(),p=f.items.get('PROGRESS');
  f.live.get('world-buildings').data.defaults.upgradePrices=[11,21,31,41];
  p.facilityLevels=[2,1,1,1,1];
  p.villageDamage={worldRunId:p.worldRunId,village:p.village,buildings:{'building-1':'1'},levelsBefore:{'building-1':3}};
  const command={...await f.cmd(),buildingId:'building-1' as const,attackId:'1'};
  const commit=f.db.commit.bind(f.db);
  f.db.commit=async(player,writes)=>{
   if(writes.some(write=>write.sk===`WORLD#REQUEST#${command.requestId}`)){
    await commit(player,writes);
    const current=f.items.get('PROGRESS');
    current.version++;
    current.villageDamage.help={'building-1':{attackId:'1',savedYP:3}};
    return;
   }
   await commit(player,writes);
  };
  const repaired=await f.service.execute(principal,'repair',command);
  expect(repaired.result.cost).toBe(8);
  expect(repaired.save.wallet.yallaPoint).toBe(992);
  expect(repaired.save.progress.facilityLevels[0]).toBe(3);
  expect(repaired.save.progress.villageDamage).toBeUndefined();
  expect((await f.service.execute(principal,'repair',command)).save.wallet.yallaPoint).toBe(992);
 });
 it('blocks completion and travel on current damage while ignoring damage from other checkpoints',async()=>{
  const f=await fixture(),p=f.items.get('PROGRESS');
  p.facilityLevels=[5,5,5,5,5];
  p.villageDamage={worldRunId:p.worldRunId,village:p.village,buildings:{'building-5':'1'}};
  await expect(f.service.execute(principal,'complete',await f.cmd())).rejects.toMatchObject({code:'VILLAGE_DAMAGED'});
  p.villageDamage.village=p.village+1;
  expect((await f.service.state(principal)).worldState.repairs).toEqual([]);
  await f.service.execute(principal,'complete',await f.cmd());
  const completed=f.items.get('PROGRESS');
  completed.villageDamage={worldRunId:completed.worldRunId,village:completed.village,buildings:{'building-5':'2'}};
  await expect(f.service.execute(principal,'select',await f.cmd('canyon'))).rejects.toMatchObject({code:'VILLAGE_DAMAGED'});
  await f.service.execute(principal,'repair',{...await f.cmd(),buildingId:'building-5',attackId:'2'});
  const selected=await f.service.execute(principal,'select',await f.cmd('canyon'));
  expect(selected.worldState.repairs).toEqual([]);
  expect(selected.save.progress.villageDamage).toBeUndefined();
 });
 it('preserves a concurrent new HIT while repairing an older attack',async()=>{
  const f=await fixture(),p=f.items.get('PROGRESS'),player=f.items.get('PROFILE').playerId;
  const now=Date.parse(p.updatedAt);
  p.villageDamage={worldRunId:p.worldRunId,village:p.village,buildings:{'building-1':'1'}};
  f.items.set('INCOMING#SCHEDULE',{...newIncomingSchedule(player,now),dueAt:p.updatedAt,sequence:2});
  const config=structuredClone(DEFAULT_BOTS);config.incomingRaid.enabled=true;
  const worker=new IncomingRaidService({...f.db,due:async()=>[]},{load:async()=>config},()=>now);
  const command={...await f.cmd(),buildingId:'building-1' as const,attackId:'1'};
  await Promise.all([worker.execute(player),f.service.execute(principal,'repair',command)]);
  const state=await f.service.state(principal);
  const hit=f.items.get('INCOMING#RECEIPT#0000000000000002');
  expect(hit.outcome).toBe('HIT');
  expect(state.worldState.repairs).toEqual([{buildingId:hit.buildingId,attackId:'2',cost:5}]);
  expect(state.save.wallet.yallaPoint).toBe(995);
  await f.service.execute(principal,'repair',command);
  expect((await f.service.state(principal)).worldState.repairs).toEqual(state.worldState.repairs);
 });
 it('upgrades every building 1->5, debits 200 once, completes once, unlocks and enters world 2 with level 1',async()=>{
  const f=await fixture();
  for(let b=1;b<=5;b++)for(let level=1;level<=4;level++){
   const command={...await f.cmd(),buildingId:`building-${b}` as 'building-1',expectedLevel:level};
   const result=await f.service.execute(principal,'upgrade',command);await f.service.execute(principal,'upgrade',command);
   expect(result.result.cost).toBe(10);
   expect(result.bingo.missions.find(m => m.missionId === 'Upgrade')?.progress).toBe(1);
  }
  expect(f.items.get('WALLET').yallaPoint).toBe(800);expect(f.items.get('PROGRESS').constructionStars).toBe('20');
  const command=await f.cmd();const [a,b]=await Promise.all([f.service.execute(principal,'complete',command),f.service.execute(principal,'complete',{...command,requestId:randomUUID()})]);
  expect(a.save.wallet.yallaPoint).toBe(900);expect(b.save.wallet.yallaPoint).toBe(900);expect(a.unlockedWorldIds).toContain('canyon');
  const selected=await f.service.execute(principal,'select',await f.cmd('canyon'));
  expect(f.items.get('BONUS#STATE').raid.bots).toHaveLength(10);
  expect(f.items.get('BONUS#STATE').raid.bots.every((bot: any) => bot.worldId === 'canyon')).toBe(true);
  expect(selected.save.progress).toMatchObject({worldId:'canyon',village:1,facilityLevels:[1,1,1,1,1],worldRunComplete:false});
  expect(f.items.get('WORLD#dunes')).toMatchObject({status:'COMPLETE',levels:[5,5,5,5,5],rewardClaimed:true});
  await expect(f.service.execute(principal,'select',await f.cmd('dunes'))).rejects.toMatchObject({code:'COMPLETE_CURRENT_WORLD_FIRST'});
 });
 it('rejects insufficient funds, MAX, wrong owner, locked next world and stale level',async()=>{
  const f=await fixture();let command={...await f.cmd(),buildingId:'building-1' as const,expectedLevel:1};
  f.items.get('WALLET').yallaPoint=0;await expect(f.service.execute(principal,'upgrade',command)).rejects.toMatchObject({code:'INSUFFICIENT_YALLA_POINT'});
  f.items.get('WALLET').yallaPoint=100;f.items.get('PROGRESS').facilityLevels[0]=5;
  await expect(f.service.execute(principal,'upgrade',{...command,requestId:randomUUID(),expectedLevel:5})).rejects.toMatchObject({code:'BUILDING_MAX'});
  f.items.get('PROGRESS').facilityLevels[0]=2;await expect(f.service.execute(principal,'upgrade',{...command,requestId:randomUUID()})).rejects.toMatchObject({code:'STALE_BUILDING_LEVEL'});
  await expect(f.service.state({...principal,subject:'other'})).rejects.toMatchObject({code:'PLAYER_NOT_FOUND'});
  await expect(f.service.execute(principal,'select',await f.cmd('world-016'))).rejects.toMatchObject({code:'WORLD_DISABLED'});
 });
 it('maps by World ID and applies both sides of a BPS boundary',async()=>{
  for(const [roll,expected] of [[3499,'camel_hat_star_cap'],[3500,'camel_hat_turkey']] as const){
   const f=await fixture(3,false,false,()=>roll);
   f.items.get('PROGRESS').facilityLevels=[5,5,5,5,5];
   const rewards=f.live.get('world-rewards').data;
   rewards.worlds.reverse();
   rewards.boxes.gold.pool=[{itemId:'camel_hat_star_cap',weight:3500},{itemId:'camel_hat_turkey',weight:6500}];
   const result=await f.service.execute(principal,'complete',await f.cmd());
   expect(result.currentWorld.boxId).toBe('gold');
   expect(result.result).toMatchObject({boxId:'gold',costumeId:expected});
  }
 });
 it('grants all configured currencies and keeps duplicate costumes and equipment across worlds',async()=>{
  const f=await fixture();f.items.get('PROGRESS').facilityLevels=[5,5,5,5,5];
  const boxes=f.live.get('world-rewards').data.boxes;
  Object.assign(boxes.bronze,{energy:2,costumePoint:4,yallaPoint:3});
  const itemId='camel_hat_star_cap';
  expect((await f.service.state(principal)).currentWorld.costumeBoxPreview).toEqual({energy:2,costumePoint:4,yallaPoint:3,hasCostume:true,costumeIds:[itemId],stickerPacks:[]});
  f.items.set('COSTUME',{version:1,ownedIds:[itemId],equipped:{HEAD:itemId}});
  const first=await f.service.execute(principal,'complete',await f.cmd());
  expect(first.save.wallet).toMatchObject({energy:52,yallaPoint:1003,costumePoint:4,diamond:0});
  expect(first.currentWorld.boxId).toBe('bronze');
  expect(first.result).toMatchObject({boxId:'bronze',costumeId:itemId});
  expect(first.worldState).toMatchObject({boxId:'bronze',costumeId:itemId});
  const moved=await f.service.execute(principal,'select',await f.cmd('canyon'));
  expect(moved.currentWorld.boxId).toBe('silver');
  f.items.get('PROGRESS').facilityLevels=[5,5,5,5,5];f.items.get('WORLD#canyon').levels=[5,5,5,5,5];
  const second=await f.service.execute(principal,'complete',await f.cmd());
  expect(second.save.wallet.yallaPoint).toBe(1103);
  expect(second.result.boxId).toBe('silver');
  expect(f.items.get('COSTUME')).toMatchObject({ownedIds:[itemId],quantities:{[itemId]:3},equipped:{HEAD:itemId}});
  await expect(f.service.execute(principal,'select',await f.cmd('dunes'))).rejects.toMatchObject({code:'WORLD_SELECTION_FORBIDDEN'});
 });
 it('blocks new legacy grants but honors a prepared legacy command through migration',async()=>{
  const f=await fixture(1,false,true);
  f.items.get('PROGRESS').facilityLevels=[5,5,5,5,5];
  const command=await f.cmd();
  await expect(f.service.execute(principal,'complete',command)).rejects.toMatchObject({code:'WORLD_COSTUME_BOX_NOT_CONFIGURED'});
  const state=await f.service.state(principal);
  const {createHash}=await import('node:crypto');
  const requestHash=createHash('sha256').update(JSON.stringify({type:'complete',...command})).digest('hex');
  f.items.set(`WORLD#REQUEST#${command.requestId}`,{
   requestHash,definition:state.currentWorld,fromWorldId:'dunes',fromWorldRunId:state.worldState.worldRunId,
   fromVillage:state.worldState.village,configVersions:state.catalog.versions,configHashes:state.catalog.hashes,
   catalogLength:state.catalog.worlds.length,cost:0,
  });
  f.live.set('world-rewards',(await fixture()).live.get('world-rewards'));
  const result=await f.service.execute(principal,'complete',command);
  expect(result.save.wallet.yallaPoint).toBe(1100);
  expect(result.result.completionRewards).toEqual([{type:'YALLA_POINT',amount:100}]);
  expect(f.items.has('COSTUME')).toBe(false);
 });
 it('reuses the world-scoped prize after a failed settlement and new request ID',async()=>{
  const f=await fixture();
  f.items.get('PROGRESS').facilityLevels=[5,5,5,5,5];
  const commit=f.db.commit.bind(f.db);
  f.db.commit=async(player,writes)=>{
   if(writes.some(write=>write.sk==='WALLET'))throw new Error('before settlement');
   return commit(player,writes);
  };
  await expect(f.service.execute(principal,'complete',await f.cmd())).rejects.toThrow('before settlement');
  const rewards=f.live.get('world-rewards');
  rewards.contentHash='e'.repeat(64);
  rewards.data.worlds.find((row: {worldId:string})=>row.worldId==='dunes').boxId='gold';
  rewards.data.boxes.gold.pool=[{itemId:'camel_hat_turkey',weight:10000}];
  f.db.commit=commit;
  const result=await f.service.execute(principal,'complete',await f.cmd());
  expect(result.result).toMatchObject({boxId:'bronze',costumeId:'camel_hat_star_cap'});
  expect(f.items.get('COSTUME').quantities).toEqual({camel_hat_star_cap:1});
 });
 it('does not regrant completed world rewards after config changes',async()=>{
  const f=await fixture();f.items.get('PROGRESS').facilityLevels=[5,5,5,5,5];
  const first=await f.service.execute(principal,'complete',await f.cmd());
  f.live.get('world-rewards').version='reward-v2';f.live.get('world-rewards').contentHash='f'.repeat(64);f.live.get('world-rewards').data.boxes.bronze.yallaPoint=999;
  const duplicate=await f.service.execute(principal,'complete',await f.cmd());
  expect(duplicate.save.wallet.yallaPoint).toBe(1100);expect(duplicate.result.completionRewards).toEqual(first.result.completionRewards);
 });
 it('pins accepted price across response loss and later config changes, and resumes after committed timeout',async()=>{
  const f=await fixture(),command={...await f.cmd(),buildingId:'building-1' as const,expectedLevel:1};
  const commit=f.db.commit;let fail=true;
  f.db.commit=async(p,w)=>{if(fail&&w.some(v=>v.sk==='WALLET')){fail=false;const e=new Error();e.name='TimeoutError';throw e;}await commit(p,w);};
  await expect(f.service.execute(principal,'upgrade',command)).rejects.toMatchObject({name:'TimeoutError'});
  f.live.get('world-buildings').version='buildings-v2';f.live.get('world-buildings').contentHash='e'.repeat(64);f.live.get('world-buildings').data.defaults.upgradePrices=[999,999,999,999];
  const recovered=await f.service.execute(principal,'upgrade',command);expect(recovered.result.cost).toBe(10);expect(recovered.save.wallet.yallaPoint).toBe(990);
  const second={...await f.cmd(),buildingId:'building-1' as const,expectedLevel:2};fail=true;
  f.live.get('world-buildings').data.defaults.upgradePrices=[10,10,10,10];
  f.db.commit=async(p,w)=>{await commit(p,w);if(fail&&w.some(v=>v.sk==='WALLET')){fail=false;const e=new Error();e.name='TimeoutError';throw e;}};
  await expect(f.service.execute(principal,'upgrade',second)).rejects.toMatchObject({name:'TimeoutError'});
  expect((await f.service.execute(principal,'upgrade',second)).save.wallet.yallaPoint).toBe(980);
 });
 it('advances dev world content with synthetic boxes from World 07 through 15 and blocks 16',async()=>{
  const f=await fixture(7);
  const p=f.items.get('PROGRESS');
  f.items.get('WALLET').yallaPoint=2000;
  p.worldCompletionCounts=Object.fromEntries(worlds.slice(0,6).map(id=>[id,1]));
  for(let n=7;n<=15;n++){
   const id=worlds[n-1]!;
   for(const buildingId of ['building-1','building-2','building-3','building-4','building-5'] as const)
    for(let expectedLevel=1;expectedLevel<=4;expectedLevel++)
     await f.service.execute(principal,'upgrade',{...await f.cmd(),buildingId,expectedLevel});
   const before=f.items.get('WALLET').yallaPoint;
   const complete=await f.service.execute(principal,'complete',await f.cmd());
   const replay=await f.service.execute(principal,'complete',await f.cmd());
   expect(complete.save.progress).toMatchObject({worldId:id,facilityLevels:[5,5,5,5,5],worldRunComplete:true});
   expect(complete.save.wallet.yallaPoint).toBe(before+100);
   expect(replay.save.wallet.yallaPoint).toBe(before+100);
   expect(complete.save.progress.worldCompletionCounts.dunes).toBe(1);
   if(n<15){
    const next=worlds[n]!;
    const moved=await f.service.execute(principal,'select',await f.cmd(next));
    expect(moved.save.progress).toMatchObject({worldId:next,facilityLevels:[1,1,1,1,1],worldRunComplete:false});
    expect(f.items.get('BONUS#STATE').raid.bots.filter((bot: {worldId:string})=>bot.worldId===next)).toHaveLength(10);
   }
  }
  await expect(f.service.execute(principal,'select',await f.cmd('world-016'))).rejects.toMatchObject({code:'WORLD_DISABLED'});
  expect((await f.service.state(principal)).save.progress).toMatchObject({worldId:'world-015',worldRunComplete:true});
 });
 it('resumes an already completed World 07 without a second reward',async()=>{
  const f=await fixture(7),p=f.items.get('PROGRESS');
  Object.assign(p,{facilityLevels:[5,5,5,5,5],worldRunComplete:true,worldCompletionCounts:{goldentemple:1},highestUnlockedWorld:7});
  const replay=await f.service.execute(principal,'complete',await f.cmd());
  expect(replay.save.wallet.yallaPoint).toBe(1000);
  expect((await f.service.execute(principal,'select',await f.cmd('world-008'))).save.progress.worldId).toBe('world-008');
 });
 it('blocks an enabled world when primary art is missing and accepts an extended catalog',async()=>{
  const f=await fixture();
  const entries=f.live.get('world').data.worlds;
  entries[7].backgroundAssetKey=null;
  expect((await f.service.state(principal)).catalog.worlds[7]).toMatchObject({playable:false,blockedReason:'WORLD_CONTENT_NOT_READY'});
  entries[299].nextWorldId='world-301';
  entries.push({...entries[299],id:'world-301',order:301,rewardKey:'world-301',unlockAfterWorldId:'world-300',nextWorldId:null});
  f.live.get('world-rewards').data.worlds.push({worldId:'world-301'});
  expect(worldConfigSchema.parse(f.live.get('world').data).worlds).toHaveLength(301);
  expect(worldRewardsSchema.parse(f.live.get('world-rewards').data).worlds).toHaveLength(301);
  expect((await loadWorldCatalog(f.configs)).worlds[100]).toMatchObject({id:'world-101',playable:false});
  expect(progressSchema.parse({...f.items.get('PROGRESS'),worldId:'world-101',highestUnlockedWorld:100}).worldId).toBe('world-101');
 });
 it.each([7,30,99])('handles world %i -> next boundary with explicitly synthetic ready content',async(n)=>{
  const f=await fixture(n,true);f.items.get('PROGRESS').facilityLevels=[5,5,5,5,5];
  await f.service.execute(principal,'complete',await f.cmd());const moved=await f.service.execute(principal,'select',await f.cmd(worlds[n]!));
  expect(moved.save.progress.worldId).toBe(worlds[n]);expect(moved.save.progress.facilityLevels).toEqual([1,1,1,1,1]);
 });
 it('completes world 300 and retains terminal state with no next world',async()=>{
  const f=await fixture(300,true);f.items.get('PROGRESS').facilityLevels=[5,5,5,5,5];
  const result=await f.service.execute(principal,'complete',await f.cmd());expect(result.result.nextWorldId).toBeNull();
  expect(result.save.progress).toMatchObject({worldId:'world-300',worldRunComplete:true,highestUnlockedWorld:299});
  expect((await f.service.state(principal)).worldState.levels).toEqual([5,5,5,5,5]);
 });
 it.each([100,300])('opens an appended successor after terminal World %i without replaying its reward',async(n)=>{
  const f=await fixture(n,true);
  const {worlds:entries}=f.live.get('world').data;
  const rewards=f.live.get('world-rewards').data.worlds;
  const [source,next]=[entries[n-1],entries[n]??{...entries[n-1],id:'world-301',order:301,rewardKey:'world-301',unlockAfterWorldId:'world-300',nextWorldId:null}];
  entries.splice(n);
  rewards.splice(n);
  source.nextWorldId=null;
  f.items.get('PROGRESS').facilityLevels=[5,5,5,5,5];
  const complete=await f.service.execute(principal,'complete',await f.cmd());
  expect(complete.result.nextWorldId).toBeNull();
  await expect(f.service.execute(principal,'select',await f.cmd(next.id))).rejects.toMatchObject({code:'WORLD_CONTENT_NOT_READY'});
  source.nextWorldId=next.id;
  entries.push({...next,nextWorldId:null,enabled:false});
  rewards.push({worldId:next.id});
  await expect(f.service.execute(principal,'select',await f.cmd(next.id))).rejects.toMatchObject({code:'WORLD_DISABLED'});
  expect((await f.service.state(principal)).unlockedWorldIds).not.toContain(next.id);
  entries[n].enabled=true;
  rewards[n].boxId='bronze';
  expect((await f.service.state(principal)).unlockedWorldIds).toContain(next.id);
  expect((await f.service.execute(principal,'complete',await f.cmd())).save.wallet).toEqual(complete.save.wallet);
  const moved=await f.service.execute(principal,'select',await f.cmd(next.id));
  expect(moved.save.progress).toMatchObject({worldId:next.id,highestUnlockedWorld:n,worldCompletionCounts:{[source.id]:1}});
  expect(moved.save.wallet.yallaPoint).toBe(complete.save.wallet.yallaPoint);
  expect(f.items.get('WORLD#UNLOCKS').worldIds).toContain(next.id);
 });

});

it('commits simultaneous star grants once across competing upgrades and preserves snapshots after rollback',async()=>{
 const f=await fixture(), journey=f.live.get('journey').data;
 const rows=['ENERGY_CAPACITY','SHIELD_CAPACITY','CLOVER_CAPACITY'].map((type,i)=>({
  type,id:'b'+i,requiredStars:1,value:i===0?5:1,enabled:true}));
 journey.constructionStarUpgrades=rows;
 f.items.get('WALLET').energy=30;
 const cmd={...await f.cmd(),buildingId:'building-1' as const,expectedLevel:1};
 expect((await f.service.state(principal)).constructionStarBenefits?.nextUpgrade?.id).toBe('b0');
 const commands=[cmd,{...cmd,requestId:randomUUID()}];
 const results=await Promise.allSettled(commands.map(input=>f.service.execute(principal,'upgrade',input)));
 const success=results.find(r=>r.status==='fulfilled')!;
 expect(success.status).toBe('fulfilled');
 if(success.status!=='fulfilled') throw new Error();
 expect(success.value.result.newlyUnlocked).toHaveLength(3);
 expect((await f.service.execute(principal,'upgrade',commands[results.indexOf(success)]!)).replayed).toBe(true);
 expect(f.items.get('PROGRESS').constructionStars).toBe('1');
 expect(f.items.get('WALLET')).toMatchObject({energy:30,yallaPoint:990});
 expect(f.items.get('WALLET').energyRechargeAnchor).not.toBe('0');
 expect(f.items.get('FRIEND_HELP_CLOVER')).toMatchObject({remaining:5,capacity:6});
 for (const config of [rows.map(row=>({...row,value:1,enabled:false})),undefined]){
  journey.constructionStarUpgrades=config;
  const state=await f.service.state(principal);
  expect(state.constructionStarBenefits).toMatchObject({energyCapacity:35,shieldCapacity:4,cloverCapacity:6,nextUpgrade:null});
  expect(state.save.progress.constructionStarBenefits?.applied).toHaveLength(3);
 }
});

it('keeps a Costume result without a separate sticker grant', async () => {
 const f = await fixture();
 f.items.get('PROGRESS').facilityLevels = [5,5,5,5,5];
 const config = f.live.get('sticker-catalog').data;
 config.enabled = true;
 const command = await f.cmd();
 const first = await f.service.execute(principal, 'complete', command, true);
 config.enabled = false;
 const second = await f.service.execute(principal, 'complete', command, true);
 expect(first.result).toEqual(second.result);
 expect(f.items.get('WALLET').yallaPoint).toBe(1100);
 expect(f.items.get('COSTUME').ownedIds).toEqual(['camel_hat_star_cap']);
 expect(f.items.has('STICKER_PENDING#world-complete:dunes')).toBe(false);
});

it('can draw a Platinum Sticker Pack from the Bronze Chest without changing its currency payout', async () => {
 const f = await fixture();
 f.items.get('PROGRESS').facilityLevels = [5,5,5,5,5];
 f.live.get('sticker-catalog').data.enabled = true;
 const rewards = f.live.get('world-rewards').data;
 rewards.boxes.bronze.pool = [{rewardType:'PlatinumStickerPack',rewardAmount:1,weight:10000}];
 worldRewardsSchema.parse(rewards);
 const command = await f.cmd();
 const first = await f.service.execute(principal, 'complete', command);
 const replay = await f.service.execute(principal, 'complete', command);
 expect(first.result).toMatchObject({ boxId: 'bronze' });
 expect(first.result).not.toHaveProperty('costumeId');
 expect(replay.result).toEqual(first.result);
 expect(f.items.get('WALLET').yallaPoint).toBe(1100);
 const receipt = f.items.get('STICKER_PENDING#world-complete:dunes').receipt;
 expect(receipt.packs).toHaveLength(1);
 expect(receipt.packs[0].grade).toBe('PLATINUM');
 expect(receipt.packs[0].stickerIds).toHaveLength(16);
});

it('exposes a pack-only World Box preview and keeps the result on replay', async () => {
 const f = await fixture();
 f.items.get('PROGRESS').facilityLevels = [5,5,5,5,5];
 f.live.get('sticker-catalog').data.enabled = true;
 const pack = {rewardType:'PlatinumStickerPack',rewardAmount:1};
 f.live.get('world-rewards').data.boxes.bronze = {
  energy:0, costumePoint:0, yallaPoint:0, pool:[{...pack,weight:10000}],
 };
 const current = await f.service.state(principal);
 expect(current.currentWorld.costumeBoxPreview).toEqual({
  energy:0, costumePoint:0, yallaPoint:0, hasCostume:false, costumeIds:[], stickerPacks:[pack],
 });
 const command = await f.cmd();
 const first = await f.service.execute(principal, 'complete', command);
 expect(first.result).toMatchObject({boxId:'bronze',stickerPack:pack});
 expect(first.worldState).toMatchObject({boxId:'bronze',stickerPack:pack,rewardClaimed:true});
 const pendingKey = 'STICKER_PENDING#world-complete:dunes';
 const pending = structuredClone(f.items.get(pendingKey));
 expect(pending.receipt.packs).toHaveLength(1);
 const replay = await f.service.execute(principal, 'complete', command);
 expect(replay.result).toEqual(first.result);
 expect(f.items.get(pendingKey)).toEqual(pending);
});


it.each([false, true])('grants guaranteed World Box packs and a single pool prize once (pack prize: %s)', async packPrize => {
 const draw = vi.fn(() => 0);
 const f = await fixture(1, false, false, draw);
 f.items.get('PROGRESS').facilityLevels = [5,5,5,5,5];
 f.live.get('sticker-catalog').data.enabled = true;
 const guaranteedStickerPacks = [{rewardType:'GoldStickerPack',rewardAmount:2}];
 const drawn = {rewardType:'PlatinumStickerPack',rewardAmount:1};
 const box = {energy:2,costumePoint:4,yallaPoint:3,guaranteedStickerPacks,
  pool:[packPrize ? {...drawn,weight:10000} : {itemId:'camel_hat_star_cap',weight:10000}]};
 f.live.get('world-rewards').data.boxes.bronze = box;
 worldRewardsSchema.parse(f.live.get('world-rewards').data);
 const { currentWorld } = await f.service.state(principal);
 expect(currentWorld.costumeBoxPreview).toMatchObject({
  guaranteedStickerPacks, stickerPacks: packPrize ? [drawn] : [], hasCostume: !packPrize,
 });
 const command = await f.cmd();
 const first = await f.service.execute(principal, 'complete', command);
 expect(first.result).toMatchObject({guaranteedStickerPacks,
  ...(packPrize ? {stickerPack:drawn} : {costumeId:'camel_hat_star_cap'})});
 expect(first.worldState).toMatchObject({guaranteedStickerPacks});
 const key = 'STICKER_PENDING#world-complete:dunes';
 const receipt: StickerReceipt = structuredClone(f.items.get(key).receipt);
 expect(receipt.packs.map(pack => pack.grade)).toEqual(packPrize ? ['GOLD','GOLD','PLATINUM'] : ['GOLD','GOLD']);
 expect(f.items.get('WALLET')).toMatchObject({yallaPoint:1003,costumePoint:4});
 box.guaranteedStickerPacks = [];
 const replay = await f.service.execute(principal, 'complete', command);
 expect(replay.result).toEqual(first.result);
 expect(f.items.get(key).receipt).toEqual(receipt);
 expect(draw).toHaveBeenCalledTimes(1);
});


it('completes a Platinum World Box with one pool draw and keeps the receipt on retry', async () => {
 const roll = vi.fn(() => 6000);
 const f = await fixture(1, false, false, roll);
 f.items.get('PROGRESS').facilityLevels = [5,5,5,5,5];
 f.live.get('sticker-catalog').data.enabled = true;
 const rewards = f.live.get('world-rewards').data;
 rewards.worlds.find((row: ConfigData['world-rewards']['worlds'][number]) => row.worldId === 'dunes').boxId = 'platinum';
 expect(() => worldRewardsSchema.parse(rewards)).toThrow(/Platinum World Box rewards/);
 const guaranteedStickerPacks = [{rewardType:'GoldStickerPack',rewardAmount:1}];
 const stickerPack = {rewardType:'PlatinumStickerPack',rewardAmount:2};
 rewards.boxes.platinum = {energy:5,costumePoint:4,yallaPoint:7,guaranteedStickerPacks,
  pool:[{itemId:'camel_hat_star_cap',weight:6000},{...stickerPack,weight:4000}]};
 worldRewardsSchema.parse(rewards);
 const command = await f.cmd();
 const result = await f.service.execute(principal, 'complete', command);
 expect(result.result).toMatchObject({boxId:'platinum',guaranteedStickerPacks,stickerPack});
 expect(result.currentWorld.costumeBoxPreview).toMatchObject({energy:5,costumePoint:4,yallaPoint:7,guaranteedStickerPacks});
 expect(result.worldState).toMatchObject({boxId:'platinum',rewardClaimed:true});
 const pending: StickerReceipt = f.items.get('STICKER_PENDING#world-complete:dunes').receipt;
 expect(pending.packs.map(pack => pack.grade)).toEqual(['GOLD','PLATINUM','PLATINUM']);
 expect(f.items.get('WALLET')).toMatchObject({yallaPoint:1007,costumePoint:4});
 expect((await f.service.execute(principal, 'complete', command)).result).toEqual(result.result);
 expect(roll).toHaveBeenCalledTimes(1);
});
