/** @public */
export interface MidenClientOpts {
  endpoint?: string;
  /**
   * Note transport URL. Defaults to the transport for a recognized network
   * endpoint; unknown, custom, proxied, or relative endpoints (for example,
   * "/rpc.Api") default to the testnet transport. Set this explicitly when
   * such an endpoint targets another network.
   */
  noteTransportUrl?: string;
  /**
   * @deprecated Use noteTransportUrl instead
   */
  nodeTransportUrl?: string;
  seed?: string;
  /** Optional callback timeout in milliseconds. Omitted leaves signing unlimited. */
  callbackTimeoutMs?: number;
  /** Optional prover URL. If not provided, transactions are proven locally. */
  proverUrl?: string;
  /** Optional store name. If not provided, the default store for the RPC URL is used. */
  storeName?: string;
  /** Optional auto-sync flag. If not provided, defaults to true. */
  autoSync?: boolean;
}

export type MidenAccountStorageMode = "public" | "private";

export interface MidenAccountOpts {
  accountSeed?: string;
  storageMode: MidenAccountStorageMode;
}
export type Opts = MidenClientOpts & MidenAccountOpts;

interface NoteIdAndAsset {
  id: string;
  assets: {
    assetId: string;
    amount: string;
  }[];
}

interface InputNoteSender {
  sender: string;
}

interface OutputNoteType {
  noteType: string;
}

export interface TxSummaryJson {
  inputNotes: (NoteIdAndAsset & InputNoteSender)[];
  outputNotes: (NoteIdAndAsset & OutputNoteType)[];
}
