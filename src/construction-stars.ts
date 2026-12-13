import { defaultDropMultipliers, defaultEnergyCapacity, type ConfigData } from './game-config.js';
import { energyLimit, ordered, type StarRule } from './star-rules.js';
import type { Progress, Wallet } from './model.js';
import type { DropStore, Write } from './drop.js';
import { cloverState } from './friend-help.js';
import { recharge } from './drop-economy.js';

type Journey = ConfigData['journey'];
const sum = (rows: StarRule[], type: StarRule['type']) =>
  rows.reduce((n,r) => r.type === type ? n + r.value : n, 0);

export function shieldLimit(base:number, p:Progress) {
  const state = p.constructionStarBenefits;
  return state ? Math.min(5,Math.max(state.shieldFloor,base + sum(state.applied,'SHIELD_CAPACITY'))) : base;
}

export function benefits(p:Progress, wallet:Wallet, journey:Journey, shieldBase:number) {
  const applied = p.constructionStarBenefits?.applied ?? [];
  const rules = journey.constructionStarUpgrades ?? [];
  const unlocked = applied.filter(r=>r.type==='MULTIPLIER').map(r=>r.value);
  const policy = journey.dropMultipliers ?? defaultDropMultipliers;
  // BO edits the starting set through the same rules. Ungated tiers require no permanent record.
  const baseMultipliers = policy.active.filter(m => !rules.some(r=>r.enabled && r.type==='MULTIPLIER' && r.value===m));
  const active = policy.active.filter(m => baseMultipliers.includes(m) || unlocked.includes(m));
  const pending = ordered(rules.filter(r=>r.enabled && !applied.some(a=>a.id===r.id) &&
    !(r.type==='MULTIPLIER' && unlocked.includes(r.value))));
  return {
    energyCapacity: energyLimit(journey.energyCapacity ?? defaultEnergyCapacity,wallet),
    shieldCapacity: shieldLimit(shieldBase,p),
    cloverCapacity: Math.min(8,5 + sum(applied,'CLOVER_CAPACITY')),
    dropMultipliers: {...policy,active}, baseMultipliers, unlockedMultipliers: unlocked,
    nextUpgrade: pending[0] ?? null, pending,
  };
}

// Caller commits the mutated PROGRESS and WALLET together with the versioned clover write.
export async function unlock(db:DropStore, player:string, p:Progress, wallet:Wallet,
  journey:Journey, shieldBase:number, now:number, writes:Write[]) {
  const changes = [];
  const original = benefits(p,wallet,journey,shieldBase);
  let view = original;
  for (const rule of original.pending) {
    if (BigInt(rule.requiredStars)>BigInt(p.constructionStars)) break;
    const state = p.constructionStarBenefits ??= {applied:[] as StarRule[],shieldFloor:shieldBase};
    state.applied.push(rule);
    if (rule.type==='ENERGY_CAPACITY') {
      const base = journey.energyCapacity ?? defaultEnergyCapacity;
      const bonus = sum(state.applied,rule.type);
      wallet.starEnergy = {bonus,floor:Math.min(100,Math.max(base+bonus,view.energyCapacity+rule.value))};
    }
    if (rule.type==='SHIELD_CAPACITY') state.shieldFloor = Math.min(5,view.shieldCapacity+rule.value);
    const after = benefits(p,wallet,journey,shieldBase);
    const value = (v:typeof view) => {
      switch(rule.type) {
        case 'ENERGY_CAPACITY': return v.energyCapacity;
        case 'SHIELD_CAPACITY': return v.shieldCapacity;
        case 'CLOVER_CAPACITY': return v.cloverCapacity;
        case 'MULTIPLIER': return Math.max(...v.dropMultipliers.active.filter(m=>m<=rule.value));
      }
    };
    changes.push({...rule,before:value(view),after:value(after)});
    view = after;
  }
  if (view.energyCapacity > original.energyCapacity) {
    // Settle only elapsed old-cap ticks. An idle full wallet starts now.
    Object.assign(wallet,recharge(wallet,now,original.energyCapacity));
    if (wallet.energy < view.energyCapacity && wallet.energyRechargeAnchor==='0')
      wallet.energyRechargeAnchor = wallet.energyRechargeHighWater;
  }
  if (view.cloverCapacity > original.cloverCapacity) {
    const sk = 'FRIEND_HELP_CLOVER', row = await db.get(player,sk);
    const old = cloverState(row,now);
    writes.push({sk,expectedVersion:row?.version,value:{remaining:old.remaining,capacity:view.cloverCapacity,
      anchor:old.remaining>=view.cloverCapacity ? null : old.anchor ?? now,version:(row?.version ?? 0)+1}});
  }
  return changes;
}
