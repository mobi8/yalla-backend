import { pairKey } from '../src/friends.js';
import { setDefinition } from '../src/sticker-draw.js';
import { describe,it,expect } from 'vitest';
import { DEFAULT_BOTS, inactiveBotRoles } from '../src/bots-config.js';
import { IncomingRaidService, newIncomingSchedule } from '../src/incoming-raid.js';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { GameConfigs,economyNames,parseConfig,supportedDropMultipliers,type ConfigSource,type ConfigName,type ConfigData } from '../src/game-config.js';
import { BonusService,costumeGiftInput,jackpotSegment,mirrorBots,type BonusStore } from '../src/bonus.js';
import { privateActivity } from '../src/journey-read-keys.js';
import { DropService,type Write } from '../src/drop.js';
import { currentVillageDamage, newSave,type Principal,type Save } from '../src/model.js';
import { newCollection,settle } from '../src/drop-economy.js';
import type { PlayerRepository } from '../src/repository.js';
import { ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';
import { defaultAttackEconomy, defaultRaidEconomy, raidEconomySchema, rateAmount, rollBotLevels, worldAttackReward, worldConstructionCost } from '../src/raid-economy.js';
import { loadWorldCatalog } from '../src/world-config.js';
import { createRaidAssignments } from '../src/raid-assignments.js';
const load=<K extends ConfigName>(name:K)=>parseConfig(name,readFileSync(new URL(`../config/dev/${name}.json`,import.meta.url),'utf8'),'dev');
process.env.ENVIRONMENT='dev';process.env.RESULT_POLICY='PERMISSIVE';
const p:Principal={provider:'guest',subject:'owner'};
async function fixture(kind:'Jackpot'|'Raid'='Jackpot',count=2, raidOverrides: Partial<ConfigData['raid']> = {}, modern=false) {
  const save=newSave('2026-11-17T00:00:00.000Z'),items=new Map<string,any>([['PROFILE',save.profile],['PROGRESS',save.progress],['WALLET',save.wallet]]);
  const player=save.profile.playerId;
  const partitions = new Map<string, Map<string, any>>([[player, items]]);
  const partition = (id: string) => {
    if (!partitions.has(id)) partitions.set(id, new Map());
    return partitions.get(id)!;
  };
  const db:BonusStore = {
    get:async(id,sk)=>structuredClone(partitions.get(id)?.get(sk)),
    list:async(id,prefix)=>[...(partitions.get(id) ?? [])].filter(([k])=>k.startsWith(prefix))
      .map(([k,v])=>({...structuredClone(v),_key:k})),
    commit:async(id,writes:Write[])=>{
      for(const w of writes) {
        const value = partition(w.owner ?? id).get(w.sk);
        const valid = w.check
          ? partitions.get(w.check.key.PK.replace(/^PLAYER#/, ''))?.get(w.check.key.SK)?.[w.check.field] === w.check.value
          : w.expectedVersion === undefined ? !value : value?.version === w.expectedVersion;
        if (!valid) { const e=new Error();e.name='TransactionCanceledException';throw e; }
      }
      for(const w of writes) {
        if (w.check) continue;
        const rows = partition(w.owner ?? id);
        if (w.delete) rows.delete(w.sk); else rows.set(w.sk,structuredClone(w.value));
      }
    },
  };
  const players:PlayerRepository={find:async principal=>principal.subject==='owner'?player:
    partitions.get(principal.subject)?.has('PROFILE') ? principal.subject : undefined,
    read:async id=>structuredClone({profile:partition(id).get('PROFILE'),progress:partition(id).get('PROGRESS'),
      wallet:partition(id).get('WALLET')}) as Save,create:async()=>{}};
  const configs:ConfigSource={load:async name=>{
    const result = load(name);
    if (name === 'raid') {
      const data=result.data as ConfigData['raid'];
      delete data.attackWorldReward;
      delete data.raidWorldReward;
      if (!modern) {
        delete data.attackEconomy;
        delete data.raidEconomy;
        delete data.costumePointPerWin;
        Object.assign(data,{multiplier:10,eligibleUpgradeCost:10,initialFacilityLevels:[1,1,1,1,1],levelSource:'CONFIG_INITIAL',
          bags:{count:5,winners:3,picks:3,minGold:100,maxGold:300,goldCap:900,costumePointPerWin:1}});
      }
      Object.assign(data, raidOverrides);
    }
    return result;
  }};
  const drops=new DropService(players,db,{pick:async()=>{throw new Error('No pool needed');}},()=>Date.parse(save.wallet.updatedAt),undefined,configs);
  await drops.open(p);
  const c=newCollection(save.wallet.updatedAt);c[kind==='Jackpot'?'jackpotTickets':'raidTickets']=count;items.set('COLLECTION',c);
  items.set('BONUS#batch#'+kind,{schemaVersion:1,version:1,updatedAt:save.wallet.updatedAt,kind,total:count,completed:0,totalReward:0,roundId:'source-round',cause:'round-collection',announced:false,status:'PENDING'});
  let now=Date.parse(save.wallet.updatedAt);
  const botSettings=structuredClone(DEFAULT_BOTS);
  const bonus=new BonusService(players,db,drops,configs,()=>now,()=>9999,{load:async()=>structuredClone(botSettings)});
  return {bonus,drops,items,db,configs,players,save,botSettings,partition,advance:(ms:number)=>{now+=ms;}};
}
describe('versioned S3 game config',()=>{
  it('validates all four exact current policies and environment isolation',()=>{
    for(const name of ['collection','journey','jackpot','raid'] as const)expect(load(name).contentHash).toHaveLength(64);
    expect(()=>parseConfig('journey',JSON.stringify({...load('journey'),contentHash:undefined,environment:'prod'}),'dev')).toThrow();
    const j=load('jackpot');j.data.weights[0]=1;
    expect(()=>parseConfig('jackpot',JSON.stringify({schemaVersion:1,environment:'dev',version:'bad',data:j.data}),'dev')).toThrow();
  });
  it('caches for 60 seconds and fails closed on invalid updates without serving stale settings',async()=>{
    let now=0,calls=0,invalid=false;
    const s3={send:async(command: unknown)=>{
      if (command instanceof ListObjectsV2Command) return {Contents:[]};
      calls++;
      return {ContentLength:100,Body:{transformToString:async()=>invalid?'{}':readFileSync(new URL('../config/dev/journey.json',import.meta.url),'utf8')}};
    }} as unknown as S3Client;
    const configs=new GameConfigs(s3,'bucket','dev',()=>now);
    await Promise.all([configs.load('journey'),configs.load('journey')]);expect(calls).toBe(1);
    await configs.load('journey');expect(calls).toBe(1);now=60001;invalid=true;
    await expect(configs.load('journey')).rejects.toMatchObject({code:'GAME_CONFIG_INVALID'});expect(calls).toBe(2);
  });
  it('loads updated Journey rewards after cache expiry',async()=>{
    let now=0, text=readFileSync(new URL('../config/dev/journey.json',import.meta.url),'utf8');
    const s3={send:async()=>({ContentLength:100,Body:{transformToString:async()=>text}})} as unknown as S3Client;
    const configs=new GameConfigs(s3,'bucket','dev',()=>now), first=await configs.load('journey');
    const changed=JSON.parse(text); changed.version='journey-v3'; changed.data.rewards[0].rewardAmount=123; text=JSON.stringify(changed);
    expect((await configs.load('journey')).contentHash).toBe(first.contentHash);
    now=60001; const updated=await configs.load('journey');
    expect(updated.version).toBe('journey-v3'); expect(updated.contentHash).not.toBe(first.contentHash);
    expect('rewards' in updated.data && updated.data.rewards[0]!.rewardAmount).toBe(123);
  });
  it('reads all world definitions from one cached release and never falls back when an active release is invalid', async () => {
    const configs = Object.fromEntries(economyNames.map(name => [name,
      JSON.parse(readFileSync(new URL(`../config/dev/${name}.json`, import.meta.url), 'utf8'))]));
    let text = JSON.stringify({ schemaVersion: 1, environment: 'dev', releaseId: randomUUID(), configs });
    let now = 0, reads = 0;
    const key = 'game-config/dev/v1/economy-release.json';
    const s3 = { send: async (command: { input: { Key?: string; Prefix?: string } }) => {
      if (command instanceof ListObjectsV2Command) return { Contents: [{ Key: key }] };
      expect(command.input.Key).toBe(key);
      reads++;
      return { ContentLength: Buffer.byteLength(text), Body: { transformToString: async () => text } };
    } } as unknown as S3Client;
    const source = new GameConfigs(s3, 'bucket', 'dev', () => now);
    const [world, buildings, rewards] = await source.loadWorldBundle();
    expect(new Set([world.data.releaseId, buildings.data.releaseId, rewards.data.releaseId]).size).toBe(1);
    expect((await source.load('raid')).version).toBe('raid-v5');
    const issued = await source.loadRaidSnapshot();
    expect(reads).toBe(1);
    now = 60000;
    text = '{}';
    await expect(source.loadWorldBundle()).rejects.toMatchObject({ code: 'GAME_CONFIG_INVALID' });
    expect((await issued.loadWorldBundle())[1].contentHash).toBe(buildings.contentHash);
    expect(reads).toBe(2);
  });
  it('reproduces each jackpot probability bucket for all 10000 rolls',()=>{
    const j=load('jackpot'),counts=[0,0,0,0,0,0];for(let roll=0;roll<10000;roll++)counts[jackpotSegment(j.data.weights,roll)]!++;
    expect(counts).toEqual([3500,2500,1800,1200,800,200]);expect(j.data.rewards).toEqual([100,250,500,1000,2500,5000]);
  });
});

describe('world-based Attack multipliers', () => {
  const policy = { baseBps: 50, blockedBps: 1000 };
  async function prepare(multiplier: number, shieldCount: number, balance = 0, targetWorld: 'palace' | 'oasis' = 'palace',
    remainder = 2, automaticBatch?: true) {
    const f = await fixture('Raid', multiplier + remainder, { attackWorldReward: policy }, true);
    const remote = newSave(f.save.wallet.updatedAt);
    const defender = remote.profile.playerId, attacker = f.save.profile.playerId;
    remote.progress.worldId = targetWorld;
    remote.progress.highestUnlockedWorld = 4;
    remote.progress.facilityLevels = [2, 3, 4, 5, 2];
    const rows = f.partition(defender);
    rows.set('PROFILE', remote.profile);
    rows.set('PROGRESS', remote.progress);
    rows.set('WALLET', { ...remote.wallet, yallaPoint: balance });
    rows.set('COLLECTION', { ...newCollection(remote.wallet.updatedAt), shieldCount });
    f.partition(`FRIENDS#PAIR#${[attacker, defender].sort().join('#')}`).set('STATE', { state: 'ACCEPTED', revision: randomUUID() });
    let index = 0;
    Object.assign(f.items.get('BONUS#batch#Raid'), createRaidAssignments(multiplier + remainder, () =>
      index++ === multiplier ? 'RAID' : 'ATTACK'));
    const readConfig = f.configs.load;
    f.configs.load = async name => {
      const config = await readConfig(name);
      if (name === 'world-buildings') Object.assign((config.data as ConfigData['world-buildings']).worldOverrides, {
        dunes: { upgradePrices: [101, 102, 103, 104] },
        palace: { upgradePrices: [50, 500, 1000, 25000] },
      });
      return config;
    };
    await f.bonus.ensure(p, 'Raid');
    const id = randomUUID();
    const began = await f.bonus.beginRaid(p, { requestId: id, targetPlayerId: defender, automaticBatch });
    return { ...f, rows, defender, id, began };
  }

  it('sums only the 20 upgrade prices and floors once at payout without a minimum', async () => {
    const catalog = await loadWorldCatalog({ load: async name => load(name) });
    for (const world of catalog.worlds.filter(world => world.enabled)) {
      expect(world.buildings).toHaveLength(5);
      expect(worldConstructionCost(world)).toBe(200);
    }
    expect(worldAttackReward(0, 50, 1000, 1000, false)).toBe(0);
    expect(worldAttackReward(4250, 50, 1000, 3, false)).toBe(63);
    expect(worldAttackReward(200, 50, 1000, 1, true)).toBe(0);
    expect(worldAttackReward(200, 50, 1000, 10, true)).toBe(1);
    expect(worldAttackReward(20 * 2147483647, 10000, 10000, 1000, true)).toBe(20 * 2147483647 * 1000);
  });

  it.each(supportedDropMultipliers.flatMap(multiplier => [false, true].map(blocked => ({ multiplier, blocked }))))
    ('settles Attack x$multiplier with blocked=$blocked and one defender effect', async ({ multiplier, blocked }) => {
      const f = await prepare(multiplier, blocked ? 2 : 0, 999999);
      expect(f.began.result!.operation).toMatchObject({
        worldId: 'palace', attackRewardBasis: { worldId: 'dunes', totalCost: 2050, baseBps: 50, blockedBps: 1000 },
      });
      const fromDisk = f.configs.load;
      f.configs.load = async name => {
        const config = await fromDisk(name);
        if (name === 'raid') (config.data as ConfigData['raid']).attackWorldReward = { baseBps: 9999, blockedBps: 9999 };
        return config;
      };
      const command = { requestId: randomUUID(), facilityId: 3, multiplier };
      const [first, replay] = await Promise.all([f.bonus.attack(p, f.id, command), f.bonus.attack(p, f.id, command)]);
      const reward = Math.floor(2050 * multiplier / (blocked ? 2000 : 200));
      expect(first.result!.result).toMatchObject({ rewardAmount: reward, ticketsUsed: multiplier, shieldConsumed: blocked });
      expect(replay.result!.result).toEqual(first.result!.result);
      expect((await f.bonus.get(p)).bonus.raid.activities).toContainEqual(first.result!.result);
      expect(f.items.get('WALLET').yallaPoint).toBe(reward);
      expect(f.rows.get('WALLET').yallaPoint).toBe(999999);
      expect(f.rows.get('PROGRESS').facilityLevels).toEqual([2, 3, 4, blocked ? 5 : 4, 2]);
      expect(f.rows.get('COLLECTION').shieldCount).toBe(blocked ? 1 : 0);
      expect(f.items.get('COLLECTION').raidTickets).toBe(2);
      const ack = await f.bonus.acknowledge(p, 'Raid', f.id);
      expect(ack.bonus.run.completed).toBe(multiplier);
      expect(ack.bonus.run.eventTypes.slice(multiplier)).toEqual(['RAID', 'ATTACK']);
      expect((await f.bonus.acknowledge(p, 'Raid', f.id)).bonus.run.completed).toBe(multiplier);
    });

  it.each([1, 10, 50, 51, 100, 125])('automatically spends exactly %i shared tickets on one Attack', async tickets => {
    const f = await prepare(tickets, 0, 999999, 'palace', 0, true);
    expect(f.began.result!.operation).toMatchObject({automaticTicketsUsed:tickets});
    const replayed = await f.bonus.beginRaid(p, {requestId:randomUUID(), automaticBatch:true});
    expect(replayed.result!.operation).toMatchObject({raidId:f.id, automaticTicketsUsed:tickets});
    await expect(f.bonus.attack(p, f.id, {requestId:randomUUID(), facilityId:3, multiplier:3}))
      .rejects.toMatchObject({code:'ATTACK_MULTIPLIER_UNAVAILABLE'});
    const command = {requestId:randomUUID(), facilityId:3};
    const paid = await f.bonus.attack(p, f.id, command);
    expect(paid.result!.result).toMatchObject({ticketsUsed:tickets,rewardAmount:Math.floor(2050 * tickets / 200)});
    expect((await f.bonus.attack(p, f.id, command)).result!.result).toEqual(paid.result!.result);
    const ack = await f.bonus.acknowledge(p, 'Raid', f.id);
    expect(ack.bonus.run).toBeNull();
    expect(ack.bonus.raid.activeRaid).toBeNull();
    expect(ack.collection!.raidTickets).toBe(0);
    expect(f.rows.get('PROGRESS').facilityLevels).toEqual([2,3,4,4,2]);
  });

  it('returns to Drop after one x50 Attack and resumes the preserved queue explicitly', async () => {
    const f = await prepare(50, 0, 999999);
    const paid = await f.bonus.attack(p, f.id, { requestId: randomUUID(), facilityId: 3, multiplier: 50 });
    expect(paid.result!.result).toMatchObject({ ticketsUsed: 50, rewardAmount: 512 });
    const [ack, replay] = await Promise.all([
      f.bonus.acknowledge(p, 'Raid', f.id, true), f.bonus.acknowledge(p, 'Raid', f.id, true),
    ]);
    for (const snapshot of [ack, replay, await f.bonus.get(p)]) {
      expect(snapshot.bonus.run).toBeNull();
      expect(snapshot.bonus.raid.activeRaid).toBeNull();
      expect(snapshot.bonus.raidDeferred).toBe(true);
      expect(snapshot.collection!.raidTickets).toBe(2);
      expect(snapshot.bonus.queue[0].eventTypes.slice(snapshot.bonus.queue[0].completed)).toEqual(['RAID', 'ATTACK']);
    }
    await expect(f.bonus.beginRaid(p, { requestId: randomUUID() })).rejects.toMatchObject({ code: 'NO_BONUS_ENTITLEMENT' });
    const resumed = await f.bonus.ensure(p, 'Raid');
    expect(resumed.bonus.raidDeferred).toBe(false);
    expect(resumed.bonus.run.completed).toBe(50);
    expect((await f.bonus.beginRaid(p, { requestId: randomUUID() })).result!.operation.eventType).toBe('RAID');
    expect(f.items.get('WALLET').yallaPoint).toBe(512);
  });

  it('keeps the same base across different opponents and rejects a multiplier above the shared balance', async () => {
    const a = await prepare(1, 0, 10, 'palace');
    const b = await prepare(1, 0, 200000, 'oasis');
    const command = { requestId: randomUUID(), facilityId: 1 };
    await expect(a.bonus.attack(p, a.id, { ...command, multiplier: 5 })).rejects.toMatchObject({ code: 'INSUFFICIENT_RAID_TICKETS' });
    const [one, two] = await Promise.all([a.bonus.attack(p, a.id, command), b.bonus.attack(p, b.id, { ...command, facilityId: 3 })]);
    expect(one.result!.result.rewardAmount).toBe(10);
    expect(two.result!.result.rewardAmount).toBe(10);
  });

  it('reopens a paid bot Attack without another debit and acknowledges the full batch', async () => {
    const f = await fixture('Raid', 1000, { attackWorldReward: policy }, true);
    await f.bonus.ensure(p, 'Raid');
    const id = randomUUID();
    const opened = await f.bonus.beginRaid(p, { requestId: id });
    const facilityId = (opened.result!.operation.eligibleCosts as (number | null)[]).findIndex(value => value !== null);
    expect(facilityId).toBeGreaterThanOrEqual(0);
    const command = { requestId: randomUUID(), facilityId, multiplier: 1000 as const };
    const paid = await f.bonus.attack(p, id, command);
    expect(paid.result!.result).toMatchObject({ ticketsUsed: 1000, rewardAmount: 1000 });
    const resumed = new BonusService(f.players, f.db, f.drops, f.configs, () => Date.parse(f.save.wallet.updatedAt),
      undefined, { load: async () => f.botSettings });
    expect((await resumed.attack(p, id, command)).result!.result).toEqual(paid.result!.result);
    expect((await resumed.acknowledge(p, 'Raid', id)).bonus.run.completed).toBe(1000);
    expect(f.items.get('COLLECTION').raidTickets).toBe(0);
    expect(f.items.get('WALLET').yallaPoint).toBe(1000);
  });

  it('leaves tickets and the defender unchanged on overflow or cancellation', async () => {
    const f = await prepare(1000, 0);
    const wallet = f.items.get('WALLET');
    wallet.yallaPoint = 2147483647 - 10250 + 1;
    const command = { requestId: randomUUID(), facilityId: 3, multiplier: 1000 as const };
    await expect(f.bonus.attack(p, f.id, command)).rejects.toMatchObject({ code: 'ATTACK_REWARD_CAPACITY' });
    expect(f.items.get('COLLECTION').raidTickets).toBe(1002);
    expect(f.rows.get('PROGRESS').facilityLevels[3]).toBe(5);
    await f.bonus.cancelRaid(p, f.id);
    await expect(f.bonus.attack(p, f.id, command)).rejects.toMatchObject({ code: 'RAID_CANCELLED' });
    expect(f.items.get('COLLECTION').raidTickets).toBe(1002);
    expect(f.rows.get('PROGRESS').facilityLevels[3]).toBe(5);
  });
});

describe('shared ordered YALLA tickets', () => {
  it.each([3, 5] as const)('uses Attack x%i for a mixed queue and preserves the unspent suffix', async multiplier => {
    const f = await fixture('Raid', 5, {
      attackWorldReward: { baseBps: 50, blockedBps: 1000 },
    }, true);
    const batch = f.items.get('BONUS#batch#Raid');
    Object.assign(batch, { total: 2, eventTypes: ['ATTACK', 'RAID'] });
    f.items.set('BONUS#later#Raid', { ...batch, total: 3, eventTypes: ['RAID', 'ATTACK', 'RAID'] });
    await f.bonus.ensure(p, 'Raid');
    const id = randomUUID(), opened = await f.bonus.beginRaid(p, { requestId: id });
    expect(opened.result!.operation).toMatchObject({ eventType: 'ATTACK' });
    const facilityId = (opened.result!.operation.eligibleCosts as (number | null)[]).findIndex(cost => cost !== null);
    const command = { requestId: randomUUID(), facilityId, multiplier };
    const paid = await f.bonus.attack(p, id, command);
    expect(paid.result!.result).toMatchObject({ ticketsUsed: multiplier, rewardAmount: multiplier, shieldConsumed: false });
    expect((await f.bonus.attack(p,id,command)).result!.result).toEqual(paid.result!.result);
    expect(paid.collection!.raidTickets).toBe(5 - multiplier);
    const ack = await f.bonus.acknowledge(p, 'Raid', id);
    expect(ack.bonus.run.completed).toBe(2);
    const state = await f.bonus.finish(p, 'Raid');
    if (multiplier === 5) {
      expect(state.bonus.queue).toEqual([]);
      expect(f.items.get('BONUS#later#Raid').status).toBe('DONE');
    } else {
      const rest = state.bonus.queue[0];
      expect(rest.eventTypes.slice(rest.completed)).toEqual(['ATTACK', 'RAID']);
    }
  });

  it.each([3, 1000] as const)('locks bot Raid x%i on the first bag and consumes a mixed prefix after two picks', async multiplier => {
    const total = multiplier + 2;
    const f = await fixture('Raid', total);
    let event = 0;
    Object.assign(f.items.get('BONUS#batch#Raid'), createRaidAssignments(total, () => {
      const index = event++;
      if (index === multiplier) return 'ATTACK';
      if (index === multiplier + 1) return 'RAID';
      return index % 2 === 0 ? 'RAID' : 'ATTACK';
    }));
    await f.bonus.ensure(p, 'Raid');
    const cancelled = randomUUID();
    expect((await f.bonus.beginRaid(p, { requestId: cancelled })).result!.operation.eventType).toBe('RAID');
    await f.bonus.cancelRaid(p, cancelled);
    const id = randomUUID();
    const opened = await f.bonus.beginRaid(p, { requestId: id });
    expect(opened.result!.operation).toMatchObject({ eventType: 'RAID' });
    const first = { requestId: randomUUID(), bagId: 0, multiplier };
    await f.bonus.pick(p, id, first);
    expect((await f.bonus.get(p)).bagRaid).toMatchObject({ ticketsUsed: multiplier });
    expect(f.items.get('COLLECTION').raidTickets).toBe(total);
    await expect(f.bonus.cancelRaid(p, id)).rejects.toMatchObject({ code: 'RAID_ALREADY_STARTED' });
    await expect(f.bonus.pick(p, id, { requestId: randomUUID(), bagId: 1, multiplier: 5 }))
      .rejects.toMatchObject({ code: 'RAID_MULTIPLIER_UNAVAILABLE' });
    const last = { requestId: randomUUID(), bagId: 1 };
    const [paid, replay] = await Promise.all([f.bonus.pick(p, id, last), f.bonus.pick(p, id, last)]);
    const base = (f.items.get(`RAID#${id}`).bagGold as number[]).slice(0, 2).reduce((sum, gold) => sum + gold, 0);
    expect(paid.result).toMatchObject({ picks: [{ bagId: 0 }, { bagId: 1 }],
      result: { ticketsUsed: multiplier, rewardAmount: multiplier * base } });
    expect(replay.result!.result).toEqual(paid.result!.result);
    expect(paid.collection!.raidTickets).toBe(2);
    await expect(f.bonus.pick(p, id, { requestId: randomUUID(), bagId: 2 }))
      .rejects.toMatchObject({ code: 'RAID_ALREADY_SETTLED' });
    const ack = await f.bonus.acknowledge(p, 'Raid', id);
    expect(ack.bonus.run.eventTypes.slice(ack.bonus.run.completed)).toEqual(['ATTACK', 'RAID']);
  });

  it('keeps real-player Raid at x1 until its payout policy is configured', async () => {
    const f = await fixture('Raid', 5);
    f.items.get('BONUS#batch#Raid').eventTypes = ['RAID', 'ATTACK', 'RAID', 'ATTACK', 'RAID'];
    const target = newSave(f.save.wallet.updatedAt), targetId = target.profile.playerId;
    const rows = f.partition(targetId);
    rows.set('PROFILE', target.profile);
    rows.set('PROGRESS', target.progress);
    rows.set('WALLET', { ...target.wallet, yallaPoint: 1000 });
    rows.set('ACTIVITY', { lastActiveAt: f.save.wallet.updatedAt });
    f.partition(`FRIENDS#PAIR#${[f.save.profile.playerId, targetId].sort().join('#')}`)
      .set('STATE', { state: 'ACCEPTED', revision: randomUUID() });
    f.advance(6 * 60_000);
    await f.bonus.ensure(p, 'Raid');
    const id = randomUUID();
    const begun = await f.bonus.beginRaid(p, { requestId: id, targetPlayerId: targetId });
    expect(begun.result!.operation).toMatchObject({ eventType: 'RAID' });
    await expect(f.bonus.pick(p, id, { requestId: randomUUID(), bagId: 0, multiplier: 5 }))
      .rejects.toMatchObject({ code: 'RAID_MULTIPLIER_UNAVAILABLE' });
    expect(f.items.get('COLLECTION').raidTickets).toBe(5);
    expect(rows.get('WALLET').yallaPoint).toBe(1000);
  });
});

describe('world Raid accounting', () => {
  const raidWorldReward = { balanceRateBps: 200, bagWeightsBps: [1000, 2000, 2000, 0, 0] as [number, number, number, number, number] };
  async function setup(multiplier: number, defenderBalance?: number, remainder = 1, automaticBatch?: true, overrides: Partial<ConfigData['raid']> = {}) {
    const total = multiplier + remainder;
    const f = await fixture('Raid', total, { raidWorldReward, ...overrides }, true);
    f.items.get('BONUS#batch#Raid').eventTypes = ['RAID', ...Array(total - 1).fill('ATTACK')];
    const source = f.configs.load;
    f.configs.load = async name => {
      const config = await source(name);
      if (name === 'world-buildings')
        (config.data as ConfigData['world-buildings']).worldOverrides.dunes = { upgradePrices: [2500, 2500, 2500, 2500] };
      return config;
    };
    const target = newSave(f.save.wallet.updatedAt), targetId = target.profile.playerId;
    const rows = f.partition(targetId);
    if (defenderBalance !== undefined) {
      rows.set('PROFILE', target.profile);
      rows.set('PROGRESS', { ...target.progress, worldId: 'palace', highestUnlockedWorld: 4 });
      rows.set('WALLET', { ...target.wallet, yallaPoint: defenderBalance });
      rows.set('ACTIVITY', { lastActiveAt: f.save.wallet.updatedAt });
      f.partition(`FRIENDS#PAIR#${[f.save.profile.playerId, targetId].sort().join('#')}`)
        .set('STATE', { state: 'ACCEPTED', revision: randomUUID() });
      f.advance(6 * 60_000);
    }
    await f.bonus.ensure(p, 'Raid');
    const id = randomUUID();
    const opened = await f.bonus.beginRaid(p, { requestId: id, automaticBatch, ...(defenderBalance === undefined ? {} : { targetPlayerId: targetId }) });
    expect(opened.result!.operation.raidRewardBasis).toMatchObject({ totalCost: 50000, referenceBalance: 1000, worldId: 'dunes' });
    expect(JSON.stringify(opened)).not.toMatch(/defenderBagGold|bagGold/);
    const stored = f.items.get(`RAID#${id}`);
    const bagIds = (stored.bagGold as number[]).flatMap((gold, index) => gold > 0 ? [index] : [])
      .sort((a, b) => stored.bagGold[b] - stored.bagGold[a]).slice(0, 2);
    return { ...f, rows, id, bagIds, stored };
  }

  it.each(supportedDropMultipliers.flatMap(multiplier => [undefined, 10000].map(balance => ({ multiplier, balance }))))
    ('pays the same world reward at x$multiplier with defender balance $balance', async ({ multiplier, balance }) => {
      const f = await setup(multiplier, balance);
      const plannedDebit = balance === undefined ? 0 :
        f.bagIds.reduce((sum, index) => sum + f.stored.defenderBagGold[index], 0);
      const picks = f.bagIds.map(bagId => ({ requestId: randomUUID(), bagId }));
      await f.bonus.pick(p, f.id, { ...picks[0]!, multiplier });
      const [paid, replay] = await Promise.all([f.bonus.pick(p, f.id, picks[1]!), f.bonus.pick(p, f.id, picks[1]!)]);
      const credited = 400 * multiplier, debit = Math.min(credited, plannedDebit);
      const baseCostumePoint = f.bagIds.reduce((sum, bagId) => sum + f.stored.bagCostumePoints[bagId], 0);
      expect(paid.result!.result).toMatchObject({ ticketsUsed: multiplier, attackerCreditedYP: credited,
        defenderDebitedYP: debit, systemMintedYP: credited - debit, burnedYP: 0, baseCostumePoint, costumePoint: baseCostumePoint * multiplier });
      expect(replay.result!.result).toEqual(paid.result!.result);
      expect(f.items.get('WALLET').yallaPoint).toBe(credited);
      expect(f.items.get('WALLET').costumePoint).toBe(baseCostumePoint * multiplier);
      if (balance !== undefined) expect(f.rows.get('WALLET').yallaPoint).toBe(balance - debit);
      expect(f.items.get('COLLECTION').raidTickets).toBe(1);
      const resumed = await f.bonus.get(p);
      expect(resumed.bagRaid!.result).toEqual(paid.result!.result);
      expect(JSON.stringify(resumed)).not.toContain('defenderBagGold');
    });

  it.each([1, 10, 50, 100, 125])('ends one x%i Raid after two picks and marks the fully consumed batch done', async tickets => {
    const f = await setup(tickets, undefined, 0, true);
    for (const bagId of f.bagIds)
      await f.bonus.pick(p, f.id, { requestId: randomUUID(), bagId });
    const ack = await f.bonus.acknowledge(p, 'Raid', f.id);
    expect(ack.bonus.run).toBeNull();
    expect(ack.bonus.queue).toEqual([]);
    expect(ack.bonus.raid.activeRaid).toBeNull();
    expect(ack.collection!.raidTickets).toBe(0);
    expect(f.items.get('BONUS#batch#Raid')).toMatchObject({ completed: tickets, status: 'DONE', totalReward: 400 * tickets });
  });

  it.each([0, 1, 2])('settles %i selected CP bags independently at x20', async selectedPoints => {
    const f = await setup(20, undefined, 0, true);
    const points = f.stored.bagCostumePoints as number[];
    expect(points.slice().sort()).toEqual([0, 0, 0, 1, 1]);
    expect((await f.bonus.get(p)).bagRaid).not.toHaveProperty('bagCostumePoints');
    const selected = points.flatMap((point, bagId) => point ? [bagId] : []).slice(0, selectedPoints)
      .concat(points.flatMap((point, bagId) => point ? [] : [bagId]).slice(0, 2 - selectedPoints));
    let settled;
    for (const bagId of selected) {
      const request = { requestId: randomUUID(), bagId };
      settled = await f.bonus.pick(p, f.id, request);
      expect(settled.selection).toMatchObject({ costumePoint: points[bagId], gold: f.stored.bagGold[bagId] });
      expect((await f.bonus.pick(p, f.id, request)).selection).toEqual(settled.selection);
    }
    const baseYP = selected.reduce((sum, bagId) => sum + f.stored.bagGold[bagId], 0);
    expect(settled!.result!.result).toMatchObject({ baseCostumePoint: selectedPoints,
      costumePoint: selectedPoints * 20, rewardAmount: baseYP * 20 });
    expect(f.items.get('WALLET').costumePoint).toBe(selectedPoints * 20);
  });

  it('reveals YP-only, CP-only, and combined bags from a previously issued three-pick Raid', async () => {
    const f = await setup(20, undefined, 0, true);
    f.stored.operation.pickLimit = 3;
    const [goldOnly, both] = f.bagIds;
    const cpOnly = (f.stored.bagGold as number[]).findIndex(gold => gold === 0);
    f.stored.bagCostumePoints = f.stored.bagGold.map((_: number, index: number) => index === both || index === cpOnly ? 1 : 0);
    const [first, second, last] = [goldOnly!, cpOnly, both!].map(bagId => ({ requestId: randomUUID(), bagId }));
    const yp = await f.bonus.pick(p, f.id, first!);
    const cp = await f.bonus.pick(p, f.id, second!);
    const combined = await f.bonus.pick(p, f.id, last!);
    expect(yp.selection).toMatchObject({ outcome: 'GOLD', costumePoint: 0 });
    expect(cp.selection).toMatchObject({ gold: 0, costumePoint: 1 });
    expect(combined.selection).toMatchObject({ outcome: 'GOLD', costumePoint: 1 });
    expect(combined.result!.result.baseCostumePoint).toBe(2);
    expect(combined.result!.result.costumePoint).toBe(40);
  });

  it.each([0, 5])('uses the configured CP placement count %i and quantity', async count => {
    const f = await setup(1, undefined, 0, true, { costumePointBagCount: count, costumePointPerWin: 2 });
    expect(f.stored.bagCostumePoints).toEqual(Array(5).fill(count ? 2 : 0));
  });

  it('rejects costume point overflow without debiting Raid tickets or crediting YP', async () => {
    const f = await setup(20, undefined, 0, true);
    const points = f.stored.bagCostumePoints as number[];
    const [first, last] = points.flatMap((point, bagId) => point > 0 ? [bagId] : []);
    await f.bonus.pick(p, f.id, { requestId: randomUUID(), bagId: first! });
    const openingPoints = 2147483647 - 39;
    f.items.get('WALLET').costumePoint = openingPoints;
    await expect(f.bonus.pick(p, f.id, { requestId: randomUUID(), bagId: last! }))
      .rejects.toMatchObject({ code: 'RAID_REWARD_CAPACITY' });
    expect(f.items.get('WALLET')).toMatchObject({ yallaPoint: 0, costumePoint: openingPoints });
    expect(f.items.get('COLLECTION').raidTickets).toBe(20);
  });

  it.each([{ balance: 100, debit: 50 }, { balance: 99, debit: 0 }])
    ('pays the world amount when the defender drops to $balance YP after issue', async ({ balance, debit }) => {
      const f = await setup(10, 10000);
      f.rows.get('WALLET').yallaPoint = balance;
      const baseCostumePoint = f.bagIds.reduce((sum, bagId) => sum + f.stored.bagCostumePoints[bagId], 0);
      let settled;
      for (const bagId of f.bagIds)
        settled = await f.bonus.pick(p, f.id, { requestId: randomUUID(), bagId, multiplier: 10 });
      expect(settled!.result!.result).toMatchObject({ attackerCreditedYP: 4000, defenderDebitedYP: debit,
        systemMintedYP: 4000 - debit, burnedYP: 0, baseCostumePoint, costumePoint: baseCostumePoint * 10 });
      expect(f.rows.get('WALLET').yallaPoint).toBe(balance - debit);
    });

  it.each([undefined, 10000])('blocks an overflowing world Raid before any pick, defender balance %s', async balance => {
    const f = await setup(1000, balance);
    f.items.get('WALLET').yallaPoint = 2147483647 - 400000 + 1;
    await expect(f.bonus.pick(p, f.id, { requestId: randomUUID(), bagId: f.bagIds[0]!, multiplier: 1000 }))
      .rejects.toMatchObject({ code: 'RAID_REWARD_CAPACITY' });
    expect(f.items.get(`RAID#${f.id}`).picks).toEqual([]);
    expect(f.items.get('COLLECTION').raidTickets).toBe(1001);
    if (balance !== undefined) expect(f.rows.get('WALLET').yallaPoint).toBe(balance);
  });
});
describe('config-driven Collection and Journey',()=>{
  it('validates weights and maps every roll to the configured reward, including above-cap energy',()=>{
    const config=load('journey'), counts=new Map<string,number>();
    expect('rewards' in config.data).toBe(true);
    if (!('rewards' in config.data)) throw new Error('Expected weighted rewards');
    const invalid=structuredClone(config.data); invalid.rewards[0]!.weight--;
    expect(()=>parseConfig('journey',JSON.stringify({schemaVersion:1,environment:'dev',version:'bad',data:invalid}),'dev')).toThrow();
    for(let roll=0;roll<10000;roll++) {
      const s=newSave(); s.progress.distance='295'; s.wallet.energy=50;
      const r=settle(s.wallet,s.progress,newCollection('now'),{ball:'Ball001',color:'RED',symbol:'Y'},'BLUE',1,s.wallet.updatedAt,load('collection').data,config.data,undefined,()=>roll * 100);
      const award=r.journeyAward.rewards[0]!; const key=`${award.rewardType}:${award.rewardAmount}`;
      counts.set(key,(counts.get(key)??0)+1);
      expect(r.wallet.energy).toBe(50+r.reward.distanceEnergy);
      expect(r.wallet.yallaPoint).toBe(10+r.reward.distanceYallaPoint);
    }
    expect(Object.fromEntries(counts)).toEqual({'YallaPoint:100':3500,'YallaPoint:250':2500,'YallaPoint:500':1500,'Energy:3':2000,'Energy:5':500});
  });
  it('retains latest Camel Shield and overflow policy, never old Camel Energy 30',()=>{
    const s=newSave(),c=newCollection('now');c.camelProgress=4;
    const args=[s.wallet,s.progress,c,{ball:'Ball003',color:'RED',symbol:'Camel'},'RED',1,s.wallet.updatedAt] as const;
    const first=settle(...args,load('collection').data,load('journey').data);expect(first.reward.shields).toBe(1);expect(first.reward.collectionEnergy).toBe(0);
    c.shieldCount=3;expect(settle(...args,load('collection').data,load('journey').data).reward.collectionEnergy).toBe(3);
  });
  it('preserves absolute milestone watermark across interval and reward changes',()=>{
    const s=newSave(),c=newCollection('now'),j={distancePerChest:'300',repeat:'REPEATING' as const,rewardType:'Energy' as const,rewardAmount:20};s.progress.distance='380';s.progress.lastDistanceMilestone='1';
    j.distancePerChest='30';
    const r=settle(s.wallet,s.progress,c,{ball:'Ball001',color:'RED',symbol:'Star'},'BLUE',3,s.wallet.updatedAt,load('collection').data,j,{processedDistance:'380',claimedChestCount:'1'});
    expect(r.progress.distance).toBe('410');expect(r.journeyAward.count).toBe('1');expect(r.reward.distanceEnergy).toBe(20);
    expect(r.journeyCheckpoint).toEqual({processedDistance:'410',claimedChestCount:'2'});
    j.distancePerChest='300';const next=settle(r.wallet,r.progress,r.collection,{ball:'Ball001',color:'RED',symbol:'Star'},'BLUE',1,s.wallet.updatedAt,load('collection').data,j,r.journeyCheckpoint);
    expect(next.reward.distanceEnergy).toBe(0);
  });
  it('supports once-only and configured reward kind without retroactive grants',()=>{
    const s=newSave(),j={distancePerChest:'300',repeat:'ONCE' as const,rewardType:'YallaPoint' as const,rewardAmount:7};s.progress.distance='295';
    const r=settle(s.wallet,s.progress,newCollection('now'),{ball:'Ball001',color:'RED',symbol:'Star'},'BLUE',1,s.wallet.updatedAt,load('collection').data,j);
    expect(r.reward.distanceYallaPoint).toBe(7);expect(r.wallet.yallaPoint).toBe(17);
    const more=settle(r.wallet,{...r.progress,distance:'595'},r.collection,{ball:'Ball001',color:'RED',symbol:'Star'},'BLUE',1,s.wallet.updatedAt,load('collection').data,j,r.journeyCheckpoint);
    expect(more.reward.distanceYallaPoint).toBe(0);
  });
});
describe('atomic bonus lifecycle',()=>{
  it.each([2,1,0])('settles %i winning bags once and restores every stage without leaking unrevealed bags', async wins => {
    const f=await fixture('Raid',2);
    f.items.get('BONUS#batch#Raid').eventTypes=['RAID','ATTACK'];
    f.items.get('COLLECTION').shieldCount=3;
    const loadCurrent=f.configs.load;
    if(wins===0)f.configs.load=async name=>{
      const config=await loadCurrent(name);
      if(name==='raid')Object.assign((config as ReturnType<typeof load<'raid'>>).data.bags!,{winners:2});
      return config;
    };
    await f.bonus.ensure(p,'Raid');
    const id=randomUUID(),key=`RAID#${id}`,start=await f.bonus.beginRaid(p,{requestId:id});
    const receipt=f.items.get(key),gold=receipt.bagGold as number[];
    expect(gold).toHaveLength(5);
    expect(gold.filter(v=>v>0)).toHaveLength(wins===0?2:3);
    expect(gold.every(v=>v===0 || (v>=100 && v<=300))).toBe(true);
    expect(start.result!.operation).toMatchObject({bagCount:5,pickLimit:2});
    expect(JSON.stringify(start)).not.toContain('bagGold');
    expect(start.result!.picks).toEqual([]);
    const bagIds=[...gold.map((v,i)=>v>0?i:-1).filter(i=>i>=0).slice(0,wins),
      ...gold.map((v,i)=>v===0?i:-1).filter(i=>i>=0).slice(0,2-wins)];
    // Change the live rules after issuance. Picks and settlement keep the original snapshot.
    f.configs.load=async name=>{
      const config=await loadCurrent(name);
      if(name==='raid')Object.assign((config as ReturnType<typeof load<'raid'>>).data.bags!,{goldCap:1,costumePointPerWin:0});
      return config;
    };
    const reader=new BonusService(f.players,f.db,f.drops,f.configs,()=>Date.parse(f.save.wallet.updatedAt),undefined,{load:async()=>f.botSettings});
    const commands=bagIds.map(bagId=>({requestId:randomUUID(),bagId}));
    for(const [i,command] of commands.slice(0,1).entries()){
      const response=await reader.pick(p,id,command);
      expect(response.selection).toMatchObject({bagId:command.bagId,gold:gold[command.bagId]});
      expect(JSON.stringify(response)).not.toContain('bagGold');
      const resumed=await reader.get(p);
      expect(resumed.bagRaid!.picks).toHaveLength(i+1);
      expect(resumed.bingo.missions.find(m => m.missionId === 'Raid')?.completed).toBe(false);
      expect(JSON.stringify(resumed)).not.toContain('bagGold');
      expect(resumed.save.wallet.yallaPoint).toBe(0);
      expect(resumed.save.wallet.costumePoint).toBe(0);
    }
    await expect(reader.cancelRaid(p,id)).rejects.toMatchObject({code:'RAID_ALREADY_STARTED'});
    await expect(reader.pick(p,id,{...commands[0]!,requestId:randomUUID()})).rejects.toMatchObject({code:'RAID_BAG_ALREADY_PICKED'});
    await expect(reader.pick(p,id,{...commands[0]!,bagId:commands[1]!.bagId})).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
    await expect(reader.acknowledge(p,'Raid',id)).rejects.toMatchObject({code:'BONUS_RECEIPT_CONFLICT'});
    const walletBefore=f.items.get('WALLET').version;
    const last=commands[1]!;
    const [a,b]=await Promise.all([reader.pick(p,id,last),f.bonus.pick(p,id,last)]);
    expect(a.selection).toEqual(b.selection);
    expect(a.bingo.missions.find(m => m.missionId === 'Raid')?.progress).toBe(1);
    const total=bagIds.reduce((sum,index)=>sum+gold[index]!,0);
    const costumePoint = bagIds.reduce((sum, bagId) => sum + receipt.bagCostumePoints[bagId], 0);
    expect(total).toBeLessThanOrEqual(900);
    expect(a.result).toMatchObject({status:'SETTLED',result:{rewardAmount:total,costumePoint}});
    expect((await reader.get(p)).bagRaid!.result).toEqual(a.result!.result);
    expect(f.items.get('WALLET')).toMatchObject({version:walletBefore+1,yallaPoint:total,costumePoint});
    expect(f.items.get('COLLECTION')).toMatchObject({raidTickets:1,shieldCount:3});
    await reader.acknowledge(p,'Raid',id);
    expect((await reader.get(p)).bagRaid).toBeNull();
    expect((await reader.pick(p,id,last)).selection).toEqual(a.selection);
    const attack=await reader.beginRaid(p,{requestId:randomUUID()});
    expect(attack.result!.operation.eventType).toBe('ATTACK');
    await expect(reader.pick(p,attack.result!.operation.raidId,last)).rejects.toMatchObject({code:'BONUS_EVENT_TYPE_MISMATCH'});
  });
  it('applies the pinned gold cap and preserves configured costume purchase ownership across retries', async () => {
    const f=await fixture('Raid',1);
    const fromDisk=f.configs.load, itemId='camel_hat_star_cap';
    f.configs.load=async name=>{
      const config=await fromDisk(name);
      if(name==='raid'){
        const data=(config as ReturnType<typeof load<'raid'>>).data;
        Object.assign(data.bags!,{minGold:500,maxGold:500});
        data.costumePrices={[itemId]:2};
      }
      return config;
    };
    const purchase={requestId:randomUUID(),itemId};
    f.items.get('BONUS#batch#Raid').eventTypes=['RAID'];
    await expect(f.bonus.purchaseCostume(p,purchase)).rejects.toMatchObject({code:'INSUFFICIENT_COSTUME_POINT'});
    await expect(f.bonus.purchaseCostume(p,{requestId:randomUUID(),itemId:'original_bg'})).rejects.toMatchObject({code:'COSTUME_NOT_FOR_SALE'});
    await f.bonus.ensure(p,'Raid');
    const id=randomUUID();
    await f.bonus.beginRaid(p,{requestId:id});
    // A publication between begin and pick does not change a legacy session's payout.
    f.configs.load=async name=>{
      const config=load(name);
      if(name==='raid') (config.data as ConfigData['raid']).costumePrices={[itemId]:2};
      return config;
    };
    const opened = f.items.get(`RAID#${id}`);
    const winners = (opened.bagGold as number[]).flatMap((gold, index) => gold ? [index] : []);
    for(const bagId of winners.slice(0,2))
      await f.bonus.pick(p,id,{requestId:randomUUID(),bagId});
    expect(f.items.get('WALLET').yallaPoint).toBe(900);
    await f.bonus.acknowledge(p,'Raid',id);
    f.items.get('WALLET').costumePoint = 3;
    const [a,b]=await Promise.all([f.bonus.purchaseCostume(p,purchase),f.bonus.purchaseCostume(p,purchase)]);
    expect(a.result).toEqual(b.result);
    expect((await f.bonus.get(p)).costume.ownedIds).toEqual([itemId]);
    expect(f.items.get('WALLET')).toMatchObject({yallaPoint:900,costumePoint:1});
    await expect(f.bonus.purchaseCostume(p,{...purchase,requestId:randomUUID()})).rejects.toMatchObject({code:'INSUFFICIENT_COSTUME_POINT'});
    f.items.get('WALLET').costumePoint = 2;
    const repeat = {...purchase,requestId:randomUUID()};
    await Promise.all([f.bonus.purchaseCostume(p,repeat), f.bonus.purchaseCostume(p,repeat)]);
    expect(f.items.get('WALLET').costumePoint).toBe(0);
    expect((await f.bonus.get(p)).costume).toMatchObject({ownedIds:[itemId],quantities:{[itemId]:2}});
    const recipient = newSave(f.save.profile.createdAt).profile;
    f.partition(recipient.playerId).set('PROFILE', recipient);
    expect((await f.bonus.giftCostume(p,{itemId,recipientId:recipient.playerId,requestId:randomUUID()}))
      .costume.quantities[itemId]).toBe(1);
  });
  it('prices every DEV wearable at one CP and persists one owned item per slot after reconnect', async () => {
    const f=await fixture();
    const prices=load('raid').data.costumePrices!;
    expect(Object.values(prices)).toEqual(Array(16).fill(1));
    expect(prices).not.toHaveProperty('original_bg');
    expect(prices).not.toHaveProperty('original_board');
    const loadout={
      HEAD:'camel_hat_star_cap',EYEWEAR:'camel_glasses_aqua',NECK:'camel_neck_bell',
      BACK:'camel_back_blue_crown',
    } as const;
    const items=Object.values(loadout);
    f.items.get('WALLET').costumePoint=items.length+1;
    await expect(f.bonus.purchaseCostume(p,{requestId:randomUUID(),itemId:loadout.HEAD,expectedPrice:2}))
      .rejects.toMatchObject({code:'COSTUME_PRICE_CHANGED'});
    await expect(f.bonus.equipCostume(p,{requestId:randomUUID(),slot:'HEAD',itemId:loadout.HEAD}))
      .rejects.toMatchObject({code:'COSTUME_NOT_OWNED'});
    for(const itemId of [...items,'camel_hat_turkey'])
      await f.bonus.purchaseCostume(p,{requestId:randomUUID(),itemId});
    expect(f.items.get('WALLET').costumePoint).toBe(0);
    await expect(f.bonus.purchaseCostume(p,{requestId:randomUUID(),itemId:loadout.HEAD}))
      .rejects.toMatchObject({code:'INSUFFICIENT_COSTUME_POINT'});
    await expect(f.bonus.equipCostume(p,{requestId:randomUUID(),slot:'BACK',itemId:loadout.HEAD}))
      .rejects.toMatchObject({code:'COSTUME_SLOT_MISMATCH'});
    for(const slot of Object.keys(loadout) as (keyof typeof loadout)[])
      await f.bonus.equipCostume(p,{requestId:randomUUID(),slot,itemId:loadout[slot]});
    const reader=new BonusService(f.players,f.db,f.drops,f.configs,()=>Date.parse(f.save.wallet.updatedAt),undefined,{load:async()=>f.botSettings});
    expect((await reader.get(p)).costume).toMatchObject({ownedIds:[...items,'camel_hat_turkey'],equipped:loadout});
    const replacement={requestId:randomUUID(),slot:'HEAD' as const,itemId:'camel_hat_turkey'};
    await reader.equipCostume(p,replacement);
    await reader.equipCostume(p,{requestId:randomUUID(),slot:'HEAD',itemId:null});
    await reader.equipCostume(p,replacement);
    expect((await reader.get(p)).costume.equipped).toMatchObject({...loadout,HEAD:null});
    expect(f.items.get('WALLET').costumePoint).toBe(0);

    const outfit = 'camel_back_master_chef';
    const retiredTail = 'camel_tail_fire';
    const inventory = f.items.get('COSTUME');
    inventory.ownedIds.push(outfit, retiredTail);
    inventory.equipped.TAIL = retiredTail;
    await reader.equipCostume(p,{requestId:randomUUID(),slot:'OUTFIT',itemId:outfit});
    expect((await reader.get(p)).costume.equipped).toMatchObject({
      OUTFIT:outfit, BACK:loadout.BACK, NECK:loadout.NECK,
    });
    await reader.equipCostume(p,{requestId:randomUUID(),slot:'OUTFIT',itemId:null});
    expect((await reader.get(p)).costume.equipped).toMatchObject({OUTFIT:null,BACK:loadout.BACK,NECK:loadout.NECK});
    await reader.equipCostume(p,{requestId:randomUUID(),slot:'OUTFIT',itemId:outfit});
    await reader.equipCostume(p,{requestId:randomUUID(),slot:'NECK',itemId:loadout.NECK});
    expect((await reader.get(p)).costume.equipped).toMatchObject({OUTFIT:outfit,NECK:loadout.NECK});
    await reader.equipCostume(p,{requestId:randomUUID(),slot:'BACK',itemId:loadout.BACK});
    const equipped = (await reader.get(p)).costume.equipped;
    expect(equipped).toMatchObject({OUTFIT:null,BACK:loadout.BACK,NECK:loadout.NECK});
    expect(equipped).not.toHaveProperty('TAIL');
    expect(f.items.get('COSTUME').ownedIds).toContain(retiredTail);
  });
  it.each(['legacy', 'packed'] as const)('restores %s event ordering through the queue, acknowledgement and reconnect', async encoding => {
    const prior = encoding === 'legacy' ? 0 : 7;
    const total = prior + 2;
    const f = await fixture('Raid', total);
    const events = Array.from({length: total}, (_, i) => i === prior + 1 ? 'RAID' as const : 'ATTACK' as const);
    let draw = 0;
    const batch = f.items.get('BONUS#batch#Raid');
    Object.assign(batch, { completed: prior }, encoding === 'legacy'
      ? { eventTypes: events } : createRaidAssignments(total, () => events[draw++]!));
    f.items.get('COLLECTION').raidTickets -= prior;
    const queued = (await f.bonus.get(p)).bonus.queue[0];
    expect(queued.eventTypes).toEqual(events);
    expect(queued.eventTypeBits).toBeUndefined();
    if (encoding === 'packed') expect(f.items.get('BONUS#STATE').queue[0].eventTypeBits).toBe(batch.eventTypeBits);
    await f.bonus.ensure(p, 'Raid');
    const firstId = randomUUID();
    const first = await f.bonus.beginRaid(p, { requestId: firstId });
    expect(first.result!.operation.eventType).toBe('ATTACK');
    await f.bonus.attack(p, firstId, { requestId: randomUUID(), facilityId: 0 });
    await f.bonus.acknowledge(p, 'Raid', firstId);
    const second = await f.bonus.beginRaid(p, { requestId: randomUUID() });
    const reader = new BonusService(f.players, f.db, f.drops, f.configs,
      () => Date.parse(f.save.wallet.updatedAt), undefined, { load: async () => f.botSettings });
    const resumed = await reader.get(p);
    expect(resumed.bonus.run).toMatchObject({ completed: prior + 1, eventTypes: events });
    expect(resumed.bonus.raid.activeRaid).toMatchObject({ raidId: second.result!.operation.raidId, eventType: 'RAID' });
    expect(second.result).toMatchObject({ sequence: prior + 2, operation: { eventType: 'RAID' } });
    const wallet = structuredClone(f.items.get('WALLET'));
    const state = structuredClone(f.items.get('BONUS#STATE'));
    const collection = structuredClone(f.items.get('COLLECTION'));
    await expect(reader.attack(p, second.result!.operation.raidId, { requestId: randomUUID(), facilityId: 0 }))
      .rejects.toMatchObject({ code: 'BONUS_EVENT_TYPE_MISMATCH' });
    expect(f.items.get('WALLET')).toEqual(wallet);
    expect(f.items.get('BONUS#STATE')).toEqual(state);
    expect(f.items.get('COLLECTION')).toEqual(collection);
    expect(f.items.get(`RAID#${second.result!.operation.raidId}`).status).toBe('READY');
  });
  it.each([0, 1, 2, 3, 4])('settles and restores a HIT for building %i', async facilityId => {
    const f = await fixture('Raid', 1);
    await f.bonus.ensure(p, 'Raid');
    const requestId = randomUUID();
    await f.bonus.beginRaid(p, { requestId });
    const resumed = await f.bonus.get(p);
    expect(resumed.bonus.raid.activeRaid).toMatchObject({ raidId: requestId, eventType: 'ATTACK' });
    const selection = { requestId: randomUUID(), facilityId };
    const hit = await f.bonus.attack(p, requestId, selection);
    expect(hit.result!.result).toMatchObject({ outcome: 'HIT', selectedFacilityId: facilityId, rewardAmount: 100 });
    expect((await f.bonus.get(p)).bonus.raid.activities).toContainEqual(hit.result!.result);
    const retry = await f.bonus.attack(p, requestId, selection);
    expect(retry.result).toEqual(hit.result);
    expect(retry.save.wallet.yallaPoint).toBe(100);
    await f.bonus.acknowledge(p, 'Raid', requestId);
    expect((await f.bonus.get(p)).bonus.raid.activeRaid).toBeNull();
  });
  it('consumes and pays jackpot once, even with concurrent new request IDs',async()=>{
    const f=await fixture();await f.bonus.ensure(p,'Jackpot');
    const first = { requestId: randomUUID() }, second = { requestId: randomUUID() };
    const [a,b]=await Promise.all([f.bonus.spin(p,first),f.bonus.spin(p,second)]);
    expect(a.bingo.missions.find(m => m.missionId === 'Jackpot')?.progress).toBe(1);
    expect(a.result!.id).toBe(b.result!.id);expect(f.items.get('WALLET').yallaPoint).toBe(5000);expect(f.items.get('COLLECTION').jackpotTickets).toBe(1);
    await f.bonus.spin(p,{requestId:a.result!.id});expect(f.items.get('WALLET').yallaPoint).toBe(5000);
    await Promise.all([f.bonus.acknowledge(p,'Jackpot',a.result!.id),f.bonus.acknowledge(p,'Jackpot',a.result!.id)]);
    expect((await f.bonus.spin(p, first)).result!.id).toBe(a.result!.id);
    expect((await f.bonus.spin(p, second)).result!.id).toBe(a.result!.id);
    expect((await f.bonus.get(p)).bonus.run.completed).toBe(1);
    const receipt=f.items.get('ECONOMY#OP#jackpot:'+a.result!.id);expect(receipt.configVersion).toBe('jackpot-v1');expect(receipt.configHash).toHaveLength(64);
  });
  it.each(supportedDropMultipliers.map(multiplier => ({ multiplier })))('makes one paid draw at Jackpot x$multiplier', async ({ multiplier }) => {
    const f = await fixture('Jackpot', multiplier + 2);
    let draws = 0;
    const bonus = new BonusService(f.players, f.db, f.drops, f.configs, () => Date.parse(f.save.wallet.updatedAt),
      () => { draws++; return 9999; }, { load: async () => f.botSettings });
    await bonus.ensure(p, 'Jackpot');
    const input = { requestId: randomUUID(), multiplier };
    const result = await bonus.spin(p, input);
    expect(result.result).toMatchObject({ segment: 5, baseGoldReward: 5000, ticketsUsed: multiplier, goldReward: 5000 * multiplier });
    expect(result.collection!.jackpotTickets).toBe(2);
    expect(result.save.wallet.yallaPoint).toBe(5000 * multiplier);
    expect((await bonus.spin(p, input)).result).toEqual(result.result);
    await expect(bonus.spin(p, { ...input, multiplier: multiplier === 1 ? 2 : 1 }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const ack = await bonus.acknowledge(p, 'Jackpot', result.result!.id);
    expect(ack.bonus.run).toMatchObject({ completed: multiplier, total: multiplier + 2, totalReward: 5000 * multiplier });
    expect(draws).toBe(1);
  });

  it.each([1, 10, 50, 100, 125])('uses every owned Jackpot ticket (%i) in a single automatic spin', async tickets => {
    const f = await fixture('Jackpot', tickets);
    let draws = 0;
    const bonus = new BonusService(f.players, f.db, f.drops, f.configs, () => Date.parse(f.save.wallet.updatedAt),
      () => { draws++; return 9999; }, { load: async () => f.botSettings });
    await bonus.ensure(p, 'Jackpot');
    const command = { requestId: randomUUID(), automaticBatch: true as const };
    const paid = await bonus.spin(p, command);
    expect(paid.result).toMatchObject({ ticketsUsed: tickets, goldReward: 5000 * tickets });
    expect(paid.collection!.jackpotTickets).toBe(0);
    const alias = { ...command, requestId: randomUUID() };
    expect((await bonus.spin(p, alias)).result).toEqual(paid.result);
    await bonus.acknowledge(p, 'Jackpot', paid.result!.id);
    await bonus.finish(p, 'Jackpot');
    const recovered = (await bonus.spin(p, command)).result;
    expect(recovered).toMatchObject({ ...paid.result, acknowledged: true, version: 2 });
    expect((await bonus.spin(p, alias)).result).toEqual(recovered);
    expect((await bonus.get(p)).bonus.run).toBeNull();
    expect(f.items.get('WALLET').yallaPoint).toBe(5000 * tickets);
    expect(draws).toBe(1);
  });

  it('reconciles Jackpot tickets across queued pages without changing the intervening Raid order', async () => {
    const f = await fixture('Jackpot', 1);
    const template = f.items.get('BONUS#batch#Jackpot');
    f.items.set('BONUS#later#Raid', { ...template, kind: 'Raid', eventTypes: ['ATTACK'] });
    for (let i = 0; i < 1000; i++)
      f.items.set(`BONUS#next-${String(i).padStart(4, '0')}#Jackpot`, { ...template });
    Object.assign(f.items.get('COLLECTION'), { jackpotTickets: 1001, raidTickets: 1 });
    await f.bonus.ensure(p, 'Jackpot');
    const id = randomUUID();
    const paid = await f.bonus.spin(p, { requestId: id, multiplier: 1000 });
    expect(paid.collection!.jackpotTickets).toBe(1);
    await f.bonus.acknowledge(p, 'Jackpot', id);
    const next = await f.bonus.finish(p, 'Jackpot');
    expect(next.bonus.queue[0]).toMatchObject({ kind: 'Raid', eventTypes: ['ATTACK'] });
    await f.bonus.ensure(p, 'Raid');
    const attackId = randomUUID();
    await f.bonus.beginRaid(p, { requestId: attackId });
    await f.bonus.attack(p, attackId, { requestId: randomUUID(), facilityId: 0 });
    await f.bonus.acknowledge(p, 'Raid', attackId);
    const remaining = await f.bonus.finish(p, 'Raid');
    expect(remaining.bonus.queue).toMatchObject([{ kind: 'Jackpot', total: 1, completed: 0 }]);
    expect(remaining.collection!.jackpotTickets).toBe(1);
    expect(f.items.get('BONUS#next-0998#Jackpot')).toMatchObject({ status: 'DONE', completed: 1 });
    expect(f.items.get('BONUS#next-0999#Jackpot')).toMatchObject({ status: 'ASSIGNED', completed: 0 });
  });

  it('rejects unaffordable legacy amounts and guards the cumulative wallet before an automatic draw', async () => {
    const f = await fixture('Jackpot', 1000);
    await f.bonus.ensure(p, 'Jackpot');
    f.items.get('COLLECTION').jackpotTickets = 999;
    await expect(f.bonus.spin(p, { requestId: randomUUID(), multiplier: 1000 }))
      .rejects.toMatchObject({ code: 'INSUFFICIENT_JACKPOT_TICKETS' });
    f.items.get('COLLECTION').jackpotTickets = 1000;
    const wallet = f.items.get('WALLET');
    wallet.yallaPoint = 2147483647 - 5000000 + 1;
    const id = randomUUID();
    const bonus = new BonusService(f.players, f.db, f.drops, f.configs, () => Date.parse(f.save.wallet.updatedAt),
      () => { throw new Error('Unexpected draw'); }, { load: async () => f.botSettings });
    await expect(bonus.spin(p, { requestId: id, automaticBatch: true })).rejects.toMatchObject({ code: 'JACKPOT_REWARD_CAPACITY' });
    expect(f.items.has(`JACKPOT#${id}`)).toBe(false);
    expect(f.items.get('COLLECTION').jackpotTickets).toBe(1000);
    wallet.yallaPoint--;
    expect((await f.bonus.spin(p, { requestId: id, multiplier: 1000 })).save.wallet.yallaPoint).toBe(2147483647);
  });

  it('cancels an uncommitted request without debit and cannot revoke a paid spin', async () => {
    const f = await fixture('Jackpot', 10);
    await f.bonus.ensure(p, 'Jackpot');
    const cancelled = randomUUID();
    for (let i = 0; i < 2; i++) expect(await f.bonus.cancelSpin(p, cancelled)).toEqual({ cancelled: true });
    await expect(f.bonus.spin(p, { requestId: cancelled, multiplier: 10 })).rejects.toMatchObject({ code: 'JACKPOT_CANCELLED' });
    expect(f.items.get('COLLECTION').jackpotTickets).toBe(10);
    const id = randomUUID();
    await f.bonus.spin(p, { requestId: id, multiplier: 10 });
    await expect(f.bonus.cancelSpin(p, id)).rejects.toMatchObject({ code: 'JACKPOT_ALREADY_SETTLED' });
    expect(f.items.get('COLLECTION').jackpotTickets).toBe(0);
    expect(f.items.get('WALLET').yallaPoint).toBe(50000);
  });
  it('rejects insufficient rights, wrong owner and incomplete finish',async()=>{
    const f=await fixture('Jackpot',1);f.items.get('COLLECTION').jackpotTickets=0;await f.bonus.ensure(p,'Jackpot');
    await expect(f.bonus.spin(p,{requestId:randomUUID()})).rejects.toMatchObject({code:'INSUFFICIENT_JACKPOT_TICKETS'});
    await expect(f.bonus.get({...p,subject:'other'})).rejects.toMatchObject({code:'PLAYER_NOT_FOUND'});
    await expect(f.bonus.finish(p,'Jackpot')).rejects.toMatchObject({code:'BONUS_NOT_COMPLETE'});
    expect(f.items.get('WALLET').yallaPoint).toBe(0);
  });
  it.each([1, 1000] as const)('recovers a paid x%i result after a lost commit response',async multiplier=>{
    const f=await fixture('Jackpot',multiplier);
    await f.bonus.ensure(p,'Jackpot');const commit=f.db.commit;let fail=true;
    f.db.commit=async(p,w)=>{await commit(p,w);if(fail){fail=false;const e=new Error();e.name='TimeoutError';throw e;}};
    const id=randomUUID(), request={requestId:id,multiplier};
    await expect(f.bonus.spin(p,request)).rejects.toMatchObject({name:'TimeoutError'});
    const resumed = new BonusService(f.players, f.db, f.drops, f.configs, () => Date.parse(f.save.wallet.updatedAt),
      () => { throw new Error('Unexpected second draw'); }, { load: async () => f.botSettings });
    expect((await resumed.get(p)).bonus.jackpot).toMatchObject({ id, ticketsUsed: multiplier, goldReward: 5000 * multiplier });
    expect((await resumed.spin(p,request)).result!.goldReward).toBe(5000 * multiplier);
    await f.bonus.acknowledge(p,'Jackpot',id);await f.bonus.finish(p,'Jackpot');await f.bonus.finish(p,'Jackpot');
    expect((await f.bonus.get(p)).bonus.run).toBeNull();expect(f.items.get('WALLET').yallaPoint).toBe(5000 * multiplier);
  });
  it('creates ten local mirrors with the exact existing initial-level rule and snapshots raid config',async()=>{
    const f=await fixture('Raid',1);f.items.get('PROGRESS').facilityLevels=[5,4,3,2,1];
    await f.bonus.ensure(p,'Raid');const issued=await f.bonus.beginRaid(p,{requestId:randomUUID()});
    expect(issued.result!.operation.eventType).toBe('ATTACK');
    expect(issued.bonus.raid.bots).toHaveLength(10);expect(issued.bonus.raid.bots[0].facilityLevels).toEqual([1,1,1,1,1]);
    expect(issued.bonus.raid.bots[0].worldId).toBe('dunes');expect(f.items.get('COLLECTION').raidTickets).toBe(1);
    const before=f.configs.load;f.configs.load=async name=>{const c=await before(name);if(name==='raid')(c.data as any).multiplier=999;return c;};
    const id=issued.result!.operation.raidId;
    const [a,b]=await Promise.all([f.bonus.attack(p,id,{requestId:randomUUID(),facilityId:0}),f.bonus.attack(p,id,{requestId:randomUUID(),facilityId:0})]);
    expect(a.result!.result.rewardAmount).toBe(100);expect(b.save.wallet.yallaPoint).toBe(100);expect(f.items.get('COLLECTION').raidTickets).toBe(0);
    await expect(f.bonus.attack(p,id,{requestId:randomUUID(),facilityId:1})).rejects.toMatchObject({code:'RESULT_CONFLICT'});
    await f.bonus.acknowledge(p,'Raid',id);await f.bonus.finish(p,'Raid');expect(f.items.get('WALLET').yallaPoint).toBe(100);
  });
  it('projects managed profiles at read time and retains a selected bot after defense is turned off', async () => {
    const f = await fixture('Raid', 1);
    const original = f.botSettings.bots[0]!;
    const newBot = {
      ...original, id: 'player_bot_' + '1'.repeat(32), nickname: 'New Camel', attackEnabled: false,
    };
    f.botSettings.bots.push(newBot);
    const before = await f.bonus.get(p);
    const managed = before.bonus.raid.bots.find((bot: { profileTemplateId: string }) => bot.profileTemplateId === newBot.id);
    expect(managed).toMatchObject({ nickname: 'New Camel', avatarId: newBot.avatarId, shieldCount: 0 });
    expect(f.items.get('BONUS#STATE').raid.bots).toHaveLength(10);

    await f.bonus.ensure(p, 'Raid');
    const issued = await f.bonus.beginRaid(p, { requestId: randomUUID(), botId: managed.botId });
    expect(issued.result!.operation.botId).toBe(managed.botId);
    const stored = structuredClone(f.items.get('BONUS#STATE').raid.bots);
    expect(stored.at(-1)).not.toHaveProperty('nickname');
    newBot.nickname = 'Renamed Camel';
    newBot.avatarId = f.botSettings.bots[1]!.avatarId;
    newBot.defenseEnabled = false;
    const active = await f.bonus.get(p);
    expect(active.bonus.raid.bots.at(-1)).toMatchObject({ botId: managed.botId, nickname: newBot.nickname, avatarId: newBot.avatarId });
    await f.bonus.cancelRaid(p, issued.result!.operation.raidId);
    expect((await f.bonus.get(p)).bonus.raid.bots).toHaveLength(10);
    expect(f.items.get('BONUS#STATE').raid.bots).toEqual(stored);
  });
  it.each(['ATTACK', 'RAID'] as const)('lists and accepts only bots eligible for %s', async eventType => {
    const f = await fixture('Raid', 1);
    f.items.get('BONUS#batch#Raid').eventTypes = [eventType];
    const [attack, raid] = f.botSettings.bots;
    const attackId = attack!.id;
    const raidId = raid!.id;
    f.botSettings.bots = f.botSettings.bots.map(({ attackEnabled, defenseEnabled, ...bot }) => ({
      ...bot, roles: { ...inactiveBotRoles, attackTarget: bot.id === attackId, raidTarget: bot.id === raidId },
    }));
    const expected = eventType === 'ATTACK' ? attackId : raidId;
    const rejected = eventType === 'ATTACK' ? raidId : attackId;
    const ready = await f.bonus.ensure(p, 'Raid');
    expect(ready.bonus.raid.bots.map((bot: { profileTemplateId: string }) => bot.profileTemplateId)).toEqual([expected]);
    await expect(f.bonus.beginRaid(p, { requestId: randomUUID(), botId: `bot:dunes:v1:${rejected}` }))
      .rejects.toMatchObject({ code: 'INVALID_RAID_TARGET' });
    const started = await f.bonus.beginRaid(p, { requestId: randomUUID() });
    expect(started.result!.operation).toMatchObject({ eventType, botId: `bot:dunes:v1:${expected}` });
  });

  it('fills a legacy roster and persists missing timers during a bonus read', async () => {
    const f = await fixture('Raid', 1);
    await f.bonus.get(p);
    const legacy = f.items.get('BONUS#STATE');
    legacy.raid.bots = legacy.raid.bots.slice(0, 6);
    const existing = legacy.raid.bots[0];
    existing.facilityLevels[0] = 5;
    delete existing.shieldRegenAt;
    await f.bonus.get(p);
    const stored = f.items.get('BONUS#STATE').raid.bots;
    expect(stored).toHaveLength(10);
    expect(stored[0]).toEqual({...existing, shieldRegenAt: f.save.wallet.updatedAt});
  });
  it.each([[1, 0], [2, 5], [5, 9]])('pays 10%% of the selected building price at level %i once after a shield block', async (level, reward) => {
    const f = await fixture('Raid', 1);
    const previous = f.configs.load;
    f.configs.load = async name => {
      const config = await previous(name);
      if (name === 'raid') (config.data as any).initialShieldCounts[0] = 1;
      if (name === 'world-buildings') (config.data as any).worldOverrides.dunes = {
        buildingOverrides: {'building-2': {upgradePrices: [9, 59, 79, 99]}},
      };
      return config;
    };
    f.items.get('COLLECTION').shieldCount = 3;
    await f.bonus.ensure(p,'Raid');
    const facilities = f.items.get('BONUS#STATE').raid.bots[0].facilityLevels;
    facilities[1] = level;
    const ready = await f.bonus.beginRaid(p,{requestId:randomUUID()});
    const id = ready.result!.operation.raidId;
    const attack = () => f.bonus.attack(p,id,{requestId:randomUUID(),facilityId:1});
    const [first, retry] = await Promise.all([attack(),attack()]);
    expect(first.result!.result).toMatchObject({outcome:'BLOCKED',result:'BlockedByShield',rewardAmount:reward,shieldConsumed:true,blockedRewardEligible:true});
    expect(retry.result!.result).toEqual(first.result!.result);
    expect(first.bonus.raid.bots[0]).toMatchObject({shieldCount:0,facilityLevels:facilities});
    expect(f.items.get('COLLECTION')).toMatchObject({shieldCount:3,raidTickets:0});
    await f.bonus.acknowledge(p,'Raid',id);
    await f.bonus.acknowledge(p,'Raid',id);
    expect(f.items.get('WALLET').yallaPoint).toBe(reward);
  });
  it('restarts the timer after consuming a full bot shield and commits concurrent attacks once',async()=>{
    const f=await fixture('Raid',1);const previous=f.configs.load;f.configs.load=async name=>{const c=await previous(name);if(name==='raid')(c.data as any).initialShieldCounts[0]=3;return c;};
    f.items.get('COLLECTION').shieldCount=2;await f.bonus.ensure(p,'Raid');const ready=await f.bonus.beginRaid(p,{requestId:randomUUID()});
    const id=ready.result!.operation.raidId;
    await Promise.all([f.bonus.attack(p,id,{requestId:randomUUID(),facilityId:0}),f.bonus.attack(p,id,{requestId:randomUUID(),facilityId:0})]);
    expect((await f.bonus.get(p)).bingo.missions.find(m => m.missionId === 'Attack')?.completed).toBe(true);
    expect(f.items.get('BONUS#STATE').raid.bots[0].shieldCount).toBe(2);
    expect(f.items.get('BONUS#STATE').raid.bots[0].shieldRegenAt).toBe(f.save.wallet.updatedAt);
    f.advance(3*3600000);const [a,b]=await Promise.all([f.bonus.get(p),f.bonus.get(p)]);
    expect(a.bonus.raid.bots[0]).toMatchObject({shieldCount:3,shieldRegenAt:null});expect(b.bonus.raid.bots[0].shieldCount).toBe(3);
    expect(f.items.get('COLLECTION').shieldCount).toBe(2);
  });
  it('preserves the original bot state and enforces independent defense switches',async()=>{
    const f=await fixture('Raid',1);await f.bonus.ensure(p,'Raid');let initial=await f.bonus.beginRaid(p,{requestId:randomUUID()});
    const original=initial.bonus.raid.bots[0];await f.bonus.cancelRaid(p,initial.result!.operation.raidId);
    const state=f.items.get('BONUS#STATE');state.raid.bots[0].shieldCount=2;state.raid.bots[0].shieldRegenAt=null;
    f.botSettings.bots[0]!.attackEnabled=false;f.botSettings.bots[0]!.defenseEnabled=false;
    await expect(f.bonus.beginRaid(p,{requestId:randomUUID(),botId:original.botId})).rejects.toMatchObject({code:'INVALID_RAID_TARGET'});
    expect(f.items.get('BONUS#STATE').raid.bots[0].shieldCount).toBe(2);
    f.botSettings.bots[0]!.defenseEnabled=true;initial=await f.bonus.beginRaid(p,{requestId:randomUUID(),botId:original.botId});
    expect(initial.bonus.raid.bots[0]).toMatchObject({botId:original.botId,shieldCount:2});
  });
  it('regenerates a bot while an offline incoming attack consumes the player shield',async()=>{
    const f=await fixture('Raid',1);f.items.get('COLLECTION').shieldCount=2;
    await f.bonus.ensure(p,'Raid');await f.bonus.beginRaid(p,{requestId:randomUUID()});
    const player=f.save.profile.playerId, now=Date.parse(f.save.wallet.updatedAt);
    f.items.set('INCOMING#SCHEDULE',{...newIncomingSchedule(player,now-86400000),dueAt:new Date(now-1).toISOString()});
    const c=structuredClone(DEFAULT_BOTS);c.incomingRaid.enabled=true;
    const worker=new IncomingRaidService({...f.db,due:async()=>[{playerId:player}]},{load:async()=>c},()=>now+3*3600000);
    f.advance(3*3600000);await Promise.all([f.bonus.get(p),worker.execute(player)]);
    expect(f.items.get('BONUS#STATE').raid.bots[0].shieldCount).toBe(1);
    expect(f.items.get('COLLECTION').shieldCount).toBe(1);
  });
  it('target cancel is free, settled raids cannot be cancelled and bonus blocks new Drop',async()=>{
    const f=await fixture('Raid',1);await f.bonus.ensure(p,'Raid');const first=await f.bonus.beginRaid(p,{requestId:randomUUID()});
    await f.bonus.cancelRaid(p,first.result!.operation.raidId);expect(f.items.get('COLLECTION').raidTickets).toBe(1);
    const second=await f.bonus.beginRaid(p,{requestId:randomUUID(),botId:first.bonus.raid.bots[1].botId});
    const sid=(await f.drops.active(p)).session!.sessionId;
    await expect(f.drops.begin(p,sid,{requestId:randomUUID(),prediction:'RED',energyCost:1})).rejects.toMatchObject({code:'BONUS_ACTIVE'});
    await f.bonus.attack(p,second.result!.operation.raidId,{requestId:randomUUID(),facilityId:4});
    await expect(f.bonus.cancelRaid(p,second.result!.operation.raidId)).rejects.toMatchObject({code:'RAID_ALREADY_SETTLED'});
  });
});

describe('player attack targets', () => {
  it.each([false, true])('recovers a saved empty ATTACK without consuming a ticket (explicit retry: %s)', async explicitRetry => {
    const f = await fixture('Raid', 2);
    await f.bonus.ensure(p,'Raid');
    const first = await f.bonus.beginRaid(p,{requestId:randomUUID()});
    const original = first.result!.operation;
    const state = f.items.get('BONUS#STATE');
    const record = f.items.get(`RAID#${original.raidId}`);
    const empty = {...original, playerTarget:{playerId:randomUUID()}, eligibleCosts:[null,null,null,null,null]};
    f.items.set('BONUS#STATE', {...state,raid:{...state.raid,activeRaid:empty}});
    f.items.set(`RAID#${original.raidId}`, {...record,operation:empty});

    const request = {requestId:randomUUID(), ...(explicitRetry ? {replaceRaidId:original.raidId} : {})};
    const recovered = await f.bonus.beginRaid(p,request);
    expect(recovered.result!.operation.raidId).toBe(request.requestId);
    expect(recovered.result!.operation.playerTarget).toBeUndefined();
    expect(recovered.result!.operation.eligibleCosts.some((cost: unknown) => cost != null)).toBe(true);
    expect((await f.bonus.beginRaid(p,request)).result!.operation.raidId).toBe(request.requestId);
    expect(f.items.get(`RAID#${original.raidId}`).status).toBe('CANCELLED');
    expect(f.items.get('COLLECTION').raidTickets).toBe(2);
  });

  it.each([[undefined, 100], [5000, 50]] as const)('settles shields, damage and revenge with PvP base rate %s', async (rate, expectedReward) => {
    const f = await fixture('Raid', 3, rate === undefined ? {} : {playerAttackBuildingPriceBps:rate});
    const attacker = f.save.profile.playerId;
    const remote = newSave(f.save.wallet.updatedAt);
    const defender = remote.profile.playerId;
    const defenderPrincipal: Principal = {provider: 'guest', subject: defender};
    const rows = f.partition(defender);
    rows.set('PROFILE', remote.profile);
    rows.set('PROGRESS', {...remote.progress, facilityLevels: [3,3,3,3,3]});
    rows.set('WALLET', remote.wallet);
    rows.set('COLLECTION', {...newCollection(remote.wallet.updatedAt),shieldCount:1,raidTickets:1});
    rows.set('BONUS#batch#Raid',{...f.items.get('BONUS#batch#Raid'),total:1});
    const pair = f.partition(`FRIENDS#PAIR#${[attacker,defender].sort().join('#')}`);
    f.items.set('PROGRESS', {...f.save.progress,facilityLevels:[3,3,3,3,3]});
    rows.set(`WORLD#${remote.progress.worldId}`,{version:1,status:'ACTIVE',levels:[3,3,3,3,3]});
    await f.drops.open(defenderPrincipal);
    await f.bonus.ensure(p,'Raid');
    const base = await f.bonus.beginRaid(p,{requestId:randomUUID()});
    const replaceRaidId = base.result!.operation.raidId;
    const first = {requestId:randomUUID(),replaceRaidId,targetPlayerId:defender};
    await expect(f.bonus.beginRaid(p,first)).rejects.toMatchObject({code:'RAID_TARGET_NOT_ALLOWED'});
    expect(f.items.get(`RAID#${replaceRaidId}`).status).toBe('READY');

    pair.set('STATE',{state:'ACCEPTED',revision:randomUUID()});
    rows.set('COLLECTION', {...rows.get('COLLECTION'), shieldCount:0});
    rows.set('PROGRESS', {...rows.get('PROGRESS'), facilityLevels:[1,1,1,1,1]});
    expect((await f.bonus.withAttackAvailability(p,[{playerId:defender}]))[0])
      .toMatchObject({attackAvailability:{available:false,reason:'NO_ATTACKABLE_BUILDINGS'}});
    await expect(f.bonus.beginRaid(p,first)).rejects.toMatchObject({code:'ATTACK_TARGET_NO_ELIGIBLE_BUILDINGS'});
    expect(f.items.get(`RAID#${replaceRaidId}`).status).toBe('READY');
    rows.set('COLLECTION', {...rows.get('COLLECTION'), shieldCount:1});
    rows.set('PROGRESS', {...rows.get('PROGRESS'), facilityLevels:[3,3,3,3,3]});
    const target = await f.bonus.beginRaid(p,first);
    expect(target.result!.operation.playerTarget).toMatchObject({
      playerId:defender,nickname:remote.profile.nickname,avatarId:remote.profile.avatarId,facilityLevels:[3,3,3,3,3],shieldCount:1,
    });
    expect(f.items.get(`RAID#${replaceRaidId}`).status).toBe('CANCELLED');
    expect(f.items.get('COLLECTION').raidTickets).toBe(3);
    const strike = {requestId:randomUUID(),facilityId:0};
    const [blocked, retry] = await Promise.all([
      f.bonus.attack(p, first.requestId, strike), f.bonus.attack(p, first.requestId, strike),
    ]);
    expect(blocked.result!.result).toMatchObject({outcome:'BLOCKED',shieldConsumed:true,defenderEntityType:'RemotePlayer'});
    expect(retry.result!.result).toEqual(blocked.result!.result);
    expect(rows.get('COLLECTION').shieldCount).toBe(0);
    expect(rows.get('PROGRESS').facilityLevels).toEqual([3,3,3,3,3]);
    expect(f.items.get('COLLECTION').raidTickets).toBe(2);
    expect((await f.bonus.revengeTargets(defenderPrincipal)).entries.map(row => row?.playerId)).toEqual([attacker]);
    const incomingKey = `INCOMING#PLAYER_ATTACK#${first.requestId}`;
    expect(privateActivity(defender,incomingKey,rows.get(incomingKey))).toMatchObject({
      direction:'INCOMING',outcome:'BLOCKED',attacker:{id:attacker,type:'PLAYER'},
    });
    expect(privateActivity(attacker,`RAID#${first.requestId}`,f.items.get(`RAID#${first.requestId}`)))
      .toMatchObject({direction:'OUTGOING',defender:{id:defender,type:'PLAYER'}});

    await f.bonus.acknowledge(p,'Raid',first.requestId);
    const older = newSave(f.save.wallet.updatedAt).profile;
    f.partition(older.playerId).set('PROFILE', older);
    rows.set(`REVENGE#${older.playerId}`,{version:1,occurredAt:f.save.wallet.updatedAt});
    f.advance(60*60_000-1);
    const repeat = {requestId:randomUUID(),targetPlayerId:defender};
    await expect(f.bonus.beginRaid(p,repeat)).rejects.toMatchObject({code:'ATTACK_TARGET_COOLDOWN'});
    expect((await f.bonus.withAttackAvailability(p,[{playerId:defender}]))[0])
      .toMatchObject({attackAvailability:{available:false,reason:'COOLDOWN'}});
    f.advance(1);
    await f.bonus.beginRaid(p,repeat);
    const hit = await f.bonus.attack(p,repeat.requestId,{...strike,facilityId:2});
    expect(hit.result!.result.rewardAmount).toBe(expectedReward);
    await f.bonus.acknowledge(p,'Raid',repeat.requestId);
    expect((await f.bonus.revengeTargets(defenderPrincipal)).entries.map(row => row?.playerId))
      .toEqual([attacker,older.playerId]);
    await f.bonus.ensure(defenderPrincipal,'Raid');
    pair.set('STATE',{state:'REMOVED',revision:randomUUID()});
    const counter = {requestId:randomUUID(),targetPlayerId:attacker};
    await f.bonus.beginRaid(defenderPrincipal,counter);
    await f.bonus.attack(defenderPrincipal,counter.requestId,{...strike,facilityId:1});
    expect((await f.bonus.revengeTargets(defenderPrincipal)).entries.map(row => row?.playerId)).toEqual([older.playerId]);
    expect(f.items.get('PROGRESS').facilityLevels).toEqual([3,2,3,3,3]);
    expect(currentVillageDamage(f.items.get('PROGRESS'))['building-2']).toMatch(/^\d+$/);

    f.advance(60*60_000);
    const reply = {requestId:randomUUID(),targetPlayerId:defender};
    await f.bonus.beginRaid(p,reply);
    await f.bonus.attack(p,reply.requestId,strike);
    expect((await f.bonus.revengeTargets(defenderPrincipal)).entries.map(row => row?.playerId))
      .toEqual([attacker,older.playerId]);
    expect(rows.get('PROGRESS').facilityLevels).toEqual([2,3,2,3,3]);
    expect(rows.get(`WORLD#${remote.progress.worldId}`).levels).toEqual([2,3,2,3,3]);
    expect(rows.has(incomingKey)).toBe(true);
  });
});

describe('player wallet RAID', () => {
  it.each([false, true])('settles player wallet raids once and preserves target cooldown with remote policy %s', async configured => {
    const policy = configured ? { bagWeightsBps:[0, 1500, 1000, 0, 0] as [number,number,number,number,number],
      minimumTargetYP:900, protectedBalanceBps:7500 } : undefined;
    const firstBag = configured ? 150 : 200;
    const reward = firstBag + 100;
    const f = await fixture('Raid', 2, {playerWalletRaid:policy});
    const attacker = f.save.profile.playerId;
    const target = newSave(f.save.wallet.updatedAt);
    const targetId = target.profile.playerId;
    const targetPrincipal: Principal = {provider:'guest',subject:targetId};
    const rows = f.partition(targetId);
    rows.set('PROFILE',target.profile);
    rows.set('PROGRESS',target.progress);
    rows.set('WALLET',{...target.wallet,yallaPoint:1000});
    rows.set('ACTIVITY',{lastActiveAt:f.save.wallet.updatedAt});
    f.partition(`FRIENDS#PAIR#${[attacker,targetId].sort().join('#')}`)
      .set('STATE',{state:'ACCEPTED',revision:randomUUID()});
    f.items.get('BONUS#batch#Raid').eventTypes=['RAID','RAID'];
    await f.bonus.ensure(p,'Raid');
    const bot = await f.bonus.beginRaid(p,{requestId:randomUUID()});
    const input = {requestId:randomUUID(),targetPlayerId:targetId,replaceRaidId:bot.result!.operation.raidId};
    await expect(f.bonus.beginRaid(p,input)).rejects.toMatchObject({code:'RAID_TARGET_ONLINE_OR_INACTIVE'});
    f.advance(6*60_000);
    if (configured) {
      rows.set('WALLET',{...target.wallet,yallaPoint:899});
      await expect(f.bonus.beginRaid(p,input)).rejects.toMatchObject({code:'RAID_TARGET_BALANCE_TOO_LOW'});
      rows.set('WALLET',{...target.wallet,yallaPoint:1000});
    }
    const opened = await f.bonus.beginRaid(p,input);
    expect(JSON.stringify(opened)).not.toContain('bagGold');
    expect(f.items.get('COLLECTION').raidTickets).toBe(2);
    const id = input.requestId;
    const values = f.items.get(`RAID#${id}`).bagGold as number[];
    expect([...values].sort((a,b)=>a-b)).toEqual([0,0,0,100,firstBag]);
    const ids = [values.indexOf(100),values.indexOf(firstBag)];
    const pick = (bagId: number) => f.bonus.pick(p,id,{requestId:randomUUID(),bagId});
    await pick(ids[0]!);
    expect(rows.get('WALLET').yallaPoint).toBe(1000);
    await expect(f.bonus.beginRaid(p,{requestId:randomUUID(),replaceRaidId:id,targetPlayerId:targetId}))
      .rejects.toMatchObject({code:'RAID_ALREADY_STARTED'});
    const before = f.items.get('WALLET').yallaPoint;
    const command = {requestId:randomUUID(),bagId:ids[1]!};
    const [settled,replay] = await Promise.all([f.bonus.pick(p,id,command),f.bonus.pick(p,id,command)]);
    expect(settled.result!.result).toMatchObject({rewardAmount:reward,outcome:'HIT'});
    expect(replay.result!.result).toEqual(settled.result!.result);
    expect(f.items.get('WALLET').yallaPoint-before).toBe(reward);
    expect(rows.get('WALLET').yallaPoint).toBe(1000-reward);
    expect((await f.bonus.revengeTargets(targetPrincipal,'RAID')).entries.map(row=>row?.playerId)).toEqual([attacker]);
    expect((await f.bonus.revengeTargets(targetPrincipal,'ATTACK')).entries).toEqual([]);
    const receiptKey = `INCOMING#PLAYER_RAID#${id}`;
    expect(privateActivity(targetId,receiptKey,rows.get(receiptKey))).toMatchObject({type:'RAID',direction:'INCOMING',stolenYP:reward});
    expect(privateActivity(attacker,`RAID#${id}`,f.items.get(`RAID#${id}`))).toMatchObject({type:'RAID',direction:'OUTGOING',stolenYP:reward});
    await f.bonus.acknowledge(p,'Raid',id);
    const second = {requestId:randomUUID(),targetPlayerId:targetId};
    f.advance(60*60_000-1);
    await expect(f.bonus.beginRaid(p,second)).rejects.toMatchObject({code:'RAID_TARGET_COOLDOWN'});
    f.advance(1);
    if (configured) rows.set('WALLET',{...rows.get('WALLET'),yallaPoint:1000});
    await f.bonus.beginRaid(p,second);
    rows.set('ACTIVITY',{lastActiveAt:new Date(Date.parse(f.save.wallet.updatedAt)+66*60_000).toISOString()});
    for (const bagId of [0,1]) await f.bonus.pick(p,second.requestId,{requestId:randomUUID(),bagId});
    expect(f.items.get(`RAID#${second.requestId}`).result).toMatchObject({rewardAmount:0,targetUnavailable:true});
    expect(rows.get('WALLET').yallaPoint).toBe(configured ? 1000 : 1000 - reward);
    expect(rows.get('PLAYER_RAID#COOLDOWN').version).toBe(1);
  });
});

describe('completed-stage ATTACK and shared wallet RAID', () => {
  it('pins bot stages and prices, excludes unbuilt and damaged buildings, and settles each hit once', async () => {
    expect(rollBotLevels(defaultAttackEconomy,5,(min: number,max?: number) => max===undefined?0:min)).toEqual([2,1,1,1,1]);
    const attackEconomy={...defaultAttackEconomy,botMinLevel:3,botMaxLevel:3};
    const f=await fixture('Raid',3,{attackEconomy},true);
    const fromDisk=f.configs.load;
    let prices=[50,100,200,500];
    f.configs.load=async name=>{
      const config=await fromDisk(name);
      if(name==='world-buildings') (config.data as ConfigData['world-buildings']).defaults.upgradePrices=prices;
      return config;
    };
    const save=f.save.progress;
    const botId=`bot:${save.worldId}:v${save.village}:player_1001`;
    await f.bonus.ensure(p,'Raid');
    const seeded=f.items.get('BONUS#STATE');
    seeded.raid.bots.find((bot:{botId:string})=>bot.botId===botId).shieldCount=1;
    const begin=()=>f.bonus.beginRaid(p,{requestId:randomUUID(),botId});
    const blocked=await begin();
    const blockId=blocked.result!.operation.raidId;
    expect(blocked.bonus.raid.bots[0].facilityLevels).toEqual([3,3,3,3,3]);
    expect(blocked.result!.operation.eligibleCosts).toEqual([100,100,100,100,100]);
    const strike={requestId:randomUUID(),facilityId:0};
    const defense=await f.bonus.attack(p,blockId,strike);
    expect(defense.result!.result).toMatchObject({rewardAmount:10,shieldConsumed:true});
    expect(defense.bonus.raid.bots[0]).toMatchObject({shieldCount:0,facilityLevels:[3,3,3,3,3]});
    await f.bonus.acknowledge(p,'Raid',blockId);

    const id=(await begin()).result!.operation.raidId;
    prices=[500,1000,2000,5000];
    attackEconomy.successBps=5000;
    const [hit,replay]=await Promise.all([f.bonus.attack(p,id,strike),f.bonus.attack(p,id,strike)]);
    expect(hit.result!.result).toMatchObject({rewardAmount:90,levelBefore:3,levelAfter:2});
    expect(replay.result!.result).toEqual(hit.result!.result);
    expect(hit.bonus.raid.bots[0]).toMatchObject({facilityLevels:[2,3,3,3,3],damagedFacilities:[true,false,false,false,false]});
    expect(hit.save.wallet.yallaPoint).toBe(100);
    expect(f.items.get('COLLECTION').raidTickets).toBe(1);
    await f.bonus.acknowledge(p,'Raid',id);
    const next=(await begin()).result!.operation;
    expect(next.eligibleCosts).toEqual([null,1000,1000,1000,1000]);
    await expect(f.bonus.attack(p,next.raidId,strike)).rejects.toMatchObject({code:'RAID_TARGET_FACILITY_UNAVAILABLE'});
    const priced=await f.bonus.attack(p,next.raidId,{...strike,facilityId:1});
    expect(priced.result!.result.rewardAmount).toBe(500);
  });

  it.each([false,true])('uses a remote target’s world, completed stages and live shield (shield: %s)', async blocked => {
    const f=await fixture('Raid',1,{},true);
    const remote=newSave(f.save.wallet.updatedAt), defender=remote.profile.playerId, attacker=f.save.profile.playerId;
    remote.progress.worldId='palace';
    remote.progress.highestUnlockedWorld=4;
    remote.progress.facilityLevels=[1,3,4,5,2];
    remote.progress.villageDamage={worldRunId:remote.progress.worldRunId,village:1,buildings:{'building-3':'7'}};
    const rows=f.partition(defender);
    rows.set('PROFILE',remote.profile);
    rows.set('PROGRESS',remote.progress);
    rows.set('WALLET',remote.wallet);
    rows.set('COLLECTION',newCollection(remote.wallet.updatedAt));
    f.partition(`FRIENDS#PAIR#${[attacker,defender].sort().join('#')}`).set('STATE',{state:'ACCEPTED',revision:randomUUID()});
    const fromDisk=f.configs.load;
    f.configs.load=async name=>{
      const config=await fromDisk(name);
      if(name==='world-buildings') (config.data as ConfigData['world-buildings']).worldOverrides.palace={upgradePrices:[50,100,200,500]};
      return config;
    };
    await f.bonus.ensure(p,'Raid');
    const requestId='ffffffff-ffff-4fff-bfff-ffffffffffff';
    const opened=await f.bonus.beginRaid(p,{requestId,targetPlayerId:defender});
    expect(opened.result!.operation).toMatchObject({worldId:'palace',eligibleCosts:[null,100,null,500,50]});
    if(blocked) rows.set('COLLECTION',{...rows.get('COLLECTION'),shieldCount:1});
    const attack=(facilityId:number)=>f.bonus.attack(p,requestId,{requestId:randomUUID(),facilityId});
    for(const facilityId of [0,2]) await expect(attack(facilityId)).rejects.toMatchObject({code:'RAID_TARGET_FACILITY_UNAVAILABLE'});
    expect(f.items.get('COLLECTION').raidTickets).toBe(1);
    const settled=await attack(3);
    expect(settled.result!.result).toMatchObject({rewardAmount:blocked?50:450,shieldConsumed:blocked});
    expect(rows.get('PROGRESS').facilityLevels[3]).toBe(blocked?5:4);
    expect(rows.get('COLLECTION').shieldCount).toBe(0);
    expect(rows.get('WALLET').yallaPoint).toBe(remote.wallet.yallaPoint);
    if(!blocked) expect(currentVillageDamage(rows.get('PROGRESS'))['building-4']).toHaveLength(39);
  });

  it.each([false,true])('pins shared bags and settles once (real target: %s)', async realPlayer => {
    const f=await fixture('Raid',1,{},true);
    f.items.get('BONUS#batch#Raid').eventTypes=['RAID'];
    const remote=newSave(f.save.wallet.updatedAt), target=remote.profile.playerId, attacker=f.save.profile.playerId;
    const rows=f.partition(target);
    rows.set('PROFILE',remote.profile);
    rows.set('PROGRESS',remote.progress);
    rows.set('WALLET',{...remote.wallet,yallaPoint:99});
    rows.set('ACTIVITY',{lastActiveAt:f.save.wallet.updatedAt});
    f.partition(`FRIENDS#PAIR#${[attacker,target].sort().join('#')}`).set('STATE',{state:'ACCEPTED',revision:randomUUID()});
    f.advance(6*60_000);
    await f.bonus.ensure(p,'Raid');
    const requestId=randomUUID(), input={requestId,...(realPlayer?{targetPlayerId:target}:{})};
    if(realPlayer){
      expect(await f.bonus.filterWalletRaidTargets([{playerId:target}])).toEqual([]);
      await expect(f.bonus.beginRaid(p,input)).rejects.toMatchObject({code:'RAID_TARGET_BALANCE_TOO_LOW'});
      rows.set('WALLET',{...remote.wallet,yallaPoint:500});
      expect(await f.bonus.filterWalletRaidTargets([{playerId:target}])).toEqual([{playerId:target}]);
    }
    const opened=await f.bonus.beginRaid(p,input);
    const stored=f.items.get(`RAID#${requestId}`);
    const balance=realPlayer?500:stored.virtualWalletYP;
    if(!realPlayer) {expect(balance).toBeGreaterThanOrEqual(20);expect(balance).toBeLessThanOrEqual(40);}
    const bags=stored.bagGold as number[];
    expect(bags.slice().sort((a,b)=>a-b)).toEqual([0,0,rateAmount(balance,1000),rateAmount(balance,2000),rateAmount(balance,2000)]);
    expect(opened.result!.operation).toMatchObject({bagCount:5,pickLimit:2});
    expect(opened.result).not.toHaveProperty('virtualWalletYP');
    const fromDisk=f.configs.load;
    f.configs.load=async name=>{
      const config=await fromDisk(name);
      if(name==='raid') Object.assign(config.data,{raidEconomy:{...defaultRaidEconomy,minimumTargetYP:1000},costumePointPerWin:9});
      return config;
    };
    if(realPlayer) rows.set('WALLET',{...remote.wallet,yallaPoint:100});
    const picks=bags.flatMap((gold,bagId)=>gold>0?[{bagId,requestId:randomUUID()}]:[]).slice(0,2);
    await f.bonus.pick(p,requestId,picks[0]!);
    const [a,b]=await Promise.all([f.bonus.pick(p,requestId,picks[1]!),f.bonus.pick(p,requestId,picks[1]!)]);
    const reward=realPlayer?50:picks.reduce((sum,pick)=>sum+bags[pick.bagId]!,0);
    const costumePoint = picks.reduce((sum, pick) => sum + stored.bagCostumePoints[pick.bagId], 0);
    expect(a.result!.result).toMatchObject({rewardAmount:reward,costumePoint});
    expect(b.result!.result).toEqual(a.result!.result);
    expect(f.items.get('WALLET').yallaPoint).toBe(reward);
    expect(f.items.get('COLLECTION').raidTickets).toBe(0);
    expect(rows.get('WALLET').yallaPoint).toBe(realPlayer?50:99);
  });

  it('rejects shared bag totals above the cap or the hard 50% limit', () => {
    expect(raidEconomySchema.safeParse(defaultRaidEconomy).success).toBe(true);
    expect(raidEconomySchema.safeParse({...defaultRaidEconomy,maxLootBps:4999}).success).toBe(false);
    expect(raidEconomySchema.safeParse({...defaultRaidEconomy,maxLootBps:5001}).success).toBe(false);
  });
});

it('gifts one spare sticker to a friend, credits completion once, and keeps costume quota separate', async () => {
  const f = await fixture('Jackpot', 2, { stickerGiftDailyLimit: 1 });
  const loadConfig = f.configs.load.bind(f.configs);
  f.configs.load = async name => {
    const config = await loadConfig(name);
    if (name === 'sticker-catalog') {
      const data = config.data as ConfigData['sticker-catalog'];
      data.enabled = true;
      data.seasons = [];
    }
    return config;
  };
  const { data } = await f.configs.load('sticker-catalog');
  const set = data.sets[0]!;
  const definition = setDefinition(data, set);
  const itemId = data.stickers[0]!.id;
  const recipient = newSave(f.save.profile.createdAt);
  const target = f.partition(recipient.profile.playerId);
  target.set('PROFILE', recipient.profile);
  target.set('WALLET', recipient.wallet);
  const firstAcquiredAt = f.save.profile.createdAt;
  const inventoryKey = `STICKER_SET#${set.id}`;
  target.set(inventoryKey, { version: 1, definition, cards: Object.fromEntries(
    Object.keys(definition.required).filter(id => id !== itemId).map(id => [id, { quantity: 1, firstAcquiredAt }])) });
  f.items.set(inventoryKey, { version: 1, definition, cards: { [itemId]: { quantity: 3, firstAcquiredAt } } });
  const input = { itemId, recipientId: recipient.profile.playerId, requestId: randomUUID() };
  await expect(f.bonus.giftSticker(p, input)).rejects.toMatchObject({ code: 'STICKER_GIFT_NOT_FRIEND' });
  const pair = pairKey(f.save.profile.playerId, input.recipientId);
  f.partition(pair.PK).set(pair.SK, { state: 'ACCEPTED', revision: randomUUID() });

  const [sent, retried] = await Promise.all([f.bonus.giftSticker(p, input), f.bonus.giftSticker(p, input)]);
  expect(sent.result).toMatchObject({ itemType: 'STICKER', quantity: 2 });
  expect(retried.result).toEqual(sent.result);
  expect(sent.giftDaily).toMatchObject({ used: 1, remaining: 0 });
  expect(f.items.get('COSTUME#GIFT_DAILY')).toBeUndefined();
  expect(f.items.get(inventoryKey).cards[itemId].quantity).toBe(2);
  expect(target.get(inventoryKey).cards[itemId].quantity).toBe(1);
  expect(target.get(`STICKER_SET_REWARD#${set.id}`)).toMatchObject({ setId: set.id });
  expect(target.get('WALLET').energy).toBe(recipient.wallet.energy + (set.reward?.energy ?? 0));
  expect([...target.values()].filter(row => row.event?.type === 'STICKER_GIFT')).toHaveLength(1);
  await expect(f.bonus.giftSticker(p, { ...input, requestId: randomUUID() }))
    .rejects.toMatchObject({ code: 'STICKER_GIFT_DAILY_LIMIT' });
  f.advance(86_400_000);
  const lastSpare = await f.bonus.giftSticker(p, { ...input, requestId: randomUUID() });
  expect(lastSpare.result.quantity).toBe(1);
  expect(target.get('WALLET').energy).toBe(recipient.wallet.energy + (set.reward?.energy ?? 0));
  f.advance(86_400_000);
  await expect(f.bonus.giftSticker(p, { ...input, requestId: randomUUID() }))
    .rejects.toMatchObject({ code: 'STICKER_GIFT_NO_DUPLICATE' });
  expect(f.items.get(inventoryKey).cards[itemId].quantity).toBe(1);
});

describe('costume gift settlement', () => {
  const itemId = 'camel_hat_star_cap' as const;
  it('moves only a spare, replays after response loss, and records one Activity event per player', async () => {
    const f = await fixture();
    const recipient = newSave(f.save.profile.createdAt).profile;
    const target = f.partition(recipient.playerId);
    target.set('PROFILE', recipient);
    target.set('COSTUME', { version: 1, ownedIds: [itemId], equipped: {HEAD:itemId} });
    f.items.set('COSTUME', { version: 1, ownedIds: [itemId], quantities: { [itemId]: 2 }, equipped: { HEAD: itemId } });
    const input = { itemId, recipientId: recipient.playerId, requestId: randomUUID() };
    const competing = { ...input, requestId: randomUUID() };
    const commit = f.db.commit.bind(f.db);
    let loseResponse = true;
    f.db.commit = async (player, writes) => {
      await commit(player, writes);
      if (loseResponse) { loseResponse = false; throw new Error('response lost'); }
    };
    await expect(f.bonus.giftCostume(p, input)).rejects.toThrow('response lost');
    const [replayed, rejected] = await Promise.allSettled([f.bonus.giftCostume(p, input), f.bonus.giftCostume(p, competing)]);
    expect(replayed).toMatchObject({ status: 'fulfilled', value: {
      costume: { quantities: { [itemId]: 1 }, equipped: { HEAD: itemId } },
    } });
    expect(rejected).toMatchObject({ status: 'rejected', reason: { code: 'COSTUME_GIFT_NO_DUPLICATE' } });
    expect(target.get('COSTUME')).toMatchObject({ quantities: { [itemId]: 2 }, equipped: {HEAD:itemId} });
    expect(f.items.get('COSTUME#GIFT_DAILY').count).toBe(1);
    const activity = [...target.values()].filter(row => row.event?.type === 'COSTUME_GIFT');
    expect(activity).toHaveLength(1);
    expect(activity[0].event).toMatchObject({ sender: { id: f.save.profile.playerId }, itemId, occurredAt: expect.any(String) });
    const sent = [...f.items.values()].filter(row => row.event?.type === 'COSTUME_GIFT_SENT');
    expect(sent).toHaveLength(1);
    expect(sent[0].event).toMatchObject({ eventId: activity[0].event.eventId, itemId,
      senderId: f.save.profile.playerId, recipient: { id: recipient.playerId, type: 'PLAYER' } });
    const resent = await f.bonus.giftCostume({provider:'guest',subject:recipient.playerId},
      {itemId,recipientId:f.save.profile.playerId,requestId:randomUUID()});
    expect(resent.costume.quantities[itemId]).toBe(1);
    expect(f.items.get('COSTUME').quantities[itemId]).toBe(2);
    expect(resent.giftDaily.remaining).toBe(4);
  });

  it('handles simultaneous sends to an unowned recipient and rejects invalid targets', async () => {
    const f = await fixture();
    const recipient = newSave(f.save.profile.createdAt).profile;
    const target = f.partition(recipient.playerId);
    target.set('PROFILE', recipient);
    f.items.set('COSTUME', { version: 1, ownedIds: [itemId], quantities: { [itemId]: 3 } });
    const input = { itemId, recipientId: recipient.playerId, requestId: randomUUID() };
    await expect(f.bonus.giftCostume(p, {...input, recipientId:f.save.profile.playerId})).rejects.toMatchObject({code:'COSTUME_GIFT_SELF'});
    await expect(f.bonus.giftCostume(p, {...input, recipientId:randomUUID()})).rejects.toMatchObject({code:'PLAYER_NOT_FOUND'});
    expect(costumeGiftInput.safeParse({...input, recipientId:'bot-player_1001'}).success).toBe(false);
    expect(costumeGiftInput.safeParse({...input, itemId:'fake-costume'}).success).toBe(false);
    const commit = f.db.commit.bind(f.db);
    f.db.commit = async () => { throw new Error('write failed'); };
    await expect(f.bonus.giftCostume(p, input)).rejects.toThrow('write failed');
    expect(f.items.get('COSTUME').quantities[itemId]).toBe(3);
    expect(target.has('COSTUME')).toBe(false);
    expect(f.items.has('COSTUME#GIFT_DAILY')).toBe(false);
    f.db.commit = commit;
    const results = await Promise.allSettled([f.bonus.giftCostume(p, input), f.bonus.giftCostume(p, {...input, requestId:randomUUID()})]);
    expect(results.filter(result => result.status==='fulfilled')).toHaveLength(2);
    expect(f.items.get('COSTUME').quantities[itemId]).toBe(1);
    expect(target.get('COSTUME')).toMatchObject({ownedIds:[itemId], quantities:{[itemId]:2}});
    expect(f.items.get('COSTUME#GIFT_DAILY').count).toBe(2);
  });

  it('enforces a shared daily quota atomically, honors replay, and resets at UTC midnight', async () => {
    const f = await fixture();
    const targets = Array.from({length:2}, () => newSave(f.save.profile.createdAt).profile);
    for (const target of targets) f.partition(target.playerId).set('PROFILE', target);
    const secondItem = 'camel_back_ivory_angel';
    f.items.set('COSTUME', { version:1, ownedIds:[itemId,secondItem], quantities:{[itemId]:8,[secondItem]:8} });
    const send = (index:number): Parameters<BonusService['giftCostume']>[1] => ({recipientId:targets[index % 2]!.playerId,
      itemId:index % 2 ? secondItem : itemId, requestId:randomUUID()});
    f.advance(24 * 3600 * 1000 - 1);
    expect((await f.bonus.get(p)).giftDaily).toMatchObject({day:'2026-11-17',limit:5,remaining:5});
    const first = send(0);
    await f.bonus.giftCostume(p, first);
    for (const index of [1,2,3]) await f.bonus.giftCostume(p, send(index));
    const contested = await Promise.allSettled([f.bonus.giftCostume(p,send(4)), f.bonus.giftCostume(p,send(5))]);
    expect(contested.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    expect(contested.find(r=>r.status==='rejected')).toMatchObject({reason:{code:'COSTUME_GIFT_DAILY_LIMIT'}});
    expect((await f.bonus.giftCostume(p,first)).giftDaily).toMatchObject({used:5,remaining:0});
    expect(f.items.get('COSTUME#GIFT_DAILY').count).toBe(5);
    await expect(f.bonus.giftCostume(p,{...first,recipientId:targets[1]!.playerId})).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
    f.advance(1);
    expect((await f.bonus.get(p)).giftDaily).toMatchObject({day:'2026-11-18',remaining:5});
    expect((await f.bonus.giftCostume(p,send(6))).giftDaily).toMatchObject({day:'2026-11-18',used:1,remaining:4});
  });

  it('uses the live Config limit without resetting the number already sent today', async () => {
    const policy = { costumeGiftDailyLimit: 1 };
    const f = await fixture('Jackpot',2,policy);
    const recipient = newSave(f.save.profile.createdAt).profile;
    f.partition(recipient.playerId).set('PROFILE', recipient);
    f.items.set('COSTUME', { version:1, ownedIds:[itemId], quantities:{[itemId]:4} });
    const send = () => f.bonus.giftCostume(p,{itemId,recipientId:recipient.playerId,requestId:randomUUID()});
    expect((await send()).giftDaily).toMatchObject({limit:1,remaining:0});
    await expect(send()).rejects.toMatchObject({code:'COSTUME_GIFT_DAILY_LIMIT'});
    policy.costumeGiftDailyLimit = 3;
    expect((await send()).giftDaily).toMatchObject({limit:3,used:2,remaining:1});
    policy.costumeGiftDailyLimit = 0;
    await expect(send()).rejects.toMatchObject({code:'COSTUME_GIFT_DAILY_LIMIT'});
    expect((await f.bonus.get(p)).giftDaily).toMatchObject({limit:0,used:2,remaining:0});
  });
});

it('uses server costume status for offers while retaining owned glasses and their fitted slot', async () => {
  const id = 'camel_glasses_classicshades';
  const row = { slot: 'EYEWEAR' as const, englishName: 'Classic Shades', enabled: true, forSale: true,
    rewardEnabled: false, displayOrder: 25 };
  const f = await fixture('Raid', 1, { costumes: { [id]: row }, costumePrices: { [id]: 7 } });
  f.items.get('WALLET').costumePoint = 20;
  const purchase = { itemId: id, requestId: randomUUID(), expectedPrice: 7 };
  expect((await f.bonus.get(p)).costume).toMatchObject({ prices: { [id]: 7 }, items: { [id]: row } });
  await f.bonus.purchaseCostume(p, purchase);
  await f.bonus.equipCostume(p, { slot: 'EYEWEAR', itemId: id, requestId: randomUUID() });
  await expect(f.bonus.equipCostume(p, { slot: 'HEAD', itemId: id, requestId: randomUUID() }))
    .rejects.toMatchObject({ code: 'COSTUME_SLOT_MISMATCH' });

  row.forSale = false;
  await expect(f.bonus.purchaseCostume(p, { ...purchase, requestId: randomUUID() }))
    .rejects.toMatchObject({ code: 'COSTUME_NOT_FOR_SALE' });
  row.forSale = true;
  row.enabled = false;
  await expect(f.bonus.purchaseCostume(p, { ...purchase, requestId: randomUUID() }))
    .rejects.toMatchObject({ code: 'COSTUME_NOT_FOR_SALE' });
  await expect(f.bonus.giftCostume(p, { itemId: id, requestId: randomUUID(), recipientId: randomUUID() }))
    .rejects.toMatchObject({ code: 'COSTUME_NOT_ACTIVE' });
  await f.bonus.purchaseCostume(p, purchase);
  await f.bonus.equipCostume(p, { slot: 'EYEWEAR', itemId: id, requestId: randomUUID() });
  expect((await f.bonus.get(p)).costume).toMatchObject({ ownedIds: [id], equipped: { EYEWEAR: id }, quantities: { [id]: 1 } });
  expect((await f.bonus.get(p)).costume.prices).not.toHaveProperty(id);
  expect(f.items.get('WALLET').costumePoint).toBe(13);
});

it('keeps retired shoe inventory readable while blocking new purchase, gift and equip requests', async () => {
  const id = 'camel_shoes_red_snow';
  const f = await fixture('Raid', 1, { costumePrices: { [id]: 1 } });
  const inventory = {
    version: 1, schemaVersion: 1, updatedAt: f.save.wallet.updatedAt,
    ownedIds: [id], quantities: { [id]: 2 }, equipped: { FEET: id },
  };
  f.items.set('COSTUME', inventory);
  expect((await f.bonus.get(p)).costume).toMatchObject({
    ownedIds: [id], quantities: { [id]: 2 }, equipped: { SHOES: id }, prices: {},
  });
  await expect(f.bonus.purchaseCostume(p, { itemId: id, requestId: randomUUID() }))
    .rejects.toMatchObject({ code: 'COSTUME_NOT_FOR_SALE' });
  await expect(f.bonus.giftCostume(p, { itemId: id, requestId: randomUUID(), recipientId: randomUUID() }))
    .rejects.toMatchObject({ code: 'COSTUME_NOT_ACTIVE' });
  await expect(f.bonus.equipCostume(p, { slot: 'SHOES', itemId: id, requestId: randomUUID() }))
    .rejects.toMatchObject({ code: 'COSTUME_RETIRED' });
  expect(f.items.get('COSTUME')).toEqual(inventory);
});

it('blocks a removed legacy costume while retaining player records for rollback', async () => {
  const id = 'camel_back_blue_crown';
  const f = await fixture('Raid', 1, { removedCostumeIds: [id], costumePrices: { [id]: 1 } });
  f.items.set('COSTUME', { version: 1, schemaVersion: 1, updatedAt: f.save.wallet.updatedAt,
    ownedIds: [id], equipped: { BODY: id } });
  expect((await f.bonus.get(p)).costume).toMatchObject({ removedIds: [id], ownedIds: [id], prices: {} });
  await expect(f.bonus.purchaseCostume(p, { itemId: id, requestId: randomUUID() }))
    .rejects.toMatchObject({ code: 'COSTUME_NOT_FOR_SALE' });
  await expect(f.bonus.giftCostume(p, { itemId: id, requestId: randomUUID(), recipientId: randomUUID() }))
    .rejects.toMatchObject({ code: 'COSTUME_NOT_ACTIVE' });
  await expect(f.bonus.equipCostume(p, { slot: 'BACK', itemId: id, requestId: randomUUID() }))
    .rejects.toMatchObject({ code: 'COSTUME_RETIRED' });
  expect(f.items.get('COSTUME').equipped).toEqual({ BODY: id });
});

it('retains purchased ownership after restore and requires selecting the equipment again', async () => {
  const id = 'camel_back_blue_crown';
  const epoch = 'a'.repeat(64);
  const f = await fixture('Raid', 1, { costumeRestoreEpochs: { [id]: epoch } });
  f.items.set('COSTUME', { version: 1, schemaVersion: 1, updatedAt: f.save.wallet.updatedAt,
    ownedIds: [id], equipped: { BODY: id }, equipEpochs: { BODY: 'b'.repeat(64) } });

  expect((await f.bonus.get(p)).costume).toMatchObject({ ownedIds: [id], equipped: { BACK: null } });
  await f.bonus.equipCostume(p, { slot: 'BACK', itemId: id, requestId: randomUUID() });
  expect((await f.bonus.get(p)).costume).toMatchObject({ ownedIds: [id], equipped: { BACK: id } });
  expect(f.items.get('COSTUME').equipEpochs).toEqual({ BACK: epoch });
});

it('stores a newly registered shoe as one purchase and one equipment slot', async () => {
  const id = 'camel_shoes_test_single';
  const f = await fixture('Raid', 1, {
    costumes: { [id]: { slot: 'SHOES', englishName: 'Test Shoe', enabled: true, forSale: true, displayOrder: 1000 } },
    costumePrices: { [id]: 3 },
  });
  f.items.get('WALLET').costumePoint = 10;
  await f.bonus.purchaseCostume(p, { itemId: id, requestId: randomUUID(), expectedPrice: 3 });
  await f.bonus.equipCostume(p, { slot: 'SHOES', itemId: id, requestId: randomUUID() });
  expect((await f.bonus.get(p)).costume).toMatchObject({
    ownedIds: [id], quantities: { [id]: 1 }, equipped: { SHOES: id },
  });
  expect(f.items.get('WALLET').costumePoint).toBe(7);
});
