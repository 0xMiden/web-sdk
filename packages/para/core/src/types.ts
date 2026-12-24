import type { ClientOptions } from "@miden-sdk/miden-sdk";

/** @public */
export interface MidenClientOpts {
  endpoint?: string;
  /**
   * Note transport URL. Defaults to the transport for a recognized network
   * endpoint; unknown, custom, proxied, or relative endpoints (for example,
   * `"/rpc.Api"`) default to the testnet transport. Set this explicitly when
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
  /**
   * Optional prover URL or shorthand (`"local"`, `"mainnet"`, `"devnet"`,
   * `"testnet"`). When omitted, transactions are proven locally if `endpoint`
   * is provided, or on the `"testnet"` remote prover if `endpoint` is omitted
   * (matching `MidenClient.create`).
   */
  proverUrl?: ClientOptions["proverUrl"];
  /**
   * Optional store name. When omitted, browser clients open
   * `MidenClientDB_{network_id}` derived from `endpoint` (or `"testnet"` when
   * `endpoint` is omitted). `createParaMidenClient` uses an external keystore,
   * which Node.js rejects.
   */
  storeName?: string;
  /**
   * Optional startup sync flag (default: `true`). When `true` or omitted,
   * `MidenClient.create`'s duplicate initial sync is skipped and account setup
   * syncs before import and after insert (2 syncs total). When `false`, both
   * `client.sync()` calls in account setup are skipped; public mode still runs
   * `accounts.import`, and `accounts.insert` still runs the SDK's best-effort
   * genesis pre-sync if the store is at genesis.
   */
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
