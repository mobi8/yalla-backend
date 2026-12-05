import { localeSchema, type Locale, type LocalizationConfig } from './localization-config.js';
import { z } from 'zod';
import { costumeIds } from './costume-catalog.js';
import { privateActivity } from './journey-read-keys.js';

const base = z.object({eventId:z.string().min(1).max(256),recipientPlayerId:z.uuid(),
  actorPlayerId:z.string().min(1).max(160),actorDisplayName:z.string().min(1).max(100),occurredAt:z.iso.datetime(),test:z.literal(true).optional()});
export const operationsTranslations = z.partialRecord(localeSchema, z.strictObject({
  title: z.string().trim().min(1).max(120), body: z.string().trim().min(1).max(500),
}));
export const notificationEvent = z.discriminatedUnion('eventType', [
  base.extend({eventType:z.literal('OPERATIONS'),payload:z.object({title:z.string().trim().min(1).max(120),body:z.string().trim().min(1).max(500),test:z.boolean(),translations:operationsTranslations.optional()})}),
  base.extend({eventType:z.literal('RAID_STOLEN'),payload:z.object({stolenYP:z.number().int().positive()})}),
  base.extend({eventType:z.literal('ATTACK_HIT'),payload:z.object({buildingId:z.string().min(1),worldId:z.string().optional(),buildingName:z.string().optional()})}),
  base.extend({eventType:z.literal('ATTACK_BLOCKED'),payload:z.object({shieldConsumed:z.literal(true)})}),
  base.extend({eventType:z.literal('FRIEND_REPAIR'),payload:z.object({buildingId:z.string().min(1),buildingName:z.string().min(1)})}),
  base.extend({eventType:z.literal('COSTUME_GIFT_RECEIVED'),payload:z.object({itemId:z.enum(costumeIds)})}),
  base.extend({eventType:z.literal('RANK_OVERTAKEN'),payload:z.object({
    rank:z.number().int().min(2),scope:z.literal('FRIENDS'),periodStartsAt:z.iso.datetime(),
  })}),
]);
export type NotificationEvent = z.infer<typeof notificationEvent>;
export const remoteActions = ['ATTACK_HIT','ATTACK_BLOCKED','RAID_STOLEN','RANK_OVERTAKEN','FRIEND_REPAIR','COSTUME_GIFT_RECEIVED','OPERATIONS'] as const;
const rule = z.object({activity:z.boolean(),telegram:z.boolean(),push:z.union([z.boolean(),z.literal('LOCAL')]),
  pushCooldownSeconds:z.number().int().nonnegative().optional(),delaySeconds:z.number().int().min(0).max(900).optional(),minimumStolenYP:z.number().int().positive().optional(),title:z.string().min(1).max(120),body:z.string().min(1).max(500),fallback:z.string().min(1).max(500).optional()});
export const notificationPolicy = z.object({remoteEnabled:z.boolean(),provider:z.enum(['apns','fcm']).default('apns'),apns:z.object({
  environment:z.enum(['sandbox','production']),bundleId:z.string(),teamId:z.string(),keyId:z.string(),
}),events:z.object({RAID_STOLEN:rule,ATTACK_HIT:rule,ATTACK_BLOCKED:rule,ENERGY_FULL:rule.refine(value => value.push === 'LOCAL'),
  OPERATIONS:rule.default({activity:false,telegram:false,push:false,title:'YallaDrop',body:'You have a new message.'}),
  FRIEND_REPAIR:rule.default({activity:true,telegram:false,push:false,pushCooldownSeconds:0,delaySeconds:0,
    title:'A friend helped repair your village!',body:'{actor} helped repair your {building}!'}),
  COSTUME_GIFT_RECEIVED:rule.default({activity:true,telegram:false,push:false,pushCooldownSeconds:0,delaySeconds:0,
    title:'You received a costume gift!',body:'{actor} sent you a costume gift!'}),
  RANK_OVERTAKEN:rule.default({ activity:false,telegram:false,push:false,pushCooldownSeconds:3600,
    title:"You've been overtaken!",body:"{actor} passed you! You're now #{rank}." })})});
export const readNotificationPolicy = () => notificationPolicy.parse(JSON.parse(process.env.NOTIFICATION_CONFIG ?? '{}'));

export function allowsNotification(event: NotificationEvent, policy: ReturnType<typeof readNotificationPolicy>) {
  const rule = policy.events[event.eventType];
  if (event.test || (event.eventType === 'OPERATIONS' && event.payload.test)) return policy.provider === 'fcm';
  return policy.remoteEnabled && rule.push === true &&
    (event.eventType !== 'RAID_STOLEN' || event.payload.stolenYP >= (rule.minimumStolenYP ?? 1));
}

const humanSender = z.object({ id: z.uuid(), type: z.literal('PLAYER'), nickname: z.string().optional() });
const socialReceipt = z.object({ eventId: z.string(), occurredAt: z.iso.datetime(), recipientId: z.uuid(), sender: humanSender });
const repairReceipt = socialReceipt.extend({ type: z.literal('FRIEND_HELP_REPAIR'), eventId: z.uuid(),
  buildingId: z.string().min(1), buildingName: z.string().min(1), savedYP: z.number().int().positive() });
const giftReceipt = socialReceipt.extend({ type: z.literal('COSTUME_GIFT'), itemId: z.enum(costumeIds) });

export function friendNotificationName(value: unknown) {
  const name = typeof value === 'string' ? value.trim().slice(0, 100) : '';
  return name && name !== 'YOU' ? name : 'A friend';
}

export function socialNotification(player: string, sk: string, item: Record<string, unknown>): NotificationEvent | undefined {
  const repair = sk.startsWith('FRIEND_HELP#');
  if (!repair && !sk.startsWith('ACTIVITY_FEED#COSTUME_GIFT:')) return;
  const receipt = repair ? repairReceipt.safeParse(item) : giftReceipt.safeParse(item.event);
  if (!receipt.success) return;
  const event = receipt.data;
  if (event.recipientId !== player || event.sender.id === player) return;
  const common = { eventId: event.eventId, occurredAt: event.occurredAt, recipientPlayerId: player,
    actorPlayerId: event.sender.id, actorDisplayName: friendNotificationName(event.sender.nickname) };
  if (event.type === 'FRIEND_HELP_REPAIR') {
    if (sk !== 'FRIEND_HELP#' + event.eventId) return;
    return { ...common, eventType: 'FRIEND_REPAIR', payload: { buildingId: event.buildingId, buildingName: event.buildingName } };
  }
  const [kind, sender, requestId, extra] = event.eventId.split(':');
  if (sk !== 'ACTIVITY_FEED#' + event.eventId || kind !== 'COSTUME_GIFT' || sender !== event.sender.id ||
      extra !== undefined || !z.uuid().safeParse(requestId).success) return;
  return { ...common, eventType: 'COSTUME_GIFT_RECEIVED', payload: { itemId: event.itemId } };
}

export function receiptNotification(player: string, sk: string, item: Record<string, unknown>): NotificationEvent | undefined {
  if (!sk.startsWith('INCOMING#RECEIPT#') && !sk.startsWith('INCOMING#WALLET_RAID#')) return;
  const event = privateActivity(player, sk, item);
  if (!event || event.defender.type !== 'PLAYER') return;
  const actorDisplayName = typeof item.actorDisplayName === 'string' && item.actorDisplayName.trim()
    ? item.actorDisplayName.trim().slice(0,100) : 'A rival';
  const common = {eventId:event.eventId,recipientPlayerId:player,actorPlayerId:event.attacker.id,actorDisplayName,occurredAt:event.occurredAt};
  const value = 'stolenYP' in event ? {...common,eventType:'RAID_STOLEN',payload:{stolenYP:event.stolenYP}} :
    event.outcome === 'BLOCKED' ? {...common,eventType:'ATTACK_BLOCKED',payload:{shieldConsumed:'shieldConsumed' in event && event.shieldConsumed}} :
      {...common,eventType:'ATTACK_HIT',payload:{buildingId:'buildingId' in event ? event.buildingId : undefined,worldId:'worldId' in event ? event.worldId : undefined,buildingName:item.buildingName}};
  const checked = notificationEvent.safeParse(value);
  return checked.success ? checked.data : undefined;
}

export function notificationMessage(event: NotificationEvent, policy: ReturnType<typeof readNotificationPolicy>,
  localization?: { config: LocalizationConfig; locale: Locale }) {
  const locale = localization?.locale ?? 'en';
  const localized = locale !== 'en' && localization?.config.languages[locale].enabled;
  const entries = localization?.config.entries;
  const copy = (key: string) => localized ? entries?.[key]?.copy[locale] : undefined;
  const prefix = 'notification.' + event.eventType.toLowerCase();
  const rule = policy.events[event.eventType];
  if (event.eventType === 'OPERATIONS') {
    const translation = localized ? event.payload.translations?.[locale] : undefined;
    return { title: (event.payload.test ? '[TEST] ' : '') + (translation?.title ?? event.payload.title),
      body: translation?.body ?? event.payload.body };
  }
  const p = event.payload;
  const values: Record<string,string> = {actor:event.actorDisplayName,amount:'stolenYP' in p ? String(p.stolenYP) : '',
    rank:'rank' in p ? String(p.rank) : '',building:'buildingName' in p ? p.buildingName ?? '' : ''};
  const body = event.eventType === 'ATTACK_HIT' && !values.building ? rule.fallback ?? rule.body : rule.body;
  const render = (copy:string) => copy.replace(/\{(\w+)\}/g, (_,key:string) => values[key] ?? '');
  const fallback = event.eventType === 'ATTACK_HIT' && !values.building;
  const localizedTitle = copy(prefix + '.title');
  const localizedBody = copy(prefix + (fallback ? '.fallback' : '.body'));
  if (localizedTitle && localizedBody) {
    if ('buildingId' in p) {
      const building = copy('building.' + p.buildingId + '.name');
      if (building) values.building = building;
    }
    return { title: (event.test ? '[TEST] ' : '') + render(localizedTitle), body: render(localizedBody) };
  }
  return {title:(event.test ? '[TEST] ' : '') + render(rule.title),body:render(body)};
}
