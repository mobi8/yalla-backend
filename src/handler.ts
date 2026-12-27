import { catalogId } from './sticker-catalog.js';
import { StickerService } from './sticker-service.js';
import { RewardDistribution, rewardId } from './reward-distribution.js';
import { localeSchema, locales, localizationPack } from "./localization-config.js";
import { DynamoPurchaseStore, PurchaseService, revenueCatSecret } from './purchases.js';
import { shopCatalog, shopStoreSchema } from './shop-config.js';
import { FriendInviteLinks, chottuIntegrationKey } from './friend-invite-links.js';
import { ReferralService } from './referral.js';
import { DailyGiftsService } from './daily-gifts.js';
import { BingoService } from './bingo.js';
import { DynamoFriendsRankingStore, FriendsRankingService } from './friends-ranking.js';
import { FriendHelpService } from './friend-help.js';
import { BotsConfigs } from './bots-config.js';
import { FriendsService } from './friends.js';
import { DynamoFriendsStore } from './friends-store.js';
import { NotificationDevices, deviceInput } from './notification-devices.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { PlayerActivity } from './player-activity.js';
import { z } from 'zod';
import { createWorldService,worldCommand,upgradeCommand,repairCommand,type WorldService } from './world.js';
import { GameConfigs, type ConfigSource } from './game-config.js';
import { createBonusService, jackpotSpinInput, kindInput, raidBeginInput, attackInput, pickInput, costumePurchaseInput, costumeEquipInput, costumeGiftInput, stickerGiftInput, type BonusService } from './bonus.js';
import { DynamoDropStore, createDropService, beginSchema, resultSchema, cancelSchema, type DropService } from './drop.js';
import { playerAvatarIds, type Principal } from './model.js';
import { ApiError, createDynamoRepository, playerNumberOptions } from './repository.js';
import { activityQuery, createJourneyReadService, rankingQuery, type JourneyReadService } from './journey-read.js';
import { PlayerService } from './service.js';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { CognitoGuestIdentity, guestKeySchema, type GuestIdentity } from './auth.js';

const avatarInput = z.strictObject({ avatarId: z.enum(playerAvatarIds) });

export interface HttpEvent {
  rawPath: string; headers?: Record<string, string | undefined>; queryStringParameters?: Record<string, string>; body?: string | null; isBase64Encoded?: boolean;
  requestContext: { http: { method: string }; authorizer?: unknown };
}
export type Authenticate = (event: HttpEvent) => Promise<Principal>;
/** API Gateway verifies signatures. Lambda additionally enforces issuer, client, token type and ownership.
 * The function has no Function URL and only its API Gateway may invoke it through resource permissions. */
export const cognitoContext: Authenticate = async event => {
  const parsed = z.object({ jwt: z.object({ claims: z.object({ sub: z.string().min(1).max(128), iss: z.string(),
    client_id: z.string(), token_use: z.literal('access'), exp: z.coerce.number().int() }) }) }).safeParse(event.requestContext.authorizer);
  if (!parsed.success || !process.env.USER_POOL_ID || !process.env.USER_POOL_CLIENT_ID || !process.env.COGNITO_ISSUER ||
      parsed.data.jwt.claims.iss !== process.env.COGNITO_ISSUER ||
      parsed.data.jwt.claims.client_id !== process.env.USER_POOL_CLIENT_ID || parsed.data.jwt.claims.exp <= Date.now() / 1000)
    throw new ApiError(401, 'UNAUTHENTICATED');
  return { provider: 'guest', subject: `${process.env.USER_POOL_ID}:${parsed.data.jwt.claims.sub}` };
};
const emptyBody = z.strictObject({});
function body(event: HttpEvent): unknown {
  try { return JSON.parse(event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '{}'); }
  catch { throw new ApiError(400, 'INVALID_JSON'); }
}
export function createHandler(service: PlayerService, authenticate: Authenticate = cognitoContext, identity?: GuestIdentity, drops?: DropService, bonuses?: BonusService, worlds?: WorldService, recordActivity?: (principal: Principal) => Promise<void>, journey?: JourneyReadService, devices?: NotificationDevices, friends?: FriendsService, bingo?: BingoService, dailyGifts?: DailyGiftsService, configs?: ConfigSource, purchases?: PurchaseService, resolvePlayerId?: (principal: Principal) => Promise<string | undefined>, rewards?: RewardDistribution, stickers?: StickerService) {
  return async (event: HttpEvent) => {
    const response = (statusCode: number, data: unknown) => ({ statusCode,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(data) });
    const activePrincipal = async () => {
      const principal = await authenticate(event);
      await recordActivity?.(principal);
      return principal;
    };
    try {
      const route = `${event.requestContext.http.method} ${event.rawPath}`;
      const stickerSupport = Object.entries(event.headers ?? {}).some(([name, value]) =>
        name.toLowerCase() === 'x-yalla-sticker-album' && value === '1');
      if (['POST /auth/guest', 'POST /auth/refresh', 'POST /auth/logout'].includes(route)) {
        if (!identity) throw new ApiError(503, 'AUTH_NOT_CONFIGURED');
        if (route === 'POST /auth/guest') {
          const input = z.strictObject({ guestKey: guestKeySchema }).safeParse(body(event));
          if (!input.success) throw new ApiError(400, 'INVALID_REQUEST');
          const auth = await identity.bootstrap(input.data.guestKey);
          const result = await service.createGuest(auth.principal);
          return response(result.created ? 201 : 200, { ...result, tokens: auth.tokens });
        }
        const input = z.strictObject({ refreshToken: z.string().min(1).max(16384) }).safeParse(body(event));
        if (!input.success) throw new ApiError(400, 'INVALID_REQUEST');
        if (route.endsWith('/refresh')) return response(200, { tokens: await identity.refresh(input.data.refreshToken) });
        await identity.revoke(input.data.refreshToken);
        return response(200, { revoked: true });
      }
      if (route === 'GET /localization' || route.startsWith('GET /localization/')) {
        await authenticate(event);
        const config = await configs?.load('localization');
        if (!config) throw new ApiError(503, 'LOCALIZATION_NOT_CONFIGURED');
        if (route === 'GET /localization') return response(200, { languages: locales.map(locale => ({
          locale, ...config.data.languages[locale], version: config.data.languages[locale].enabled ?
            localizationPack(config.data, locale).version : null,
        })) });
        const locale = localeSchema.safeParse(event.rawPath.slice('/localization/'.length));
        if (!locale.success || !config.data.languages[locale.data].enabled)
          throw new ApiError(404, 'LOCALE_UNAVAILABLE');
        return response(200, localizationPack(config.data, locale.data));
      }
      if (route === 'PUT /players/me/locale') {
        const principal = await authenticate(event);
        const input = z.strictObject({ locale: localeSchema }).safeParse(body(event));
        if (!input.success) throw new ApiError(400, 'INVALID_REQUEST');
        if (input.data.locale !== 'en') {
          const config = await configs?.load('localization');
          if (!config?.data.languages[input.data.locale].enabled) throw new ApiError(409, 'LOCALE_UNAVAILABLE');
        }
        return response(200, await service.setPreferredLocale(principal, input.data.locale));
      }
      if (event.rawPath.startsWith('/friends/') || event.rawPath.startsWith('/invites/')) {
        if (!friends) throw new ApiError(503, 'FRIENDS_NOT_CONFIGURED');
        if (route.startsWith('GET /invites/'))
          return response(200, await friends.invite(event.rawPath.slice('/invites/'.length)));
        if (event.rawPath.startsWith('/friends/')) {
          const principal = await authenticate(event);
          const { attack, raid, ...query } = event.queryStringParameters ?? {};
          const result = await friends.route(principal, route, query, () => body(event));
          if (route === 'GET /friends/list' && (attack === '1' || raid === '1')) {
            if (!bonuses) throw new ApiError(503, 'BONUS_NOT_CONFIGURED');
            const page = result as {entries: Array<{playerId?: string}>; nextCursor: string | null};
            const entries=attack === '1' ? await bonuses.withAttackAvailability(principal,page.entries)
              : await bonuses.filterWalletRaidTargets(page.entries);
            return response(200, {...page, entries});
          }
          return response(200, result);
        }
        throw new ApiError(404, 'ROUTE_NOT_FOUND');
      }
      if (route === 'POST /players/me/devices' || route.startsWith('DELETE /players/me/devices/')) {
        const principal = await authenticate(event);
        if (!devices) throw new ApiError(404,'DEVICE_API_UNAVAILABLE');
        if (route.startsWith('POST ')) {
          const input = deviceInput.safeParse(body(event));
          if (!input.success) throw new ApiError(400,'INVALID_DEVICE');
          return response(200,await devices.register(principal,input.data));
        }
        const id = z.uuid().safeParse(event.rawPath.slice('/players/me/devices/'.length));
        if (!id.success) throw new ApiError(400,'INVALID_DEVICE');
        return response(200,await devices.remove(principal,id.data));
      }
      if (route === 'POST /players/me/rewards/claim') {
        const principal = await activePrincipal();
        const input = z.strictObject({ rewardId }).safeParse(body(event));
        if (!input.success) throw new ApiError(400, 'INVALID_REQUEST');
        if (!rewards) throw new ApiError(503, 'REWARD_DISTRIBUTION_UNAVAILABLE');
        const playerId = await resolvePlayerId?.(principal);
        if (!playerId) throw new ApiError(404, 'PLAYER_NOT_FOUND');
        await rewards.claim(playerId, input.data.rewardId);
        return response(200, { rewardId: input.data.rewardId, save: await service.read(principal) });
      }
      if (route === 'GET /ranking/distance' || route === 'GET /players/me/activity') {
        const principal = await activePrincipal();
        if (!journey) throw new ApiError(503, 'JOURNEY_READ_NOT_CONFIGURED');
        const query = event.queryStringParameters ?? {};
        if (route === 'GET /ranking/distance') {
          const input = rankingQuery.safeParse(query);
          if (!input.success) throw new ApiError(400, 'INVALID_REQUEST');
          return response(200, await journey.ranking(principal, input.data));
        }
        const input = activityQuery.safeParse(query);
        if (!input.success) throw new ApiError(400, 'INVALID_REQUEST');
        const activity = await journey.activity(principal, input.data);
        if (!rewards || input.data.cursor || input.data.scope === 'sent-gifts') return response(200, activity);
        const pending = await rewards.pending(activity.playerId);
        return response(200, { ...activity, events: [...pending, ...activity.events] });
      }
      if (route === 'POST /webhooks/revenuecat') {
        if (!purchases) throw new ApiError(503, 'PURCHASE_WEBHOOK_NOT_CONFIGURED');
        await purchases.authenticate(Object.entries(event.headers ?? {}).find(([key]) => key.toLowerCase() === 'authorization')?.[1]);
        if ((event.body?.length ?? 0) > 131072) throw new ApiError(413, 'WEBHOOK_TOO_LARGE');
        return response(200, await purchases.receive(body(event)));
      }
      if (route === 'GET /shop/purchase-status') {
        const principal = await authenticate(event);
        if (!purchases || !resolvePlayerId) throw new ApiError(503, 'PURCHASE_NOT_CONFIGURED');
        const playerId = await resolvePlayerId(principal);
        if (!playerId) throw new ApiError(404, 'PLAYER_NOT_FOUND');
        return response(200, await purchases.status(playerId, event.queryStringParameters));
      }
      if (route === 'GET /shop/catalog') {
        await authenticate(event);
        const store = shopStoreSchema.safeParse(event.queryStringParameters?.store);
        if (!store.success) throw new ApiError(400, 'INVALID_REQUEST');
        if (!configs) throw new ApiError(503, 'GAME_CONFIG_UNAVAILABLE');
        const config = await configs.load('shop');
        return response(200, { version: config.version, products: shopCatalog(config.data, store.data) });
      }
      if (route === 'POST /daily-gifts/open' || route === 'POST /daily-gifts/ack') {
        if (!dailyGifts) throw new ApiError(503, 'DAILY_GIFTS_NOT_CONFIGURED');
        const principal = await activePrincipal();
        if (route.endsWith('/open')) {
          const input = z.strictObject({ includeBoard: z.boolean().optional() }).safeParse(body(event));
          if (!input.success) throw new ApiError(400, 'INVALID_REQUEST');
          return response(200, await dailyGifts.open(principal, input.data.includeBoard, stickerSupport));
        }
        const input = z.strictObject({ date: z.iso.date() }).safeParse(body(event));
        if (!input.success) throw new ApiError(400, 'INVALID_REQUEST');
        return response(200, await dailyGifts.acknowledge(principal, input.data.date));
      }
      if (event.rawPath.startsWith('/bingo/')) {
        if (!bingo) throw new ApiError(503, 'BINGO_NOT_CONFIGURED');
        const principal = await activePrincipal();
        if (route === 'GET /bingo/state') return response(200, await bingo.get(principal));
        if (route === 'POST /bingo/claim' || route === 'POST /bingo/ack') {
          const input = z.strictObject({ bingoPeriodId: z.iso.date(), rewardId: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/) }).safeParse(body(event));
          if (!input.success) throw new ApiError(400, 'INVALID_REQUEST');
          const { bingoPeriodId, rewardId } = input.data;
          return response(200, route.endsWith('/claim') ? await bingo.claim(principal, bingoPeriodId, rewardId, stickerSupport) :
            await bingo.acknowledgeReward(principal, bingoPeriodId, rewardId));
        }
        if (route === 'POST /bingo/chest') {
          const input = z.strictObject({ roundId: z.uuid() }).safeParse(body(event));
          if (!input.success) throw new ApiError(400, 'INVALID_REQUEST');
          return response(200, await bingo.acknowledgeChest(principal, input.data.roundId, stickerSupport));
        }
        throw new ApiError(404, 'ROUTE_NOT_FOUND');
      }
      if(event.rawPath.startsWith('/worlds/')) {
        if(!worlds)throw new ApiError(503,'WORLD_NOT_CONFIGURED');
        const principal=await activePrincipal();
        if(route==='GET /worlds/state')return response(200,await worlds.state(principal));
        const action=event.rawPath.split('/')[2];
        if(event.requestContext.http.method==='POST' && (action==='upgrade'||action==='repair'||action==='complete'||action==='select')){
          const input=(action==='upgrade'?upgradeCommand:action==='repair'?repairCommand:worldCommand).safeParse(body(event));
          if(!input.success)throw new ApiError(400,'INVALID_REQUEST');
          return response(200,await worlds.execute(principal,action,input.data,stickerSupport));
        }
        throw new ApiError(404,'ROUTE_NOT_FOUND');
      }
      if (event.rawPath.startsWith('/bonuses')) {
        if (!bonuses) throw new ApiError(503,'BONUS_NOT_CONFIGURED');
        const principal = await activePrincipal();
        const parse = <T>(schema:z.ZodType<T>):T => { const input=schema.safeParse(body(event));
          if(!input.success)throw new ApiError(400,'INVALID_REQUEST');return input.data; };
        if(route==='GET /bonuses/raids/revenge') {
          const kind = z.enum(['ATTACK','RAID']).default('ATTACK').safeParse(event.queryStringParameters?.kind);
          if (!kind.success) throw new ApiError(400,'INVALID_REQUEST');
          return response(200,await bonuses.revengeTargets(principal,kind.data));
        }
        if(route==='GET /bonuses')return response(200,await bonuses.get(principal));
        if(route==='POST /bonuses/ensure')return response(200,await bonuses.ensure(principal,parse(kindInput).kind));
        if(route==='POST /bonuses/finish')return response(200,await bonuses.finish(principal,parse(kindInput).kind));
        if(route==='POST /bonuses/announce')return response(200,await bonuses.announce(principal,parse(z.strictObject({roundId:z.string().min(1).max(160)})).roundId));
        if(route==='POST /bonuses/jackpot/spins')return response(200,await bonuses.spin(principal,parse(jackpotSpinInput)));
        if(route==='POST /bonuses/raids')return response(200,await bonuses.beginRaid(principal,parse(raidBeginInput)));
        if(route==='POST /bonuses/costumes/purchase')return response(200,await bonuses.purchaseCostume(principal,parse(costumePurchaseInput)));
        if(route==='POST /bonuses/costumes/gift')return response(200,await bonuses.giftCostume(principal,parse(costumeGiftInput)));
        if(route==='GET /bonuses/stickers/gift')return response(200,await bonuses.stickerGiftStatus(principal));
        if(route==='POST /bonuses/stickers/gift')return response(200,await bonuses.giftSticker(principal,parse(stickerGiftInput)));
        if(route==='POST /bonuses/costumes/equip')return response(200,await bonuses.equipCostume(principal,parse(costumeEquipInput)));
        const m=/^\/bonuses\/(jackpot|raids)\/([a-f0-9-]{36})\/(ack|attack|pick|cancel)$/.exec(event.rawPath);
        if(m && event.requestContext.http.method==='POST') {
          if(m[3]==='ack'){
            const raid = m[1]==='raids';
            if (!raid) parse(emptyBody);
            const deferRemaining = raid ? parse(z.strictObject({deferRemaining:z.boolean().optional()})).deferRemaining : false;
            return response(200,await bonuses.acknowledge(principal,raid?'Raid':'Jackpot',m[2]!,deferRemaining));
          }
          if(m[1]==='jackpot' && m[3]==='cancel'){parse(emptyBody);return response(200,await bonuses.cancelSpin(principal,m[2]!));}
          if(m[1]==='raids' && m[3]==='attack')return response(200,await bonuses.attack(principal,m[2]!,parse(attackInput)));
          if(m[1]==='raids' && m[3]==='pick')return response(200,await bonuses.pick(principal,m[2]!,parse(pickInput)));
          if(m[1]==='raids' && m[3]==='cancel'){parse(emptyBody);return response(200,await bonuses.cancelRaid(principal,m[2]!));}
        }
        throw new ApiError(404,'ROUTE_NOT_FOUND');
      }
      if (event.rawPath.startsWith('/companions') || event.rawPath.startsWith('/sticker-album')) {
        const principal = await activePrincipal();
        if (!stickers) throw new ApiError(503, 'STICKER_ALBUM_NOT_CONFIGURED');
        const parse = <T>(schema: z.ZodType<T>): T => {
          const input = schema.safeParse(body(event));
          if (!input.success) throw new ApiError(400, 'INVALID_REQUEST');
          return input.data;
        };
        if (route === 'GET /companions') return response(200, await stickers.companions(principal));
        if (route === 'POST /companions/select')
          return response(200, await stickers.select(principal, parse(z.strictObject({ id: catalogId })).id));
        if (route === 'GET /sticker-album')
          return response(200, await stickers.album(principal, undefined, event.queryStringParameters?.includeCards === '1'));
        const set = /^GET \/sticker-album\/sets\/([a-z][a-z0-9-]{0,47})$/.exec(route);
        if (set) return response(200, await stickers.album(principal, set[1]!));
        if (route === 'POST /sticker-album/seen') {
          const { setId, stickerIds, scope } = parse(z.strictObject({
            setId: catalogId, stickerIds: z.array(catalogId).min(1).max(9),
            scope: z.strictObject({ seasonId: catalogId.nullable(), prestige: z.number().int().nonnegative() }).optional(),
          }));
          return response(200, await stickers.seen(principal, setId, stickerIds, scope));
        }
        if (route === 'GET /sticker-album/receipts') return response(200, await stickers.pending(principal));
        if (route === 'POST /sticker-album/receipts/ack')
          return response(200, await stickers.acknowledge(principal,
            parse(z.strictObject({ sourceId: z.string().min(1).max(128) })).sourceId));
        throw new ApiError(404, 'ROUTE_NOT_FOUND');
      }
      if (event.rawPath.startsWith('/drop/')) {
        if (!drops) throw new ApiError(503, 'DROP_NOT_CONFIGURED');
        const principal = await activePrincipal();
        const parse = <T>(schema: z.ZodType<T>): T => {
          const value = schema.safeParse(body(event));
          if (!value.success) throw new ApiError(400, 'INVALID_REQUEST'); return value.data;
        };
        if (route === 'POST /drop/sessions') { parse(emptyBody); return response(200, await drops.open(principal)); }
        if (route === 'POST /drop/chests/claim') {
          const input = parse(z.union([
            z.strictObject({ id: z.string().regex(/^[a-z][a-z0-9-]{0,47}(?::[a-f0-9-]{36}:\d{1,3})?$/) }),
            z.strictObject({ action: z.enum(['welcome-costume-closed', 'welcome-companions-ready']) }),
          ]));
          if ('id' in input) return response(200, await drops.claimDistanceBox(principal, input.id, stickerSupport));
          if (input.action === 'welcome-companions-ready') {
            if (!stickerSupport) throw new ApiError(400, 'STICKER_ALBUM_CAPABILITY_REQUIRED');
            return response(200, await drops.closeWelcomeCompanions(principal));
          }
          return response(200, await drops.closeWelcomeCostume(principal));
        }
        if (route === 'GET /drop/sessions/active') return response(200, await drops.active(principal));
        const match = /^\/drop\/sessions\/([a-f0-9-]{36})\/rounds(?:\/([a-f0-9-]{36})(?:\/(result|cancel))?)?$/.exec(event.rawPath);
        if (!match) throw new ApiError(404, 'ROUTE_NOT_FOUND');
        const [, sessionId, roundId, action] = match;
        if (!roundId && event.requestContext.http.method === 'POST')
          return response(200, await drops.begin(principal, sessionId!, parse(beginSchema)));
        if (roundId && !action && event.requestContext.http.method === 'GET')
          return response(200, await drops.round(principal, sessionId!, roundId));
        if (roundId && action && event.requestContext.http.method === 'POST')
          return response(200, action === 'result' ? await drops.submit(principal, sessionId!, roundId, parse(resultSchema), stickerSupport) :
            await drops.cancel(principal, sessionId!, roundId, parse(cancelSchema)));
        throw new ApiError(404, 'ROUTE_NOT_FOUND');
      }
      if (route === 'POST /players/me/heartbeat') {
        if (!emptyBody.safeParse(body(event)).success) throw new ApiError(400, 'INVALID_REQUEST');
        if (!recordActivity) throw new ApiError(503, 'ACTIVITY_NOT_CONFIGURED');
        await activePrincipal();
        return { statusCode: 204, headers: { 'cache-control': 'no-store' }, body: '' };
      }
      if (route === 'POST /players/me/avatar') {
        const principal = await authenticate(event);
        const input = avatarInput.safeParse(body(event));
        if (!input.success) throw new ApiError(400, 'INVALID_REQUEST');
        return response(200, await service.setAvatar(principal, input.data.avatarId));
      }
      if (!['POST /players/guest', 'GET /players/me', 'GET /players/me/save', 'GET /players/me/progress', 'GET /players/me/wallet'].includes(route))
        throw new ApiError(404, 'ROUTE_NOT_FOUND');
      const principal = await authenticate(event);
      if (route === 'POST /players/guest') {
        if (!emptyBody.safeParse(body(event)).success) throw new ApiError(400, 'INVALID_REQUEST');
        const result = await service.createGuest(principal);
        await recordActivity?.(principal);
        return response(result.created ? 201 : 200, result.save);
      }
      await recordActivity?.(principal);
      const save = await service.read(principal);
      if (route === 'GET /players/me/save') {
        // Display config is optional and a failed refresh must not replace the client's last good value.
        const gameTips = await configs?.load('game-tips').catch(() => undefined);
        return response(200, gameTips ? { ...save, gameTips: gameTips.data } : save);
      }
      return response(200, route.endsWith('/progress') ? save.progress : route.endsWith('/wallet') ? save.wallet : save.profile);
    } catch (error) {
      if (error instanceof ApiError) return response(error.status, { error: error.code });
      if (error instanceof Error && ['TooManyRequestsException', 'LimitExceededException'].includes(error.name))
        return response(429, { error: 'RATE_LIMITED' });
      if (error instanceof Error && ['NotAuthorizedException', 'UserNotFoundException', 'PasswordResetRequiredException'].includes(error.name))
        return response(401, { error: 'UNAUTHENTICATED' });
      // Never log error messages, request bodies or SDK command inputs (they can contain credentials).
      console.error(JSON.stringify({ errorType: error instanceof Error ? error.name : 'UnknownError' }));
      if (error instanceof Error && ['TransactionCanceledException', 'TransactionInProgressException', 'ProvisionedThroughputExceededException',
        'InternalServerError', 'ServiceUnavailableException', 'TimeoutError'].includes(error.name))
        return response(503, { error: 'RETRY_SAME_REQUEST' });
      return response(500, { error: 'INTERNAL_ERROR' });
    }
  };
}
let configured: ReturnType<typeof createHandler> | undefined;
const opsNicknameRequest = z.strictObject({ action: z.literal('ensurePlayerNickname'), playerId: z.uuid() });

export async function handler(event: HttpEvent | { action: string }) {
  if (!process.env.PLAYER_TABLE) return { statusCode: 503, body: JSON.stringify({ error: 'PLAYER_TABLE_NOT_CONFIGURED' }) };
  // Direct IAM-authorized invocation only. API Gateway always supplies requestContext.
  if (!('requestContext' in event)) {
    if (['lookupRewardPlayer', 'rewardHistory', 'sendReward'].includes(event.action)) {
      if (process.env.ENVIRONMENT !== 'dev') throw new Error('REWARD_ADMIN_UNAVAILABLE');
      const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), { unmarshallOptions: playerNumberOptions });
      return new RewardDistribution(client, process.env.PLAYER_TABLE, new GameConfigs()).administer(event);
    }
    if (event.action === 'itemGiftHistory') {
      if (process.env.ENVIRONMENT !== 'dev') throw new Error('GIFT_ADMIN_UNAVAILABLE');
      const { playerId } = z.strictObject({ action: z.literal('itemGiftHistory'), playerId: z.uuid() }).parse(event);
      const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), { unmarshallOptions: playerNumberOptions });
      const store = new DynamoDropStore(client, process.env.PLAYER_TABLE);
      const rows = await Promise.all((['COSTUME', 'STICKER'] as const).map(async itemType => {
        const items = await store.list(playerId, `ECONOMY#OP#${itemType.toLowerCase()}-gift:`);
        return items.map(({ result }) => ({
          itemType, itemId: result.itemId, recipientId: result.recipientId, sentAt: result.sentAt,
        }));
      }));
      return { events: rows.flat().sort((a, b) => b.sentAt.localeCompare(a.sentAt)).slice(0, 100) };
    }
    const input = opsNicknameRequest.parse(event);
    const profile = await createDynamoRepository(process.env.PLAYER_TABLE).ensureProfileNickname(input.playerId);
    if (!profile) throw new Error('Profile not found');
    return { nickname: profile.nickname };
  }
  if (!process.env.USER_POOL_ID || !process.env.USER_POOL_CLIENT_ID || !process.env.COGNITO_ISSUER)
    return { statusCode: 503, body: JSON.stringify({ error: 'AUTH_NOT_CONFIGURED' }) };
  if (!configured) {
    const configs = new GameConfigs();
    const drops = createDropService(process.env.PLAYER_TABLE, configs);
    const players = createDynamoRepository(process.env.PLAYER_TABLE);
    const table = process.env.PLAYER_TABLE;
    const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
    const activity = new PlayerActivity(client, table);
    const bots = new BotsConfigs();
    const journey = createJourneyReadService(table, players, configs, bots);
    const friendsClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), { unmarshallOptions: playerNumberOptions });
    const friendsStore = new DynamoFriendsStore(friendsClient, table);
    const inviteParameter = process.env.CHOTTULINK_API_KEY_PARAMETER;
    const friends = new FriendsService(friendsStore, players, journey, bots, undefined, undefined,
      new FriendHelpService(friendsStore, configs, undefined, undefined, undefined, bots), new FriendsRankingService(new DynamoFriendsRankingStore(friendsClient, table)),
      new ReferralService(players, new DynamoDropStore(client, table), configs),
      inviteParameter ? new FriendInviteLinks(friendsStore, chottuIntegrationKey(inviteParameter)) : undefined);
    configured = createHandler(new PlayerService(players), cognitoContext,
    new CognitoGuestIdentity(new CognitoIdentityProviderClient({ region: process.env.AWS_REGION ?? 'ap-south-1' }),
      process.env.USER_POOL_ID, process.env.USER_POOL_CLIENT_ID), drops, createBonusService(process.env.PLAYER_TABLE, drops, configs),createWorldService(process.env.PLAYER_TABLE,drops,configs), async principal => {
      const playerId = await players.find(principal);
      if (!playerId) throw new ApiError(404, 'PLAYER_NOT_FOUND');
      await activity.record(playerId);
    }, journey, process.env.ENVIRONMENT === 'dev'
      ? new NotificationDevices(client,table,players) : undefined, friends, new BingoService(players, new DynamoDropStore(client, table), configs),
      new DailyGiftsService(players, new DynamoDropStore(client, table), configs), configs,
      new PurchaseService(new DynamoPurchaseStore(friendsClient, table), configs, process.env.ENVIRONMENT ?? '',
        revenueCatSecret(process.env.REVENUECAT_WEBHOOK_PARAMETER ?? '')), principal => players.find(principal), new RewardDistribution(friendsClient, table, configs),
      new StickerService(players, new DynamoDropStore(client, table), configs));
  }
  return configured(event);
}
