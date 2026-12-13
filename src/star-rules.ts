import { z } from 'zod';

export const starRule = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  requiredStars: z.number().int().positive().max(2147483647),
  type: z.enum(['ENERGY_CAPACITY','SHIELD_CAPACITY','CLOVER_CAPACITY','MULTIPLIER']),
  value: z.number().int().positive().max(1000),
  enabled: z.boolean(),
});
export type StarRule = z.infer<typeof starRule>;
export function ordered(rows: StarRule[]) {
  return [...rows].sort((a,b) => a.requiredStars-b.requiredStars || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
export function energyLimit(base: number, wallet: { starEnergy?: { bonus: number; floor: number } }) {
  const growth = wallet.starEnergy;
  return growth ? Math.max(growth.floor, Math.min(100, base + growth.bonus)) : base;
}
