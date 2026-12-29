import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { rewardStickers } from './sticker-source.js';
import { creditStickerRewards, prepareStickerGrant } from './sticker-service.js';
import { prepareCatalogRewards } from './catalog-rewards.js';
import type { DynamoDropStore } from './drop.js';
import type { ConfigSource, GameConfig } from './game-config.js';
import { walletSchema } from './model.js';
import { disabledReferral, referralTierId } from './referral-config.js';
import { ApiError, type PlayerRepository } from './repository.js';

import { referralCreditPrefix as creditPrefix } from './referral-qualification.js';

const paidPrefix = 'REFERRAL#PAID#';
const claimInput = z.strictObject({ tierId: referralTierId, configVersion: z.string().min(1).max(96) });

export class ReferralService {
  constructor(private players: Pick<PlayerRepository, 'read'>,
    private store: Pick<DynamoDropStore, 'get' | 'list' | 'commit'>, private configs: ConfigSource,
    private clock = Date.now, private roll: (max: number) => number = randomInt) {}

  private async progress(player: string, config: GameConfig<'referral-rewards'>) {
    if (!config.data.enabled) return disabledReferral;
    const [credits, receipts] = await Promise.all([
      this.store.list(player, creditPrefix), this.store.list(player, paidPrefix),
    ]);
    const tierIds = new Set(receipts.map(row => row.tierId));
    const thresholds = new Set(receipts.map(row => row.requiredInvites));
    return { enabled: true, requiredBingoLines: config.data.requiredBingoLines, configVersion: config.version, inviteCount: credits.length,
      tiers: config.data.tiers.slice().sort((a, b) => a.requiredInvites - b.requiredInvites).map(tier => ({
        ...tier, claimed: tierIds.has(tier.id) || thresholds.has(tier.requiredInvites),
      })) };
  }

  async requiredBingoLines() {
    return (await this.configs.load('referral-rewards')).data.requiredBingoLines;
  }

  async state(player: string) {
    return this.progress(player, await this.configs.load('referral-rewards'));
  }

  async claim(player: string, input: unknown) {
    const request = claimInput.safeParse(input);
    if (!request.success) throw new ApiError(400, 'INVALID_REQUEST');
    const { tierId, configVersion } = request.data;
    const receiptKey = paidPrefix + tierId;
    for (let attempt = 0; attempt < 5; attempt++) {
      const config = await this.configs.load('referral-rewards');
      const previous = await this.store.get(player, receiptKey);
      if (previous) return this.claimResult(player, config, previous);
      if (!config.data.enabled) throw new ApiError(409, 'REFERRAL_DISABLED');
      if (config.version !== configVersion) throw new ApiError(409, 'CONFIG_CHANGED');
      const tier = config.data.tiers.find(row => row.id === tierId);
      if (!tier) throw new ApiError(404, 'REFERRAL_TIER_NOT_FOUND');
      const thresholdKey = 'REFERRAL#THRESHOLD#' + tier.requiredInvites;
      if (await this.store.get(player, thresholdKey)) return this.claimResult(player, config);
      const credits = await this.store.list(player, creditPrefix);
      const inviteCount = credits.length;
      if (inviteCount < tier.requiredInvites)
        throw new ApiError(409, 'REFERRAL_TIER_NOT_REACHED');

      const now = new Date(this.clock()).toISOString();
      const { items, costumes, bingoBoxes, before, wallet, writes } = await prepareCatalogRewards(player, tier.rewards,
        now, this.players, this.store, this.configs, this.roll, 'REFERRAL');
      const operationId = 'referral:' + tier.id;
      const frozen = await rewardStickers(this.configs, items);
      if (frozen) {
        const prepared = await prepareStickerGrant(this.store, player, operationId, frozen, now, false, this.configs);
        writes.push(...prepared.writes);
        creditStickerRewards(wallet, prepared.receipt);
      }
      const invitee = inviteCount === 1 ? credits[0]?.inviteePlayerId : undefined;
      const friend = typeof invitee === 'string'
        ? await this.players.read(invitee).catch(() => undefined) : undefined;
      const nickname = friend?.profile.playerId === invitee ? friend?.profile.nickname : undefined;
      const receipt = { ...(nickname && { nickname }), tierId, requiredInvites: tier.requiredInvites, rewards: tier.rewards, items, costumes, bingoBoxes, inviteCount,
        configVersion, configHash: config.contentHash, claimedAt: now };
      try {
        await this.store.commit(player, [...writes,
          { sk: 'WALLET', expectedVersion: before.version, value: walletSchema.parse(wallet) },
          { sk: receiptKey, value: { version: 1, ...receipt } },
          { sk: thresholdKey, value: { version: 1, tierId } },
          { sk: 'ECONOMY#OP#' + operationId, value: { schemaVersion: 1, version: 1, operationId,
            operationType: 'referral-reward', causeKey: receiptKey, configVersion, configHash: config.contentHash,
            committedAt: now, walletVersionAfter: wallet.version, balancesBefore: before, balancesAfter: wallet,
            deltas: { energy: wallet.energy - before.energy, yallaPoint: wallet.yallaPoint - before.yallaPoint,
              costumePoint: wallet.costumePoint - before.costumePoint, diamond: 0 }, result: receipt } },
        ]);
      } catch (error) {
        if (error instanceof Error && ['ConditionalCheckFailedException', 'TransactionCanceledException'].includes(error.name))
          continue;
        throw error;
      }
      return this.claimResult(player, config, receipt);
    }
    throw new ApiError(409, 'STATE_CHANGED_RETRY_SAME_REQUEST');
  }

  private async claimResult(player: string, config: GameConfig<'referral-rewards'>, receipt?: Record<string, unknown>) {
    const [state, save, collection] = await Promise.all([
      this.progress(player, config), this.players.read(player), this.store.get(player, 'COLLECTION'),
    ]);
    return { state, save, ...(collection && { collection }), ...(receipt && {
      receipt: { tierId: receipt.tierId, inviteCount: receipt.inviteCount ?? receipt.requiredInvites,
        items: receipt.items, costumes: receipt.costumes, bingoBoxes: receipt.bingoBoxes ?? [],
        ...(typeof receipt.nickname === 'string' && { nickname: receipt.nickname }) },
    }) };
  }
}
