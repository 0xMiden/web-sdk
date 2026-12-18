import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import React, { useLayoutEffect } from "react";
import {
  type AccountHeader,
  type InputNoteRecord,
  WasmWebClient as WebClient,
} from "@miden-sdk/miden-sdk";
import { MidenProvider, useMiden } from "../../context/MidenProvider";
import { useLocalStoreContext } from "../../context/LocalStoreContext";
import {
  SignerContext,
  type SignerContextValue,
} from "../../context/SignerContext";
import { useMidenStore } from "../../store/MidenStore";
import { useAccounts } from "../../hooks/useAccounts";
import { useAssetMetadata } from "../../hooks/useAssetMetadata";
import { useNotes } from "../../hooks/useNotes";
import { useNoteStream } from "../../hooks/useNoteStream";
import { useSessionAccount } from "../../hooks/useSessionAccount";
import { useSyncState } from "../../hooks/useSyncState";
import {
  createMockAccountHeader,
  createMockInputNoteRecord,
} from "../mocks/miden-sdk";
import { createMockSignerContext } from "../mocks/signer-context";

beforeEach(() => {
  useMidenStore.getState().reset();
  vi.clearAllMocks();
});

function StatusDisplay() {
  const { isReady, isInitializing, error } = useMiden();
  return (
    <div>
      <span data-testid="ready">{String(isReady)}</span>
      <span data-testid="initializing">{String(isInitializing)}</span>
      <span data-testid="error">{error?.message ?? "none"}</span>
    </div>
  );
}

describe("MidenProvider sync ownership", () => {
  it("ends a stale sync after config replacement and allows the new client to sync", async () => {
    let context!: ReturnType<typeof useMiden>;
    function Consumer() {
      context = useMiden();
      return null;
    }
    const { rerender } = render(
      <MidenProvider config={{ autoSyncInterval: 0 }}>
        <Consumer />
      </MidenProvider>
    );
    await waitFor(() => {
      expect(context.isReady).toBe(true);
    });
    const clientA = context.client!;
    let finish!: (summary: never) => void;
    const pending = new Promise<never>((resolve) => {
      finish = resolve;
    });
    vi.mocked(clientA.syncState).mockReturnValueOnce(pending);
    let syncing!: Promise<void>;
    act(() => {
      syncing = context.sync();
    });
    expect(useMidenStore.getState().sync.isSyncing).toBe(true);
    const clientB = {
      ...clientA,
      syncState: vi.fn().mockResolvedValue({ blockNum: () => 2 }),
    };
    vi.mocked(WebClient.createClient).mockResolvedValueOnce(
      clientB as unknown as WebClient
    );
    rerender(
      <MidenProvider config={{ autoSyncInterval: 0 }}>
        <Consumer />
      </MidenProvider>
    );
    await waitFor(() => {
      expect(context.client).toBe(clientB);
    });
    await act(async () => {
      finish({ blockNum: () => 1 } as never);
      await syncing;
    });
    expect(useMidenStore.getState().sync.isSyncing).toBe(false);
    clientB.syncState.mockClear();
    await act(async () => {
      await context.sync();
    });
    expect(clientB.syncState).toHaveBeenCalledTimes(1);
  });
});

describe("MidenProvider local workspaces", () => {
  const workspaceA = { storeName: "workspace:a", autoSyncInterval: 0 };
  const workspaceB = { storeName: "workspace:b", autoSyncInterval: 0 };

  it("isolates a named local workspace when a connected signer replaces it", async () => {
    const observations: { client: WebClient | null; accounts: number }[] = [];
    function Consumer() {
      const { client, hasSigner } = useMiden();
      const { accounts } = useAccounts();
      useLayoutEffect(() => {
        if (hasSigner) observations.push({ client, accounts: accounts.length });
      });
      return null;
    }
    function Tree({ signer }: { signer: SignerContextValue | null }) {
      return (
        <SignerContext.Provider value={signer}>
          <MidenProvider config={workspaceA}>
            <Consumer />
          </MidenProvider>
        </SignerContext.Provider>
      );
    }
    const { rerender } = render(<Tree signer={null} />);
    await waitFor(() => expect(useMidenStore.getState().isReady).toBe(true));
    const oldClient = useMidenStore.getState().client!;
    act(() => {
      useMidenStore
        .getState()
        .setAccounts([createMockAccountHeader() as unknown as AccountHeader]);
    });
    const signer = createMockSignerContext();
    let finishCreate!: (client: WebClient) => void;
    vi.mocked(WebClient.createClientWithExternalKeystore).mockReturnValueOnce(
      new Promise((resolve) => {
        finishCreate = resolve;
      })
    );
    rerender(<Tree signer={signer} />);
    await waitFor(() =>
      expect(WebClient.createClientWithExternalKeystore).toHaveBeenCalledTimes(
        1
      )
    );
    expect(observations[0]).toEqual({ client: null, accounts: 0 });
    expect(oldClient.terminate).not.toHaveBeenCalled();

    const signerClient = { ...oldClient } as unknown as WebClient;
    await act(async () => finishCreate(signerClient));
    expect(useMidenStore.getState().client).toBe(signerClient);
  });

  it.each(["same-name remount", "A-to-B switch"])(
    "isolates outgoing state during a named workspace %s",
    async (transition) => {
      const remount = transition === "same-name remount";
      const outgoingAssets: string[] = [];
      const incomingAssets = ["0x1234"];
      const observations: {
        client: WebClient | null;
        isReady: boolean;
        sessionAccountId: string | null;
        committedClient: WebClient | null;
        cachedCounts: number[];
      }[] = [];
      let observeTransition = false;
      function Consumer() {
        const { client, isReady } = useMiden();
        const { accounts } = useAccounts();
        const { notes } = useNotes();
        const { notes: streamedNotes } = useNoteStream({ status: "all" });
        useAssetMetadata(
          observeTransition && !isReady ? incomingAssets : outgoingAssets
        );
        const { sync } = useSyncState();
        const { sessionAccountId } = useSessionAccount({
          fund: async () => {},
          storagePrefix: "session",
        });
        useLayoutEffect(() => {
          if (!observeTransition) return;
          observations.push({
            client,
            isReady,
            sessionAccountId,
            committedClient: useMidenStore.getState().client,
            cachedCounts: [accounts.length, notes.length, streamedNotes.length],
          });
          if (observations.length === 1) void sync();
        });
        return <span data-testid="session">{sessionAccountId}</span>;
      }
      const workspace = (config: typeof workspaceA) => (
        <MidenProvider config={config}>
          <Consumer key={config.storeName} />
        </MidenProvider>
      );
      vi.stubGlobal("localStorage", {
        getItem: (key: string) =>
          key === 'miden-local-session:["session","workspace:a","accountId"]'
            ? "0x1234"
            : null,
      });
      try {
        const first = render(workspace(workspaceA));
        await waitFor(() =>
          expect(screen.getByTestId("session").textContent).toBe("0x1234")
        );
        const oldClient = useMidenStore.getState().client!;
        vi.mocked(oldClient.syncState).mockClear();
        vi.mocked(oldClient.endpoint).mockClear();
        act(() => {
          const store = useMidenStore.getState();
          store.setAccounts([
            createMockAccountHeader() as unknown as AccountHeader,
          ]);
          store.setNotes(
            [createMockInputNoteRecord() as unknown as InputNoteRecord],
            "all"
          );
        });
        const nextClient = {
          ...oldClient,
          endpoint: vi.fn(() => "https://rpc.workspace-b.example"),
          terminate: vi.fn(),
        } as unknown as WebClient;
        let finishCreate!: (client: WebClient) => void;
        vi.mocked(WebClient.createClient).mockReturnValueOnce(
          new Promise((resolve) => {
            finishCreate = resolve;
          })
        );

        observeTransition = true;
        if (remount) {
          first.unmount();
          oldClient.terminate();
          render(workspace(workspaceA));
        } else {
          first.rerender(workspace(workspaceB));
        }
        await waitFor(() =>
          expect(WebClient.createClient).toHaveBeenCalledTimes(2)
        );

        expect({
          cachedCounts: observations[0].cachedCounts,
          endpointCalls: vi.mocked(oldClient.endpoint).mock.calls.length,
          hasOutgoingClient: observations[0].committedClient === oldClient,
        }).toEqual({
          cachedCounts: [0, 0, 0],
          endpointCalls: 0,
          hasOutgoingClient: false,
        });
        expect(observations[0]).toMatchObject({
          client: null,
          isReady: false,
          sessionAccountId: null,
          committedClient: null,
        });
        expect(
          observations.every(
            ({ sessionAccountId }) => sessionAccountId === null
          )
        ).toBe(true);
        expect(oldClient.syncState).not.toHaveBeenCalled();
        expect(useMidenStore.getState().client).toBeNull();
        expect(useMidenStore.getState().sync.syncHeight).toBe(0);
        expect(oldClient.terminate).toHaveBeenCalledTimes(remount ? 1 : 0);

        await act(async () => finishCreate(nextClient));
        const committed = observations[observations.length - 1];
        expect(committed?.client).toBe(nextClient);
        expect(committed?.isReady).toBe(true);
        expect(nextClient.endpoint).toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it("shows a configured loader before clearing the old workspace and until replacement is ready", async () => {
    const loadingClients: (WebClient | null)[] = [];
    function Loading() {
      useLayoutEffect(() => {
        loadingClients.push(useMidenStore.getState().client);
      }, []);
      return <span>Opening workspace</span>;
    }
    const workspace = (config: typeof workspaceA) => (
      <MidenProvider config={config} loadingComponent={<Loading />}>
        <StatusDisplay />
      </MidenProvider>
    );
    const { rerender } = render(workspace(workspaceA));
    await waitFor(() =>
      expect(screen.getByTestId("ready").textContent).toBe("true")
    );
    const oldClient = useMidenStore.getState().client!;
    const nextClient = { ...oldClient } as unknown as WebClient;
    loadingClients.length = 0;
    let finishCreate!: (client: WebClient) => void;
    vi.mocked(WebClient.createClient).mockReturnValueOnce(
      new Promise((resolve) => {
        finishCreate = resolve;
      })
    );

    rerender(workspace(workspaceB));
    await waitFor(() =>
      expect(WebClient.createClient).toHaveBeenCalledTimes(2)
    );
    expect(screen.getByText("Opening workspace")).toBeTruthy();
    expect(loadingClients[0]).toBe(oldClient);
    expect(useMidenStore.getState().client).toBeNull();
    await act(async () => finishCreate(nextClient));
    expect(screen.queryByText("Opening workspace")).toBeNull();
    expect(screen.getByTestId("ready").textContent).toBe("true");
  });

  it("restores the session for each named local store when switching A to B to A", async () => {
    const pendingSessions: (string | null)[] = [];
    function Session() {
      const { isLocalStorePending } = useLocalStoreContext();
      const { sessionAccountId } = useSessionAccount({
        fund: async () => {},
        assetId: "0x1234",
        storagePrefix: "session",
      });
      useLayoutEffect(() => {
        if (isLocalStorePending) pendingSessions.push(sessionAccountId);
      }, [isLocalStorePending, sessionAccountId]);
      return <span data-testid="session">{sessionAccountId}</span>;
    }
    const storage = new Map([
      ['miden-local-session:["session","workspace:a","accountId"]', "0x1234"],
      ['miden-local-session:["session","workspace:b","accountId"]', "0x5678"],
      ["session:accountId", "0xabcd"],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      removeItem: (key: string) => storage.delete(key),
    });
    const renderWorkspace = (config: typeof workspaceA) => (
      <MidenProvider config={config}>
        <Session />
      </MidenProvider>
    );
    try {
      const { rerender } = render(renderWorkspace(workspaceA));
      await waitFor(() =>
        expect(screen.getByTestId("session").textContent).toBe("0x1234")
      );
      rerender(renderWorkspace(workspaceB));
      await waitFor(() =>
        expect(screen.getByTestId("session").textContent).toBe("0x5678")
      );
      rerender(renderWorkspace(workspaceA));
      await waitFor(() =>
        expect(screen.getByTestId("session").textContent).toBe("0x1234")
      );
      expect(pendingSessions.length).toBeGreaterThan(0);
      expect(pendingSessions).toEqual(pendingSessions.map(() => null));
      expect(
        vi.mocked(WebClient.createClient).mock.calls.map((args) => args[3])
      ).toEqual([
        workspaceA.storeName,
        workspaceB.storeName,
        workspaceA.storeName,
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("drops a stale sync as soon as a local workspace switch starts", async () => {
    let context!: ReturnType<typeof useMiden>;
    function Consumer() {
      context = useMiden();
      return null;
    }
    const { rerender } = render(
      <MidenProvider config={workspaceA}>
        <Consumer />
      </MidenProvider>
    );
    await waitFor(() => expect(context.isReady).toBe(true));
    const clientA = context.client!;
    let finishSync!: (summary: never) => void;
    vi.mocked(clientA.syncState).mockReturnValueOnce(
      new Promise((resolve) => {
        finishSync = resolve;
      })
    );
    let syncing!: Promise<void>;
    act(() => {
      syncing = context.sync();
    });
    let finishCreate!: (client: WebClient) => void;
    vi.mocked(WebClient.createClient).mockReturnValueOnce(
      new Promise((resolve) => {
        finishCreate = resolve;
      })
    );
    rerender(
      <MidenProvider config={workspaceB}>
        <Consumer />
      </MidenProvider>
    );
    await waitFor(() =>
      expect(WebClient.createClient).toHaveBeenCalledTimes(2)
    );
    await act(async () => {
      finishSync({ blockNum: () => 991 } as never);
      await syncing;
    });
    expect(useMidenStore.getState().sync.syncHeight).toBe(0);
    expect(clientA.terminate).not.toHaveBeenCalled();
    await act(async () => {
      finishCreate({
        ...clientA,
        syncState: vi.fn().mockResolvedValue({ blockNum: () => 992 }),
      } as unknown as WebClient);
    });
    expect(useMidenStore.getState().sync.syncHeight).toBe(992);
  });
});

describe("MidenProvider initialization", () => {
  it("should initialize and become ready", async () => {
    render(
      <MidenProvider config={{ rpcUrl: "https://rpc.testnet.miden.io" }}>
        <StatusDisplay />
      </MidenProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("ready").textContent).toBe("true");
    });

    expect(WebClient.createClient).toHaveBeenCalled();
  });

  it("should initialize and become ready in StrictMode", async () => {
    render(
      <React.StrictMode>
        <MidenProvider config={{ rpcUrl: "https://rpc.testnet.miden.io" }}>
          <StatusDisplay />
        </MidenProvider>
      </React.StrictMode>
    );

    await waitFor(() => {
      expect(screen.getByTestId("ready").textContent).toBe("true");
    });

    expect(WebClient.createClient).toHaveBeenCalled();
  });

  it("creates a single client when rendered without a config", async () => {
    const createClient = vi.mocked(WebClient.createClient);
    const resolveClient = createClient.getMockImplementation()!;
    // A macrotask between attempts keeps a re-init loop from starving waitFor's timer.
    createClient.mockImplementation(
      (...args) =>
        new Promise((resolve) =>
          setTimeout(() => resolve(resolveClient(...args)), 0)
        )
    );
    try {
      render(
        <MidenProvider>
          <StatusDisplay />
        </MidenProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId("ready").textContent).toBe("true");
      });
      await act(async () => {
        useMidenStore.getState().setSyncState({ lastSyncTime: 1 });
      });

      expect(createClient).toHaveBeenCalledTimes(1);
    } finally {
      createClient.mockImplementation(resolveClient);
    }
  });
});

describe("MidenProvider client lifetime", () => {
  const config = { rpcUrl: "https://rpc.testnet.miden.io" };

  it("terminates a client whose creation finishes after unmount", async () => {
    const late = { terminate: vi.fn() };
    let finishCreate!: (client: WebClient) => void;
    vi.mocked(WebClient.createClient).mockImplementationOnce(
      () =>
        new Promise<WebClient>((resolve) => {
          finishCreate = resolve;
        })
    );

    const { unmount } = render(
      <MidenProvider config={{ rpcUrl: "https://rpc.testnet.miden.io" }}>
        <StatusDisplay />
      </MidenProvider>
    );
    await waitFor(() => {
      expect(WebClient.createClient).toHaveBeenCalled();
    });
    unmount();
    finishCreate(late as unknown as WebClient);

    await waitFor(() => {
      expect(late.terminate).toHaveBeenCalledTimes(1);
    });
    expect(useMidenStore.getState().client).toBeNull();
  });

  it("leaves the client it handed out alive when it unmounts", async () => {
    const { unmount } = render(
      <MidenProvider config={{ rpcUrl: "https://rpc.testnet.miden.io" }}>
        <StatusDisplay />
      </MidenProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("ready").textContent).toBe("true");
    });
    const client = useMidenStore.getState().client!;

    unmount();
    expect(client.terminate).not.toHaveBeenCalled();
    expect(useMidenStore.getState().client).toBe(client);
  });

  it("leaves the client it replaces on an identity change alive", async () => {
    const base = await (
      WebClient.createClientWithExternalKeystore as ReturnType<typeof vi.fn>
    )();
    const firstClient = { ...base, terminate: vi.fn() } as unknown as WebClient;
    const secondClient = {
      ...base,
      terminate: vi.fn(),
    } as unknown as WebClient;
    vi.mocked(WebClient.createClientWithExternalKeystore)
      .mockResolvedValueOnce(firstClient)
      .mockResolvedValueOnce(secondClient);
    const Tree = ({ storeName }: { storeName: string }) => (
      <SignerContext.Provider
        value={createMockSignerContext({ isConnected: true, storeName })}
      >
        <MidenProvider config={config}>
          <StatusDisplay />
        </MidenProvider>
      </SignerContext.Provider>
    );

    const { rerender } = render(<Tree storeName="wallet_A" />);
    await waitFor(() => {
      expect(useMidenStore.getState().client).toBe(firstClient);
    });
    rerender(<Tree storeName="wallet_B" />);
    await waitFor(() => {
      expect(useMidenStore.getState().client).toBe(secondClient);
    });

    expect(firstClient.terminate).not.toHaveBeenCalled();
    expect(secondClient.terminate).not.toHaveBeenCalled();
  });

  it("leaves the client it replaces on a re-init alive", async () => {
    const { rerender } = render(
      <MidenProvider config={{ rpcUrl: "https://rpc.testnet.miden.io" }}>
        <StatusDisplay />
      </MidenProvider>
    );
    await waitFor(() => {
      expect(screen.getByTestId("ready").textContent).toBe("true");
    });
    const firstClient = useMidenStore.getState().client!;
    const secondClient = {
      ...firstClient,
      terminate: vi.fn(),
    } as unknown as WebClient;
    vi.mocked(WebClient.createClient).mockResolvedValueOnce(secondClient);

    rerender(
      <MidenProvider config={{ rpcUrl: "https://rpc.testnet.miden.io" }}>
        <StatusDisplay />
      </MidenProvider>
    );
    await waitFor(() => {
      expect(useMidenStore.getState().client).toBe(secondClient);
    });

    expect(firstClient.terminate).not.toHaveBeenCalled();
    expect(secondClient.terminate).not.toHaveBeenCalled();
  });

  it("terminates a client whose init fails after creating it", async () => {
    const failing = {
      syncState: vi.fn().mockRejectedValue(new Error("sync failed")),
      terminate: vi.fn(),
    };
    vi.mocked(WebClient.createClientWithExternalKeystore).mockResolvedValueOnce(
      failing as unknown as WebClient
    );
    const signer = createMockSignerContext({
      isConnected: true,
      storeName: "failing_init",
    });

    render(
      <SignerContext.Provider value={signer}>
        <MidenProvider config={{ rpcUrl: "https://rpc.testnet.miden.io" }}>
          <StatusDisplay />
        </MidenProvider>
      </SignerContext.Provider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("error").textContent).toBe("sync failed");
    });
    expect(failing.terminate).toHaveBeenCalledTimes(1);
    expect(useMidenStore.getState().client).toBeNull();
  });
});
