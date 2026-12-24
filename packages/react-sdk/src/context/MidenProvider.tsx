import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useCallback,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { WasmWebClient as WebClient, MidenClient } from "@miden-sdk/miden-sdk";
import { useMidenStore } from "../store/MidenStore";
import { captureClientReadGuard } from "../store/clientReadGuard";
import type { MidenConfig } from "../types";
import { DEFAULTS } from "../types";
import { AsyncLock } from "../utils/asyncLock";
import { resolveRpcUrl } from "../utils/network";
import { resolveTransactionProver } from "../utils/prover";
import { useSigner } from "./SignerContext";
import { initializeSignerAccount } from "../utils/signerAccount";
import { LocalStoreContext } from "./LocalStoreContext";

interface MidenContextValue {
  midenClient: MidenClient | null;
  client: WebClient | null;
  isReady: boolean;
  isInitializing: boolean;
  error: Error | null;
  sync: () => Promise<void>;
  runExclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  prover: ReturnType<typeof resolveTransactionProver>;
  /** Whether MidenProvider has an ancestor signer provider. */
  hasSigner: boolean;
  /** Account ID from signer (only set when using external signer) */
  signerAccountId: string | null;
  /**
   * Store name of the committed signer client. Sessions use
   * `${storagePrefix}:${clientStoreName}:accountId` and `:ready`, never the plain
   * keys. Signer selection alone does not change it; local clients use null.
   */
  clientStoreName: string | null;
  /** Whether the external signer is connected (null = no signer provider) */
  signerConnected: boolean | null;
}

const MidenContext = createContext<MidenContextValue | null>(null);

interface MidenProviderProps {
  children: ReactNode;
  /**
   * Client configuration. Keep its identity stable: define it outside the
   * component, or memoize it with `useMemo` when the component that renders
   * `MidenProvider` re-renders. Without a signer provider, each new `config`
   * object makes `MidenProvider` re-create its client and leave the replaced
   * one running.
   */
  config?: MidenConfig;
  /** Custom loading component shown during WASM initialization */
  loadingComponent?: ReactNode;
  /** Custom error component shown if initialization fails */
  errorComponent?: ReactNode | ((error: Error) => ReactNode);
}

// Stable identity for the default config. An inline `{}` default would produce
// a new object on every render, invalidating the `resolvedConfig` memo below
// and re-running the init effect (and rebuilding the WebClient) on every
// store update.
const EMPTY_CONFIG: MidenConfig = {};

export function MidenProvider({
  children,
  config = EMPTY_CONFIG,
  loadingComponent,
  errorComponent,
}: MidenProviderProps) {
  const {
    client: committedClient,
    clientStoreName,
    clientLocalStoreName,
    isReady: isCommittedClientReady,
    isInitializing,
    initError,
    signerConnected,
    setClient,
    beginInitializing,
    endInitializing,
    beginSync,
    endSync,
    setInitError,
    setConfig,
    setSyncState,
    setSignerConnected,
  } = useMidenStore();

  const syncIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const isInitializedRef = useRef(false);
  const clientLockRef = useRef(new AsyncLock());
  // Reuse only a client whose signing callback reads this mount's ref.
  const signerClientRef = useRef<WebClient | null>(null);

  // Ref to hold the latest signCb so it can be hot-swapped on the WebClient
  const signCbRef = useRef<
    | ((pubKey: Uint8Array, signingInputs: Uint8Array) => Promise<Uint8Array>)
    | null
  >(null);

  // Detect signer from context (null if no signer provider above)
  const signerContext = useSigner();
  const [signerAccountId, setSignerAccountId] = useState<string | null>(null);

  const resolvedConfig = useMemo(
    () => ({
      ...config,
      rpcUrl: resolveRpcUrl(config.rpcUrl),
    }),
    [config]
  );
  const localStoreName = resolvedConfig.storeName ?? null;
  const isLocalStorePending =
    signerContext === null &&
    (localStoreName !== clientLocalStoreName ||
      (localStoreName !== null && !isInitializedRef.current));
  const isWorkspaceTransitionPending =
    isLocalStorePending ||
    (signerContext?.isConnected === true && clientLocalStoreName !== null);
  const client = isWorkspaceTransitionPending ? null : committedClient;
  const isReady = !isWorkspaceTransitionPending && isCommittedClientReady;
  // Resolving a prover constructs WASM objects (TransactionProver), which
  // is only safe after the WASM module has initialized. On the lazy
  // entries no top-level await precedes first render, so resolving in a
  // render-time useMemo crashes with `__wbindgen_malloc` undefined before
  // the provider's own init effect ever runs. Resolve as state gated on
  // `isReady` instead — by then the WebClient exists, so WASM is up.
  const [defaultProver, setDefaultProver] =
    useState<ReturnType<typeof resolveTransactionProver>>(null);
  useEffect(() => {
    if (!isReady) {
      setDefaultProver(null);
      return;
    }
    setDefaultProver(resolveTransactionProver(resolvedConfig));
  }, [
    isReady,
    resolvedConfig.prover,
    resolvedConfig.proverTimeoutMs,
    resolvedConfig.proverUrls?.mainnet,
    resolvedConfig.proverUrls?.devnet,
    resolvedConfig.proverUrls?.testnet,
  ]);

  // Serializes custom multi-step operations against the client. The WebClient
  // already serializes each individual call, so this is for sequences that must
  // not interleave, not for single calls. Built-in hooks DO still use it: most
  // of src/hooks/ pulls it out of useMiden() and wraps its own multi-call work.
  const runExclusive = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T> =>
      clientLockRef.current.runExclusive(fn),
    []
  );

  // Sync function — the WebClient's Layer 1 (AsyncLock) and Layer 2 (Web
  // Locks) now handle concurrency internally, so we no longer wrap in
  // runExclusive here.
  const sync = useCallback(async () => {
    if (!client || !isReady) return;

    const isCurrent = captureClientReadGuard(client);
    if (useMidenStore.getState().sync.isSyncing || !isCurrent()) return;

    const syncToken = beginSync();

    try {
      const summary = await client.syncState();
      if (!isCurrent()) return;
      const syncHeight = summary.blockNum();

      setSyncState({
        syncHeight,
        lastSyncTime: Date.now(),
        error: null,
      });

      // Trigger account and note refresh after sync
      const accounts = await client.getAccounts();
      if (!isCurrent()) return;
      useMidenStore.getState().setAccounts(accounts);
    } catch (error) {
      if (!isCurrent()) return;
      setSyncState({
        error: error instanceof Error ? error : new Error(String(error)),
      });
    } finally {
      if (isCurrent()) endSync(syncToken);
    }
  }, [client, isReady, setSyncState, beginSync, endSync]);

  // Extract stable primitives from signerContext to avoid spurious effect re-runs
  // when the signer provider creates a new object reference on every render.
  const signerIsConnected = signerContext?.isConnected ?? null;
  const signerStoreName = signerContext?.storeName ?? null;
  // Stable identity for accountConfig: only re-init when the storage mode
  // actually changes. (publicKeyCommitment is a Uint8Array so we use its length
  // plus first byte as a cheap fingerprint, with the full comparison happening
  // inside initializeSignerAccount. accountType is ignored as of protocol 0.15.)
  const signerStorageMode =
    signerContext?.accountConfig?.storageMode?.toString() ?? null;

  // Keep signCbRef up to date so the wrapped callback always calls the latest signCb
  useEffect(() => {
    signCbRef.current = signerContext?.signCb ?? null;
  }, [signerContext?.signCb]);

  // Wrapped signCb that reads through the ref — this is passed to WebClient
  // so the callback can be hot-swapped without recreating the client.
  const wrappedSignCb = useCallback(
    async (
      pubKey: Uint8Array,
      signingInputs: Uint8Array
    ): Promise<Uint8Array> => {
      const cb = signCbRef.current;
      if (!cb) {
        throw new Error("Signer is disconnected. Cannot sign.");
      }
      return cb(pubKey, signingInputs);
    },
    []
  );

  // Initialize client
  useEffect(() => {
    // For local keystore mode (no signer), only initialize once
    if (signerIsConnected === null && isInitializedRef.current) return;

    // Signer exists but not connected — mark disconnected, keep client alive
    if (signerIsConnected === false) {
      const store = useMidenStore.getState();

      // Only set signerConnected if it's changing (avoid loops)
      if (store.signerConnected !== false) {
        setSignerConnected(false);
      }

      // Client stays alive — reads continue working, writes are blocked by hooks
      return;
    }

    // Signer is connected — check if we can reuse the existing client
    if (signerIsConnected === true && signerStoreName !== null) {
      const store = useMidenStore.getState();

      // Same identity reconnecting and client already exists: the wrapper the
      // client was built with reads signCbRef, which the effect above keeps current.
      if (
        store.clientStoreName === signerStoreName &&
        store.client !== null &&
        signerClientRef.current === store.client
      ) {
        setSignerConnected(true);
        return;
      }

      // A different signer or a local client needs fresh in-memory state.
      if (store.client !== null) {
        store.resetInMemoryState();
        // Also clear old client so we get a fresh one for the new identity
        setClient(null);
        setSignerAccountId(null);
      }
    } else if (signerIsConnected === null) {
      const store = useMidenStore.getState();
      if (
        store.client !== null &&
        (localStoreName !== null ||
          store.clientStoreName !== null ||
          store.clientLocalStoreName !== localStoreName)
      ) {
        store.resetInMemoryState();
        setClient(null);
        setSignerAccountId(null);
      }
    }

    let cancelled = false;

    // Wrap the entire init in runExclusive so that if the effect re-triggers
    // while a previous init is still running, the new init waits for the old
    // one to finish.  This prevents concurrent WASM access (which crashes
    // with "recursive use of an object detected").
    const initClient = async () => {
      await runExclusive(async () => {
        // Re-check cancelled after potentially waiting for the lock
        if (cancelled) return;

        const initializingToken = beginInitializing();
        setConfig(resolvedConfig);
        const generation = useMidenStore.getState().cacheGeneration;

        // The provider terminates only a client it never handed to the store
        // (a cancelled or failed init). One handed out stays alive when it is
        // replaced or the provider unmounts: a hook flow that captured it may
        // still be running.
        let unowned: WebClient | null = null;
        try {
          let webClient: WebClient;
          let midenClient: MidenClient;
          let didSignerInit = false;
          let accountId: string | null = null;

          if (signerContext && signerIsConnected === true) {
            // External keystore mode - signer provider is present and connected
            const storeName = `MidenClientDB_${signerContext.storeName}`;

            // Update the ref so wrappedSignCb uses the latest callback
            signCbRef.current = signerContext.signCb;

            webClient = await WebClient.createClientWithExternalKeystore(
              resolvedConfig.rpcUrl,
              resolvedConfig.noteTransportUrl,
              resolvedConfig.seed,
              storeName,
              signerContext.getKeyCb,
              signerContext.insertKeyCb,
              wrappedSignCb,
              undefined,
              resolvedConfig.useWorker,
              undefined,
              resolvedConfig.feeFaucetId,
              resolvedConfig.noteTransportMaxRetries,
              resolvedConfig.noteTransportRetryIntervalMs,
              resolvedConfig.callbackTimeoutMs
            );
            unowned = webClient;

            if (cancelled) return;

            // Initialize account from signer config
            // (this already syncs the client internally)
            accountId = await initializeSignerAccount(
              webClient,
              signerContext.accountConfig
            );
            if (cancelled) return;
            didSignerInit = true;
          } else {
            // No signer provider - standard local keystore
            const seed = resolvedConfig.seed as Parameters<
              typeof WebClient.createClient
            >[2];
            webClient = await WebClient.createClient(
              resolvedConfig.rpcUrl,
              resolvedConfig.noteTransportUrl,
              seed,
              resolvedConfig.storeName,
              undefined,
              resolvedConfig.useWorker,
              undefined,
              resolvedConfig.feeFaucetId,
              resolvedConfig.noteTransportMaxRetries,
              resolvedConfig.noteTransportRetryIntervalMs,
              resolvedConfig.callbackTimeoutMs
            );
            unowned = webClient;
            if (cancelled) return;
          }

          // Create MidenClient wrapper
          const MidenClient = (await import("@miden-sdk/miden-sdk")).MidenClient;
          const getWasm = MidenClient._getWasmOrThrow;
          const WebClientClass = MidenClient._WasmWebClient;
          
          if (!WebClientClass || !getWasm) {
            throw new Error(
              "MidenClient not initialized. Import from the SDK package entry point."
            );
          }

          validateCallbackTimeoutMs(resolvedConfig.callbackTimeoutMs);

          const seed = resolvedConfig.seed ? await hashSeed(resolvedConfig.seed) : undefined;
          const rpcUrl = resolveRpcUrl(resolvedConfig.rpcUrl);
          const noteTransportUrl = resolveNoteTransportUrl(resolvedConfig.noteTransportUrl);
          const useWorker = resolvedConfig.useWorker;
          
          midenClient = await MidenClient.create({
            rpcUrl: resolvedConfig.rpcUrl,
            noteTransportUrl,
            seed: resolvedConfig.seed,
            storeName: resolvedConfig.storeName,
            useWorker: resolvedConfig.useWorker,
            feeFaucetId: resolvedConfig.feeFaucetId,
            noteTransportMaxRetries: resolvedConfig.noteTransportMaxRetries,
            noteTransportRetryIntervalMs: resolvedConfig.noteTransportRetryIntervalMs,
            callbackTimeoutMs: resolvedConfig.callbackTimeoutMs,
          });

          // Initial sync BEFORE setClient — setClient atomically sets isReady=true
          // which triggers auto-sync and consumer hooks. Doing sync first avoids
          // concurrent WASM access between init sync and auto-sync.
          // Skip for signer mode: initializeSignerAccount already synced.
          if (!didSignerInit) {
            try {
              const summary = await webClient.syncState();
              if (cancelled) return;
              if (useMidenStore.getState().cacheGeneration === generation) {
                setSyncState({
                  syncHeight: summary.blockNum(),
                  lastSyncTime: Date.now(),
                });
              }
            } catch {
              // Initial sync failure is non-fatal
            }
          }

          // Load accounts before making client ready
          if (!cancelled) {
            try {
              const accounts = await webClient.getAccounts();
              // The effect's cancelled guard is this preload's stale check.
              if (cancelled) return;
              if (useMidenStore.getState().cacheGeneration === generation) {
                useMidenStore.getState().setAccounts(accounts);
              }
            } catch {
              // Non-fatal
            }
          }

          // Set client LAST — this atomically sets isReady=true and
          // isInitializing=false, which enables auto-sync and consumer hooks.
          if (!cancelled) {
            // A worker that failed during any await above fails the init, even
            // one that rejected nothing: the account preload runs on the main thread.
            const workerFailure = webClient.workerFailure;
            if (workerFailure) {
              throw workerFailure;
            }
            if (!signerContext) {
              isInitializedRef.current = true;
            }
            signerClientRef.current = didSignerInit ? webClient : null;
            setSignerAccountId(accountId);
            setClient(
              webClient,
              didSignerInit ? signerStoreName : null,
              didSignerInit ? null : localStoreName
            );
            unowned = null;
            setSignerConnected(didSignerInit ? true : null);
          }
        } catch (error) {
          if (!cancelled) {
            setInitError(
              error instanceof Error ? error : new Error(String(error))
            );
          }
        } finally {
          endInitializing(initializingToken);
          unowned?.terminate();
        }
      });
    };

    initClient();
    return () => {
      cancelled = true;
      // Reset so StrictMode mount-2 can re-init if needed.
      // The cancelled flag prevents mount-1 from setting state after cleanup,
      // and runExclusive queuing ensures mount-2 waits for any in-progress init.
      isInitializedRef.current = false;
      midenClient?.terminate();
    };
  }, [
    runExclusive,
    resolvedConfig,
    setClient,
    setConfig,
    setInitError,
    beginInitializing,
    endInitializing,
    setSyncState,
    setSignerConnected,
    signerIsConnected,
    signerStoreName,
    localStoreName,
    signerStorageMode,
    wrappedSignCb,
    // Note: signerContext is intentionally NOT a dep. We use stable primitives
    // (signerIsConnected, signerStoreName, signerStorageMode) to avoid
    // re-running when the signer provider creates a new object ref.
    // signCb changes are handled by the dedicated useEffect + signCbRef above,
    // not by this effect.
  ]);

  // Auto-sync interval
  useEffect(() => {
    if (!isReady || !client) return;

    const interval = config.autoSyncInterval ?? DEFAULTS.AUTO_SYNC_INTERVAL;
    if (interval <= 0) return;

    syncIntervalRef.current = setInterval(() => {
      if (!useMidenStore.getState().syncPaused) {
        sync();
      }
    }, interval);

    return () => {
      if (syncIntervalRef.current) {
        clearInterval(syncIntervalRef.current);
        syncIntervalRef.current = null;
      }
    };
  }, [isReady, client, config.autoSyncInterval, sync]);

  // Cross-tab state change listener (Layer 3).
  // The WebClient auto-syncs on cross-tab changes, so the in-memory Rust
  // state is already fresh. We just need to refresh the Zustand store
  // (accounts, sync metadata) so the React UI re-renders.
  // Sync coalescing in the WebClient handles rapid messages without debouncing.
  useEffect(() => {
    if (!isReady || !client) return;

    // The WebClient exposes onStateChanged when BroadcastChannel is available.
    const unsubscribe = client.onStateChanged?.(async () => {
      const isCurrent = captureClientReadGuard(client);
      if (!isCurrent()) return;
      try {
        const accounts = await client.getAccounts();
        if (!isCurrent()) return;
        useMidenStore.getState().setAccounts(accounts);
        setSyncState({ lastSyncTime: Date.now() });
      } catch {
        // Non-fatal — next explicit sync will catch up.
      }
    });

    return () => {
      unsubscribe?.();
    };
  }, [isReady, client, setSyncState]);

  // Child hooks share the outgoing cache until initialization clears it.
  if (
    (isWorkspaceTransitionPending && committedClient !== null) ||
    (isInitializing && loadingComponent)
  ) {
    return <>{loadingComponent}</>;
  }

  // Render error state when a custom component is provided.
  if (initError && errorComponent) {
    if (typeof errorComponent === "function") {
      return <>{errorComponent(initError)}</>;
    }
    return <>{errorComponent}</>;
  }

  const contextValue: MidenContextValue = {
    client,
    midenClient: midenClient,
    isReady,
    isInitializing,
    error: initError,
    sync,
    runExclusive,
    prover: defaultProver,
    signerAccountId,
    clientStoreName,
    hasSigner: signerContext !== null,
    signerConnected,
  };

  return (
    <LocalStoreContext.Provider
      value={{ clientLocalStoreName, isLocalStorePending }}
    >
      <MidenContext.Provider value={contextValue}>
        {children}
      </MidenContext.Provider>
    </LocalStoreContext.Provider>
  );
}

export function useMiden(): MidenContextValue {
  const context = useContext(MidenContext);
  if (!context) {
    throw new Error("useMiden must be used within a MidenProvider");
  }
  return context;
}

export function useMidenClient(): WebClient {
  const { client, isReady } = useMiden();
  if (!client || !isReady) {
    throw new Error(
      "Miden client is not ready. Make sure you are inside a MidenProvider and the client has initialized."
    );
  }
  return client;
}
