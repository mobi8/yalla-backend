import { starRule } from './star-rules.js';
import { localeSchema } from "./localization-config.js";
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { worldIdSchema, worldIndex } from './world-ids.js';
import { buildingIds } from './world-config.js';
const int = z.number().int().min(0).max(2147483647);
// C# long and decimal must never pass through a JavaScript Number.
export const longString = z.string().regex(/^(0|[1-9]\d*)$/).refine(v =>
  /^(0|[1-9]\d*)$/.test(v) && BigInt(v) <= 9223372036854775807n);
export const decimalString = z.string().regex(/^(0|[1-9]\d*)(\.\d{1,28})?$/).refine(v => {
  if (!/^(0|[1-9]\d*)(\.\d{1,28})?$/.test(v)) return false;
  const [whole, fraction = ''] = v.split('.');
  return BigInt(whole! + fraction.replace(/0+$/, '')) <= 79228162514264337593543950335n;
});
const state = { schemaVersion: z.literal(1), version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), updatedAt: z.iso.datetime() };
export const profileSchema = z.strictObject({
  ...state, playerId: z.string().uuid(), accountType: z.literal('guest'),
  nickname: z.string().min(1), avatarId: z.string().min(1), createdAt: z.iso.datetime(),
  // Only new accounts are implemented. Importing/complete policies need a migration contract.
  migrationState: z.literal('new'),
  preferredLocale: localeSchema.optional(),
});
export const progressSchema = z.strictObject({
  ...state, worldId: worldIdSchema, village: z.number().int().min(1).max(5),
  facilityLevels: z.array(z.number().int().min(1).max(5)).length(5),
  worldRunId: z.string().min(1), worldRunComplete: z.boolean(),
  villageDamage: z.strictObject({
    worldRunId: z.string().min(1), village: z.number().int().min(1).max(5),
    help: z.partialRecord(z.enum(buildingIds), z.strictObject({ attackId: z.string(), savedYP: int })).optional(),
    levelsBefore: z.partialRecord(z.enum(buildingIds), z.number().int().min(2).max(5)).optional(),
    buildings: z.partialRecord(z.enum(buildingIds), z.string().regex(/^\d+$/)),
  }).optional(),
  worldCompletionCounts: z.partialRecord(worldIdSchema, int),
  constructionStarBenefits: z.strictObject({
    applied: z.array(starRule), shieldFloor: z.number().int().min(0).max(5),
  }).optional(),
  highestUnlockedWorld: int,
  distance: decimalString, lastDistanceMilestone: longString, constructionStars: longString,
}).superRefine((p, ctx) => {
  if (p.highestUnlockedWorld < worldIndex(p.worldId)) ctx.addIssue({ code: 'custom', message: 'World is locked' });
  if (p.worldRunComplete && (p.facilityLevels.some(v => v !== 5) || !(p.worldCompletionCounts[p.worldId]! > 0)))
    ctx.addIssue({ code: 'custom', message: 'Invalid completed World checkpoint' });
});
export type Profile = z.infer<typeof profileSchema>;
export const playerAvatarIds = [
  '1914377d7b894820acd70169db0c7f5d', '3c885d9cccbf4b919b2a33f1f888ea4b', '04c7662389e4465e83cab8997e0de696',
  'ae6a6b0db4994642a1b45102daa825bd', 'd0cc4f5e972e4d7fb228f8d0b59affcc', '721e172b07fb4d1cb7718a2061bca2ba',
  'ede370ced3294d71ae386fe138bc2c32', '1faa87e6c34449cb9672456d96ab613e', 'de3d2f7001144834995b261a7eddd152',
] as const;
export type Progress = z.infer<typeof progressSchema>;
export function currentVillageDamage(p: Progress) {
  return p.villageDamage?.worldRunId === p.worldRunId && p.villageDamage.village === p.village
    ? p.villageDamage.buildings : {};
}
export const walletSchema = z.strictObject({ ...state, energy: int, diamond: int, yallaPoint: int,
  costumePoint: int.default(0),
  starEnergy: z.strictObject({bonus: int, floor: int.max(100)}).optional(),
  energyRechargeAnchor: longString, energyRechargeHighWater: longString });
export type Wallet = z.infer<typeof walletSchema>;
export interface Save { profile: Profile; progress: Progress; wallet: Wallet }
export interface Principal { provider: 'guest' | 'apple' | 'google'; subject: string }
export function newSave(now = new Date().toISOString(), uuid: () => string = randomUUID): Save {
  const metadata = { schemaVersion: 1 as const, version: 1, updatedAt: now };
  return {
    profile: profileSchema.parse({ ...metadata, playerId: uuid(), accountType: 'guest', nickname: 'YOU',
      avatarId: 'ae6a6b0db4994642a1b45102daa825bd', createdAt: now, migrationState: 'new' }),
    progress: progressSchema.parse({ ...metadata, worldId: 'dunes', village: 1, facilityLevels: [1, 1, 1, 1, 1],
      worldRunId: 'legacy:dunes', worldRunComplete: false, worldCompletionCounts: {}, highestUnlockedWorld: 0,
      distance: '0', lastDistanceMilestone: '0', constructionStars: '0' }),
    wallet: walletSchema.parse({ ...metadata, energy: 50, diamond: 0, yallaPoint: 0,
      energyRechargeAnchor: '0', energyRechargeHighWater: String(Math.max(1, Math.floor(Date.parse(now) / 1000))) }),
  };
}
