import "./polyfills";
import { createRoot } from "react-dom/client";
import { TurnkeySignerProvider } from "@miden-sdk/turnkey-react";
import { MidenProvider } from "@miden-sdk/react";
import App from "./App";

createRoot(document.getElementById("root")!).render(
  <TurnkeySignerProvider
    config={{ defaultOrganizationId: import.meta.env.VITE_TURNKEY_ORG_ID }}
  >
    <MidenProvider config={{ rpcUrl: "devnet", prover: "devnet" }}>
      <App />
    </MidenProvider>
  </TurnkeySignerProvider>
);
