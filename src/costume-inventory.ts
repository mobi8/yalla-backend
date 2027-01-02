import type { Write } from './drop.js';
import { costumeSlot, normalizeCostumeSlot } from './costume-operations.js';

type Inventory = Record<string, any>;

export function costumeQuantity(inventory: Inventory | undefined, itemId: string): number {
  return inventory?.ownedIds?.includes(itemId) ? inventory.quantities?.[itemId] ?? 1 : 0;
}

export function costumeQuantities(inventory: Inventory | undefined) {
  return Object.fromEntries((inventory?.ownedIds ?? []).map((id: string) => [id, costumeQuantity(inventory, id)]));
}

export function storedCostumeEquipment(inventory: Inventory | undefined) {
  const equipped: Record<string, string | null> = {};
  const equipEpochs: Record<string, string> = {};
  const entries = Object.entries<string | null>(inventory?.equipped ?? {});
  const record = (legacySlot: string, id: string | null, slot: string) => {
    if (id && costumeSlot(id) !== slot) return;
    equipped[slot] = id;
    const epoch = inventory?.equipEpochs?.[legacySlot];
    if (epoch) equipEpochs[slot] = epoch;
    else delete equipEpochs[slot];
  };
  // A canonical entry wins if both keys exist, including explicit unequips.
  for (const [key, id] of entries) {
    const slot = normalizeCostumeSlot(key, id);
    if (slot && slot !== key) record(key, id, slot);
  }
  for (const [key, id] of entries) {
    if (normalizeCostumeSlot(key, id) === key) record(key, id, key);
  }
  return { equipped, equipEpochs };
}

export function costumeEquipment(inventory: Inventory | undefined, restoreEpochs?: Record<string, string>) {
  const { equipped, equipEpochs } = storedCostumeEquipment(inventory);
  return Object.fromEntries(Object.entries(equipped).map(([slot, id]) => {
    const epoch = id && restoreEpochs?.[id];
    return [slot, epoch && equipEpochs[slot] !== epoch ? null : id];
  }));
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
