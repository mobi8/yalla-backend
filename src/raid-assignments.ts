type RaidEventType = 'ATTACK' | 'RAID';
type RaidAssignments = { eventTypes?: RaidEventType[]; eventTypeBits?: string };

export function createRaidAssignments(count: number, draw: () => RaidEventType): RaidAssignments {
  if (count <= 8) return { eventTypes: Array.from({ length: count }, draw) };
  // One bit per ticket, in settlement order. A set bit represents Raid.
  const bytes = Buffer.alloc(Math.ceil(count / 8));
  for (let index = 0; index < count; index++) {
    if (draw() === 'RAID') bytes[index >> 3] = bytes[index >> 3]! | (1 << (index % 8));
  }
  return { eventTypeBits: bytes.toString('base64') };
}

function unpackBits(total: number, packed: string) {
  const bytes = Buffer.from(packed, 'base64');
  if (bytes.length !== Math.ceil(total / 8)) throw new Error('Invalid packed Raid assignments');
  return bytes;
}

function bitEvent(bytes: Buffer, index: number): RaidEventType {
  return bytes[index >> 3]! & (1 << (index % 8)) ? 'RAID' : 'ATTACK';
}

export function raidAssignmentAt(assignments: RaidAssignments, total: number, index: number): RaidEventType {
  if (index >= total) return 'ATTACK';
  if (assignments.eventTypeBits !== undefined) return bitEvent(unpackBits(total, assignments.eventTypeBits), index);
  return assignments.eventTypes?.[index] ?? 'ATTACK';
}

export function publicRaidAssignments<T extends RaidAssignments>(batch: T, total: number) {
  const { eventTypeBits, ...visible } = batch;
  if (eventTypeBits === undefined) return visible;
  const bytes = unpackBits(total, eventTypeBits);
  return { ...visible, eventTypes: Array.from({ length: total }, (_, index) => bitEvent(bytes, index)) };
}
