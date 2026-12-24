"use client";

import { useClient, useAccount, type Wallet } from "@getpara/react-sdk-lite";
import type { MidenClient } from "@miden-sdk/miden-sdk";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  createParaMidenClient,
  type Opts,
  type MidenAccountStorageMode,
  type CustomSignConfirmStep,
} from "@miden-sdk/para";

type ParaMidenSessionState = {
  key: string | null;
  client: MidenClient | null;
  accountId: string;
  error: string;
};

const EMPTY_SESSION: ParaMidenSessionState = {
  key: null,
  client: null,
  accountId: "",
  error: "",
};

/**
 * React hook that converts Para React SDK context into a ready-to-use MidenClient.
 * Spawns the client once a Para session with at least one EVM wallet is active,
 * and terminates it on logout, on an EVM wallet change, on a client config change
 * (`nodeUrl`, `storageMode`, the `opts` fields, `showSigningModal`, or whether
 * `customSignConfirmStep` is set), and on unmount. A new reference for `para`,
 * the wallets, `opts`, or `customSignConfirmStep` with the same values does not
 * rebuild the client; the latest `customSignConfirmStep` is always the one called.
 * Setups run one at a time: a superseded setup finishes and its client is
 * terminated before the next one starts.
 *
 * Returns:
 * - client: MidenClient instance backed by the active Para session (or null while loading)
 * - accountId: Miden account id derived for the selected EVM wallet
 * - error: message if client setup failed after Para connected
 * - para: Para client instance from context
 * - evmWallets: filtered list of Para wallets with type === 'EVM'
 * - nodeUrl: Miden node endpoint used for the client
 * - opts: forwarded options used when creating the client
 * - showSigningModal: toggles the built-in signing modal
 * - customSignConfirmStep: optional callback for custom transaction confirmation flows
 */
export function useParaMiden(
  nodeUrl: string,
  storageMode: MidenAccountStorageMode = "public",
  opts: Omit<Opts, "endpoint" | "storageMode"> = {},
  showSigningModal: boolean = true,
  customSignConfirmStep?: CustomSignConfirmStep
) {
  const para = useClient();
  const { isConnected, embedded } = useAccount();
  const [sessionState, setSessionState] =
    useState<ParaMidenSessionState>(EMPTY_SESSION);

  const evmWallets = useMemo(
    () => embedded.wallets?.filter((wallet) => wallet.type === "EVM"),
    [embedded.wallets]
  );
  const walletKey = useMemo(
    () => (evmWallets ?? []).map((wallet) => wallet.id).join(","),
    [evmWallets]
  );

  // Latest values, read when a setup starts, so a new reference with the same
  // contents does not restart setup. Synced on commit, so a render that React
  // discards cannot leak its values, and in a layout effect, so the setup
  // effect below and descendants' effects see the values of the same commit.
  const paraRef = useRef(para);
  const evmWalletsRef = useRef(evmWallets);
  const optsRef = useRef(opts);
  const customSignConfirmStepRef = useRef(customSignConfirmStep);
  useLayoutEffect(() => {
    paraRef.current = para;
    evmWalletsRef.current = evmWallets;
    optsRef.current = opts;
    customSignConfirmStepRef.current = customSignConfirmStep;
  });
  // The previous setup, so the next one starts only after it has settled and
  // terminated any client it built after being superseded.
  const setupRef = useRef<Promise<void>>(Promise.resolve());
  // Monotonic session counter bumped synchronously in layout cleanup so
  // confirmStep and queued setupClient calls invalidate before passive cleanup.
  const activeSessionRef = useRef(0);

  const hasPara = Boolean(para);
  const hasWallets = Boolean(embedded.wallets?.length);
  const hasCustomSignConfirmStep = Boolean(customSignConfirmStep);
  const { accountSeed, noteTransportUrl, nodeTransportUrl, seed } = opts;

  const activeKey =
    isConnected && hasPara && hasWallets
      ? JSON.stringify([
          walletKey,
          nodeUrl,
          storageMode,
          accountSeed ?? null,
          noteTransportUrl ?? null,
          nodeTransportUrl ?? null,
          seed ?? null,
          showSigningModal,
          hasCustomSignConfirmStep,
        ])
      : null;

  const isCurrentSession = activeKey !== null && sessionState.key === activeKey;
  const client = isCurrentSession ? sessionState.client : null;
  const accountId = isCurrentSession ? sessionState.accountId : "";
  const error = isCurrentSession ? sessionState.error : "";

  useLayoutEffect(
    () => () => {
      activeSessionRef.current += 1;
    },
    [
      activeKey,
      isConnected,
      hasPara,
      hasWallets,
      walletKey,
      nodeUrl,
      storageMode,
      accountSeed,
      noteTransportUrl,
      nodeTransportUrl,
      seed,
      showSigningModal,
      hasCustomSignConfirmStep,
    ]
  );

  useEffect(() => {
    setSessionState((prev) => (prev === EMPTY_SESSION ? prev : EMPTY_SESSION));

    if (activeKey === null) {
      return;
    }

    const currentKey = activeKey;
    const sessionId = activeSessionRef.current;
    let cancelled = false;
    const isCancelled = () =>
      cancelled || activeSessionRef.current !== sessionId;
    let createdClient: MidenClient | null = null;

    const confirmStep: CustomSignConfirmStep | undefined =
      hasCustomSignConfirmStep
        ? async (txSummaryJson) => {
            const step = customSignConfirmStepRef.current;
            if (isCancelled() || !step) {
              throw new Error("Signing cancelled");
            }
            const result = await step(txSummaryJson);
            if (isCancelled()) {
              throw new Error("Signing cancelled");
            }
            return result;
          }
        : undefined;

    async function setupClient() {
      const currentPara = paraRef.current;
      if (isCancelled() || !currentPara) {
        return;
      }

      try {
        const { client: midenParaClient, accountId: aId } =
          await createParaMidenClient(
            currentPara,
            evmWalletsRef.current as Wallet[],
            {
              ...optsRef.current,
              endpoint: nodeUrl,
              storageMode,
            },
            showSigningModal,
            confirmStep
          );

        if (isCancelled()) {
          // Never handed out, so nothing else would terminate it.
          midenParaClient.terminate();
          return;
        }

        createdClient = midenParaClient;
        setSessionState({
          key: currentKey,
          client: midenParaClient,
          accountId: aId,
          error: "",
        });
      } catch (err) {
        if (isCancelled()) {
          return;
        }
        setSessionState({
          key: currentKey,
          client: null,
          accountId: "",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    setupRef.current = setupRef.current.then(setupClient);

    return () => {
      cancelled = true;
      createdClient?.terminate();
      createdClient = null;
    };
  }, [
    activeKey,
    isConnected,
    hasPara,
    hasWallets,
    walletKey,
    nodeUrl,
    storageMode,
    accountSeed,
    noteTransportUrl,
    nodeTransportUrl,
    seed,
    showSigningModal,
    hasCustomSignConfirmStep,
  ]);

  return {
    client,
    accountId,
    error,
    para,
    evmWallets,
    nodeUrl,
    opts,
  };
}
