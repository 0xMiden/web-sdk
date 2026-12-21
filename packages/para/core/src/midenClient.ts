import {
  hexStringToBase64,
  requireSuccessfulSignature,
} from "@getpara/web-sdk";
import type { ParaWeb, Wallet } from "@getpara/web-sdk";
import { keccak_256 as keccak256 } from "@noble/hashes/sha3.js";
import {
  accountSeedFromStr,
  evmPkToCommitment,
  fromHexSig,
  getUncompressedPublicKeyFromWallet,
  resolveEvmWallets,
  txSummaryToJson,
} from "./utils.js";
import type { MidenAccountOpts, Opts, TxSummaryJson } from "./types.js";
import type { MidenClient } from "@miden-sdk/miden-sdk";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { accountSelectionModal, signingModal } from "./modalClient.js";

export type CustomSignConfirmStep = (
  txSummaryJson: TxSummaryJson
) => Promise<unknown>;

/**
 * Creates a signing callback that routes Miden signing requests through Para.
 * Prompts the user with a modal before delegating the keccak-hashed message to Para's signer,
 * and optionally runs a custom confirmation step in between.
 */
export const signCb = (
  para: ParaWeb,
  wallet: Wallet,
  showSigningModal: boolean,
  customSignConfirmStep?: CustomSignConfirmStep
) => {
  return async (_: Uint8Array, signingInputs: Uint8Array) => {
    const { SigningInputs } = await import("@miden-sdk/miden-sdk");
    const inputs = SigningInputs.deserialize(signingInputs);
    let commitment = inputs.toCommitment().toHex().slice(2);
    const hashed = bytesToHex(keccak256(hexToBytes(commitment)));
    const txSummaryJson = txSummaryToJson(inputs.transactionSummaryPayload());
    if (showSigningModal) {
      const confirmed = await signingModal(txSummaryJson);
      if (!confirmed) {
        throw new Error("User cancelled signing");
      }
    }
    if (customSignConfirmStep) {
      await customSignConfirmStep(txSummaryJson);
    }
    console.time("Para Signing Time");
    const res = await para.signMessage({
      walletId: wallet.id,
      messageBase64: hexStringToBase64(hashed),
    });
    console.timeEnd("Para Signing Time");
    // In Para's "handoff" transaction review mode, a request that needs review
    // resolves without a signature; this throws Para's TransactionReviewRequired.
    const signature = requireSuccessfulSignature(res);
    const sig = fromHexSig(signature);
    return sig;
  };
};

/**
 * Ensures a Miden account exists for the given Para wallet public key.
 * Attempts to import an existing account for public mode before creating a new one.
 */
async function createAccount(
  client: MidenClient,
  publicKey: string,
  opts: MidenAccountOpts,
  shouldSync: boolean = true
) {
  const { AccountBuilder, AccountComponent, AccountStorageMode } =
    await import("@miden-sdk/miden-sdk");

  if (shouldSync) {
    await client.sync();
  }
  let pkc = await evmPkToCommitment(publicKey);
  // create a new account
  const accountBuilder = new AccountBuilder(
    accountSeedFromStr(opts.accountSeed) ?? new Uint8Array(32).fill(0)
  );

  // In protocol 0.15 the account type IS the storage mode (public/private visibility);
  // faucet-vs-wallet is determined by the components, not an account-type flag.
  const accountStorageMode =
    opts.storageMode === "private"
      ? AccountStorageMode.private()
      : AccountStorageMode.public();

  const account = accountBuilder
    .withAuthComponent(
      AccountComponent.createAuthComponentFromCommitment(pkc, 1)
    )
    .storageMode(accountStorageMode)
    .withBasicWalletComponent()
    .build().account;

  // If the account already exists on-chain (e.g. public), hydrate it instead of
  // recreating a “new” account with zero commitment, which causes submission to fail.
  if (opts.storageMode !== "private") {
    try {
      await client.accounts.import(account);
    } catch {
      // Import will fail for non-existent accounts; fall through to creation path.
    }
  }

  // check if account exists locally after the import attempt
  const existing = await client.accounts.get(account.id());
  if (!existing) {
    await client.accounts.insert({ account });
  }
  if (shouldSync) {
    await client.sync();
  }
  return account.id().toString();
}

const NOTE_TRANSPORT_URLS = {
  mainnet: "https://transport.mainnet.miden.io",
  devnet: "https://transport.devnet.miden.io",
  testnet: "https://transport.miden.io",
};

const RPC_HOST_NETWORKS: Record<string, "mainnet" | "devnet"> = {
  "rpc.mainnet.miden.io": "mainnet",
  "rpc.devnet.miden.io": "devnet",
};

/**
 * The note transport of the network `endpoint` names, used when no
 * `noteTransportUrl` is given. `endpoint` names a network as a `mainnet`,
 * `devnet` or `testnet` shorthand, or as the URL of that network's RPC. Any
 * other endpoint, including a proxied or relative endpoint such as
 * `"/rpc.Api"`, keeps the testnet transport. Set `noteTransportUrl` explicitly
 * when such an endpoint targets another network.
 */
function defaultNoteTransportUrl(endpoint?: string): string {
  const normalized = endpoint?.trim().toLowerCase();
  if (!normalized) {
    return NOTE_TRANSPORT_URLS.testnet;
  }
  if (normalized === "mainnet" || normalized === "devnet") {
    return NOTE_TRANSPORT_URLS[normalized];
  }
  let host: string;
  try {
    host = new URL(normalized).hostname;
  } catch {
    return NOTE_TRANSPORT_URLS.testnet;
  }
  const network = RPC_HOST_NETWORKS[host];
  return network ? NOTE_TRANSPORT_URLS[network] : NOTE_TRANSPORT_URLS.testnet;
}

/**
 * Builds a MidenClient wired to Para wallets and ensures an account exists for the user.
 * Filters to EVM wallets, prompts for selection, creates the client, and
 * hydrates or creates the corresponding Miden account before returning the client + account id.
 */
export async function createParaMidenClient(
  para: ParaWeb,
  wallets: Wallet[],
  opts: Opts,
  showSigningModal: boolean = true,
  customSignConfirmStep?: CustomSignConfirmStep
) {
  const evmWallets = resolveEvmWallets(para, wallets);

  if (!evmWallets?.length) {
    throw new Error("No EVM wallets provided");
  }

  const accountKeys = await Promise.all(
    evmWallets.map((w) => getUncompressedPublicKeyFromWallet(para, w))
  );
  const selectedIndex = await accountSelectionModal(accountKeys);
  const wallet = evmWallets[selectedIndex] ?? evmWallets[0];
  const publicKey = accountKeys[selectedIndex] ?? accountKeys[0];

  const { MidenClient } = await import("@miden-sdk/miden-sdk");
  if (opts.storageMode === "private" && !opts.accountSeed) {
    throw new Error("accountSeed is required when using private storage mode");
  }
  const signCallback = signCb(
    para,
    wallet,
    showSigningModal,
    customSignConfirmStep
  );
  const noteTransportUrl =
    opts.noteTransportUrl ||
    opts.nodeTransportUrl ||
    defaultNoteTransportUrl(opts.endpoint);

  const shouldSync = opts.autoSync ?? true;
  const seed = accountSeedFromStr(opts.seed);
  const client = await MidenClient.create({
    ...(opts.endpoint ? { rpcUrl: opts.endpoint } : {}),
    noteTransportUrl,
    ...(seed !== undefined ? { seed } : {}),
    keystore: {
      getKey: async () => undefined,
      // Keys handed here would be lost: this client has no store for them.
      insertKey: async () => {
        throw new Error(
          "This client only signs with the Para wallet key; create other accounts with a separate MidenClient"
        );
      },
      sign: signCallback,
    },
    ...(opts.callbackTimeoutMs !== undefined
      ? { callbackTimeoutMs: opts.callbackTimeoutMs }
      : {}),
    // createAccount owns startup syncing so default creation does not sync back-to-back.
    autoSync: false,
    ...(opts.proverUrl !== undefined ? { proverUrl: opts.proverUrl } : {}),
    ...(opts.storeName !== undefined ? { storeName: opts.storeName } : {}),
  });

  let accountId: string;
  try {
    accountId = await createAccount(
      client,
      publicKey,
      opts as MidenAccountOpts,
      shouldSync
    );
  } catch (error) {
    // Never handed to the caller, so nothing else would terminate it.
    client.terminate();
    throw error;
  }

  return { client, accountId };
}
