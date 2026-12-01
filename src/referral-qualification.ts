import type { DropStore, Write } from './drop.js';
import type { ConfigSource } from './game-config.js';
import { playerKey } from './repository.js';

export const referralQualificationKey = 'REFERRAL#QUALIFICATION';
export const referralCreditPrefix = 'REFERRAL#QUALIFIED#';

export function verifiedHistoricalBingoLines(attributedAt: string, board: unknown) {
  if (!board || typeof board !== 'object' || !('bingoPeriodId' in board) || !('completedLines' in board) ||
      typeof board.bingoPeriodId !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(board.bingoPeriodId) ||
      !Array.isArray(board.completedLines) || !(Date.parse(board.bingoPeriodId) >= Date.parse(attributedAt))) return 0;
  return new Set(board.completedLines.filter(line => Number.isInteger(line) && line >= 0 && line < 8)).size;
}

export function referralCredit(inviter: string, invitee: string, createdAt: string) {
  return { ...playerKey(inviter, referralCreditPrefix + invitee), createdAt, inviteePlayerId: invitee };
}

export function referralQualification(invitee: string, inviter: string, attributedAt: string, requiredBingoLines?: number) {
  return { ...playerKey(invitee, referralQualificationKey), inviter, attributedAt, version: 1, status: 'PENDING', completedBingoLines: 0,
    ...(requiredBingoLines !== undefined && { requiredBingoLines }) };
}

export async function recordReferralBingoLines(store: DropStore, configs: ConfigSource, player: string,
  newLines: number, now: string): Promise<Write[]> {
  if (newLines <= 0) return [];
  const current = await store.get(player, referralQualificationKey);
  if (!current || current.status === 'QUALIFIED' || Date.parse(now) < Date.parse(current.attributedAt)) return [];

  let requiredBingoLines = current.requiredBingoLines as number | undefined;
  if (requiredBingoLines === undefined) {
    try {
      requiredBingoLines = (await configs.load('referral-rewards')).data.requiredBingoLines;
    } catch {
      // Keep verified line progress when configuration is temporarily unavailable.
    }
  }
  const completedBingoLines = current.completedBingoLines + newLines;
  const qualified = requiredBingoLines !== undefined && completedBingoLines >= requiredBingoLines;
  const writes: Write[] = [{ sk: referralQualificationKey, expectedVersion: current.version,
    value: { ...current, version: current.version + 1, completedBingoLines,
      ...(requiredBingoLines !== undefined && { requiredBingoLines }), ...(qualified && { status: 'QUALIFIED', qualifiedAt: now }) } }];
  if (qualified) {
    const { SK, inviteePlayerId, createdAt } = referralCredit(current.inviter, player, now);
    // A verified credit is immutable, including one written by backfill.
    if (!await store.get(current.inviter, SK))
      writes.push({ sk: SK, owner: current.inviter, value: { version: 1, inviteePlayerId, createdAt } });
  }
  return writes;
}
