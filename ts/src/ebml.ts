export interface EbmlHeader {
  id: number;
  sizeOffset: number;
  payload: number;
  size: number | null;
}

/** Fast O(1) VINT length via clz32 (matches bitwise scan for 1..max). */
export function vintLength(first: number, max: number): number {
  if (first === 0) throw new Error('Invalid EBML header');
  const len = Math.clz32(first) - 23;
  if (len <= max) return len;
  throw new Error('Invalid EBML header');
}

/** Read an element header without inspecting its payload. An unknown size is represented by null. */
export function readEbmlHeader(data: Uint8Array, offset: number): EbmlHeader | undefined {
  const len = data.length;
  if (offset >= len) return;
  const idBytes = vintLength(data[offset], 4);
  const sizeOffset = offset + idBytes;
  if (sizeOffset >= len) return;
  let id = 0;
  for (let i = offset; i < sizeOffset; i++) id = id * 256 + data[i];

  const sizeBytes = vintLength(data[sizeOffset], 8);
  const payload = sizeOffset + sizeBytes;
  if (payload > len) return;
  const mask = (0x100 >> sizeBytes) - 1;
  let size = data[sizeOffset] & mask;
  let unknown = size === mask;
  for (let i = sizeOffset + 1; i < payload; i++) {
    const b = data[i];
    size = size * 256 + b;
    unknown &&= b === 255;
  }
  if (!unknown && !Number.isSafeInteger(size)) throw new Error('EBML size exceeds supported range');
  return { id, sizeOffset, payload, size: unknown ? null : size };
}
