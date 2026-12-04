import { regenBot } from './balance.js';
import { botRoles, newBotIdPattern, type BotsConfig } from './bots-config.js';
import type { GameConfig } from './game-config.js';
import type { Save } from './model.js';
import { rollBotLevels, type AttackEconomy } from './raid-economy.js';
import { buildingIds } from './world-config.js';

type Item = Record<string, any>;
type ShieldedBot = Item & {shieldCount: number};

export function prepareBotAttack(bot: ShieldedBot, policy: AttackEconomy): ShieldedBot {
  const damage = bot.damagedFacilities as boolean[] | undefined;
  const levels = bot.facilityLevels as number[];
  if (damage && levels.some((level, index) => level > 1 && !damage[index])) return bot;
  // Start a fresh layout only on a new ATTACK after the previous layout has no eligible buildings.
  return {...bot, facilityLevels:rollBotLevels(policy,buildingIds.length),
    damagedFacilities:buildingIds.map(()=>false), stateVersion:bot.stateVersion+1};
}

export function mirrorBots<T extends Item>(progress: Save['progress'], config: GameConfig<'raid'>, previous: T[], botConfig?: BotsConfig, includeManaged = false): (T | ShieldedBot)[] {
  const existingIds = new Set(previous.map(b => b.botId));
  const templates = botConfig ? botConfig.bots.filter(bot => {
    const roles = botRoles(bot);
    return !newBotIdPattern.test(bot.id) || (includeManaged && (roles.attackTarget || roles.raidTarget));
  }) : config.data.botTemplates;
  const added = templates.flatMap(template => {
    const botId = `bot:${encodeURIComponent(progress.worldId)}:v${progress.village}:${template.id}`;
    if (existingIds.has(botId)) return [];
    return [{ botId, profileTemplateId: template.id,
      worldId: progress.worldId, village: progress.village,
      facilityLevels: config.data.initialFacilityLevels?.slice() ?? [1,1,1,1,1],
      shieldCount: config.data.initialShieldCounts[config.data.botTemplates.findIndex(t=>t.id===template.id)] ?? 0, stateVersion: 1 }];
  });
  return [...previous, ...added];
}
export function syncRaidBots(progress: Save['progress'], config: GameConfig<'raid'>, settings: BotsConfig, previous: Item[], now: number) {
  return regenerateRaidBots(mirrorBots(progress, config, previous, settings), settings, now);
}

export function regenerateRaidBots(bots: Item[], settings: BotsConfig, now: number) {
  return bots.map(bot => regenBot(bot as ShieldedBot, now, settings.shield.regenHours));
}

export function newBonusState(updatedAt: string, bots: Item[] = []) {
  return { schemaVersion: 1, version: 1, updatedAt, queue: [], run: null, jackpot: null,
    raid: { bots, activities: [], activeRaid: null } };
}
