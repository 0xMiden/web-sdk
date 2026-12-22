import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import {
  MidenProvider,
  useConsume,
  useImportAccount,
  useTransaction,
  useMiden,
} from "@miden-sdk/react";
import {
  WasmWebClient,
  MockWebClient,
  AccountStorageMode,
  AuthScheme,
  NoteType,
  TransactionFilter,
} from "@miden-sdk/miden-sdk";

// Any well-formed id no test creates.
const UNTRACKED_ACCOUNT_ID = "0x69817bcc6fb9f99127c2245f6979c5";

window.testAppError = null;
window.sdkLoaded = false;
window.sdkLoadError = null;
window.reactSdkReady = false;

window.addEventListener("error", (event) => {
  const message = event?.error?.message ?? event?.message ?? "Unknown error";
  const details = {
    message,
    filename: event?.filename ?? null,
    line: event?.lineno ?? null,
    column: event?.colno ?? null,
  };
  window.testAppError = JSON.stringify(details);
});

window.addEventListener("unhandledrejection", (event) => {
  const message =
    event?.reason?.message ?? event?.reason ?? "Unhandled rejection";
  const stack = event?.reason?.stack ?? null;
  window.testAppError = JSON.stringify({ message, stack });
});

const exposeSdk = (sdkExports) => {
  for (const [key, value] of Object.entries(sdkExports)) {
    window[key] = value;
  }
};

const initSdk = async () => {
  try {
    const sdkExports = await import("@miden-sdk/miden-sdk");
    exposeSdk(sdkExports);
    window.sdkLoaded = true;
  } catch (err) {
    console.error("Failed to load SDK:", err);
    window.sdkLoadError = err?.message ?? String(err);
  }
};

// MidenProvider creates its client through `WasmWebClient.createClient`, so
// that is the factory to replace. The args are not forwarded: the mock's
// signature starts with a serialized mock chain, not an rpcUrl.
const patchWebClient = () => {
  WasmWebClient.createClient = async () => MockWebClient.createClient();
};

const waitForClient = (isReady, client) => {
  if (!isReady || !client) {
    throw new Error("Miden client not ready");
  }
  return client;
};

const TestHarness = () => {
  const { client, isReady } = useMiden();
  const {
    execute,
    stage: transactionStage,
    error: transactionError,
  } = useTransaction();
  const {
    importAccount,
    account,
    isImporting,
    error: importError,
  } = useImportAccount();
  const { consume } = useConsume();

  useEffect(() => {
    window.reactSdkReady = !!isReady;
  }, [isReady]);

  useEffect(() => {
    window.__reactSdkState = () => ({
      isReady: !!isReady,
      transactionStage,
      transactionError: transactionError ? transactionError.message : null,
      isImporting,
      importError: importError ? importError.message : null,
      importedAccountId: account ? account.id().toString() : null,
    });
  }, [
    isReady,
    transactionStage,
    transactionError,
    isImporting,
    importError,
    account,
  ]);

  useEffect(() => {
    if (!isReady || !client) {
      return;
    }

    window.__reactSdk = {
      runTransaction: async () => {
        const readyClient = waitForClient(isReady, client);
        const wallet = await readyClient.newWallet(
          AccountStorageMode.private(),
          AuthScheme.Falcon
        );
        const faucet = await readyClient.newFaucet(
          AccountStorageMode.private(),
          false,
          "TEST",
          "TEST",
          8,
          BigInt(1000000),
          AuthScheme.Falcon
        );

        const request = readyClient.newMintTransactionRequest(
          wallet.id(),
          faucet.id(),
          NoteType.Public,
          BigInt(1)
        );

        const result = await execute({
          accountId: faucet.id(),
          request,
        });

        return { transactionId: result.transactionId };
      },
      importAccountFromFile: async () => {
        const readyClient = waitForClient(isReady, client);
        const wallet = await readyClient.newWallet(
          AccountStorageMode.private(),
          AuthScheme.Falcon
        );
        const accountFile = await readyClient.exportAccountFile(wallet.id());
        const imported = await importAccount({
          type: "file",
          file: accountFile,
        });
        return { accountId: imported.id().toString() };
      },
      // Consumes a minted note passed as a `Note` or a `NoteId`, first with an
      // account the client does not track so the call fails, then again with
      // the same object, and reads that object at the end.
      consumeAfterFailure: async (kind) => {
        const readyClient = waitForClient(isReady, client);
        const wallet = await readyClient.newWallet(
          AccountStorageMode.private(),
          AuthScheme.Falcon
        );
        const faucet = await readyClient.newFaucet(
          AccountStorageMode.private(),
          false,
          "TEST",
          "TEST",
          8,
          BigInt(1000000),
          AuthScheme.Falcon
        );
        const mintTxId = await readyClient.submitNewTransaction(
          faucet.id(),
          await readyClient.newMintTransactionRequest(
            wallet.id(),
            faucet.id(),
            NoteType.Public,
            BigInt(1000)
          )
        );
        await readyClient.proveBlock();
        await readyClient.syncState();
        const [mintTx] = await readyClient.getTransactions(
          TransactionFilter.ids([mintTxId])
        );
        const noteId = mintTx.outputNotes().notes()[0].id();
        const noteIdHex = noteId.toString();
        const input =
          kind === "NoteId"
            ? noteId
            : (await readyClient.getInputNote(noteIdHex)).toNote();

        let firstError = null;
        try {
          await consume({ accountId: UNTRACKED_ACCOUNT_ID, notes: [input] });
        } catch (err) {
          firstError = err.message;
        }

        await consume({ accountId: wallet.id().toString(), notes: [input] });
        await readyClient.proveBlock();
        await readyClient.syncState();
        const updated = await readyClient.getAccount(wallet.id());
        return {
          firstError,
          balance: updated.vault().getBalance(faucet.id()).toString(),
          noteIdHex,
          inputIdHex: (kind === "NoteId" ? input : input.id()).toString(),
        };
      },
    };
  }, [client, consume, execute, importAccount, isReady]);

  return null;
};

const App = () =>
  React.createElement(
    MidenProvider,
    { config: { autoSyncInterval: 0 } },
    React.createElement(TestHarness, null)
  );

patchWebClient();
initSdk();

const root = createRoot(document.getElementById("root"));
root.render(React.createElement(App, null));
