import type { Write } from './drop.js';

type Inventory = Record<string, any>;

export function costumeQuantity(inventory: Inventory | undefined, itemId: string): number {
  return inventory?.ownedIds?.includes(itemId) ? inventory.quantities?.[itemId] ?? 1 : 0;
}

export function costumeQuantities(inventory: Inventory | undefined) {
  return Object.fromEntries((inventory?.ownedIds ?? []).map((id: string) => [id, costumeQuantity(inventory, id)]));
}

export function changeCostumeQuantity(inventory: Inventory | undefined, itemId: string, delta: number, now: string): Write {
  const previous = costumeQuantity(inventory, itemId);
  const quantity = previous + delta;
  if (!Number.isSafeInteger(delta) || delta < -1 || delta === 0 || !Number.isSafeInteger(quantity) || quantity < 1) throw new Error('INVALID_COSTUME_QUANTITY');
  return {
    sk: 'COSTUME', expectedVersion: inventory?.version,
    value: {
      ...inventory, schemaVersion: 1, version: (inventory?.version ?? 0) + 1, updatedAt: now,
      ownedIds: previous ? inventory!.ownedIds : [...(inventory?.ownedIds ?? []), itemId],
      quantities: { ...inventory?.quantities, [itemId]: quantity },
    },
  };
}
