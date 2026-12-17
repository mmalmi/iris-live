export type LiveHash = Uint8Array;

export interface LiveCid {
  hash: LiveHash;
  key?: Uint8Array;
}

export interface LiveLink {
  hash: LiveHash;
  name?: string;
  size: number;
  key?: Uint8Array;
  type: number;
  meta?: Record<string, unknown>;
}

export interface LiveTreeNode {
  type: number;
  links: LiveLink[];
}

export interface LiveDirEntry {
  name: string;
  cid: LiveCid;
  size: number;
  type: number;
  meta?: Record<string, unknown>;
}

export interface LiveStore {
  put(hash: LiveHash, data: Uint8Array): Promise<boolean>;
  get(hash: LiveHash): Promise<Uint8Array | null>;
  has(hash: LiveHash): Promise<boolean>;
  delete(hash: LiveHash): Promise<boolean>;
}

export interface LiveBlossomAuthEvent {
  kind: number;
  created_at: number;
  content: string;
  tags: string[][];
  pubkey: string;
  id: string;
  sig: string;
}

export type LiveBlossomSigner = (event: {
  kind: 24242;
  created_at: number;
  content: string;
  tags: string[][];
}) => Promise<LiveBlossomAuthEvent>;

export interface LiveStreamWriter {
  readonly stats: {
    chunks: number;
    buffered: number;
    totalSize: number;
  };
  append(data: Uint8Array): Promise<void>;
  finalize(): Promise<{ hash: LiveHash; key?: Uint8Array; size: number }>;
  clear(): void;
}

export interface LiveHashTree {
  putBlob(data: Uint8Array): Promise<LiveHash>;
  getBlob(hash: LiveHash): Promise<Uint8Array | null>;
  putFile(data: Uint8Array, options?: { unencrypted?: boolean }): Promise<{ cid: LiveCid; size: number }>;
  putDirectory(entries: LiveDirEntry[], options?: { unencrypted?: boolean }): Promise<{ cid: LiveCid; size: number }>;
  getTreeNode(id: LiveCid): Promise<LiveTreeNode | null>;
  writeAt(fileCid: LiveCid, offset: number, data: Uint8Array): Promise<LiveCid>;
  createStream(options?: { unencrypted?: boolean; chunker?: (chunkIndex: number) => number }): LiveStreamWriter;
}
