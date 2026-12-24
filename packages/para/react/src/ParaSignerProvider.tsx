import "@getpara/react-sdk-lite/styles.css";
import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  useRef,
  createContext,
  useContext,
  type ReactNode,
} from "react";
import { ParaWeb, Environment, type Wallet } from "@getpara/web-sdk";
import {
  ParaProvider,
  useClient,
  useAccount as useParaAccount,
  useModal,
  useLogout,
  type ParaProviderProps,
} from "@getpara/react-sdk-lite";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  SignerContext,
  type SignerContextValue,
  type SignerAccountConfig,
} from "@miden-sdk/react";

import {
  evmPkToCommitment,
  getUncompressedPublicKeyFromWallet,
  resolveEvmWallets,
  signCb as createSignCb,
  type CustomSignConfirmStep,
} from "@miden-sdk/para";

// Re-export Para hooks for convenience
export { useModal, useLogout } from "@getpara/react-sdk-lite";

const defaultQueryClient = new QueryClient();

// PARA SIGNER PROVIDER
// ================================================================================================

/** Environment string values accepted by ParaSignerProvider */
/** @public */
export type ParaEnvironment =
  | "BETA"
  | "PROD"
  | "SANDBOX"
  | "DEV"
  | "DEVELOPMENT"
  | "PRODUCTION";

/**
 * Convert environment string to Environment enum value.
 * Handles the mapping safely for both ESM and CJS environments.
 */
function getEnvironmentValue(env: ParaEnvironment): Environment {
  // Para 3.x Environment includes DEVELOPMENT/PRODUCTION aliases; older
  // mocks (and 2.x) do not, so map those before looking up.
  const normalizedEnv =
    env === "DEVELOPMENT" ? "BETA" : env === "PRODUCTION" ? "PROD" : env;

  if (Environment && typeof Environment === "object") {
    const direct = Environment[env as keyof typeof Environment];
    if (direct !== undefined) return direct;
    const value = Environment[normalizedEnv as keyof typeof Environment];
    if (value !== undefined) return value;
  }

  return normalizedEnv as unknown as Environment;
}

export interface ParaSignerProviderProps {
  children: ReactNode;
  /** Para API key */
  apiKey: string;
  /** Para environment (BETA, PROD, SANDBOX, DEV, DEVELOPMENT, PRODUCTION) */
  environment: ParaEnvironment;
  /** App name displayed in Para modal */
  appName?: string;
  /** Whether to show the signing modal for transaction confirmation */
  showSigningModal?: boolean;
  /** Custom sign confirmation step callback */
  customSignConfirmStep?: CustomSignConfirmStep;
  /**
   * Optional custom QueryClient instance for React Query.
   * If not provided, a default instance is used internally.
   */
  queryClient?: QueryClient;
  /**
   * Advanced: Additional config to pass to ParaProvider.
   * Use this for customizing OAuth methods, external wallets, etc.
   */
  paraProviderConfig?: Partial<
    Omit<ParaProviderProps<any, any>, "children" | "paraClientConfig">
  >;
  /** Optional custom account components to include in the account (e.g. from a compiled .masp package) */
  customComponents?: SignerAccountConfig["customComponents"];
  /** Optional account ID to import instead of creating a new account */
  importAccountId?: string;
}

/**
 * Para-specific extras exposed via useParaSigner hook.
 */
export interface ParaSignerExtras {
  /** Para client instance */
  para: ParaWeb;
  /** Connected wallet (null if not connected) */
  wallet: Wallet | null;
}

const ParaSignerExtrasContext = createContext<ParaSignerExtras | null>(null);

/**
 * ParaSignerProvider wraps MidenProvider to enable Para wallet signing.
 * Includes ParaProvider internally, so you don't need to wrap with it separately.
 *
 * @example
 * ```tsx
 * <ParaSignerProvider apiKey="your-api-key" environment="BETA" appName="My App">
 *   <MidenProvider config={{ rpcUrl: "testnet" }}>
 *     <App />
 *   </MidenProvider>
 * </ParaSignerProvider>
 * ```
 */
export function ParaSignerProvider({
  children,
  apiKey,
  environment,
  appName = "Miden App",
  showSigningModal = true,
  customSignConfirmStep,
  queryClient,
  paraProviderConfig,
  customComponents,
  importAccountId,
}: ParaSignerProviderProps) {
  // ParaProvider creates a new Para client, and reloads its preload iframe,
  // whenever the paraClientConfig object changes identity, so both objects
  // keep their identity until their inputs change.
  const paraClientConfig = useMemo(
    () => ({ env: getEnvironmentValue(environment), apiKey }),
    [environment, apiKey]
  );
  const config = useMemo(() => ({ appName }), [appName]);

  return (
    <QueryClientProvider client={queryClient ?? defaultQueryClient}>
      <ParaProvider
        paraClientConfig={paraClientConfig}
        config={config}
        {...paraProviderConfig}
      >
        <ParaSignerProviderInner
          showSigningModal={showSigningModal}
          customSignConfirmStep={customSignConfirmStep}
          customComponents={customComponents}
          importAccountId={importAccountId}
        >
          {children}
        </ParaSignerProviderInner>
      </ParaProvider>
    </QueryClientProvider>
  );
}

/**
 * Inner component that has access to ParaProvider context (useModal, etc.)
 */
function ParaSignerProviderInner({
  children,
  showSigningModal = true,
  customSignConfirmStep,
  customComponents,
  importAccountId,
}: Pick<
  ParaSignerProviderProps,
  | "children"
  | "showSigningModal"
  | "customSignConfirmStep"
  | "customComponents"
  | "importAccountId"
>) {
  // Access Para modal from ParaProvider.
  // Store in refs to avoid re-render loops (these hooks return new objects each render).
  const { openModal, closeModal } = useModal();
  const { logoutAsync } = useLogout();
  const openModalRef = useRef(openModal);
  const closeModalRef = useRef(closeModal);
  const logoutAsyncRef = useRef(logoutAsync);
  useEffect(() => {
    openModalRef.current = openModal;
  }, [openModal]);
  useEffect(() => {
    closeModalRef.current = closeModal;
  }, [closeModal]);
  useEffect(() => {
    logoutAsyncRef.current = logoutAsync;
  }, [logoutAsync]);

  // Get the Para client from ParaProvider context (avoids creating a duplicate instance).
  // Store in a ref so downstream effects don't re-fire when the hook returns a new wrapper.
  const para = useClient()!;
  const paraRef = useRef(para);
  useEffect(() => {
    paraRef.current = para;
  }, [para]);

  // Keep props in refs so buildContext doesn't re-run when parent re-renders with new closures.
  // Sync in useLayoutEffect so descendant useEffect calls and flushSync callers on the same
  // commit observe the new props without leaking uncommitted concurrent renders. A synchronous
  // call from a descendant useLayoutEffect still runs before this parent useLayoutEffect.
  const showSigningModalRef = useRef(showSigningModal);
  const customSignConfirmStepRef = useRef(customSignConfirmStep);
  useLayoutEffect(() => {
    showSigningModalRef.current = showSigningModal;
  }, [showSigningModal]);
  useLayoutEffect(() => {
    customSignConfirmStepRef.current = customSignConfirmStep;
  }, [customSignConfirmStep]);

  // Use Para SDK's reactive useAccount() hook to detect login state.
  // This subscribes to the internal state machine instead of polling isFullyLoggedIn().
  const { isConnected: paraIsConnected, embedded } = useParaAccount();
  const evmWallets = embedded?.wallets?.filter((w) => w.type === "EVM") ?? [];
  const wallet =
    evmWallets.length > 0 ? (evmWallets[0] as unknown as Wallet) : null;
  const isConnected = paraIsConnected && wallet !== null;
  const walletId = wallet?.id;

  // Bumped when the wallet disconnects, changes or unmounts, so a signature of
  // that session is cancelled. Keyed on the wallet id, because Para can return a
  // new object for the same wallet, and in a layout cleanup, so it takes effect
  // as soon as the change is on screen.
  const sessionRef = useRef(0);
  useLayoutEffect(
    () => () => {
      sessionRef.current += 1;
    },
    [isConnected, walletId]
  );

  // Close the modal when login is detected
  useEffect(() => {
    if (isConnected) {
      closeModalRef.current();
    }
  }, [isConnected]);

  // Connect opens the Para modal
  const connect = useCallback(async () => {
    openModalRef.current();
  }, []);

  // Disconnect logs out from Para
  const disconnect = useCallback(async () => {
    await logoutAsyncRef.current();
    await paraRef.current.logout();
  }, []);

  // Build signer context (includes connect/disconnect for unified useSigner hook).
  // Only depends on isConnected and wallet — everything else is accessed via refs
  // so that MidenProvider doesn't see a new context object on every poll cycle.
  //
  // IMPORTANT: initialise with a disconnected placeholder (isConnected:false) rather
  // than null.  When signerContext is null MidenProvider creates a local-keystore
  // client whose auto-sync accesses the WASM module; our buildContext also touches
  // WASM (evmPkToCommitment / AccountStorageMode) → concurrent WASM access → crash.
  // A {isConnected:false} context makes MidenProvider's init effect return early
  // without creating any client, keeping the WASM module free for buildContext.
  const disconnectedCtx = useRef<SignerContextValue>({
    signCb: async () => {
      throw new Error("Para wallet not connected");
    },
    accountConfig: null as any,
    storeName: "",
    name: "Para",
    isConnected: false,
    connect,
    disconnect,
  });
  const [signerState, setSignerState] = useState<{
    walletId: string;
    session: number;
    value: SignerContextValue;
  } | null>(null);
  const signerContext =
    isConnected && walletId !== undefined && signerState?.walletId === walletId
      ? signerState.value
      : disconnectedCtx.current;

  useLayoutEffect(() => {
    setSignerState((prev) =>
      prev && prev.session !== sessionRef.current ? null : prev
    );
  }, [isConnected, walletId]);

  useEffect(() => {
    let cancelled = false;
    const session = sessionRef.current;
    const isCancelled = () => cancelled || sessionRef.current !== session;
    const assertSessionActive = () => {
      if (sessionRef.current !== session) {
        throw new Error("Signing cancelled");
      }
    };

    async function buildContext() {
      if (isCancelled()) return;
      if (!isConnected || !wallet) {
        setSignerState(null);
        return;
      }

      try {
        // Connected - build full context with signing capability
        const p = paraRef.current;
        const signingWallet = resolveEvmWallets(p, [wallet])[0] ?? wallet;
        const publicKey = await getUncompressedPublicKeyFromWallet(
          p,
          signingWallet
        );
        if (isCancelled()) return;
        if (!publicKey) throw new Error("Failed to get public key from wallet");
        const commitment = await evmPkToCommitment(publicKey);
        if (isCancelled()) return;

        // Serialize the commitment Word to Uint8Array for SignerAccountConfig
        const commitmentBytes = commitment.serialize();

        // Built per signature: this context outlives prop changes, so the
        // confirmation props are read when signing, not when connecting.
        const signCallback: SignerContextValue["signCb"] = async (
          pubKey,
          signingInputs
        ) => {
          assertSessionActive();
          const confirmStep = customSignConfirmStepRef.current;
          const signature = await createSignCb(
            p,
            signingWallet,
            showSigningModalRef.current,
            // Runs last before Para signs, so the session is checked again after
            // the built-in modal and after the app's own step.
            async (txSummaryJson) => {
              assertSessionActive();
              await confirmStep?.(txSummaryJson);
              assertSessionActive();
            }
          )(pubKey, signingInputs);
          assertSessionActive();
          return signature;
        };

        const { AccountStorageMode } = await import("@miden-sdk/miden-sdk");

        if (!isCancelled()) {
          setSignerState({
            walletId: wallet.id,
            session,
            value: {
              signCb: signCallback,
              accountConfig: {
                publicKeyCommitment: commitmentBytes,
                storageMode: AccountStorageMode.public(),
                ...(customComponents?.length ? { customComponents } : {}),
                ...(importAccountId ? { importAccountId } : {}),
              },
              storeName: `para_${wallet.id}`,
              name: "Para",
              isConnected: true,
              connect,
              disconnect,
            },
          });
        }
      } catch (error) {
        if (!isCancelled()) {
          console.error("Failed to build Para signer context:", error);
          sessionRef.current += 1;
          setSignerState(null);
        }
      }
    }

    buildContext();
    return () => {
      cancelled = true;
    };
  }, [isConnected, wallet, connect, disconnect]);

  return (
    <ParaSignerExtrasContext.Provider value={{ para, wallet }}>
      <SignerContext.Provider value={signerContext}>
        {children}
      </SignerContext.Provider>
    </ParaSignerExtrasContext.Provider>
  );
}

/**
 * Hook for Para-specific extras beyond the unified useSigner interface.
 * Use this to access the Para client or wallet details directly.
 *
 * @example
 * ```tsx
 * const { para, wallet, isConnected } = useParaSigner();
 * ```
 */
export function useParaSigner(): ParaSignerExtras & { isConnected: boolean } {
  const extras = useContext(ParaSignerExtrasContext);
  const signer = useContext(SignerContext);
  if (!extras) {
    throw new Error("useParaSigner must be used within ParaSignerProvider");
  }
  return { ...extras, isConnected: signer?.isConnected ?? false };
}
