import { BingoService } from '../src/bingo.js';
import { journeyStickerPrefix } from '../src/sticker-draw.js';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { defaultDropMultipliers, defaultJourneyRates, parseConfig, supportedDropMultipliers, type ConfigSource, type ConfigName } from '../src/game-config.js';
import { describe, it, expect } from 'vitest';
import { beginSchema, DropService, type DropStore, type Write, type Session } from '../src/drop.js';
import { newSave, type Principal, type Save } from '../src/model.js';
import { recharge, settle as settleConfigured, newCollection } from '../src/drop-economy.js';
import { ResultPools, validatePool, type PoolSource } from '../src/pools.js';
import { firstDropWinKey, type PlayerRepository } from '../src/repository.js';
import { publicRaidAssignments } from '../src/raid-assignments.js';
import type { S3Client } from '@aws-sdk/client-s3';
const configs: ConfigSource = { load: async <K extends ConfigName>(name:K) => parseConfig(name,readFileSync(new URL(`../config/dev/${name}.json`,import.meta.url),'utf8'),'dev') };
const rules = parseConfig('collection',readFileSync(new URL('../config/dev/collection.json',import.meta.url),'utf8'),'dev').data;
const journey = { distancePerChest: '300', repeat: 'REPEATING' as const, rewardType: 'Energy' as const, rewardAmount: 20 };
const settle = (...args: Parameters<typeof settleConfigured> extends [...infer _] ? [Parameters<typeof settleConfigured>[0],Parameters<typeof settleConfigured>[1],Parameters<typeof settleConfigured>[2],Parameters<typeof settleConfigured>[3],string,number,string] : never) => settleConfigured(...args,rules,journey);
process.env.ENVIRONMENT = 'dev'; process.env.RESULT_POLICY = 'PERMISSIVE';
const principal: Principal = { provider: 'guest', subject: 'p' };
type EnergyCost = (typeof supportedDropMultipliers)[number];
const input = (id = '11111111-1111-4111-8111-111111111111') => ({ requestId: id, prediction: 'RED' as const, energyCost: 3 as const });
const actual = { ball: 'Ball010', color: 'BLUE' as const, symbol: 'A' as const };
const poolText = JSON.stringify(Array.from({ length: 1_000 }, (_, i) => ({ ...actual, setId: i + 1, order: Array.from({ length: 25 }, (_, j) => j) })));
const assigned = validatePool(poolText, 'result-pools/v1/result_pool_1000.json')[0]!;
function fixture(rollEvent?: () => number, source = configs, pools?: PoolSource) {
  let time = Date.parse('2026-11-17T00:00:00Z');
  const save = newSave(new Date(time).toISOString()), player = save.profile.playerId;
  const items = new Map<string, any>([['PROFILE', save.profile], ['PROGRESS', save.progress], ['WALLET', save.wallet]]);
  const db: DropStore = { get: async (p, sk) => p === player ? structuredClone(items.get(sk)) : undefined,
    commit: async (_p, writes: Write[]) => {
      for (const w of writes) if (w.expectedVersion === undefined ? items.has(w.sk) : items.get(w.sk)?.version !== w.expectedVersion) {
        const e = new Error(); e.name = 'TransactionCanceledException'; throw e;
      }
      for (const w of writes) {
        if (w.delete) items.delete(w.sk);
        else items.set(w.sk, structuredClone(w.value));
      }
    } };
  const players: PlayerRepository = { find: async p => p.subject === 'p' ? player : undefined,
    read: async () => structuredClone({ profile: items.get('PROFILE'), progress: items.get('PROGRESS'), wallet: items.get('WALLET') }) as Save,
    create: async () => {} };
  const service = new DropService(players, db, pools ?? { pick: async expectedColor => structuredClone(expectedColor
    ? { ...assigned, expected: { ball: 'Ball001', color: expectedColor, symbol: 'Y' } } : assigned) },
    () => time, undefined, source, rollEvent);
  return { service, items, db, advance: (ms: number) => { time += ms; } };
}
describe('server drop economy', () => {
  it.each(supportedDropMultipliers.map(cost => ({ cost })))('conserves all Crown pieces and ticket remainder at Drop x$cost', ({ cost }) => {
    const s = newSave();
    const result = settle(s.wallet, s.progress, { ...newCollection('now'), crownProgress: 2, jackpotTickets: 7 },
      { ...actual, symbol: 'Crown' }, 'RED', cost, s.wallet.updatedAt);
    expect(result.collection.jackpotTickets).toBe(7 + Math.floor((2 + cost) / 3));
    expect(result.collection.crownProgress).toBe((2 + cost) % 3);
  });
  it('charges one per 12 minutes, stops at the configured capacity, preserves above-cap rewards and rollback floor', () => {
    const w = newSave().wallet; w.energy = 25; w.energyRechargeAnchor = '1000'; w.energyRechargeHighWater = '1000';
    expect(recharge(w, 1719000).energy).toBe(25); expect(recharge(w, 1720000).energy).toBe(26);
    expect(recharge(w, 999999999).energy).toBe(30);
    expect(recharge(w, 999999999, 40).energy).toBe(40); expect(recharge(w, 999999999).energyRechargeAnchor).toBe('0');
    w.energy = 70; expect(recharge(w, 999999999).energy).toBe(70);
    w.energy = 25; expect(recharge(w, 1).energyRechargeHighWater).toBe('1000');
  });
  it('ports prediction, distance chest, Star and Camel collection rules', () => {
    const s = newSave(), c = newCollection('now'); s.progress.distance = '295'; c.starProgress = 4;
    const r = settle(s.wallet, s.progress, c, { ...actual, symbol: 'Star' }, 'BLUE', 1, s.wallet.updatedAt);
    expect(r.reward).toMatchObject({ yallaPoint: 20, distance: '20', distanceEnergy: 20, collectionEnergy: 5 });
    expect(r.progress.distance).toBe('315'); expect(r.wallet.energy).toBe(75);
    c.camelProgress = 4; c.shieldCount = 3;
    expect(settle(s.wallet, s.progress, c, { ...actual, symbol: 'Camel' }, 'RED', 1, s.wallet.updatedAt).reward.collectionEnergy).toBe(3);
  });
  it('banks a sixth Y at x1 and later spends it without showing a sixth UI row', () => {
    const s = newSave(), c = { ...newCollection('now'), yallaYCount: 5, yallaACount: 2 };
    const banked = settle(s.wallet, s.progress, c, { ...actual, symbol: 'Y' }, 'RED', 1, s.wallet.updatedAt);
    expect(banked.collection).toMatchObject({ yallaYCount: 5, yallaLetterTotals: { Y: 6, A: 2, L: 0 } });
    const consumed = settle(banked.wallet, banked.progress, banked.collection, { ...actual, symbol: 'L' }, 'RED', 3, s.wallet.updatedAt);
    expect(consumed.collection).toMatchObject({ yallaYCount: 5, yallaACount: 0, yallaLCount: 1, raidTickets: 1 });
    expect(consumed.collection.yallaLetterTotals).toBeUndefined();
  });
  it('keeps decimal distance exact and produces jackpot and raid rights', () => {
    const s = newSave(), c = newCollection('now'); s.progress.distance = '123456789012345.1234567890123'; s.progress.lastDistanceMilestone = '411522630041';
    expect(settle(s.wallet, s.progress, c, actual, 'RED', 1, s.wallet.updatedAt).progress.distance).toBe('123456789012350.1234567890123');
    c.crownProgress = 2; expect(settle(s.wallet, s.progress, c, { ...actual, symbol: 'Crown' }, 'RED', 1, s.wallet.updatedAt).collection.jackpotTickets).toBe(1);
    c.yallaYCount = 1; c.yallaACount = 2; c.yallaLCount = 1;
    expect(settle(s.wallet, s.progress, c, { ...actual, symbol: 'L' }, 'RED', 1, s.wallet.updatedAt).collection.raidTickets).toBe(1);
  });
});
describe('drop transaction lifecycle', () => {
  it.each([
    { symbol: 'Star', collection: { starProgress: 4 }, reward: { starCompletions: 2, collectionEnergy: 6 } },
    { symbol: 'Camel', collection: { camelProgress: 4, shieldCount: 3 }, reward: { camelCompletions: 2, shields: 0, overflowShields: 2, collectionEnergy: 6 } },
    { symbol: 'Crown', collection: { crownProgress: 2 }, reward: { crownCompletions: 4, jackpotTickets: 4 } },
  ] as const)('settles x10 $symbol, journey and Bingo with the rollout policy', async ({ symbol, collection, reward }) => {
    const source: ConfigSource = { load: async name => {
      const config = await configs.load(name);
      if (name === 'journey') Object.assign(config.data, {
        dropMultipliers: { maximum: 10, active: [1, 3, 5, 10] },
        rates: { ...defaultJourneyRates, distance: { ...defaultJourneyRates.distance, Crown: 15, Camel: 20 } },
      });
      if (name === 'collection') (config.data as typeof rules).star.rewardAmount = 3;
      return config;
    } };
    const f = fixture(undefined, source);
    const { session } = await f.service.open(principal);
    const sid = session!.sessionId;
    Object.assign(f.items.get('COLLECTION'), collection);
    for (const energyCost of [2, 20] as const)
      await expect(f.service.begin(principal, sid, { ...input(), energyCost })).rejects.toMatchObject({ code: 'DROP_MULTIPLIER_UNAVAILABLE' });
    const { round, save } = await f.service.begin(principal, sid, { ...input(), prediction: 'GOLD', energyCost: 10 });
    expect(save.wallet.energy).toBe(40);
    const command = { requestId: input().requestId, actual: { ...actual, color: 'GOLD' as const, symbol }, physicsVersion: assigned.physicsVersion };
    const result = await f.service.submit(principal, sid, round.roundId, command);
    expect(result.round.reward).toMatchObject({ ...reward, yallaPoint: 800 });
    const meters = { Star: 800, Camel: 1600, Crown: 1200 }[symbol];
    expect(result.save.progress.distance).toBe(String(meters));
    expect(f.items.get(`ROUND#${round.roundId}`).journeyAward.count).toBe(String(Math.floor(meters / 300)));
    expect(result.bingo.missions.find(m => m.missionId === 'Multiplier')?.progress).toBe(1);
    const replay = await f.service.submit(principal, sid, round.roundId, command);
    expect(replay.save.wallet).toEqual(result.save.wallet);
    expect(replay.collection).toEqual(result.collection);
  });

  it('settles all 534 Journey Boxes in one x1000 round and safely replays the receipt', async () => {
    const source: ConfigSource = { load: async name => {
      const config = await configs.load(name);
      if (name === 'journey') Object.assign(config.data, {
        dropMultipliers: { maximum: 1000, active: [1, 1000] },
        rates: { ...defaultJourneyRates, distance: { ...defaultJourneyRates.distance, Camel: 20 } },
        rewards: [{ rewardType: 'YallaPoint', rewardAmount: 20000, weight: 10000 }],
      });
      return config;
    } };
    const f = fixture(undefined, source);
    const { session } = await f.service.open(principal);
    const sid = session!.sessionId;
    f.items.get('WALLET').energy = 1000;
    f.items.get('PROGRESS').distance = '299';
    const { round } = await f.service.begin(principal, sid, { ...input(), prediction: 'GOLD', energyCost: 1000 });
    const command = { requestId: input().requestId, actual: { ...actual, color: 'GOLD' as const, symbol: 'Camel' as const },
      physicsVersion: assigned.physicsVersion };
    const settled = await f.service.submit(principal, sid, round.roundId, command);
    const saved = f.items.get(`ROUND#${round.roundId}`);
    expect(saved.journeyAward.count).toBe('534');
    expect(saved.journeyAward.rewards).toHaveLength(534);
    expect(saved.journeyAward.rewards.at(-1)).toMatchObject({ milestone: '534', rewardAmount: 20000 });
    expect(settled.round.reward).toMatchObject({ distance: '160000', distanceYallaPoint: 10680000, yallaPoint: 80000 });
    expect(settled.save.wallet.yallaPoint).toBe(10760000);
    const replay = await f.service.submit(principal, sid, round.roundId, command);
    expect(replay.save.wallet).toEqual(settled.save.wallet);
    expect(replay.round.journeyAward).toEqual(settled.round.journeyAward);
    expect(Buffer.byteLength(JSON.stringify(settled))).toBeLessThan(64 * 1024);
    expect(Buffer.byteLength(JSON.stringify(f.items.get(`ECONOMY#OP#settle:${round.roundId}`)))).toBeLessThan(128 * 1024);
  });

  it('accepts short repeating steps and rejects oversized settlement data without paying a partial result', () => {
    const config = parseConfig('journey', JSON.stringify({
      schemaVersion: 1, environment: 'dev', version: 'short-distance',
      data: { ...journey, distanceBoxes: [{ id: 'journey', distance: '0.001', boxId: 'journey', repeat: 'REPEATING', priority: 0 }] },
    }), 'dev');
    const save = newSave();
    expect(() => settleConfigured(save.wallet, save.progress, newCollection('now'), actual, 'BLUE', 1000,
      save.wallet.updatedAt, rules, config.data)).toThrow('DROP_JOURNEY_PAYLOAD_CAPACITY');
    expect(save.progress.distance).toBe('0');
    expect(save.wallet.energy).toBe(50);
  });

  it('keeps legacy defaults and rejects unsupported, inactive and unaffordable costs', async () => {
    const legacy = fixture();
    const opened = await legacy.service.open(principal);
    expect(opened.dropMultipliers).toEqual(defaultDropMultipliers);
    await expect(legacy.service.begin(principal, opened.session!.sessionId, { ...input(), energyCost: 5 }))
      .rejects.toMatchObject({ code: 'DROP_MULTIPLIER_UNAVAILABLE' });
    for (const energyCost of [0, 4, 3.5, 999, 1001])
      expect(beginSchema.safeParse({ ...input(), energyCost }).success).toBe(false);

    const source: ConfigSource = { load: async name => {
      const config = await configs.load(name);
      if (name === 'journey') Object.assign(config.data, { dropMultipliers: { maximum: 100, active: [1, 100] } });
      return config;
    } };
    const { service, items } = fixture(undefined, source);
    const { session, save } = await service.open(principal);
    for (const energyCost of [5, 200] as const)
      await expect(service.begin(principal, session!.sessionId, { ...input(), energyCost }))
        .rejects.toMatchObject({ code: 'DROP_MULTIPLIER_UNAVAILABLE' });
    await expect(service.begin(principal, session!.sessionId, { ...input(), energyCost: 100 }))
      .rejects.toMatchObject({ code: 'INSUFFICIENT_ENERGY' });
    expect(items.get('WALLET')).toEqual(save.wallet);
  });

  it.each(supportedDropMultipliers.map(cost => ({ cost })))('charges x$cost once and uses it in all base reward outcomes', async ({ cost }) => {
    let policy = defaultDropMultipliers;
    const source: ConfigSource = { load: async name => {
      const config = await configs.load(name);
      if (name === 'journey') Object.assign(config.data, { dropMultipliers: policy });
      return config;
    } };
    for (const [prediction, resultColor, outcomeMultiplier] of [
      ['RED', 'BLUE', 1], ['BLUE', 'BLUE', 2], ['GOLD', 'GOLD', 8],
    ] as const) {
      policy = { maximum: 1000, active: [...supportedDropMultipliers] };
      const { service, items } = fixture(undefined, source);
      items.get('WALLET').energy = 1001;
      const { session } = await service.open(principal);
      const sid = session!.sessionId;
      const start = { ...input(), prediction, energyCost: cost };
      const issued = await service.begin(principal, sid, start);
      expect(issued.save.wallet.energy).toBe(1001 - cost);
      policy = defaultDropMultipliers;
      const replayed = await service.begin(principal, sid, start);
      expect(replayed.round.roundId).toBe(issued.round.roundId);
      expect(replayed.save.wallet.energy).toBe(1001 - cost);
      const submission = { requestId: input().requestId, actual: { ...actual, color: resultColor }, physicsVersion: assigned.physicsVersion };
      const settled = await service.submit(principal, sid, issued.round.roundId, submission);
      expect(settled.round.reward).toMatchObject({ yallaPoint: 10 * cost * outcomeMultiplier, multiplier: outcomeMultiplier });
      expect((await service.submit(principal, sid, issued.round.roundId, submission)).save.wallet).toEqual(settled.save.wallet);
    }
  });

  it('keeps a high-cost round cancellable without wrapping a full YP wallet', async () => {
    let policy = { maximum: 1000 as EnergyCost, active: [1, 1000] as EnergyCost[] };
    const source: ConfigSource = { load: async name => {
      const config = await configs.load(name);
      if (name === 'journey') Object.assign(config.data, { dropMultipliers: policy });
      return config;
    } };
    const { service, items, advance } = fixture(undefined, source);
    Object.assign(items.get('WALLET'), { energy: 1000, yallaPoint: 2147483647 });
    const sid = (await service.open(principal)).session!.sessionId;
    const issued = await service.begin(principal, sid, { ...input(), energyCost: 1000 });
    policy = defaultDropMultipliers;
    await expect(service.submit(principal, sid, issued.round.roundId, {
      requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion,
    })).rejects.toThrow();
    expect(items.get('WALLET')).toEqual(issued.save.wallet);
    expect(items.get(`ROUND#${issued.round.roundId}`).status).toBe('ISSUED');

    advance(120_000);
    const cancelled = await service.cancel(principal, sid, issued.round.roundId,
      { requestId: input().requestId, reason: 'PHYSICS_TIMEOUT' });
    expect(cancelled.save.wallet).toMatchObject({ energy: 1000, yallaPoint: 2147483647 });
  });

  it('guarantees only the first settled drop for a newly registered guest', async () => {
    const { service, items, advance } = fixture();
    items.set(firstDropWinKey, { version: 1 });
    const session = (await service.open(principal)).session!.sessionId;
    const cancelled = (await service.begin(principal, session, input())).round!;
    advance(120_000);
    await service.cancel(principal, session, cancelled.roundId, { requestId: input().requestId, reason: 'PHYSICS_TIMEOUT' });
    expect(items.has(firstDropWinKey)).toBe(true);

    const firstInput = input('22222222-2222-4222-8222-222222222222');
    const first = (await service.begin(principal, session, firstInput)).round!;
    expect(first.expected.color).toBe(firstInput.prediction);
    const submission = { requestId: firstInput.requestId, actual, physicsVersion: assigned.physicsVersion };
    const settled = await service.submit(principal, session, first.roundId, submission);
    expect(settled.round).toMatchObject({
      actual: first.expected, observedActual: actual, matchStatus: 'MISMATCH', reward: { multiplier: 2 },
    });
    expect(items.has(firstDropWinKey)).toBe(false);
    const replay = await service.submit(principal, session, first.roundId, submission);
    expect(replay.round).toEqual(settled.round);
    expect(replay.save.wallet).toEqual(settled.save.wallet);

    const secondInput = input('33333333-3333-4333-8333-333333333333');
    const second = (await service.begin(principal, session, secondInput)).round!;
    expect(second.expected.color).toBe('BLUE');
    const unassisted = await service.submit(principal, session, second.roundId, { ...submission, requestId: secondInput.requestId });
    expect(unassisted.round).toMatchObject({ actual, reward: { multiplier: 1 } });
  });
  it('pins round reward rates while applying the current energy capacity', async () => {
    let yallaPoint = 10, energyCapacity = 30;
    const source: ConfigSource = { load: async name => {
      const document = await configs.load(name);
      if (name === 'journey') Object.assign(document.data, {
        energyCapacity, rates: { ...defaultJourneyRates, yallaPoint,
          distance: { ...defaultJourneyRates.distance, A: 12 }, multipliers: { miss: 3, match: 2, gold: 8 } },
      });
      return document;
    } };
    const { service, items } = fixture(undefined, source);
    const opened = await service.open(principal);
    expect(opened.energyCapacity).toBe(30);
    expect(opened.save.wallet.energy).toBe(50);
    const session = opened.session!.sessionId;
    const issued = (await service.begin(principal, session, input())).round!;
    expect(issued.multiplier).toBe(3);
    expect(items.get('WALLET').energyRechargeAnchor).toBe('0');
    yallaPoint = 99;
    energyCapacity = 60;
    const settled = await service.submit(principal, session, issued.roundId, {
      requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion,
    });
    expect(settled.round.reward).toMatchObject({ yallaPoint: 90, distance: '108', multiplier: 3 });
    expect(settled.energyCapacity).toBe(60);
    expect(settled.save.wallet.energyRechargeAnchor).not.toBe('0');
  });
  it('persists one ordered event per YALLA set and reuses the batch on resubmission', async () => {
    const rolls = [4999, 5000];
    const f = fixture(() => {
      const roll = rolls.shift();
      if (roll === undefined) throw new Error('Unexpected event draw');
      return roll;
    });
    const sid = (await f.service.open(principal)).session!.sessionId;
    Object.assign(f.items.get('COLLECTION'), { yallaYCount: 2, yallaACount: 4, yallaLCount: 1 });
    const rid = (await f.service.begin(principal, sid, input())).round!.roundId;
    const result = { requestId: input().requestId, actual: { ...actual, symbol: 'L' as const }, physicsVersion: assigned.physicsVersion };
    await f.service.submit(principal, sid, rid, result);
    await f.service.submit(principal, sid, rid, result);
    expect(f.items.get(`BONUS#${rid}#raidTickets`)).toMatchObject({ total: 2, eventTypes: ['ATTACK', 'RAID'] });
    expect(f.items.get('COLLECTION')).toMatchObject({ raidTickets: 2, yallaYCount: 0, yallaACount: 0, yallaLCount: 0 });
    expect(rolls).toEqual([]);
  });
  it.each([1, 3, 10, 100, 500, 1000] as const)('preserves YALLA letters and creates an ordered batch at x%i', async cost => {
    const source: ConfigSource = { load: async name => {
      const config = await configs.load(name);
      if (name === 'journey') Object.assign(config.data, {
        dropMultipliers: { maximum: 1000, active: [...supportedDropMultipliers] },
      });
      return config;
    } };
    let draws = 0;
    const f = fixture(() => draws++ % 2 === 0 ? 4999 : 5000, source);
    f.items.get('WALLET').energy = 5 * cost;
    const sid = (await f.service.open(principal)).session!.sessionId;
    // Old collection rows contain only the presentation fields.
    Object.assign(f.items.get('COLLECTION'), { yallaACount: 1, yallaLCount: 1 });
    const play = async (index: number, symbol: 'Y' | 'A' | 'L') => {
      const requestId = `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`;
      const { round: { roundId } } = await f.service.begin(principal, sid, { ...input(requestId), energyCost: cost });
      const result = { requestId, actual: { ...actual, symbol }, physicsVersion: assigned.physicsVersion };
      const submit = () => f.service.submit(principal, sid, roundId, result);
      return { roundId, submit };
    };
    for (const [index, symbol] of [[1, 'A'], [2, 'A'], [3, 'L'], [4, 'L']] as const)
      await (await play(index, symbol)).submit();
    const accumulated = (await f.service.active(principal)).collection!;
    expect(accumulated).toMatchObject({ yallaYCount: 0, yallaACount: Math.min(10, 2 * cost + 1),
      yallaLCount: Math.min(10, 2 * cost + 1), raidTickets: 0 });
    if (2 * cost + 1 > 10)
      expect(accumulated.yallaLetterTotals).toEqual({ Y: 0, A: 2 * cost + 1, L: 2 * cost + 1 });

    const { roundId, submit } = await play(5, 'Y');
    const responses = cost === 1000 ? await Promise.all([submit(), submit()]) : [await submit()];
    for (const response of responses)
      expect(response.round.reward).toMatchObject({ raidTickets: cost, yallaCompletions: cost });
    const batchKey = `BONUS#${roundId}#raidTickets`;
    const batch = structuredClone(f.items.get(batchKey));
    const collection = structuredClone(f.items.get('COLLECTION'));
    const drawsAfterCommit = draws;
    await Promise.all([submit(), submit()]);
    expect(f.items.get(batchKey)).toEqual(batch);
    expect(f.items.get('COLLECTION')).toEqual(collection);
    expect(collection).toMatchObject({ yallaYCount: 0, yallaACount: 1, yallaLCount: 1, raidTickets: cost });
    expect(collection.yallaLetterTotals).toBeUndefined();
    expect(draws).toBe(drawsAfterCommit);
    if (cost !== 1000) expect(draws).toBe(cost);
    expect(batch.total).toBe(cost);
    if (cost >= 10) {
      expect(batch.eventTypes).toBeUndefined();
      expect(Buffer.from(batch.eventTypeBits, 'base64')).toHaveLength(Math.ceil(cost / 8));
    }
    expect(publicRaidAssignments(batch, batch.total).eventTypes)
      .toEqual(Array.from({ length: cost }, (_, index) => index % 2 === 0 ? 'ATTACK' : 'RAID'));
  });

  it('fails atomically at the stored letter and ticket limits', async () => {
    const max = 2147483647;
    for (const state of [
      { yallaYCount: 5, yallaLetterTotals: { Y: max, A: 0, L: 0 } },
      { yallaACount: 2, yallaLCount: 2, raidTickets: max },
    ]) {
      const f = fixture();
      const sid = (await f.service.open(principal)).session!.sessionId;
      const collection = Object.assign(f.items.get('COLLECTION'), state);
      const { round, save } = await f.service.begin(principal, sid, { ...input(), energyCost: 1 });
      await expect(f.service.submit(principal, sid, round.roundId, {
        requestId: input().requestId, actual: { ...actual, symbol: 'Y' }, physicsVersion: assigned.physicsVersion,
      })).rejects.toThrow();
      expect(f.items.get('COLLECTION')).toEqual(collection);
      expect(f.items.get('WALLET')).toEqual(save.wallet);
      expect(f.items.get(`ROUND#${round.roundId}`).status).toBe('ISSUED');
      expect(f.items.has(`BONUS#${round.roundId}#raidTickets`)).toBe(false);
    }
  });
  it.each(['Clover', 'CostumePoint'] as const)('settles distance chest %s once', async rewardType => {
    const source: ConfigSource = { load: async name => name === 'journey'
      ? parseConfig(name, JSON.stringify({schemaVersion: 1, environment: 'dev', version: 'extra-chest',
        data: {distancePerChest: '300', repeat: 'REPEATING', rewards: [{rewardType, rewardAmount: 2, weight: 10000}]} }), 'dev')
      : configs.load(name) };
    const f = fixture(undefined, source);
    f.items.get('PROGRESS').distance = '295';
    if (rewardType === 'Clover') f.items.set('FRIEND_HELP_CLOVER', {remaining: 4, version: 1, anchor: Date.parse('2026-11-17')});
    const session = (await f.service.open(principal)).session!.sessionId;
    const round = (await f.service.begin(principal, session, input())).round!;
    const command = { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion };
    const [settled, replay] = await Promise.all([
      f.service.submit(principal, session, round.roundId, command), f.service.submit(principal, session, round.roundId, command),
    ]);
    expect(settled.round.journeyAward.rewards).toEqual([{ milestone: '1', rewardType, rewardAmount: 2 }]);
    expect(settled.round.journeyAward).toEqual(replay.round.journeyAward);
    if (rewardType === 'Clover') {
      expect(settled.round.reward.distanceClover).toBe(2);
      expect(f.items.get('FRIEND_HELP_CLOVER')).toMatchObject({remaining: 6, anchor: null, version: 2});
    } else {
      expect(settled.round.reward.distanceCostumePoint).toBe(2);
      expect(f.items.get('WALLET').costumePoint).toBe(2);
      expect(f.items.get(`ECONOMY#OP#settle:${round.roundId}`).deltas.costumePoint).toBe(2);
    }
  });

  it('persists the same chest draw and wallet credit for concurrent and repeated settlement', async () => {
    const f = fixture(); f.items.get('PROGRESS').distance = '295';
    const sid = (await f.service.open(principal)).session!.sessionId;
    const started = await f.service.begin(principal, sid, input());
    const rid = started.round!.roundId, result = { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion };
    const [a,b] = await Promise.all([f.service.submit(principal,sid,rid,result),f.service.submit(principal,sid,rid,result)]);
    const again = await f.service.submit(principal,sid,rid,result);
    expect(a.round.journeyAward).toEqual(b.round.journeyAward);
    expect(again.round.journeyAward).toEqual(a.round.journeyAward);
    expect(a.round.journeyAward.rewards).toHaveLength(1);
    expect(f.items.get('WALLET').yallaPoint).toBe(30 + a.round.reward.distanceYallaPoint);
    expect(f.items.get('WALLET').energy).toBe(47 + a.round.reward.distanceEnergy);
  });
  it('opens one session under concurrent requests and never changes existing initial balances', async () => {
    const f = fixture(); const results = await Promise.all([f.service.open(principal), f.service.open(principal)]);
    expect(results[0].session?.sessionId).toBe(results[1].session?.sessionId); expect(f.items.get('WALLET').energy).toBe(50);
  });
  it('reserves and settles once under duplicates, including a changed request ID', async () => {
    const f = fixture(), opened = await f.service.open(principal), sid = opened.session!.sessionId;
    const [a, b] = await Promise.all([f.service.begin(principal, sid, input()), f.service.begin(principal, sid, input())]);
    expect(a.round!.roundId).toBe(b.round!.roundId); expect(f.items.get('WALLET').energy).toBe(47);
    const rid = a.round!.roundId, result = { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion };
    await Promise.all([f.service.submit(principal, sid, rid, result), f.service.submit(principal, sid, rid, result)]);
    await f.service.submit(principal, sid, rid, { ...result, requestId: '22222222-2222-4222-8222-222222222222' });
    expect(f.items.get('WALLET').yallaPoint).toBe(30); expect(f.items.get('PROGRESS').distance).toBe('15');
    expect([...f.items.keys()].filter(k => k.startsWith('ECONOMY#CAUSE#settle:'))).toHaveLength(1);
    const settled = await f.service.round(principal, sid, rid);
    expect(settled.round.status).toBe('SETTLED');
    expect(settled.bingo.missions.filter(m => m.completed).map(m => m.missionId)).toEqual(['Play', 'Multiplier']);
  });
  it.each([2, 3] as const)('counts the committed ×%i energy setting, independent of color wins and play count', async energyCost => {
    const f = fixture(), sid = (await f.service.open(principal)).session!.sessionId;
    const mission = (state: Awaited<ReturnType<typeof f.service.submit>>) =>
      state.bingo.missions.find(m => m.missionId === 'Multiplier');
    const play = async (requestId: string, cost: EnergyCost, color: 'RED' | 'BLUE') => {
      const round = await f.service.begin(principal, sid, { ...input(requestId), energyCost: cost });
      return f.service.submit(principal, sid, round.round!.roundId, {
        requestId, actual: { ...actual, color }, physicsVersion: assigned.physicsVersion,
      });
    };
    expect(mission(await play(input().requestId, 1, 'RED'))).toMatchObject({progress: 0, completed: false});
    expect(mission(await play('22222222-2222-4222-8222-222222222222', 1, 'RED'))).toMatchObject({progress: 0, completed: false});
    expect(mission(await play('33333333-3333-4333-8333-333333333333', energyCost, 'BLUE')))
      .toMatchObject({progress: 1, completed: true});
  });
  it('prevents new pending rounds, input changes, cross-player calls and changed result replays', async () => {
    const f = fixture(), sid = (await f.service.open(principal)).session!.sessionId;
    const r = await f.service.begin(principal, sid, input());
    await expect(f.service.begin(principal, sid, { ...input(), energyCost: 2 })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(f.service.begin(principal, sid, input('22222222-2222-4222-8222-222222222222'))).rejects.toMatchObject({ code: 'ROUND_PENDING' });
    await expect(f.service.round({ ...principal, subject: 'other' }, sid, r.round!.roundId)).rejects.toMatchObject({ status: 404 });
    await f.service.submit(principal, sid, r.round!.roundId, { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion });
    await expect(f.service.submit(principal, sid, r.round!.roundId, { requestId: input().requestId, actual: { ...actual, symbol: 'Star' }, physicsVersion: assigned.physicsVersion })).rejects.toMatchObject({ code: 'RESULT_CONFLICT' });
  });
  it('settles mismatches using actual, stores audit and blocks production permissive', async () => {
    const f = fixture(), sid = (await f.service.open(principal)).session!.sessionId, r = await f.service.begin(principal, sid, input());
    const result = await f.service.submit(principal, sid, r.round!.roundId, { requestId: input().requestId,
      actual: { ball: 'Ball008', color: 'RED', symbol: 'Crown' }, physicsVersion: assigned.physicsVersion });
    expect(result.round.matchStatus).toBe('MISMATCH'); expect(result.save.wallet.yallaPoint).toBe(60);
    expect(result.bingo.missions.filter(m => m.completed).map(m => m.missionId)).toEqual(['Play', 'RedMatch', 'Multiplier']);
    const blueStart = await f.service.begin(principal, sid, { ...input('33333333-3333-4333-8333-333333333333'), prediction: 'BLUE' });
    const blueResult = await f.service.submit(principal, sid, blueStart.round!.roundId, {
      requestId: '33333333-3333-4333-8333-333333333333', actual, physicsVersion: assigned.physicsVersion,
    });
    expect(blueResult.bingo.missions.find(m => m.missionId === 'BlueMatch')).toMatchObject({ completed: true });
    expect(blueResult.bingo.completedLines).toEqual([0]);
    expect(result.collection!.jackpotTickets).toBe(1); expect([...f.items.keys()].some(k => k.startsWith('BONUS#'))).toBe(true);
    process.env.ENVIRONMENT = 'prod';
    try { await expect(f.service.begin(principal, sid, input())).rejects.toMatchObject({ code: 'RESULT_POLICY_DISABLED' }); }
    finally { process.env.ENVIRONMENT = 'dev'; }
  });
  it('requires timeout, refunds only the paid energy once and refuses cancelled results', async () => {
    const f = fixture(), sid = (await f.service.open(principal)).session!.sessionId, r = await f.service.begin(principal, sid, input());
    const cancel = { requestId: input().requestId, reason: 'PHYSICS_TIMEOUT' as const }, rid = r.round!.roundId;
    await expect(f.service.cancel(principal, sid, rid, cancel)).rejects.toMatchObject({ code: 'CANCEL_TOO_EARLY' });
    f.advance(120000); await Promise.all([f.service.cancel(principal, sid, rid, cancel), f.service.cancel(principal, sid, rid, cancel)]);
    expect(f.items.get('WALLET').energy).toBe(50);
    await expect(f.service.submit(principal, sid, rid, { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion })).rejects.toMatchObject({ code: 'ROUND_CANCELLED' });
  });
  it('preserves a confirmed result if timeout cancellation arrives after settlement', async () => {
    const f = fixture(), sid = (await f.service.open(principal)).session!.sessionId;
    const rid = (await f.service.begin(principal, sid, input())).round!.roundId;
    f.advance(120000);
    const settled = await f.service.submit(principal, sid, rid, {
      requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion
    });
    await expect(f.service.cancel(principal, sid, rid, {
      requestId: input().requestId, reason: 'PHYSICS_TIMEOUT'
    })).rejects.toMatchObject({ code: 'ROUND_NOT_CANCELLABLE' });
    const recovered = await f.service.round(principal, sid, rid);
    expect(recovered.round).toEqual(settled.round);
    expect(recovered.save.wallet).toEqual(settled.save.wallet);
    expect(recovered.session!.pendingRoundId).toBeNull();
  });
  it('replaces a legacy 270 once even after a lost response, and rewards only the new natural result', async () => {
    const f = fixture(), sid = (await f.service.open(principal)).session!.sessionId;
    const initial = await f.service.begin(principal, sid, input());
    const rid = initial.round!.roundId;
    const record = f.items.get('ROUND#' + rid);
    record.setId = 270;
    record.setKey = record.poolFileId + ':270';
    const pending = { setId: 270, status: 'ISSUED', physicsExcluded: true, roundId: rid };
    expect((await f.service.active(principal)).round).toMatchObject(pending);
    expect((await f.service.round(principal, sid, rid)).round).toMatchObject(pending);
    expect((await f.service.begin(principal, sid, input())).round).toMatchObject(pending);
    expect(record.physicsExcluded).toBeUndefined();
    const before = structuredClone(f.items.get('WALLET'));
    const commit = f.db.commit;
    f.db.commit = async (p, writes) => {
      await commit(p, writes);
      throw new Error('lost replay response');
    };
    const replay = { requestId: input().requestId, reason: 'PHYSICS_TIMEOUT' as const, autoReplay: true as const };
    await expect(f.service.cancel(principal, sid, rid, replay)).rejects.toThrow('lost replay response');
    f.db.commit = commit;
    const recovered = await f.service.cancel(principal, sid, rid, { ...replay, requestId: '22222222-2222-4222-8222-222222222222' });
    const replacementId = recovered.round.replacementRoundId;
    expect(recovered.round).toMatchObject({ setId: 270, status: 'CANCELLED' });
    expect(recovered.round.reward).toBeUndefined();
    expect(recovered.round.physicsExcluded).toBeUndefined();
    expect(recovered.save.wallet).toMatchObject({ energy: before.energy, yallaPoint: before.yallaPoint });
    expect(recovered.session).toMatchObject({ pendingRoundId: replacementId, completedRounds: 0, nextRound: 1 });
    const next = (await f.service.active(principal)).round!;
    expect(next).toMatchObject({ roundId: replacementId, status: 'ISSUED', prediction: 'RED', energyCost: 3,
      roundNumber: 1, failedSetIds: [270], replacesRoundId: rid, journeyConfig: record.journeyConfig });
    expect(next.setId).not.toBe(270);
    expect(f.items.get('ECONOMY#OP#cancel:' + rid).deltas.energy).toBe(3);
    expect(f.items.get('ECONOMY#OP#start:' + replacementId).deltas.energy).toBe(-3);
    const result = { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion };
    await expect(f.service.submit(principal, sid, rid, result)).rejects.toMatchObject({ code: 'ROUND_CANCELLED' });
    const settled = await f.service.submit(principal, sid, replacementId, result);
    expect(settled.session).toMatchObject({ pendingRoundId: null, completedRounds: 1, nextRound: 2 });
    expect(settled.save.wallet.energy).toBe(47);
    expect((await f.service.submit(principal, sid, replacementId, result)).save.wallet).toEqual(settled.save.wallet);
    expect((await f.service.cancel(principal, sid, replacementId, replay)).round).toEqual(settled.round);
    expect((await f.service.cancel(principal, sid, rid, replay)).session!.pendingRoundId).toBeNull();
  });
  it('keeps first-win color and skips all stalled sets across concurrent and repeated retries', async () => {
    const f = fixture(undefined, configs, { pick: async (color, skip) => {
      const setId = [1, 2, 3].find(id => !skip?.has(id));
      if (!setId) throw new Error('no candidates');
      return { ...assigned, setId, setKey: assigned.poolFileId + ':' + setId, expected: { ...actual, color: color! } };
    } });
    f.items.set(firstDropWinKey, { version: 1 });
    const sid = (await f.service.open(principal)).session!.sessionId;
    let r = (await f.service.begin(principal, sid, { ...input(), prediction: 'GOLD' })).round!;
    const replay = { requestId: input().requestId, reason: 'PHYSICS_TIMEOUT' as const, autoReplay: true as const };
    for (const id of [1, 2]) {
      f.advance(59999);
      await expect(f.service.cancel(principal, sid, r.roundId, replay)).rejects.toMatchObject({ code: 'CANCEL_TOO_EARLY' });
      f.advance(1);
      const both = await Promise.all([1, 2].map(() => f.service.cancel(principal, sid, r.roundId, replay)));
      expect(both[0]!.round.replacementRoundId).toBe(both[1]!.round.replacementRoundId);
      r = (await f.service.active(principal)).round!;
      expect(r).toMatchObject({ setId: id + 1, firstDropWin: true, prediction: 'GOLD', expected: { color: 'GOLD' } });
      expect(f.items.get('WALLET').energy).toBe(47);
      expect(f.items.has(firstDropWinKey)).toBe(true);
    }
    f.advance(60000);
    await expect(f.service.cancel(principal, sid, r.roundId, replay)).rejects.toThrow('no candidates');
    expect((await f.service.active(principal)).round!.roundId).toBe(r.roundId);
    expect(f.items.get('WALLET').energy).toBe(47);
  });
  it('can replay with no spare energy, preserving the recharge timer and the original wager', async () => {
    const f = fixture(undefined, configs, { pick: async (_, skip) => skip?.has(1)
      ? { ...assigned, setId: 2, setKey: assigned.poolFileId + ':2' } : assigned });
    f.items.get('WALLET').energy = 3;
    const sid = (await f.service.open(principal)).session!.sessionId;
    const issued = await f.service.begin(principal, sid, input());
    expect(issued.save.wallet.energy).toBe(0);
    f.advance(60000);
    const recovered = await f.service.cancel(principal, sid, issued.round!.roundId, {
      requestId: input().requestId, reason: 'PHYSICS_TIMEOUT', autoReplay: true
    });
    expect(recovered.save.wallet.energy).toBe(0);
    expect(recovered.save.wallet.energyRechargeAnchor).toBe(issued.save.wallet.energyRechargeAnchor);
    expect((await f.service.active(principal)).round).toMatchObject({ energyCost: 3, prediction: 'RED', setId: 2 });
  });
  it('recovers ambiguous commits with the original request', async () => {
    const f = fixture(), sid = (await f.service.open(principal)).session!.sessionId;
    const commit = f.db.commit; let fail = true;
    f.db.commit = async (p, writes) => { await commit(p, writes); if (fail) { fail = false; const e = new Error(); e.name = 'TimeoutError'; throw e; } };
    await expect(f.service.begin(principal, sid, input())).rejects.toMatchObject({ name: 'TimeoutError' });
    const r = await f.service.begin(principal, sid, input()); expect(f.items.get('WALLET').energy).toBe(47);
    fail = true;
    const result = { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion };
    await expect(f.service.submit(principal, sid, r.round!.roundId, result)).rejects.toMatchObject({ name: 'TimeoutError' });
    const recovered = await f.service.round(principal, sid, r.round!.roundId);
    expect(recovered.round.status).toBe('SETTLED');
    expect(recovered.round.actual).toEqual(actual);
    expect(recovered.save.wallet.energy).toBe(47);
    expect(recovered.save.wallet.yallaPoint).toBe(30);
    expect(recovered.save.progress.distance).toBe('15');
    expect([...f.items.keys()].filter(k => k.startsWith('ECONOMY#CAUSE#settle:'))).toHaveLength(1);
  });
  it('leaves an uncommitted settlement issued and accepts the original result once after recovery', async () => {
    const f = fixture(), sid = (await f.service.open(principal)).session!.sessionId;
    const rid = (await f.service.begin(principal, sid, input())).round!.roundId;
    const result = { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion };
    const commit = f.db.commit;
    f.db.commit = async () => { throw Object.assign(new Error(), { name: 'TimeoutError' }); };
    await expect(f.service.submit(principal, sid, rid, result)).rejects.toMatchObject({ name: 'TimeoutError' });
    f.db.commit = commit;
    const pending = await f.service.round(principal, sid, rid);
    expect(pending.round.status).toBe('ISSUED');
    expect(pending.save.wallet.energy).toBe(47);
    expect(pending.save.progress.distance).toBe('0');
    const settled = await f.service.submit(principal, sid, rid, result);
    const repeated = await f.service.submit(principal, sid, rid, result);
    expect(repeated.round).toEqual(settled.round);
    expect(repeated.save.wallet.energy).toBe(47);
    expect(repeated.save.progress.distance).toBe('15');
    expect([...f.items.keys()].filter(k => k.startsWith('ECONOMY#CAUSE#settle:'))).toHaveLength(1);
  });
  it.runIf(process.env.YALLA_TEST_LOOPBACK === '1')('recovers settlement after the HTTP response socket is cut', async () => {
    const f = fixture(), sid = (await f.service.open(principal)).session!.sessionId;
    const rid = (await f.service.begin(principal, sid, input())).round!.roundId;
    const result = { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion };
    let posts = 0;
    const server = createServer(async (request, response) => {
      try {
        if (request.method === 'POST') {
          posts++;
          await f.service.submit(principal, sid, rid, result);
          request.socket.destroy();
          return;
        }
        const snapshot = await f.service.round(principal, sid, rid);
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify(snapshot));
      } catch {
        response.statusCode = 500;
        response.end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Loopback server has no port');
      const url = `http://127.0.0.1:${address.port}/drop/sessions/${sid}/rounds/${rid}`;
      await expect(fetch(url, { method: 'POST' })).rejects.toThrow();
      const recovery = await fetch(url);
      expect(recovery.status).toBe(200);
      expect(await recovery.json()).toMatchObject({
        round: { status: 'SETTLED', actual },
        save: { wallet: { energy: 47 }, progress: { distance: '15' } },
      });
      expect(posts).toBe(1);
      expect([...f.items.keys()].filter(k => k.startsWith('ECONOMY#CAUSE#settle:'))).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
  it('does not mutate settlement state on economy overflow', async () => {
    const f = fixture(), sid = (await f.service.open(principal)).session!.sessionId;
    f.items.get('WALLET').yallaPoint = 2147483640;
    const r = await f.service.begin(principal, sid, input());
    await expect(f.service.submit(principal, sid, r.round!.roundId, { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion })).rejects.toThrow();
    expect(f.items.get('WALLET').yallaPoint).toBe(2147483640);
    expect(f.items.get('PROGRESS').distance).toBe('0');
    expect(f.items.get('ROUND#' + r.round!.roundId).status).toBe('ISSUED');
  });
  it('does not return a terminal Round paired with its pre-settlement Wallet', async () => {
    const f = fixture(), sid = (await f.service.open(principal)).session!.sessionId;
    const issued = await f.service.begin(principal, sid, input()), rid = issued.round!.roundId;
    const original = f.db.get; let reads = 0, fired = false;
    f.db.get = async (p, sk) => {
      if (sk === 'ROUND#' + rid && ++reads === 2 && !fired) {
        fired = true;
        await f.service.submit(principal, sid, rid, { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion });
      }
      return original(p, sk);
    };
    const result = await f.service.round(principal, sid, rid);
    expect(result.round.status).toBe('SETTLED'); expect(result.save.wallet.yallaPoint).toBe(30);
  });
  it('resumes a frozen issued set from durable state', async () => {
    const f = fixture(), sid = (await f.service.open(principal)).session!.sessionId, r = await f.service.begin(principal, sid, input());
    const active = await f.service.active(principal); expect(active.round).toMatchObject({ roundId: r.round!.roundId, order: assigned.order, poolVersion: assigned.poolVersion });
  });
});
describe('result pool validation and cache', () => {
  it('rejects wrong count, duplicate IDs and malformed permutations', () => {
    expect(() => validatePool('[]', 'x')).toThrow(); const rows = JSON.parse(poolText); rows[1].setId = 1;
    expect(() => validatePool(JSON.stringify(rows), 'x')).toThrow(); rows[1].setId = 2; rows[1].order[0] = 1;
    expect(() => validatePool(JSON.stringify(rows), 'x')).toThrow();
  });
  it('excludes by original ID before both regular and first-win draws without rewriting the pool', async () => {
    const key = 'v1/result_pool_1000.json';
    const rows = JSON.parse(poolText);
    // Move 270 away from its usual index and make it the only RED candidate.
    [rows[0], rows[269]] = [rows[269], rows[0]];
    Object.assign(rows[0], { ball: 'Ball001', color: 'RED' });
    const text = JSON.stringify(rows);
    const original = validatePool(text, key);
    expect(original).toHaveLength(1000);
    const s3 = { send: async (cmd: any) => cmd.constructor.name === 'ListObjectsV2Command'
      ? { Contents: [{ Key: key, Size: text.length }] }
      : { Body: { transformToString: async () => text } } } as unknown as S3Client;
    const pools = new ResultPools(s3, 'bucket', 'v1/');
    await expect(pools.pick('RED')).rejects.toMatchObject({ code: 'RESULT_POOL_UNAVAILABLE' });
    // Check the complete sampling population deterministically, including order, seed and pool hash.
    expect(pools['cached']).toHaveLength(999);
    expect(pools['cached']).toEqual(original.slice(1));
    const skip = new Set(original.slice(1, -1).map(row => row.setId));
    expect(await pools.pick(undefined, skip)).toEqual(original.at(-1));
    expect(await pools.pick('BLUE', skip)).toEqual(original.at(-1));
    skip.add(original.at(-1)!.setId);
    await expect(pools.pick(undefined, skip)).rejects.toMatchObject({ code: 'RESULT_POOL_UNAVAILABLE' });
    expect((await pools.pick()).setId).not.toBe(270);
    expect((await pools.pick('BLUE')).expected.color).toBe('BLUE');
  });
  it('loads only the 1,000-set file and refreshes after the TTL', async () => {
    let now = 0, listings = 0;
    const reads: string[] = [];
    const key = 'v1/result_pool_1000.json';
    const s3 = { send: async (cmd: any) => {
      if (cmd.constructor.name === 'ListObjectsV2Command') {
        listings++;
        return { Contents: [{ Key: 'v1/result_pool_100_1.json', Size: 100 }, { Key: key, Size: 100 }] };
      }
      reads.push(cmd.input.Key);
      return { Body: { transformToString: async () => poolText } };
    } } as unknown as S3Client;
    const pools = new ResultPools(s3, 'bucket', 'v1/', () => now);
    expect((await pools.pick()).poolFileId).toBe(key);
    await pools.pick();
    expect(listings).toBe(1);
    expect(reads).toEqual([key]);
    now = 60001;
    expect((await pools.pick()).poolFileId).toBe(key);
    expect(listings).toBe(2);
    expect(reads).toEqual([key, key]);
  });
});

describe('sequential distance boxes', () => {
  const eligible = 'JOURNEY#WELCOME_ELIGIBLE';
  const actualGold = { ...actual, color: 'GOLD' as const, symbol: 'Camel' as const };

  async function play(f: ReturnType<typeof fixture>, session: string, index: number,
    options: { gold?: boolean; energy?: EnergyCost } = {}) {
    const requestId = `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`;
    const issued = await f.service.begin(principal, session, { requestId,
      prediction: options.gold ? 'GOLD' : 'RED', energyCost: options.energy ?? 1 });
    const result = { requestId, actual: options.gold ? actualGold : actual, physicsVersion: assigned.physicsVersion };
    return { snapshot: await f.service.submit(principal, session, issued.round!.roundId, result),
      replay: () => f.service.submit(principal, session, issued.round!.roundId, result) };
  }

  it('gates Welcome by account creation and grants ownership without equipping before the 300m repeat', async () => {
    const f = fixture(); f.items.set(eligible, { version: 1 });
    const session = (await f.service.open(principal)).session!;
    expect(await f.service.active(principal)).toMatchObject({
      welcomeFlow: 'WELCOME', activeDistanceBox: { boxId: 'welcome', distance: '5', progress: '0', pending: false },
    });

    const { snapshot, replay } = await play(f, session.sessionId, 1, { gold: true, energy: 3 });
    expect(snapshot.save.progress.distance).toBe('720');
    expect(snapshot.round.journeyAward.count).toBe('0');
    expect(snapshot.activeDistanceBox).toMatchObject({ boxId: 'welcome', distance: '5', progress: '5', pending: true });
    expect(snapshot.pendingDistanceBoxes).toMatchObject([{ id: 'welcome', itemId: 'camel_glasses_gold' }]);
    expect((await replay()).pendingDistanceBoxes).toEqual(snapshot.pendingDistanceBoxes);
    expect((await f.service.active(principal)).pendingDistanceBoxes).toEqual(snapshot.pendingDistanceBoxes);
    expect(f.items.has('COSTUME')).toBe(false);

    const [claimed, retry] = await Promise.all([
      f.service.claimDistanceBox(principal, 'welcome'), f.service.claimDistanceBox(principal, 'welcome'),
    ]);
    expect(claimed.receipt).toEqual(retry.receipt);
    expect(claimed.activeDistanceBox).toMatchObject({ boxId: 'journey', distance: '300', progress: '0' });
    expect(f.items.get('COSTUME')).toMatchObject({
      ownedIds: ['camel_glasses_gold'], quantities: { camel_glasses_gold: 1 },
    });

    expect(f.items.get('COSTUME').equipped).toBeUndefined();
    expect((await f.service.active(principal)).welcomeFlow).toBe('COSTUME');
    await Promise.all([f.service.closeWelcomeCostume(principal), f.service.closeWelcomeCostume(principal)]);
    expect((await f.service.active(principal)).welcomeFlow).toBe('DAILY_GIFTS');
    const next = (await play(f, session.sessionId, 2, { gold: true, energy: 3 })).snapshot;
    expect(next.pendingDistanceBoxes).toEqual([]);
    expect(next.round.journeyAward.count).toBe('2');
    expect(next.activeDistanceBox).toMatchObject({ boxId: 'journey', progress: '120' });
    expect((await f.service.active(principal)).activeDistanceBox).toEqual(next.activeDistanceBox);
    expect(next.welcomeFlow).toBe('DAILY_GIFTS');
  });

  it('keeps the 300m checkpoint and excludes existing accounts even if they have never played', async () => {
    const f = fixture();
    const session = (await f.service.open(principal)).session!.sessionId;
    expect(await f.service.active(principal)).toMatchObject({
      welcomeFlow: null, activeDistanceBox: { boxId: 'journey', progress: '0' },
    });
    const first = (await play(f, session, 1, { gold: true, energy: 3 })).snapshot;
    expect(first.pendingDistanceBoxes).toEqual([]);
    expect(first.round.journeyAward.count).toBe('2');
    await expect(f.service.claimDistanceBox(principal, 'welcome')).rejects.toMatchObject({ code: 'DISTANCE_BOX_NOT_FOUND' });
  });

  it('freezes the reward from issued Config, retains existing equipment, and survives rollback while pending', async () => {
    let mode = 'initial';
    const source: ConfigSource = { load: async name => {
      const document = await configs.load(name);
      if (name === 'journey') {
        const config = document.data as Awaited<ReturnType<typeof configs.load<'journey'>>>['data'];
        if (mode === 'rollback') delete config.distanceBoxes;
        if (mode === 'changed') config.costumeBoxes!.welcome!.pool = [{ itemId: 'camel_glasses_aqua', weight: 10000 }];
      }
      return document;
    } };
    const f = fixture(undefined, source);
    f.items.set(eligible, { version: 1 });
    f.items.set('COSTUME', { version: 1, ownedIds: ['camel_glasses_fire'],
      quantities: { camel_glasses_fire: 1 }, equipped: { GLASS: 'camel_glasses_fire' } });
    const session = (await f.service.open(principal)).session!.sessionId;
    const issued = (await f.service.begin(principal, session, { ...input(), energyCost: 1 })).round!;
    mode = 'changed';
    const settled = await f.service.submit(principal, session, issued.roundId,
      { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion });
    expect(settled.pendingDistanceBoxes[0]?.itemId).toBe('camel_glasses_gold');
    mode = 'rollback';
    expect((await f.service.active(principal)).pendingDistanceBoxes).toEqual(settled.pendingDistanceBoxes);
    await f.service.claimDistanceBox(principal, 'welcome');
    expect(f.items.get('COSTUME')).toMatchObject({ quantities: { camel_glasses_gold: 1 }, equipped: { GLASS: 'camel_glasses_fire' } });
  });

  it('skips a disabled Special Box even when its priority comes first', async () => {
    const source: ConfigSource = { load: async name => {
      const document = await configs.load(name);
      if (name === 'journey') {
        const config = document.data as Awaited<ReturnType<typeof configs.load<'journey'>>>['data'];
        config.distanceBoxes!.push({ id: 'special', boxId: 'special', distance: '1', repeat: 'ONCE', priority: 0 });
      }
      return document;
    } };
    const f = fixture(undefined, source); f.items.set(eligible, { version: 1 });
    const sid = (await f.service.open(principal)).session!.sessionId;
    const result = (await play(f, sid, 1)).snapshot;
    expect(result.pendingDistanceBoxes).toMatchObject([{ id: 'welcome' }]);
    await expect(f.service.claimDistanceBox(principal, 'special')).rejects.toMatchObject({ code: 'DISTANCE_BOX_NOT_FOUND' });
  });

  it('follows one-time priority and preserves relative progress through reconnects', async () => {
    const source: ConfigSource = { load: async name => {
      const document = await configs.load(name);
      if (name === 'journey') {
        const config = document.data as Awaited<ReturnType<typeof configs.load<'journey'>>>['data'];
        config.costumeBoxes!.special = { enabled: true, pool: [{ itemId: 'camel_hat_star_cap', weight: 10000 }] };
        config.distanceBoxes!.push({ id: 'special', boxId: 'special', distance: '12', repeat: 'ONCE', priority: 0 });
      }
      return document;
    } };
    const f = fixture(undefined, source); f.items.set(eligible, { version: 1 });
    const session = (await f.service.open(principal)).session!.sessionId;

    expect((await play(f, session, 1)).snapshot.activeDistanceBox)
      .toMatchObject({ boxId: 'special', progress: '5', pending: false });
    expect((await f.service.active(principal)).activeDistanceBox).toMatchObject({ boxId: 'special', progress: '5' });
    expect((await play(f, session, 2, { gold: true, energy: 3 })).snapshot.pendingDistanceBoxes)
      .toMatchObject([{ id: 'special' }]);
    expect((await play(f, session, 3)).snapshot.activeDistanceBox)
      .toMatchObject({ boxId: 'special', progress: '12', pending: true });

    const special = await f.service.claimDistanceBox(principal, 'special');
    expect(special.activeDistanceBox).toMatchObject({ boxId: 'welcome', progress: '0', pending: false });
    expect(f.items.get('COSTUME').equipped).toBeUndefined();
    expect((await play(f, session, 4)).snapshot.pendingDistanceBoxes).toMatchObject([{ id: 'welcome' }]);
  });
});

it('gates Drop by permanent stars separately from x1000 affordability, including lazy backfill', async()=>{
  const source:ConfigSource={load:async name=>{
    const config=await configs.load(name);
    if(name==='journey') Object.assign(config.data,{dropMultipliers:{maximum:1000,active:[1,3,1000]},
      constructionStarUpgrades:[{id:'top',type:'MULTIPLIER',requiredStars:20,value:1000,enabled:true}]});
    return config;
  }};
  const f=fixture(undefined,source);
  const sid=(await f.service.open(principal)).session!.sessionId;
  const play=()=>f.service.begin(principal,sid,{...input(),energyCost:1000});
  await expect(play()).rejects.toMatchObject({code:'DROP_MULTIPLIER_UNAVAILABLE'});
  f.items.get('PROGRESS').constructionStars='20';
  await f.service.active(principal);
  expect((await f.service.active(principal)).save.progress.constructionStarBenefits?.applied).toHaveLength(1);
  await expect(play()).rejects.toMatchObject({code:'INSUFFICIENT_ENERGY'});
  f.items.get('WALLET').energy=1000;
  expect((await play()).save.wallet.energy).toBe(0);
});

it('restarts idle timers only on unlock and keeps overflow rules for all three capacities',async()=>{
  const rows=['ENERGY_CAPACITY','CLOVER_CAPACITY','SHIELD_CAPACITY'].map((type,i)=>({
    id:'star'+i,type,requiredStars:20,value:i===0?5:1,enabled:true}));
  const source:ConfigSource={load:async name=>{
    const config=await configs.load(name);
    if(name==='journey') Object.assign(config.data,{constructionStarUpgrades:rows});
    return config;
  }};
  const {cloverState,grantClover}=await import('../src/friend-help.js');
  const {shieldLimit}=await import('../src/construction-stars.js');
  const {grantShields}=await import('../src/drop-economy.js');
  const f=fixture(undefined,source);
  f.items.get('WALLET').energy=30;
  f.items.get('PROGRESS').constructionStars='20';
  f.advance(86400000);
  const states=await Promise.all([f.service.active(principal),f.service.active(principal)]);
  for(const state of states){
    expect(state.save.progress.constructionStarBenefits?.applied).toHaveLength(3);
    expect(state.save.wallet.energy).toBe(30);
  }
  const now=Date.parse(states[0].serverTime);
  const clover=f.items.get('FRIEND_HELP_CLOVER');
  expect(cloverState(clover,now+14399999).remaining).toBe(5);
  expect(cloverState(clover,now+14400000).remaining).toBe(6);
  expect(cloverState(grantClover(clover,now,5),now+86400000)).toMatchObject({remaining:10,capacity:6,nextAt:null});
  f.advance(719999);
  expect((await f.service.active(principal)).save.wallet.energy).toBe(30);
  f.advance(1);
  expect((await f.service.active(principal)).save.wallet.energy).toBe(31);
  const collection={...newCollection(states[0].serverTime),shieldCount:3};
  expect(grantShields(collection,2,{...rules.camel,maximumShields:shieldLimit(3,states[0].save.progress)}))
    .toEqual({shields:1,overflow:1,energy:3});
  const legacy=fixture(undefined,source);
  legacy.items.get('WALLET').energy=1200;
  legacy.items.set('FRIEND_HELP_CLOVER',{remaining:8,anchor:null,version:1});
  legacy.items.get('PROGRESS').constructionStars='999';
  expect((await legacy.service.active(principal)).save.wallet.energy).toBe(1200);
  expect(legacy.items.get('FRIEND_HELP_CLOVER')).toMatchObject({remaining:8,capacity:6,anchor:null});
});

it('applies the same gate to every account, even after previous use, and retains earned tiers across global suspension', async()=>{
  const gate={id:'m20',type:'MULTIPLIER',requiredStars:20,value:20,enabled:false};
  let active=[...supportedDropMultipliers];
  const source:ConfigSource={load:async name=>{
    const config=await configs.load(name);
    if(name==='journey') Object.assign(config.data,{dropMultipliers:{maximum:1000,active},constructionStarUpgrades:[{...gate}]});
    return config;
  }};
  const f=fixture(undefined,source);
  const opened=await f.service.open(principal);
  expect(opened.dropMultipliers.active).toEqual(supportedDropMultipliers);
  gate.enabled=true;
  const locked=await f.service.active(principal);
  expect(locked.constructionStarBenefits?.baseMultipliers).toEqual(active.filter(m=>m!==20));
  expect(locked.dropMultipliers.active).toContain(1000);
  await expect(f.service.begin(principal,opened.session!.sessionId,{...input(),energyCost:20}))
    .rejects.toMatchObject({code:'DROP_MULTIPLIER_UNAVAILABLE'});
  f.items.get('PROGRESS').constructionStars='20';
  const earned=await f.service.active(principal);
  expect(earned.constructionStarBenefits?.unlockedMultipliers).toEqual([20]);
  gate.enabled=false;
  active=active.filter(m=>m!==20);
  const suspended=await f.service.active(principal);
  expect(suspended.dropMultipliers.active).not.toContain(20);
  expect(suspended.constructionStarBenefits?.unlockedMultipliers).toEqual([20]);
  gate.requiredStars=6000;
  gate.enabled=true;
  active=[...supportedDropMultipliers];
  expect((await f.service.active(principal)).dropMultipliers.active).toContain(20);
  const other=fixture(undefined,source);
  expect((await other.service.open(principal)).dropMultipliers.active).not.toContain(20);
});

it('keeps a granted ID at its original tier after EDIT while new accounts use the edited tier', async()=>{
  const rule={id:'tier',type:'MULTIPLIER',value:5,requiredStars:20,enabled:true};
  const source:ConfigSource={load:async name=>{
    const config=await configs.load(name);
    if(name==='journey') Object.assign(config.data,{dropMultipliers:{maximum:10,active:[1,2,3,5,10]},
      constructionStarUpgrades:[{...rule}]});
    return config;
  }};
  const first=fixture(undefined,source);
  first.items.get('PROGRESS').constructionStars='20';
  await first.service.open(principal);
  rule.value=10;
  rule.requiredStars=41;
  first.items.get('PROGRESS').constructionStars='41';
  const previous=await first.service.active(principal);
  expect(previous.save.progress.constructionStarBenefits?.applied).toMatchObject([{id:'tier',value:5,requiredStars:20}]);
  expect(previous.constructionStarBenefits?.unlockedMultipliers).toEqual([5]);
  const second=fixture(undefined,source);
  second.items.get('PROGRESS').constructionStars='40';
  expect((await second.service.open(principal)).dropMultipliers.active).toEqual([1,2,3,5]);
  second.items.get('PROGRESS').constructionStars='41';
  expect((await second.service.active(principal)).constructionStarBenefits?.unlockedMultipliers).toEqual([10]);
});

describe('Journey sticker packs', () => {
  it('does not create packs for currency-only Journey rewards even with legacy settings', async () => {
    const catalog = await configs.load('sticker-catalog');
    catalog.data.enabled = true;
    catalog.data.packs[0]!.setIds = ['set-01'];
    catalog.data.packs[0]!.rarityWeights = [1, 0, 0, 0, 0, 0];
    Object.assign(catalog.data, { journeyPacks: [{ packId: 'bronze', quantity: 2, chanceBps: 10000 }] });
    const source: ConfigSource = { load: async name => name === 'sticker-catalog'
      ? structuredClone(catalog) as Awaited<ReturnType<typeof configs.load<typeof name>>>
      : configs.load(name) };
    const f = fixture(undefined, source);
    const session = (await f.service.open(principal)).session!.sessionId;
    const bet = { ...input(), prediction: 'GOLD' as const };
    const round = (await f.service.begin(principal, session, bet)).round!;
    const result = { requestId: bet.requestId, actual: { ...actual, color: 'GOLD' as const, symbol: 'Camel' as const },
      physicsVersion: assigned.physicsVersion };
    const settled = await f.service.submit(principal, session, round.roundId, result, true);
    expect(settled.round.journeyAward.rewards).toHaveLength(2);
    expect(settled.journeyStickerPacks).toBeUndefined();
    expect(f.items.has(journeyStickerPrefix + round.roundId)).toBe(false);
  });

  it('keeps legacy Welcome and lets a capable client advance an existing COSTUME step', async () => {
    const catalog = await configs.load('sticker-catalog');
    catalog.data.enabled = true;
    catalog.data.skipWelcomeCostume = true;
    const source: ConfigSource = { load: async name => name === 'sticker-catalog'
      ? structuredClone(catalog) as Awaited<ReturnType<typeof configs.load<typeof name>>>
      : configs.load(name) };
    for (const capable of [false, true]) {
      const f = fixture(undefined, source);
      f.items.set('JOURNEY#WELCOME_ELIGIBLE', { version: 1 });
      const session = (await f.service.open(principal)).session!.sessionId;
      const round = (await f.service.begin(principal, session, input())).round!;
      await f.service.submit(principal, session, round.roundId,
        { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion }, capable);
      const claim = await f.service.claimDistanceBox(principal, 'welcome', capable);
      expect(claim.welcomeFlow).toBe(capable ? 'DAILY_GIFTS' : 'COSTUME');
      expect(f.items.get('COSTUME').ownedIds).toEqual(['camel_glasses_gold']);
      expect(await f.service.closeWelcomeCompanions(principal)).toEqual({ welcomeFlow: 'DAILY_GIFTS' });
    }
  });
});

it('freezes packs from the Journey reward table even when the box pays no currency', async () => {
  const catalog = await configs.load('sticker-catalog');
  catalog.data.enabled = true;
  const journey = await configs.load('journey');
  const { rewards: _, ...rules } = journey.data as Extract<typeof journey.data, { rewards: unknown }>;
  const configured = { ...journey, data: { ...rules, rewardType: 'GoldStickerPack', rewardAmount: 1 } };
  const source: ConfigSource = { load: async name => {
    const override = name === 'sticker-catalog' ? catalog : name === 'journey' ? configured : undefined;
    if (!override) return configs.load(name);
    const { contentHash: _hash, ...document } = override;
    return parseConfig(name, JSON.stringify(document), 'dev');
  } };
  const f = fixture(undefined, source);
  const session = (await f.service.open(principal)).session!.sessionId;
  const bet = { ...input(), prediction: 'GOLD' as const };
  const round = (await f.service.begin(principal, session, bet)).round!;
  const settled = await f.service.submit(principal, session, round.roundId, {
    requestId: bet.requestId, actual: { ...actual, color: 'GOLD', symbol: 'Camel' },
    physicsVersion: assigned.physicsVersion,
  });
  const awards = settled.round.journeyAward.rewards;
  expect(awards).toHaveLength(2);
  expect(settled.round.reward.distanceEnergy).toBe(0);
  expect(settled.round.reward.distanceYallaPoint).toBe(0);
  expect(f.items.get(journeyStickerPrefix + round.roundId).result.packs.map((pack: {grade: string}) => pack.grade))
    .toEqual(['GOLD', 'GOLD']);
});

it('claims a configured Special Box pack once through the existing distance box endpoint', async () => {
  const source: ConfigSource = { load: async name => {
    const document = await configs.load(name);
    if (name === 'sticker-catalog') (document.data as Awaited<ReturnType<typeof configs.load<'sticker-catalog'>>>['data']).enabled = true;
    if (name === 'journey') {
      const data = document.data as Awaited<ReturnType<typeof configs.load<'journey'>>>['data'];
      data.costumeBoxes!.special = { enabled: true, pool: [{ rewardType: 'BronzeStickerPack', rewardAmount: 1, weight: 10000 }] };
      data.distanceBoxes!.push({ id: 'special', boxId: 'special', distance: '1', repeat: 'ONCE', priority: 0 });
    }
    return document;
  } };
  const f = fixture(undefined, source);
  const session = (await f.service.open(principal)).session!.sessionId;
  const round = (await f.service.begin(principal, session, input())).round!;
  await f.service.submit(principal, session, round.roundId,
    { requestId: input().requestId, actual, physicsVersion: assigned.physicsVersion }, true);
  const claims = await Promise.all([
    f.service.claimDistanceBox(principal, 'special', true),
    f.service.claimDistanceBox(principal, 'special', true),
  ]);
  expect(claims[0].receipt).toEqual(claims[1].receipt);
  expect(claims[0].receipt.reward).toEqual({ rewardType: 'BronzeStickerPack', rewardAmount: 1 });
  const { packs } = f.items.get('STICKER_PENDING#distance-box:special').receipt;
  expect(packs).toHaveLength(1);
  expect(packs[0].stickerIds).toHaveLength(5);
});
