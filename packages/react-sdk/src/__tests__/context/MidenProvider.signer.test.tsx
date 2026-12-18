import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  renderHook,
  render,
  screen,
  act,
  waitFor,
} from "@testing-library/react";
import React from "react";
import { WasmWebClient as WebClient } from "@miden-sdk/miden-sdk";
import { MidenProvider, useMiden } from "../../context/MidenProvider";
import { useMidenStore } from "../../store/MidenStore";
import { createMockWebClient } from "../mocks/miden-sdk";
import { SignerContext, useSigner } from "../../context/SignerContext";
import {
  createMockSignerContext,
  createDisconnectedSignerContext,
} from "../mocks/signer-context";

/**
 * These tests verify the signer integration contract between MidenProvider and SignerContext.
 * They test the expected behavior based on the SignerContext value rather than the full
 * MidenProvider initialization flow (which requires WASM and is tested in integration tests).
 */

describe("MidenProvider signer integration contract", () => {
  describe("useSigner behavior", () => {
    it("returns null when no SignerContext provider is present", () => {
      const { result } = renderHook(() => useSigner());
      expect(result.current).toBeNull();
    });

    it("returns null for local keystore mode (explicitly null provider)", () => {
      const wrapper = ({ children }: { children: React.ReactNode }) => (
        <SignerContext.Provider value={null}>{children}</SignerContext.Provider>
      );

      const { result } = renderHook(() => useSigner(), { wrapper });
      expect(result.current).toBeNull();
    });

    it("returns context when signer is connected", () => {
      const mockSigner = createMockSignerContext({ isConnected: true });
      const wrapper = ({ children }: { children: React.ReactNode }) => (
        <SignerContext.Provider value={mockSigner}>
          {children}
        </SignerContext.Provider>
      );

      const { result } = renderHook(() => useSigner(), { wrapper });
      expect(result.current).toBe(mockSigner);
      expect(result.current?.isConnected).toBe(true);
    });

    it("returns context when signer is disconnected", () => {
      const mockSigner = createDisconnectedSignerContext();
      const wrapper = ({ children }: { children: React.ReactNode }) => (
        <SignerContext.Provider value={mockSigner}>
          {children}
        </SignerContext.Provider>
      );

      const { result } = renderHook(() => useSigner(), { wrapper });
      expect(result.current).toBe(mockSigner);
      expect(result.current?.isConnected).toBe(false);
    });
  });

  describe("SignerContext value structure", () => {
    it("has signCb callback", () => {
      const mockSigner = createMockSignerContext();
      expect(typeof mockSigner.signCb).toBe("function");
    });

    it("has accountConfig object", () => {
      const mockSigner = createMockSignerContext();
      expect(mockSigner.accountConfig).toBeDefined();
      expect(mockSigner.accountConfig.publicKeyCommitment).toBeInstanceOf(
        Uint8Array
      );
      expect(typeof mockSigner.accountConfig.accountType).toBe("string");
      expect(mockSigner.accountConfig.storageMode).toBeDefined();
    });

    it("has storeName string", () => {
      const mockSigner = createMockSignerContext({ storeName: "test_db" });
      expect(mockSigner.storeName).toBe("test_db");
    });

    it("has name string", () => {
      const mockSigner = createMockSignerContext({ name: "TestSigner" });
      expect(mockSigner.name).toBe("TestSigner");
    });

    it("has isConnected boolean", () => {
      const connected = createMockSignerContext({ isConnected: true });
      const disconnected = createMockSignerContext({ isConnected: false });
      expect(connected.isConnected).toBe(true);
      expect(disconnected.isConnected).toBe(false);
    });

    it("has connect and disconnect functions", () => {
      const mockSigner = createMockSignerContext();
      expect(typeof mockSigner.connect).toBe("function");
      expect(typeof mockSigner.disconnect).toBe("function");
    });
  });

  describe("MidenProvider decision logic", () => {
    /**
     * The MidenProvider uses these conditions to decide initialization mode:
     * 1. No signer context (null) => use createClient (local keystore)
     * 2. Signer context exists but !isConnected => mark signerConnected=false, keep client alive
     * 3. Signer context exists and isConnected => use createClientWithExternalKeystore (or hot-swap signCb)
     */

    it("condition: null context means local keystore mode", () => {
      const signerContext = null;
      const shouldUseExternalKeystore = signerContext !== null;
      expect(shouldUseExternalKeystore).toBe(false);
    });

    it("condition: disconnected signer means keep client alive, block writes", () => {
      const signerContext = createDisconnectedSignerContext();
      // Disconnect should NOT destroy client — only mark signerConnected=false
      const isDisconnected =
        signerContext !== null && !signerContext.isConnected;
      expect(isDisconnected).toBe(true);
      // The client stays alive for reads; mutations check signerConnected === false
    });

    it("condition: connected signer means use external keystore", () => {
      const signerContext = createMockSignerContext({ isConnected: true });
      const shouldUseExternalKeystore =
        signerContext !== null && signerContext.isConnected;
      expect(shouldUseExternalKeystore).toBe(true);
    });

    it("condition: same storeName reconnect means hot-swap signCb, no reinit", () => {
      const signer1 = createMockSignerContext({
        storeName: "para_wallet1",
        isConnected: true,
      });
      const signer2 = createMockSignerContext({
        storeName: "para_wallet1",
        isConnected: true,
      });
      // Same storeName — should reuse client, just swap signCb
      expect(signer1.storeName).toBe(signer2.storeName);
    });

    it("condition: different storeName means new client, clear cached state", () => {
      const signer1 = createMockSignerContext({
        storeName: "para_wallet1",
        isConnected: true,
      });
      const signer2 = createMockSignerContext({
        storeName: "para_wallet2",
        isConnected: true,
      });
      // Different storeName — should create new client for new identity
      expect(signer1.storeName).not.toBe(signer2.storeName);
    });
  });

  describe("storeName database isolation", () => {
    it("unique storeName per signer/wallet", () => {
      const paraWallet1 = createMockSignerContext({
        storeName: "para_wallet1",
      });
      const paraWallet2 = createMockSignerContext({
        storeName: "para_wallet2",
      });
      const turnkeyWallet = createMockSignerContext({
        storeName: "turnkey_addr123",
      });

      expect(paraWallet1.storeName).not.toBe(paraWallet2.storeName);
      expect(paraWallet1.storeName).not.toBe(turnkeyWallet.storeName);
    });

    it("storeName is used to prefix database name", () => {
      const signer = createMockSignerContext({ storeName: "custom_store" });
      const expectedDbName = `MidenClientDB_${signer.storeName}`;
      expect(expectedDbName).toBe("MidenClientDB_custom_store");
    });
  });

  describe("signCb callback", () => {
    it("receives pubKey and signingInputs", async () => {
      const mockSignCb = vi.fn().mockResolvedValue(new Uint8Array(67));
      const signer = createMockSignerContext({ signCb: mockSignCb });

      const pubKey = new Uint8Array(32).fill(0x01);
      const signingInputs = new Uint8Array(100).fill(0x02);

      await signer.signCb(pubKey, signingInputs);

      expect(mockSignCb).toHaveBeenCalledWith(pubKey, signingInputs);
    });

    it("returns signature bytes", async () => {
      const expectedSignature = new Uint8Array(67).fill(0xab);
      const mockSignCb = vi.fn().mockResolvedValue(expectedSignature);
      const signer = createMockSignerContext({ signCb: mockSignCb });

      const result = await signer.signCb(
        new Uint8Array(32),
        new Uint8Array(100)
      );

      expect(result).toBe(expectedSignature);
    });
  });

  describe("accountConfig for account initialization", () => {
    it("publicKeyCommitment is used for auth component", () => {
      const commitment = new Uint8Array(32).fill(0x55);
      const signer = createMockSignerContext({
        accountConfig: {
          publicKeyCommitment: commitment,
          accountType: "RegularAccountImmutableCode",
          storageMode: { toString: () => "public" } as any,
        },
      });

      expect(signer.accountConfig.publicKeyCommitment).toBe(commitment);
    });

    it("accountType determines account creation type", () => {
      const types = [
        "RegularAccountImmutableCode",
        "RegularAccountUpdatableCode",
        "FungibleFaucet",
        "NonFungibleFaucet",
      ] as const;

      for (const accountType of types) {
        const signer = createMockSignerContext({
          accountConfig: {
            publicKeyCommitment: new Uint8Array(32),
            accountType,
            storageMode: { toString: () => "public" } as any,
          },
        });
        expect(signer.accountConfig.accountType).toBe(accountType);
      }
    });

    it("storageMode determines account visibility", () => {
      const publicMode = { toString: () => "public" };

      const publicSigner = createMockSignerContext({
        accountConfig: {
          publicKeyCommitment: new Uint8Array(32),
          accountType: "RegularAccountImmutableCode",
          storageMode: publicMode as any,
        },
      });

      expect(publicSigner.accountConfig.storageMode.toString()).toBe("public");
    });

    it("optional accountSeed for deterministic account ID", () => {
      const seed = new Uint8Array(32).fill(0x11);
      const signer = createMockSignerContext({
        accountConfig: {
          publicKeyCommitment: new Uint8Array(32),
          accountType: "RegularAccountImmutableCode",
          storageMode: { toString: () => "public" } as any,
          accountSeed: seed,
        },
      });

      expect(signer.accountConfig.accountSeed).toBe(seed);
    });
  });

  describe("connect/disconnect UI integration", () => {
    it("connect function can be called to initiate auth", async () => {
      const mockConnect = vi.fn().mockResolvedValue(undefined);
      const signer = createMockSignerContext({ connect: mockConnect });

      await signer.connect();

      expect(mockConnect).toHaveBeenCalled();
    });

    it("disconnect function can be called to end session", async () => {
      const mockDisconnect = vi.fn().mockResolvedValue(undefined);
      const signer = createMockSignerContext({ disconnect: mockDisconnect });

      await signer.disconnect();

      expect(mockDisconnect).toHaveBeenCalled();
    });

    it("name is displayed in UI", () => {
      const TestUI = () => {
        const signer = useSigner();
        return <span data-testid="signer-name">{signer?.name}</span>;
      };

      const signer = createMockSignerContext({ name: "Para" });
      render(
        <SignerContext.Provider value={signer}>
          <TestUI />
        </SignerContext.Provider>
      );

      expect(screen.getByTestId("signer-name").textContent).toBe("Para");
    });
  });
});

describe("MidenProvider initialization ownership", () => {
  beforeEach(() => {
    useMidenStore.getState().reset();
    vi.clearAllMocks();
  });
  const config = { autoSyncInterval: 0 };
  function Tree({ connected }: { connected: boolean }) {
    return (
      <SignerContext.Provider
        value={createMockSignerContext({ isConnected: connected })}
      >
        <MidenProvider config={config}>
          <span>child</span>
        </MidenProvider>
      </SignerContext.Provider>
    );
  }

  it.each(["resolve", "reject", "cache reset"])(
    "ends cancelled initialization after %s",
    async (outcome) => {
      let finish!: (client: WebClient) => void;
      let fail!: (error: Error) => void;
      const pending = new Promise<WebClient>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      vi.mocked(WebClient.createClientWithExternalKeystore).mockReturnValueOnce(
        pending
      );
      const { rerender } = render(<Tree connected />);
      await waitFor(() => {
        expect(useMidenStore.getState().isInitializing).toBe(true);
      });
      if (outcome === "cache reset")
        act(() => {
          useMidenStore.getState().resetInMemoryState();
        });
      rerender(<Tree connected={false} />);
      await act(async () => {
        if (outcome === "reject") fail(new Error("cancelled create"));
        else finish(createMockWebClient() as never);
        await pending.catch(() => {});
      });
      expect(useMidenStore.getState().isInitializing).toBe(false);
      expect(useMidenStore.getState().initError).toBeNull();
    }
  );

  it("does not end a replacement provider's initialization", async () => {
    let finishA!: (client: WebClient) => void;
    let finishB!: (client: WebClient) => void;
    const pendingA = new Promise<WebClient>((resolve) => {
      finishA = resolve;
    });
    const pendingB = new Promise<WebClient>((resolve) => {
      finishB = resolve;
    });
    vi.mocked(WebClient.createClientWithExternalKeystore)
      .mockReturnValueOnce(pendingA)
      .mockReturnValueOnce(pendingB);
    const first = render(<Tree connected />);
    await waitFor(() => {
      expect(WebClient.createClientWithExternalKeystore).toHaveBeenCalledTimes(
        1
      );
    });
    first.unmount();
    render(<Tree connected />);
    await waitFor(() => {
      expect(WebClient.createClientWithExternalKeystore).toHaveBeenCalledTimes(
        2
      );
    });
    await act(async () => {
      finishA(createMockWebClient() as never);
      await pendingA;
    });
    expect(useMidenStore.getState().isInitializing).toBe(true);
    await act(async () => {
      finishB(createMockWebClient() as never);
      await pendingB;
    });
    await waitFor(() => {
      expect(useMidenStore.getState().isReady).toBe(true);
    });
    expect(useMidenStore.getState().isInitializing).toBe(false);
  });
});

describe("MidenProvider committed store identity", () => {
  beforeEach(() => {
    useMidenStore.getState().reset();
    vi.clearAllMocks();
  });
  const config = { autoSyncInterval: 0 };
  it("uses the signer store and keeps it while a newly selected signer is disconnected", async () => {
    const localConfig = { ...config, storeName: "local-workspace" };
    let context!: ReturnType<typeof useMiden>;
    function Consumer() {
      context = useMiden();
      return null;
    }
    function Tree({ name, connected }: { name: string; connected: boolean }) {
      return (
        <SignerContext.Provider
          value={createMockSignerContext({
            storeName: name,
            isConnected: connected,
          })}
        >
          <MidenProvider config={localConfig}>
            <Consumer />
          </MidenProvider>
        </SignerContext.Provider>
      );
    }
    const { rerender } = render(<Tree name="a" connected />);
    await waitFor(() => {
      expect(context.isReady).toBe(true);
    });
    expect(context.clientStoreName).toBe("a");
    expect(context).not.toHaveProperty("clientLocalStoreName");
    expect(context).not.toHaveProperty("isLocalStorePending");
    expect(WebClient.createClient).not.toHaveBeenCalled();
    expect(
      vi.mocked(WebClient.createClientWithExternalKeystore).mock.calls[0]?.[3]
    ).toBe("MidenClientDB_a");
    const clientA = context.client;
    rerender(<Tree name="b" connected={false} />);
    expect(context.client).toBe(clientA);
    expect(context.clientStoreName).toBe("a");
    expect(context.signerConnected).toBe(false);
    let finish!: (client: WebClient) => void;
    const pending = new Promise<WebClient>((resolve) => {
      finish = resolve;
    });
    vi.mocked(WebClient.createClientWithExternalKeystore).mockReturnValueOnce(
      pending
    );
    rerender(<Tree name="b" connected />);
    await waitFor(() => {
      expect(context.client).toBeNull();
    });
    expect(context.clientStoreName).toBeNull();
    await act(async () => {
      finish(createMockWebClient() as never);
      await pending;
    });
    await waitFor(() => {
      expect(context.isReady).toBe(true);
    });
    expect(context.clientStoreName).toBe("b");
  });

  it("keeps the committed store after remounting with a disconnected signer", async () => {
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <SignerContext.Provider
        value={createMockSignerContext({ storeName: "a", isConnected: true })}
      >
        <MidenProvider config={config}>{children}</MidenProvider>
      </SignerContext.Provider>
    );
    const first = renderHook(() => useMiden(), { wrapper });
    await waitFor(() => expect(first.result.current.isReady).toBe(true));
    expect(first.result.current.clientStoreName).toBe("a");
    const clientA = first.result.current.client;
    first.unmount();

    const second = renderHook(() => useMiden(), {
      wrapper: ({ children }) => (
        <SignerContext.Provider
          value={createDisconnectedSignerContext({ storeName: "a" })}
        >
          <MidenProvider config={config}>{children}</MidenProvider>
        </SignerContext.Provider>
      ),
    });
    expect(second.result.current.client).toBe(clientA);
    expect(second.result.current.signerConnected).toBe(false);
    expect(second.result.current.clientStoreName).toBe("a");
  });

  it("uses the remounted provider's signing callback on reconnect", async () => {
    const signA = vi.fn().mockResolvedValue(new Uint8Array(67));
    const signB = vi.fn().mockResolvedValue(new Uint8Array(67));
    function Tree({ connected }: { connected: boolean }) {
      return (
        <SignerContext.Provider
          value={createMockSignerContext({
            storeName: "a",
            isConnected: connected,
            signCb: signB,
          })}
        >
          <MidenProvider config={config}>{null}</MidenProvider>
        </SignerContext.Provider>
      );
    }
    const first = render(
      <SignerContext.Provider
        value={createMockSignerContext({ storeName: "a", signCb: signA })}
      >
        <MidenProvider config={config}>{null}</MidenProvider>
      </SignerContext.Provider>
    );
    await waitFor(() => expect(useMidenStore.getState().isReady).toBe(true));
    first.unmount();
    const second = render(<Tree connected={false} />);
    second.rerender(<Tree connected />);
    await waitFor(() =>
      expect(useMidenStore.getState().signerConnected).toBe(true)
    );

    const calls = vi.mocked(WebClient.createClientWithExternalKeystore).mock
      .calls;
    const sign = calls[calls.length - 1][6]!;
    await sign(new Uint8Array(32), new Uint8Array(32));
    expect(signB).toHaveBeenCalledTimes(1);
    expect(signA).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "publishes hasSigner=%s from its own ancestor context",
    async (hasSigner) => {
      const signer = createMockSignerContext();
      const { result } = renderHook(() => useMiden(), {
        wrapper: ({ children }) => (
          <SignerContext.Provider value={hasSigner ? signer : null}>
            <MidenProvider config={config}>
              <SignerContext.Provider value={hasSigner ? null : signer}>
                {children}
              </SignerContext.Provider>
            </MidenProvider>
          </SignerContext.Provider>
        ),
      });
      await waitFor(() => expect(result.current.isReady).toBe(true));
      expect(result.current.hasSigner).toBe(hasSigner);
    }
  );

  it("publishes null for a local client", async () => {
    const { result } = renderHook(() => useMiden(), {
      wrapper: ({ children }) => (
        <MidenProvider config={config}>{children}</MidenProvider>
      ),
    });
    await waitFor(() => {
      expect(result.current.isReady).toBe(true);
    });
    expect(result.current.clientStoreName).toBeNull();
  });
});
