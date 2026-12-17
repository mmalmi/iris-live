import { cid, encodeTreeNode, encryptionMode, encryptObject, fixedChunker, LinkType, type Link } from '@hashtree/core';
import type { LiveCid, LiveHashTree, LiveStreamWriter } from './types.js';

const BLOCK_BYTES = 128 * 1024;
const LINKS_PER_NODE = 64;

/** One append-only Hashtree file. Published media blocks stay reusable at every later checkpoint. */
export class LiveRecordingFile {
  private tail: LiveStreamWriter;
  private levels: Link[][] = [];
  private committedBytes = 0;
  private committedChunks = 0;
  private root: LiveCid | null = null;

  constructor(private readonly tree: Pick<LiveHashTree, 'createStream' | 'putBlob'>) {
    this.tail = this.newTail();
  }

  private newTail() {
    return this.tree.createStream({ chunker: fixedChunker(BLOCK_BYTES) });
  }

  get stats(): { chunks: number; buffered: number; totalSize: number } {
    const { chunks, buffered, totalSize } = this.tail.stats;
    return { chunks: this.committedChunks + chunks, buffered, totalSize: this.committedBytes + totalSize };
  }

  append(bytes: Uint8Array): Promise<void> {
    return this.tail.append(bytes);
  }

  private async group(links: Link[]): Promise<Link> {
    if (links.length === 1) return links[0];
    const data = encodeTreeNode({ type: LinkType.File, links });
    const { ciphertext, key } = await encryptObject(data, encryptionMode(links[0].key!));
    const hash = await this.tree.putBlob(ciphertext);
    let size = 0;
    for (let i = 0; i < links.length; i++) size += links[i].size;
    return { hash, key, type: LinkType.File, size };
  }

  async checkpoint(): Promise<LiveCid | null> {
    if (!this.tail.stats.totalSize) return this.root;
    const { hash, key, size } = await this.tail.finalize();
    const chunks = this.tail.stats.chunks;
    let link: Link = { hash, key, size, type: chunks === 1 ? LinkType.Blob : LinkType.File };
    const levels = new Array<Link[]>(this.levels.length);
    for (let i = 0; i < this.levels.length; i++) {
      levels[i] = this.levels[i].length > 0 ? this.levels[i].slice() : [];
    }
    let depth = 0;
    while (true) {
      const level = levels[depth] ?? (levels[depth] = []);
      level.push(link);
      if (level.length < LINKS_PER_NODE) break;
      link = await this.group(level);
      levels[depth++] = [];
    }

    let tip: Link | undefined;
    for (let i = 0; i < levels.length; i++) {
      const level = levels[i];
      if (level.length) tip = await this.group(tip ? [...level, tip] : level);
    }
    const root = cid(tip!.hash, tip!.key);
    this.levels = levels;
    this.committedBytes += size;
    this.committedChunks += chunks;
    this.tail = this.newTail();
    this.root = root;
    return root;
  }

  clear(): void {
    this.tail.clear();
    this.levels = [];
    this.committedBytes = this.committedChunks = 0;
    this.root = null;
  }
}
