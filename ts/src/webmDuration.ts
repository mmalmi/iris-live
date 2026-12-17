import type { LiveCid, LiveHashTree } from './types.js';
import { readEbmlHeader } from './ebml.js';

export interface WebmDurationSlot {
  offset: number;
  timestampScale: number;
  floatBytes: 4 | 8;
}

// Void (ID EC, 9 payload bytes) takes the same 11 bytes as a float64 Duration.
const placeholder = Uint8Array.of(0xec, 0x89, 0, 0, 0, 0, 0, 0, 0, 0, 0);

/** Reserve space in a live WebM before publishing any offsets. Indexed files keep their original layout. */
export function reserveWebmDuration(bytes: Uint8Array): { bytes: Uint8Array; duration?: WebmDurationSlot } {
  try {
    const header = readEbmlHeader(bytes, 0);
    if (header?.id !== 0x1a45dfa3 || header.size === null) return { bytes };
    const segment = readEbmlHeader(bytes, header.payload + header.size);
    if (segment?.id !== 0x18538067 || segment.size !== null) return { bytes };
    let info = readEbmlHeader(bytes, segment.payload);
    while (info?.id === 0xec && info.size !== null) {
      info = readEbmlHeader(bytes, info.payload + info.size);
    }
    if (info?.id !== 0x1549a966 || info.size === null) return { bytes };
    const end = info.payload + info.size;
    if (end > bytes.length) return { bytes };
    let timestampScale = 1_000_000;
    let existing: { offset: number; floatBytes: 4 | 8 } | undefined;
    for (let at = info.payload; at < end;) {
      const field = readEbmlHeader(bytes, at);
      if (!field || field.size === null || field.payload + field.size > end) return { bytes };
      if (field.id === 0xbf) return { bytes };
      if (field.id === 0x4489) {
        if (field.size !== 4 && field.size !== 8) return { bytes };
        const view = new DataView(bytes.buffer, bytes.byteOffset + field.payload, field.size);
        const value = field.size === 4 ? view.getFloat32(0) : view.getFloat64(0);
        if (value !== 0 && value !== 1) return { bytes };
        if (field.payload - at !== 3) return { bytes };
        existing = { offset: at, floatBytes: field.size };
      }
      if (field.id === 0x2ad7b1) {
        timestampScale = 0;
        for (let i = field.payload; i < field.payload + field.size; i++) {
          timestampScale = timestampScale * 256 + bytes[i];
        }
        if (!Number.isSafeInteger(timestampScale) || timestampScale <= 0) return { bytes };
      }
      at = field.payload + field.size;
    }

    if (existing) {
      const result = bytes.slice();
      result.set([0xec, 0x80 | (existing.floatBytes + 1)], existing.offset);
      result.fill(0, existing.offset + 2, existing.offset + 3 + existing.floatBytes);
      return { bytes: result, duration: { ...existing, timestampScale } };
    }

    const newSize = info.size + placeholder.length;
    let width = info.payload - info.sizeOffset;
    while (newSize >= 2 ** (width * 7) - 1) width++;
    const extraWidth = width - (info.payload - info.sizeOffset);
    const result = new Uint8Array(bytes.length + extraWidth + placeholder.length);
    result.set(bytes.subarray(0, info.sizeOffset));
    let value = newSize;
    for (let i = width - 1; i >= 0; i--) {
      result[info.sizeOffset + i] = value % 256;
      value = Math.floor(value / 256);
    }
    result[info.sizeOffset] |= 0x100 >> width;
    result.set(bytes.subarray(info.payload, end), info.payload + extraWidth);
    const offset = end + extraWidth;
    result.set(placeholder, offset);
    result.set(bytes.subarray(end), offset + placeholder.length);
    return { bytes: result, duration: { offset, timestampScale, floatBytes: 8 } };
  } catch {
    return { bytes };
  }
}

/** Encode the archived EBML Duration element bytes to patch at `slot.offset`. */
export function encodeWebmDurationPatch(slot: WebmDurationSlot, durationMs: number): Uint8Array {
  const field = new Uint8Array(3 + slot.floatBytes);
  field[0] = 0x44;
  field[1] = 0x89;
  field[2] = 0x80 | slot.floatBytes;
  const ticks = Math.max(1, durationMs) * 1_000_000 / slot.timestampScale;
  const view = new DataView(field.buffer);
  if (slot.floatBytes === 4) view.setFloat32(3, ticks);
  else view.setFloat64(3, ticks);
  return field;
}

/** Update only the archived header. The live and archived files retain identical media offsets. */
export function finishWebmDuration(tree: Pick<LiveHashTree, 'writeAt'>, file: LiveCid, slot: WebmDurationSlot, durationMs: number): Promise<LiveCid> {
  return tree.writeAt(file, slot.offset, encodeWebmDurationPatch(slot, durationMs));
}
