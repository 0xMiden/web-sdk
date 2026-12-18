import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, cleanup, act } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  AllowedPrivateData,
  EventEmitter,
  PrivateDataPermission,
  WalletAdapterNetwork,
  WalletReadyState,
  type Adapter,
  WalletError,
  type WalletAdapterEvents,
  type WalletName,
} from "@miden-sdk/miden-wallet-adapter-base";
import { WalletProvider } from "../WalletProvider.js";
import { useWallet, type WalletContextState } from "../useWallet.js";

const connectWithoutPerCallSettings = (wallet: WalletContextState) =>
  wallet.connect();

class StubAdapter extends EventEmitter<WalletAdapterEvents> {
  name = "Stub Wallet" as WalletName<"Stub Wallet">;
  url = "https://example.com";
  icon = "data:image/svg+xml;base64,";
  readyState = WalletReadyState.Installed;
  address: string | null = null;
  publicKey: Uint8Array | null = null;
  connecting = false;
  connected = false;
  supportedTransactionVersions = null;

  connect = vi.fn().mockResolvedValue(undefined);
  disconnect = vi.fn().mockResolvedValue(undefined);
  requestTransaction = vi.fn().mockResolvedValue("tx-id");
  requestAssets = vi.fn().mockResolvedValue([]);
  requestGuardianInfo = vi.fn().mockResolvedValue({
    isGuardianAccount: false,
    guardianEndpoint: null,
    guardianProvider: null,
    guardianSyncStatus: null,
  });
  requestPrivateNotes = vi.fn().mockResolvedValue([]);
  signBytes = vi.fn().mockResolvedValue(new Uint8Array());
  importPrivateNote = vi.fn().mockResolvedValue("note-id");
  requestConsumableNotes = vi.fn().mockResolvedValue([]);
  waitForTransaction = vi
    .fn()
    .mockResolvedValue({ txHash: "", outputNotes: [] });
  requestSend = vi.fn().mockResolvedValue("tx-id");
  requestConsume = vi.fn().mockResolvedValue("tx-id");
  createAccount = vi.fn().mockResolvedValue("account-id");
}

const withWalletProvider = (adapter: Adapter) => {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <WalletProvider wallets={[adapter]}>{children}</WalletProvider>;
  };
};

describe("requestGuardianInfo wiring (useWallet)", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("is undefined before a wallet is selected", () => {
    const stubAdapter = new StubAdapter();
    const { result } = renderHook(() => useWallet(), {
      wrapper: withWalletProvider(stubAdapter),
    });

    expect(result.current.requestGuardianInfo).toBeUndefined();
  });

  it("exposes requestGuardianInfo through the provider once selected", async () => {
    const stubAdapter = new StubAdapter();
    const { result } = renderHook(() => useWallet(), {
      wrapper: withWalletProvider(stubAdapter),
    });

    await act(() => result.current.select(stubAdapter.name));

    expect(typeof result.current.requestGuardianInfo).toBe("function");
  });

  it("rejects and does not reach the adapter when not connected", async () => {
    const stubAdapter = new StubAdapter();
    const { result } = renderHook(() => useWallet(), {
      wrapper: withWalletProvider(stubAdapter),
    });

    await act(() => result.current.select(stubAdapter.name));

    await expect(result.current.requestGuardianInfo!()).rejects.toThrow();
    expect(stubAdapter.requestGuardianInfo).not.toHaveBeenCalled();
  });
});

describe("missing WalletProvider context (useWallet)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("rejects connect() with the missing-provider error", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const { result } = renderHook(() => useWallet());

    const connectPromise = connectWithoutPerCallSettings(result.current);
    await expect(connectPromise).rejects.toBeInstanceOf(Error);
    await expect(connectPromise).rejects.toHaveProperty(
      "message",
      expect.stringMatching(
        /You have tried to\s+get "connect" on a WalletContext/
      )
    );
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringMatching(
        /You have tried to\s+get "connect" on a WalletContext/
      )
    );
  });

  it("rejects requestAssets() with the missing-provider error", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const { result } = renderHook(() => useWallet());

    const requestAssetsPromise = result.current.requestAssets!();
    await expect(requestAssetsPromise).rejects.toBeInstanceOf(Error);
    await expect(requestAssetsPromise).rejects.toHaveProperty(
      "message",
      expect.stringMatching(
        /You have tried to\s+get "requestAssets" on a WalletContext/
      )
    );
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringMatching(
        /You have tried to\s+get "requestAssets" on a WalletContext/
      )
    );
  });
});

describe("connect re-drive when already connected (useWallet, 0xMiden/wallet#470)", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("re-drives adapter.connect() when connect() is called again while already connected", async () => {
    const stubAdapter = new StubAdapter();
    // A successful connect flips the adapter to connected and emits `connect`,
    // so the provider transitions to connected (mirrors a real handshake).
    stubAdapter.connect = vi.fn().mockImplementation(async () => {
      stubAdapter.connected = true;
      stubAdapter.address = "0xabc";
      stubAdapter.publicKey = new Uint8Array([1, 2, 3]);
      stubAdapter.emit("connect", "0xabc");
    });

    const { result } = renderHook(() => useWallet(), {
      wrapper: withWalletProvider(stubAdapter),
    });

    await act(() => result.current.select(stubAdapter.name));

    await act(async () => {
      await connectWithoutPerCallSettings(result.current);
    });
    expect(stubAdapter.connect).toHaveBeenCalledTimes(1);
    expect(result.current.connected).toBe(true);

    // The in-app browser preserves the dApp's JS context across a
    // park/restore, so a re-opened dApp is still connected. A second
    // connect() must re-drive instead of silently no-opping (#470).
    await act(async () => {
      await connectWithoutPerCallSettings(result.current);
    });
    expect(stubAdapter.connect).toHaveBeenCalledTimes(2);
  });
});

describe("connect forwards the provider's current props (useWallet)", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("passes the props the provider has when connect() is called", async () => {
    const stubAdapter = new StubAdapter();
    let props = {
      network: WalletAdapterNetwork.Testnet,
      privateDataPermission: PrivateDataPermission.UponRequest,
      allowedPrivateData: AllowedPrivateData.None,
    };

    const { result, rerender } = renderHook(() => useWallet(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <WalletProvider wallets={[stubAdapter]} {...props}>
          {children}
        </WalletProvider>
      ),
    });

    await act(() => result.current.select(stubAdapter.name));

    // The app switches network and permissions after the wallet is selected.
    props = {
      network: WalletAdapterNetwork.Mainnet,
      privateDataPermission: PrivateDataPermission.Auto,
      allowedPrivateData: AllowedPrivateData.Assets,
    };
    rerender();

    await act(async () => {
      await connectWithoutPerCallSettings(result.current);
    });

    expect(stubAdapter.connect).toHaveBeenCalledWith(
      PrivateDataPermission.Auto,
      WalletAdapterNetwork.Mainnet,
      AllowedPrivateData.Assets
    );
  });
});

describe("autoConnect (useWallet)", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  async function mountWithStoredWallet(adapter: StubAdapter) {
    localStorage.setItem("walletName", JSON.stringify(adapter.name));
    renderHook(() => useWallet(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <WalletProvider wallets={[adapter]} autoConnect>
          {children}
        </WalletProvider>
      ),
    });
    await act(async () => {});
  }

  it("connects a stored Installed wallet on mount", async () => {
    const stubAdapter = new StubAdapter();
    await mountWithStoredWallet(stubAdapter);

    expect(stubAdapter.connect).toHaveBeenCalledTimes(1);
  });

  it("does not connect a stored Loadable wallet on mount", async () => {
    const stubAdapter = new StubAdapter();
    stubAdapter.readyState = WalletReadyState.Loadable;
    await mountWithStoredWallet(stubAdapter);

    expect(stubAdapter.connect).not.toHaveBeenCalled();
  });
});

describe("page lifecycle (useWallet)", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  async function selectWithOnError(onError: (error: WalletError) => void) {
    const stubAdapter = new StubAdapter();
    const { result } = renderHook(() => useWallet(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <WalletProvider wallets={[stubAdapter]} onError={onError}>
          {children}
        </WalletProvider>
      ),
    });
    await act(() => result.current.select(stubAdapter.name));
    expect(result.current.wallet?.adapter).toBe(stubAdapter);
    return { stubAdapter, result };
  }

  it("still handles adapter events after a canceled navigation", async () => {
    const onError = vi.fn();
    const { stubAdapter, result } = await selectWithOnError(onError);
    const error = new WalletError("lost the wallet");

    act(() => {
      window.dispatchEvent(new Event("beforeunload"));
      stubAdapter.emit("error", error);
      stubAdapter.emit("disconnect");
    });

    expect(onError).toHaveBeenCalledWith(error);
    expect(result.current.wallet).toBeNull();
  });

  it("ignores adapter events only while the page is hidden", async () => {
    const onError = vi.fn();
    const { stubAdapter } = await selectWithOnError(onError);
    const error = new WalletError("lost the wallet");

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
      stubAdapter.emit("error", error);
    });
    expect(onError).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(new Event("pageshow"));
      stubAdapter.emit("error", error);
    });
    expect(onError).toHaveBeenCalledWith(error);
  });
});
