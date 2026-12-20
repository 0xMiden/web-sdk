import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AllowedPrivateData,
  EventEmitter,
  PrivateDataPermission,
  WalletAdapterNetwork,
  WalletReadyState,
  type WalletAdapterEvents,
  type WalletName,
} from "@miden-sdk/miden-wallet-adapter-base";
import { WalletProvider } from "../../react/WalletProvider";
import { useWallet as useProviderWallet } from "../../react/useWallet";

const walletContext = vi.hoisted(() => ({
  wallets: [] as unknown[],
  wallet: null as unknown,
  select: vi.fn(),
  connect: vi.fn().mockResolvedValue(undefined),
}));
const useWallet = vi.hoisted(() => vi.fn());

vi.mock("@miden-sdk/miden-wallet-adapter-react", () => ({
  useWallet,
}));

vi.mock("@miden-sdk/miden-wallet-adapter-miden", () => ({
  MidenWalletName: "Bread Wallet",
}));

import { WalletModal } from "../src/WalletModal";
import { WalletModalContext } from "../src/useWalletModal";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function makeWallet(name: string, readyState: WalletReadyState) {
  return {
    adapter: Object.assign(new EventEmitter<WalletAdapterEvents>(), {
      name: name as WalletName,
      readyState,
      url: `https://wallets.example/${encodeURIComponent(name)}`,
      icon: "data:image/svg+xml;base64,",
      address: null as string | null,
      publicKey: null,
      connecting: false,
      connected: false,
      supportedTransactionVersions: null,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
      openInBread: vi.fn(),
    }),
    readyState,
  };
}

function listItem(name: string) {
  return Array.from(
    document.querySelectorAll<HTMLButtonElement>(
      ".wallet-adapter-modal-list .wallet-adapter-button"
    )
  ).find((item) => item.textContent?.includes(name));
}

describe("WalletModal", () => {
  const setVisible = vi.fn();
  let container: HTMLDivElement;
  let root: Root;

  function renderModal(
    wallets: ReturnType<typeof makeWallet>[],
    network?: WalletAdapterNetwork
  ) {
    walletContext.wallets = wallets;
    act(() => {
      root.render(
        <WalletModalContext.Provider value={{ visible: true, setVisible }}>
          <WalletModal network={network} />
        </WalletModalContext.Provider>
      );
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    useWallet.mockImplementation(() => walletContext);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.clearAllMocks();
    walletContext.wallet = null;
    localStorage.removeItem("walletName");
  });

  it("selects a Loadable Bread wallet and hands it off from inside the tap", () => {
    const bread = makeWallet("Bread Wallet", WalletReadyState.Loadable);
    renderModal([bread]);

    const button = document.querySelector<HTMLButtonElement>(
      ".wallet-adapter-modal-middle-button"
    );
    expect(button?.textContent).toBe("Open in Bread");
    expect(
      document.querySelector(".wallet-adapter-modal-chrome-badge")
    ).toBeNull();

    act(() => {
      button!.click();
      expect(walletContext.select).toHaveBeenCalledWith("Bread Wallet");
      expect(bread.adapter.openInBread).toHaveBeenCalledTimes(1);
    });
    expect(bread.adapter.connect).not.toHaveBeenCalled();
    expect(walletContext.connect).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(setVisible).toHaveBeenCalledWith(false);
  });

  it("hands off a Loadable Bread entry from inside the tap and still selects installed ones", () => {
    const other = makeWallet("Other Wallet", WalletReadyState.Installed);
    const bread = makeWallet("Bread Wallet", WalletReadyState.Loadable);
    renderModal([other, bread]);

    act(() => {
      listItem("Bread Wallet")!.click();
      expect(walletContext.select).toHaveBeenCalledWith("Bread Wallet");
      expect(bread.adapter.openInBread).toHaveBeenCalledTimes(1);
    });
    expect(bread.adapter.connect).not.toHaveBeenCalled();

    act(() => {
      listItem("Other Wallet")!.click();
    });
    expect(walletContext.select).toHaveBeenCalledWith("Other Wallet");
    expect(other.adapter.connect).not.toHaveBeenCalled();
  });

  it("selects a Loadable wallet that is not Bread", () => {
    const installed = makeWallet(
      "Installed Wallet",
      WalletReadyState.Installed
    );
    const other = makeWallet("Other Wallet", WalletReadyState.Loadable);
    renderModal([installed, other]);

    act(() => {
      listItem("Other Wallet")!.click();
    });
    expect(walletContext.select).toHaveBeenCalledWith("Other Wallet");
    expect(other.adapter.connect).not.toHaveBeenCalled();
    expect(other.adapter.openInBread).not.toHaveBeenCalled();
  });

  it("shows the store badge for a Loadable wallet that is not Bread", () => {
    const other = makeWallet("Other Wallet", WalletReadyState.Loadable);
    renderModal([other]);

    expect(
      document
        .querySelector(".wallet-adapter-modal-chrome-badge")
        ?.getAttribute("href")
    ).toBe(other.adapter.url);
    expect(
      document.querySelector(".wallet-adapter-modal-middle-button")
    ).toBeNull();
  });

  it.each([
    ["an Installed Bread", "Bread Wallet", WalletReadyState.Installed],
    [
      "a Loadable wallet that is not Bread",
      "Other Wallet",
      WalletReadyState.Loadable,
    ],
  ])("connects %s selected when it opens", (_, name, readyState) => {
    const wallet = makeWallet(name, readyState);
    walletContext.wallet = wallet;
    renderModal([wallet]);

    expect(walletContext.connect).toHaveBeenCalledTimes(1);
  });

  it("connects nothing when it opens with a Loadable Bread selected", () => {
    const bread = makeWallet("Bread Wallet", WalletReadyState.Loadable);
    walletContext.wallet = bread;
    renderModal([bread]);

    expect(walletContext.connect).not.toHaveBeenCalled();
  });

  it("leaves an open modal idle when only the WalletProvider settings change", async () => {
    useWallet.mockImplementation(useProviderWallet);
    const { adapter } = makeWallet("Other Wallet", WalletReadyState.Installed);
    adapter.connected = true;
    adapter.address = "0xabc";
    const wallets = [adapter];
    localStorage.setItem("walletName", JSON.stringify(adapter.name));

    function ReconnectButton() {
      const { connect } = useProviderWallet();
      return (
        <button
          onClick={() =>
            void connect(
              PrivateDataPermission.UponRequest,
              WalletAdapterNetwork.Testnet
            )
          }
        >
          Reconnect
        </button>
      );
    }

    async function renderWithProvider(
      privateDataPermission: PrivateDataPermission,
      network: WalletAdapterNetwork,
      allowedPrivateData: AllowedPrivateData
    ) {
      await act(async () => {
        root.render(
          <WalletProvider
            wallets={wallets}
            privateDataPermission={privateDataPermission}
            network={network}
            allowedPrivateData={allowedPrivateData}
          >
            <WalletModalContext.Provider value={{ visible: true, setVisible }}>
              <WalletModal />
            </WalletModalContext.Provider>
            <ReconnectButton />
          </WalletProvider>
        );
      });
    }

    await renderWithProvider(
      PrivateDataPermission.UponRequest,
      WalletAdapterNetwork.Testnet,
      AllowedPrivateData.None
    );
    expect(adapter.connect).toHaveBeenCalledTimes(1);

    await renderWithProvider(
      PrivateDataPermission.Auto,
      WalletAdapterNetwork.Mainnet,
      AllowedPrivateData.Assets
    );
    expect(adapter.connect).toHaveBeenCalledTimes(1);

    await act(async () => container.querySelector("button")!.click());
    expect(adapter.connect).toHaveBeenCalledTimes(2);
    expect(adapter.connect).toHaveBeenLastCalledWith(
      PrivateDataPermission.Auto,
      WalletAdapterNetwork.Mainnet,
      AllowedPrivateData.Assets
    );
  });

  it("forwards changed modal arguments through the latest context callback", () => {
    const wallet = makeWallet("Other Wallet", WalletReadyState.Installed);
    walletContext.wallet = wallet;
    renderModal([wallet], WalletAdapterNetwork.Testnet);
    expect(walletContext.connect).toHaveBeenCalledTimes(1);

    const latestConnect = vi.fn().mockResolvedValue(undefined);
    useWallet.mockImplementation(() => ({
      ...walletContext,
      connect: latestConnect,
    }));
    renderModal([wallet], WalletAdapterNetwork.Testnet);
    const previousCount = latestConnect.mock.calls.length;

    renderModal([wallet], WalletAdapterNetwork.Mainnet);
    expect(walletContext.connect).toHaveBeenCalledTimes(1);
    expect(latestConnect).toHaveBeenCalledTimes(previousCount + 1);
    expect(latestConnect).toHaveBeenLastCalledWith(
      PrivateDataPermission.UponRequest,
      WalletAdapterNetwork.Mainnet,
      AllowedPrivateData.None
    );
  });

  it("connects a newly selected wallet and selected Bread once it is installed", () => {
    const other = makeWallet("Other Wallet", WalletReadyState.Installed);
    const bread = makeWallet("Bread Wallet", WalletReadyState.Loadable);
    renderModal([other, bread]);
    expect(walletContext.connect).toHaveBeenCalledTimes(0);

    walletContext.wallet = other;
    renderModal([other, bread]);
    expect(walletContext.connect).toHaveBeenCalledTimes(1);

    walletContext.wallet = bread;
    renderModal([other, bread]);
    expect(walletContext.connect).toHaveBeenCalledTimes(1);

    const installedBread = { ...bread, readyState: WalletReadyState.Installed };
    walletContext.wallet = installedBread;
    renderModal([other, installedBread]);
    expect(walletContext.connect).toHaveBeenCalledTimes(2);
  });

  it("keeps the Chrome Web Store badge when the wallet is not detected", () => {
    const bread = makeWallet("Bread Wallet", WalletReadyState.NotDetected);
    renderModal([bread]);

    expect(
      document
        .querySelector(".wallet-adapter-modal-chrome-badge")
        ?.getAttribute("href")
    ).toBe(bread.adapter.url);
    expect(
      document.querySelector(".wallet-adapter-modal-middle-button")
    ).toBeNull();
  });
});
