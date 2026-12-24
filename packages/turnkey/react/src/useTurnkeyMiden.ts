"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { MidenClient } from "@miden-sdk/miden-sdk";
import type { Wallet } from "@turnkey/core";
import type { ClientContextType } from "@turnkey/react-wallet-kit";
import { useTurnkey } from "@turnkey/react-wallet-kit";
import { createMidenTurnkeyClient } from "@miden-sdk/turnkey";

export interface UseTurnkeyMidenOpts {
  accountSeed?: string;
  noteTransportUrl?: string;
  endpoint?: string;
  organizationId?: string;
  callbackTimeoutMs?: number;
}

export interface UseTurnkeyMidenResult {
  client: MidenClient | null;
  accountId: string | null;
  turnkey: ClientContextType;
  embeddedWallets: Wallet[];
  nodeUrl: string;
  opts: UseTurnkeyMidenOpts;
}

export function useTurnkeyMiden(
  nodeUrl: string,
  storageMode: "public" | "private" = "public",
  opts: UseTurnkeyMidenOpts = {}
): UseTurnkeyMidenResult {
  const [client, setClient] = useState<MidenClient | null>(null);
  const [accountId, setAccountId] = useState<string | null>(null);

  const turnkey = useTurnkey();
  const { wallets, httpClient, session } = turnkey;

  const embeddedWallets = useMemo(
    () => wallets.filter((wallet) => wallet.source === "embedded"),
    [wallets]
  );

  // A Miden account commits to a secp256k1 key. A wallet can hold accounts
  // on other curves, such as Solana's Ed25519, so take the first that fits.
  const account = embeddedWallets
    .flatMap((wallet) => wallet.accounts ?? [])
    .find((entry) => entry?.curve === "CURVE_SECP256K1");
  // The client depends on the account's values, not on its object: Turnkey
  // fetches every wallet again on each wallet refresh, for example when a
  // connected external wallet switches chains, and a refresh must not rebuild
  // the client.
  const accountKey = account
    ? JSON.stringify([account.address, account.publicKey])
    : null;
  const accountRef = useRef(account);
  // The previous setup, so the next one starts only after it has settled and
  // terminated any client it built after being superseded.
  const setupRef = useRef<Promise<void>>(Promise.resolve());
  const hasEmbeddedWallets = embeddedWallets.length > 0;

  // The client depends on the organization id, not on the session object:
  // Turnkey replaces that object on every session refresh, and a refresh
  // must not rebuild the client.
  const organizationId = opts.organizationId || session?.organizationId;

  useEffect(() => {
    accountRef.current = account;
  }, [account]);

  useEffect(() => {
    if (!hasEmbeddedWallets) {
      setClient(null);
      setAccountId(null);
      return;
    }

    if (!httpClient) {
      console.warn("Turnkey HTTP client is not available");
      return;
    }

    if (!organizationId) {
      console.warn("No organization ID found");
      return;
    }

    const currentAccount = accountRef.current;
    if (accountKey === null || !currentAccount) {
      console.warn("No embedded wallet account with a secp256k1 key found");
      return;
    }

    let mounted = true;
    // The client this run creates, captured locally. The cleanup below cannot
    // read it out of React state: the closure captures the state value from
    // when the effect ran, which is null on the first pass, and `client` is
    // deliberately not in the dependency array. Without this the created
    // client was never terminated and leaked on every unmount or dep change.
    let createdClient: { terminate?: () => void } | null = null;
    const loadClient = async () => {
      if (!mounted) return;
      const { AccountStorageMode } = await import("@miden-sdk/miden-sdk");
      if (!mounted) return;

      const accountStorageMode =
        storageMode === "public"
          ? AccountStorageMode.public()
          : AccountStorageMode.private();

      const { client: midenClient, accountId: newAccountId } =
        await createMidenTurnkeyClient(
          {
            client: httpClient as any,
            account: currentAccount,
            organizationId,
          },
          {
            endpoint: opts.endpoint || nodeUrl,
            noteTransportUrl: opts.noteTransportUrl,
            accountSeed: opts.accountSeed,
            storageMode: accountStorageMode,
            callbackTimeoutMs: opts.callbackTimeoutMs,
          }
        );

      if (mounted) {
        createdClient = midenClient as unknown as { terminate?: () => void };
        setClient(midenClient as any);
        setAccountId(newAccountId);
      } else {
        // Finished after unmount: terminate rather than strand it.
        (midenClient as unknown as { terminate?: () => void })?.terminate?.();
      }
    };

    setupRef.current = setupRef.current.then(loadClient).catch((err) => {
      console.error("Failed to load Miden client:", err);
    });

    return () => {
      mounted = false;
      createdClient?.terminate?.();
      createdClient = null;
      setClient(null);
      setAccountId(null);
    };
  }, [
    hasEmbeddedWallets,
    accountKey,
    httpClient,
    organizationId,
    nodeUrl,
    storageMode,
    opts.accountSeed,
    opts.noteTransportUrl,
    opts.endpoint,
    opts.callbackTimeoutMs,
  ]);

  return {
    client,
    accountId,
    turnkey,
    embeddedWallets,
    nodeUrl,
    opts,
  };
}
