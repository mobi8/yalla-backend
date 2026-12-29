import { stickerPackTypes, isStickerPackReward, rewardBoxMaximum } from './reward-catalog.js';
import { stickerCatalogSchema, withoutStickerAddons } from './sticker-catalog.js';
import { starRule } from './star-rules.js';
import { costumeId, costumeSettingsById, costumeRewardIssue } from './costume-operations.js';
import { shopConfigSchema } from './shop-config.js';
import { localizationConfigSchema } from "./localization-config.js";
import { gameTipsConfigSchema } from './game-tips-config.js';
import { disabledReferral, referralConfigSchema } from './referral-config.js';
import { friendRepairWeightsSchema } from './friend-repair-config.js';
import { playerWalletRaidConfigSchema } from './player-wallet-raid.js';
import { attackEconomySchema, raidEconomySchema } from './raid-economy.js';
import { createHash } from 'node:crypto';
import { S3Client, GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { z } from 'zod';
import { ApiError } from './repository.js';
import { costumeBoxPool,worldConfigSchema,worldBuildingsSchema,worldRewardsSchema } from './world-config.js';
import { dailyGiftsConfigSchema } from './daily-gifts-config.js';
import { maxYPRewardAmount } from './reward-catalog.js';
import { bingoConfigSchema } from './bingo-config.js';
import { decimalString } from './model.js';
const amount = z.number().int().min(0).max(2147483647), positive = amount.min(1);
const botIds = ['player_1001','player_1002','player_1003','player_1005','player_1006','player_1007'] as const;
const letter = (y: number, al: number) => z.strictObject({ Y: positive.max(y), A: positive.max(al), L: positive.max(al) });
export const collectionConfigSchema = z.strictObject({
  friendRepairWeightsBps: friendRepairWeightsSchema.optional(),
  crown: z.strictObject({ required: positive.max(3), rewardType: z.literal('JackpotTicket'), rewardAmount: positive,
    maximumTickets: amount, overflow: z.literal('REJECT') }),
  yalla: z.strictObject({ required: z.strictObject({Y:z.literal(1),A:z.literal(2),L:z.literal(2)}), maximumLetters: letter(5, 10), rewardType: z.literal('RaidTicket'),
    // The legacy overflow token stays valid in published documents and round snapshots.
    rewardAmount: z.literal(1), maximumTickets: amount, overflow: z.literal('DISCARD_LETTERS') }),
  star: z.strictObject({ required: positive.max(5), rewardType: z.literal('Energy'), rewardAmount: amount }),
  camel: z.strictObject({ required: positive.max(5), rewardType: z.literal('Shield'), rewardAmount: positive.max(3),
    maximumShields: amount.max(3), overflowRewardType: z.literal('Energy'), overflowRewardAmount: amount }),
}).refine(v => ['Y','A','L'].every(k => v.yalla.required[k as 'Y'] <= v.yalla.maximumLetters[k as 'Y']), 'Letter requirement exceeds capacity');
export const defaultJourneyRates = {
  yallaPoint: 10, distance: { Y: 5, A: 5, L: 5, Star: 10, Crown: 20, Camel: 30 },
  multipliers: { miss: 1, match: 2, gold: 8 },
};
const journeyRatesSchema = z.strictObject({
  yallaPoint: z.number(),
  distance: z.strictObject({ Y: amount.max(1000), A: amount.max(1000), L: amount.max(1000),
    Star: amount.max(1000), Crown: amount.max(1000), Camel: amount.max(1000) }),
  multipliers: z.strictObject({ miss: positive.max(100), match: positive.max(100), gold: positive.max(100) }),
});
const distanceRewardId = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const positiveDistance = decimalString.refine(v => /[1-9]/.test(v));
export const distanceBoxSchema = z.strictObject({
  enabled: z.boolean().optional(), pool: costumeBoxPool.or(z.tuple([])),
}).refine(box => box.pool.length > 0 || box.enabled === false, 'An active costume box needs a reward pool.');
const distanceBoxRuleSchema = z.strictObject({
  id: distanceRewardId, distance: positiveDistance, boxId: distanceRewardId,
  repeat: z.enum(['REPEATING', 'ONCE']), priority: amount,
});
export type DistanceBoxRule = z.infer<typeof distanceBoxRuleSchema>;
export const defaultEnergyCapacity = 30;
export const supportedDropMultipliers = [1, 2, 3, 5, 10, 20, 30, 50, 100, 200, 300, 500, 1000] as const;
export const dropMultiplierSchema = z.literal(supportedDropMultipliers);
const dropMultipliersSchema = z.strictObject({
  maximum: dropMultiplierSchema,
  active: z.array(dropMultiplierSchema).min(1).max(supportedDropMultipliers.length),
}).refine(({ maximum, active }) =>
  active.includes(1) && new Set(active).size === active.length && active.every(value => value <= maximum),
  'Active Drop multipliers must be unique, include x1 and stay within the configured maximum');
export const defaultDropMultipliers = dropMultipliersSchema.parse({ maximum: 3, active: [1, 2, 3] });
export const defaultAttackWorldReward = { baseBps: 50, blockedBps: 1000 };
const raidBagWeights = z.tuple([amount.max(10000), amount.max(10000), amount.max(10000), amount.max(10000), amount.max(10000)]);
const raidWorldRewardSchema = z.strictObject({ balanceRateBps: amount.max(10000), bagWeightsBps: raidBagWeights })
  .refine(({ bagWeightsBps }) => {
    const total = bagWeightsBps.reduce((sum, value) => sum + value, 0);
    return total > 0 && total <= 10000;
  }, 'World Raid bag rates must total between 1 and 10000 BPS');
export const defaultRaidWorldReward = raidWorldRewardSchema.parse({
  balanceRateBps: 200, bagWeightsBps: [1000, 2000, 2000, 0, 0],
});
export function maximumBaseDropYP(active: readonly number[], multipliers: { miss: number; match: number; gold: number }) {
  return Math.floor(maxYPRewardAmount / (Math.max(...active) * Math.max(...Object.values(multipliers))));
}
const journeyBase = {
  retiredConstructionStarIds: z.array(starRule.shape.id).max(2000).optional(),
  constructionStarUpgrades: z.array(starRule).max(100).optional(),
  energyCapacity: positive.optional(),
  dropMultipliers: dropMultipliersSchema.optional(),
  rates: journeyRatesSchema.optional(), distancePerChest: positiveDistance, repeat: z.enum(['REPEATING', 'ONCE']),
  costumeBoxes: z.record(distanceRewardId, distanceBoxSchema).optional(),
  distanceBoxes: z.array(distanceBoxRuleSchema).max(20).optional(),
};
export const journeyRewardWeightTotal = 1_000_000;
export const legacyJourneyRewardWeightTotal = 10_000;
const journeyRewardType = z.enum(['Energy', 'YallaPoint', 'Clover', 'CostumePoint', ...stickerPackTypes]);
export const journeyConfigSchema = z.union([
  z.strictObject({ ...journeyBase, rewardType: journeyRewardType, rewardAmount: amount }),
  z.strictObject({ ...journeyBase, rewards: z.array(z.strictObject({ rewardType: journeyRewardType,
    rewardAmount: positive, weight: positive.max(journeyRewardWeightTotal) })).min(1).max(100) })
    .refine(v => [legacyJourneyRewardWeightTotal, journeyRewardWeightTotal].includes(
      v.rewards.reduce((sum, reward) => sum + reward.weight, 0)), 'Journey weights must sum to 10000 or 1000000'),
]).refine(config => {
  const rules = config.distanceBoxes ?? [];
  return new Set(rules.map(rule => rule.id)).size === rules.length &&
    rules.filter(rule => rule.boxId === 'welcome').length <= 1 &&
    rules.every(rule => rule.boxId !== 'welcome' || rule.repeat === 'ONCE') &&
    rules.filter(rule => rule.repeat === 'REPEATING').length <= 1 &&
    new Set(rules.filter(rule => rule.repeat === 'ONCE').map(rule => rule.priority)).size ===
      rules.filter(rule => rule.repeat === 'ONCE').length &&
    rules.every(rule => rule.boxId === 'journey' || Object.hasOwn(config.costumeBoxes ?? {}, rule.boxId));
}, 'Distance box rules need unique IDs, unique one-time priorities, configured boxes, and at most one repeating rule. Welcome is one-time.').superRefine((config, ctx) => {
  const rewards = 'rewards' in config ? config.rewards : [config];
  for (const [index, reward] of rewards.entries()) {
    if (isStickerPackReward(reward) && (reward.rewardAmount < 1 || reward.rewardAmount > rewardBoxMaximum))
      ctx.addIssue({ code: 'custom', path: 'rewards' in config ? ['rewards', index, 'rewardAmount'] : ['rewardAmount'],
        message: `Sticker pack quantity must be 1–${rewardBoxMaximum}` });
  }
  if (config.costumeBoxes?.welcome?.pool.some(entry => !('itemId' in entry)))
    ctx.addIssue({ code: 'custom', path: ['costumeBoxes', 'welcome'], message: 'Welcome Box only supports costumes' });
  const rows = config.constructionStarUpgrades ?? [];
  const ids = new Set<string>(), gates = new Set<number>();
  const limits = { ENERGY_CAPACITY: 100, SHIELD_CAPACITY: 5, CLOVER_CAPACITY: 8 };
  const base = { ENERGY_CAPACITY: config.energyCapacity ?? defaultEnergyCapacity, SHIELD_CAPACITY: 3, CLOVER_CAPACITY: 5 };
  const totals = {...base};
  for (const [index, row] of rows.entries()) {
    const fail = (message: string) => ctx.addIssue({code:'custom',path:['constructionStarUpgrades',index],message});
    if (ids.has(row.id)) fail('Duplicate upgrade ID');
    ids.add(row.id);
    if (row.type === 'MULTIPLIER') {
      const parsed = dropMultiplierSchema.safeParse(row.value);
      if (!parsed.success || row.value === 1 || gates.has(row.value)) fail('Invalid or duplicate Drop multiplier');
      else if (row.enabled && !(config.dropMultipliers ?? defaultDropMultipliers).active.includes(parsed.data))
        fail('Enable the Drop multiplier or disable its unlock rule');
      gates.add(row.value);
    } else {
      if (row.enabled) totals[row.type] += row.value;
      if (totals[row.type] > limits[row.type] || row.value > limits[row.type] - base[row.type]) fail('Star capacity limit exceeded');
    }
  }
  const rates = config.rates ?? defaultJourneyRates;
  const maximum = maximumBaseDropYP((config.dropMultipliers ?? defaultDropMultipliers).active, rates.multipliers);
  if (!Number.isSafeInteger(rates.yallaPoint) || rates.yallaPoint < 0 || rates.yallaPoint > maximum)
    ctx.addIssue({ code: 'custom', path: ['rates', 'yallaPoint'],
      message: `현재 활성 Drop·결과 배율에서 기본 YP는 0~${maximum.toLocaleString('ko-KR')} 정수여야 합니다.` });
});
// Previously saved releases and rollback files can still carry these obsolete settings.
function withoutLegacyBonusFields(input: unknown, ...keys: string[]) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const data = { ...input } as Record<string, unknown>;
  for (const key of keys) delete data[key];
  return data;
}

export const jackpotConfigSchema = z.preprocess(input => withoutLegacyBonusFields(input, 'multipliers'), z.strictObject({ ticketCost: z.literal(1), weights: z.array(amount.max(10000)).length(6),
  rewards: z.array(amount).length(6), rewardType: z.literal('YallaPoint') })
  .refine(v => v.weights.reduce((a,b) => a+b,0) === 10000, 'Jackpot weights must sum to 10000'));
export const defaultCostumeGiftDailyLimit = 5;
export const raidConfigSchema = z.preprocess(input => withoutLegacyBonusFields(input, 'raidMultipliers'), z.strictObject({ ticketCost: z.literal(1), multiplier: positive.optional(), shieldMaximum: amount.max(3),
  attackEconomy: attackEconomySchema.optional(),
  raidWorldReward: raidWorldRewardSchema.optional(),
  attackWorldReward: z.preprocess(input => withoutLegacyBonusFields(input, 'multipliers'), z.strictObject({
    baseBps: amount.max(10000), blockedBps: amount.max(10000),
  })).optional(),
  raidEconomy: raidEconomySchema.optional(),
  costumePointPerWin: amount.optional(),
  costumePointBagCount: amount.max(5).optional(),
  playerWalletRaid: playerWalletRaidConfigSchema.optional(),
  playerAttackBuildingPriceBps: amount.max(10000).optional(),
  attackWeight: amount.max(10000).optional(),
  bags: z.strictObject({count: positive.max(12), winners: positive.max(12), picks: positive.max(12),
    minGold: positive, maxGold: positive, goldCap: positive, costumePointPerWin: amount})
    .refine(b => b.winners <= b.count && b.picks <= b.count && b.minGold <= b.maxGold, 'Invalid RAID bag rules').optional(),
  costumeGiftDailyLimit: amount.optional(),
  stickerGiftDailyLimit: amount.optional(),
  costumes: costumeSettingsById.optional(),
  removedCostumeIds: z.array(costumeId).optional(),
  costumeRestoreEpochs: z.record(costumeId, z.string().regex(/^[a-f0-9]{64}$/)).optional(),
  costumePrices: z.record(z.string().regex(/^[a-z0-9_-]{1,100}$/), positive).optional(),
  initialFacilityLevels: z.array(positive.max(5)).length(5).optional(), initialShieldCounts: z.array(amount.max(3)).length(6),
  eligibleUpgradeCost: positive.optional(), levelSource: z.literal('CONFIG_INITIAL').optional(), shieldRule: z.literal('CONSUME_ONE_BLOCK_ALL'),
  botTemplates: z.array(z.strictObject({ id: z.enum(botIds), avatarId: z.string().regex(/^[a-f0-9]{32}$/) })).length(6),
}).refine(v => new Set(v.botTemplates.map(b => b.id)).size === 6 && v.initialShieldCounts.every(s => s <= v.shieldMaximum), 'Invalid bot profiles/shields')
  .refine(v => !!v.attackEconomy === !!v.raidEconomy &&
    (v.attackEconomy
      ? v.costumePointPerWin !== undefined && [v.multiplier,v.eligibleUpgradeCost,v.levelSource,v.initialFacilityLevels,
        v.playerAttackBuildingPriceBps,v.playerWalletRaid,v.bags].every(value => value === undefined)
      : v.multiplier !== undefined && v.eligibleUpgradeCost !== undefined && v.initialFacilityLevels !== undefined &&
        v.levelSource !== undefined),
  'Use one complete ATTACK/RAID economy format'));
export const configSchemas = { 'sticker-catalog': stickerCatalogSchema, localization: localizationConfigSchema, shop: shopConfigSchema, 'game-tips': gameTipsConfigSchema, 'referral-rewards': referralConfigSchema, 'daily-gifts': dailyGiftsConfigSchema, bingo: bingoConfigSchema, world:worldConfigSchema, 'world-buildings':worldBuildingsSchema, 'world-rewards':worldRewardsSchema, collection: collectionConfigSchema, journey: journeyConfigSchema, jackpot: jackpotConfigSchema, raid: raidConfigSchema };
export type ConfigName = keyof typeof configSchemas;
export type ConfigData = { [K in ConfigName]: z.infer<typeof configSchemas[K]> };
export interface GameConfig<K extends ConfigName> { schemaVersion: 1; environment: string; version: string; contentHash: string; data: ConfigData[K] }
export const economyNames = ['world', 'world-buildings', 'world-rewards', 'journey', 'raid', 'collection', 'jackpot'] as const;
export type EconomyName = typeof economyNames[number];
export type ConfigDocument<K extends ConfigName> = Omit<GameConfig<K>, 'contentHash'>;
export const economyObject = 'economy-release.json';
export const economyLimit = 1_000_000;
export const configJson = (value: unknown) => JSON.stringify(value);
export type EconomyDocuments = { [K in EconomyName]: ConfigDocument<K> };
export type EconomyConfigs = { [K in EconomyName]: GameConfig<K> };
type WorldBundle = [GameConfig<'world'>, GameConfig<'world-buildings'>, GameConfig<'world-rewards'>];
export interface ConfigSource {
  load<K extends ConfigName>(name: K): Promise<GameConfig<K>>;
  loadWorldBundle?(): Promise<WorldBundle>;
  loadRaidSnapshot?(): Promise<{config: GameConfig<'raid'>; loadWorldBundle(): Promise<WorldBundle>}>;
}
export async function loadEnergyCapacity(configs: ConfigSource): Promise<number> {
  return (await configs.load('journey')).data.energyCapacity ?? defaultEnergyCapacity;
}
export function parseConfig<K extends ConfigName>(name: K, text: string, environment: string): GameConfig<K> {
  const dataSchema = name === 'localization' && environment !== 'dev'
    ? localizationConfigSchema.refine(data => !data.languages.ar.enabled, {
      path: ['languages', 'ar', 'enabled'], message: 'Arabic can currently be enabled only in DEV.',
    })
    : configSchemas[name];
  const raw = JSON.parse(text);
  if (name === 'sticker-catalog' && raw && typeof raw === 'object' && !Array.isArray(raw))
    raw.data = withoutStickerAddons(raw.data);
  const parsed = z.strictObject({ schemaVersion: z.literal(1), environment: z.literal(environment),
    version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/), data: dataSchema }).parse(raw);
  return { ...parsed, contentHash: createHash('sha256').update(text).digest('hex') } as GameConfig<K>;
}
export function parseEconomyRelease(text: string, environment: string) {
  const envelope = z.strictObject({
    schemaVersion: z.literal(1), environment: z.literal(environment), releaseId: z.uuid(),
    configs: z.strictObject(Object.fromEntries(economyNames.map(name => [name, z.unknown()]))),
  }).parse(JSON.parse(text));
  const configs = Object.fromEntries(economyNames.map(name =>
    [name, parseConfig(name, configJson(envelope.configs[name]), environment)])) as EconomyConfigs;
  if (new Set([configs.world.data.releaseId, configs['world-buildings'].data.releaseId,
    configs['world-rewards'].data.releaseId]).size !== 1) throw new Error('WORLD_CONFIG_RELEASE_MISMATCH');
  const issue = economyCostumeRewardIssue(configs);
  if (issue) throw new Error(`COSTUME_REWARD_NOT_AVAILABLE: ${issue}`);
  return { releaseId: envelope.releaseId, configs };
}

export function economyCostumeRewardIssue(configs: EconomyDocuments) {
  const pools = [
    ...Object.values(configs['world-rewards'].data.boxes ?? {}),
    ...Object.values(configs.journey.data.costumeBoxes ?? {}).filter(box => box.enabled !== false),
  ];
  return pools.map(box => costumeRewardIssue(configs.raid.data, box.pool.flatMap(entry => 'itemId' in entry ? [entry] : []))).find(Boolean);
}

export class GameConfigs implements ConfigSource {
  private cache = new Map<ConfigName, { value: GameConfig<any>; expires: number }>();
  private loading = new Map<ConfigName, Promise<GameConfig<any>>>();
  private release?: { value: EconomyConfigs | undefined; expires: number };
  private loadingRelease?: Promise<EconomyConfigs | undefined>;
  constructor(private s3 = new S3Client({}), private bucket = process.env.GAME_CONFIG_BUCKET ?? '',
    private environment = process.env.ENVIRONMENT ?? '', private clock = Date.now) {}
  async load<K extends ConfigName>(name: K): Promise<GameConfig<K>> {
    if (!['dev','staging','prod'].includes(this.environment) || !this.bucket) throw new ApiError(503, 'GAME_CONFIG_NOT_CONFIGURED');
    if ((economyNames as readonly string[]).includes(name)) {
      const release = await this.loadRelease();
      if (release) return structuredClone(release[name as EconomyName]) as GameConfig<K>;
    }
    return this.loadLegacy(name);
  }
  async loadWorldBundle(): Promise<WorldBundle> {
    const release = await this.loadRelease();
    return this.worldBundleFor(release);
  }
  async loadRaidSnapshot() {
    const release = await this.loadRelease();
    return {
      config: release ? structuredClone(release.raid) : await this.loadLegacy('raid'),
      loadWorldBundle: () => this.worldBundleFor(release),
    };
  }
  private async worldBundleFor(release: EconomyConfigs | undefined): Promise<WorldBundle> {
    if (release) return structuredClone([release.world, release['world-buildings'], release['world-rewards']]);
    return Promise.all([this.loadLegacy('world'), this.loadLegacy('world-buildings'), this.loadLegacy('world-rewards')]);
  }
  private async loadRelease() {
    if (this.release && this.release.expires > this.clock()) return this.release.value;
    this.loadingRelease ??= this.readRelease().finally(() => { this.loadingRelease = undefined; });
    return this.loadingRelease;
  }
  private async readRelease() {
    if (!['dev','staging','prod'].includes(this.environment) || !this.bucket) throw new ApiError(503, 'GAME_CONFIG_NOT_CONFIGURED');
    const key = `game-config/${this.environment}/v1/${economyObject}`;
    let text: string | undefined;
    try {
      const page = await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: key, MaxKeys: 1 }));
      if (page.Contents?.some(object => object.Key === key)) {
        const object = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
        if (!object.Body || !object.ContentLength || object.ContentLength > economyLimit) throw new Error();
        text = await object.Body.transformToString();
      }
    } catch { throw new ApiError(503, 'GAME_CONFIG_UNAVAILABLE'); }
    let value: EconomyConfigs | undefined;
    if (text !== undefined) {
      try { value = parseEconomyRelease(text, this.environment).configs; }
      catch { console.error(JSON.stringify({ event: 'GAME_CONFIG_INVALID', key })); throw new ApiError(503, 'GAME_CONFIG_INVALID'); }
    }
    this.release = { value, expires: this.clock() + 60000 };
    return value;
  }
  private async loadLegacy<K extends ConfigName>(name: K): Promise<GameConfig<K>> {
    const cached = this.cache.get(name); if (cached && cached.expires > this.clock()) return structuredClone(cached.value);
    let pending = this.loading.get(name);
    if (!pending) { pending = this.read(name).finally(() => this.loading.delete(name)); this.loading.set(name, pending); }
    return structuredClone(await pending);
  }
  private async read<K extends ConfigName>(name: K): Promise<GameConfig<K>> {
    const key = `game-config/${this.environment}/v1/${name}.json`;
    let text: string;
    try {
      const page = name === 'referral-rewards'
        ? await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: key, MaxKeys: 1 })) : undefined;
      if (page && !page.Contents?.some(object => object.Key === key)) {
        text = JSON.stringify({ schemaVersion: 1, environment: this.environment, version: 'unconfigured', data: disabledReferral });
      } else {
        const object = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }),
          name === 'game-tips' ? { abortSignal: AbortSignal.timeout(1500) } : {});
        if (!object.Body || !object.ContentLength || object.ContentLength > 1_000_000) throw new Error();
        text = await object.Body.transformToString();
      }
    } catch { throw new ApiError(503, 'GAME_CONFIG_UNAVAILABLE'); }
    let value: GameConfig<K>;
    try { value = parseConfig(name, text, this.environment); }
    catch { console.error(JSON.stringify({ event: 'GAME_CONFIG_INVALID', key })); throw new ApiError(503, 'GAME_CONFIG_INVALID'); }
    this.cache.set(name, { value, expires: this.clock() + 60000 }); return value;
  }
}
