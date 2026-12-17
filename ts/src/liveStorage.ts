import { BlossomStore, LinkType, toHex } from '@hashtree/core';
import type { LiveBlossomSigner, LiveCid, LiveHash, LiveHashTree } from './types.js';

const UPLOAD_CONCURRENCY = 8;

/** A local put can return before its background upload. Confirm the new encrypted
 * branches before advertising a checkpoint. Sealed subtrees stay confirmed. */
export class LiveStorage {
  private confirmed = new Map<string, boolean>();
  private readonly upload: BlossomStore;
  private readonly normalizedWriters: string[];

  constructor(
    readonly writers: string[],
    private tree: Pick<LiveHashTree, 'getTreeNode' | 'getBlob'>,
    sign: LiveBlossomSigner,
  ) {
    this.normalizedWriters = writers.map(url => url.replace(/\/+$/, ''));
    this.upload = new BlossomStore({
      servers: writers.map(url => ({ url, read: false, write: true })),
      signer: sign,
      skipExistenceCheck: true,
      putTimeoutMs: 20_000,
      maxConcurrentWrites: UPLOAD_CONCURRENCY,
    });
  }

  private remember(hex: string, complete: boolean) {
    this.confirmed.delete(hex);
    this.confirmed.set(hex, complete);
    if (this.confirmed.size > 8192) this.confirmed.delete(this.confirmed.keys().next().value!);
  }

  private async headExists(baseUrl: string, hex: string, signal: AbortSignal): Promise<boolean> {
    try {
      const response = await fetch(`${baseUrl}/${hex}.bin`, {
        method: 'HEAD', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]),
      });
      return response.ok;
    } catch {
      signal.throwIfAborted();
      return false;
    }
  }

  private async alreadyUploaded(hex: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    if (this.normalizedWriters.length === 0) return false;
    if (this.normalizedWriters.length === 1) {
      return this.headExists(this.normalizedWriters[0], hex, signal);
    }
    // Probe all configured writers concurrently and stop slower probes as soon as one confirms.
    const probe = new AbortController();
    const combined = AbortSignal.any([signal, probe.signal]);
    try {
      return await new Promise<boolean>((resolve, reject) => {
        let remaining = this.normalizedWriters.length;
        for (const baseUrl of this.normalizedWriters) {
          void this.headExists(baseUrl, hex, combined).then(ok => {
            if (ok) {
              probe.abort();
              resolve(true);
            } else if (--remaining === 0) {
              resolve(false);
            }
          }, error => {
            if (signal.aborted) {
              probe.abort();
              reject(error);
            } else if (--remaining === 0) {
              resolve(false);
            }
          });
        }
      });
    } finally {
      probe.abort();
    }
  }

  async ensure(root: LiveCid, signal: AbortSignal, progress?: (done: number, total: number) => void): Promise<void> {
    const visited = new Set<string>();
    const pending: LiveHash[] = [];
    let frontier: { cid: LiveCid; type: number }[] = [{ cid: root, type: LinkType.Dir }];
    while (frontier.length) {
      signal.throwIfAborted();
      const toExpand: LiveCid[] = [];
      for (const item of frontier) {
        const hex = toHex(item.cid.hash);
        if (visited.has(hex)) continue;
        visited.add(hex);
        if (this.confirmed.get(hex) === true) { this.remember(hex, true); continue; }
        if (!this.confirmed.has(hex)) pending.push(item.cid.hash);
        if (item.type !== LinkType.Blob) toExpand.push(item.cid);
      }
      if (!toExpand.length) break;
      const nodes = await Promise.all(toExpand.map(nodeCid => this.tree.getTreeNode(nodeCid)));
      const next: { cid: LiveCid; type: number }[] = [];
      for (const node of nodes) {
        for (const link of node?.links ?? []) next.push({ cid: link, type: link.type });
      }
      frontier = next;
    }

    let cursor = 0, done = 0;
    progress?.(done, pending.length);
    const confirm = async () => {
      while (cursor < pending.length) {
        signal.throwIfAborted();
        const hash = pending[cursor++];
        const hex = toHex(hash);
        if (!await this.alreadyUploaded(hex, signal)) {
          // Upload this missing ciphertext directly. A recursive worker push
          // repeats the availability check and can wait up to ten minutes.
          const bytes = await this.tree.getBlob(hash);
          if (!bytes) throw new Error('Missing local recording block.');
          signal.throwIfAborted();
          await this.upload.put(hash, bytes);
        }
        this.remember(hex, false);
        progress?.(++done, pending.length);
      }
    };
    const workers = Array.from({ length: Math.min(UPLOAD_CONCURRENCY, pending.length) }, () => confirm().catch(error => {
      cursor = pending.length; // Let dispatched writes finish and keep their receipts for a retry.
      throw error;
    }));
    const settled = await Promise.allSettled(workers);
    const failure = settled.find(result => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
    for (const hex of visited) this.remember(hex, true);
  }
}
