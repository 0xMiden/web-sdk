import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AllowedPrivateData,
  PrivateDataPermission,
  WalletAdapterNetwork,
  WalletReadyState,
} from "@miden-sdk/miden-wallet-adapter-base";

const walletContext = vi.hoisted(() => ({
  wallet: null as unknown,
  connecting: false,
  connected: false,
  connect: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@miden-sdk/miden-wallet-adapter-react", () => ({
  useWallet: () => walletContext,
}));

import { WalletConnectButton } from "../src/WalletConnectButton";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("WalletConnectButton", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    walletContext.wallet = {
      adapter: { name: "Other Wallet", icon: "data:image/svg+xml;base64," },
      readyState: WalletReadyState.Installed,
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
    walletContext.wallet = null;
  });

  it("passes the arguments it has when clicked to the context's connect", () => {
    act(() => {
      root.render(
        <WalletConnectButton network={WalletAdapterNetwork.Testnet} />
      );
    });
    act(() => {
      root.render(
        <WalletConnectButton
          network={WalletAdapterNetwork.Mainnet}
          privateDataPermission={PrivateDataPermission.Auto}
          allowedPrivateData={AllowedPrivateData.Assets}
        />
      );
    });

    act(() => {
      container.querySelector("button")!.click();
    });

    expect(walletContext.connect).toHaveBeenCalledTimes(1);
    expect(walletContext.connect).toHaveBeenCalledWith(
      PrivateDataPermission.Auto,
      WalletAdapterNetwork.Mainnet,
      AllowedPrivateData.Assets
    );
  });
});
