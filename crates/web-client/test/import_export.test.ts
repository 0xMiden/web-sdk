// TODO: Rename this / figure out rebasing with the other feature which has import tests

import test from "./playwright.global.setup";
import { Page, expect } from "@playwright/test";
import {
  clearStore,
  createNewFaucet,
  createNewWallet,
  fundAccountFromFaucet,
  getAccountBalance,
  getInputNote,
  setupConsumedNote,
  setupMintedNote,
  setupWalletAndFaucet,
  StorageMode,
} from "./webClientTestUtils";

const exportDb = async (page: Page) => {
  return await page.evaluate(async () => {
    const db = await window.exportStore(window.storeName);
    return JSON.stringify(db);
  });
};

const importDb = async (db: any, page: Page) => {
  return await page.evaluate(async (_db) => {
    await window.importStore(window.storeName, _db);
  }, db);
};

const getAccount = async (accountId: string, page: Page) => {
  return await page.evaluate(async (_accountId) => {
    const client = window.client;
    const accountId = window.AccountId.fromHex(_accountId);
    const account = await client.getAccount(accountId);
    return {
      accountId: account?.id().toString(),
      accountCommitment: account?.to_commitment().toHex(),
    };
  }, accountId);
};

const exportAccount = async (testingPage: Page, accountId: string) => {
  return await testingPage.evaluate(async (_accountId) => {
    const client = window.client;
    const accountId = window.AccountId.fromHex(_accountId);
    const accountFile = await client.exportAccountFile(accountId);
    return Array.from(accountFile.serialize());
  }, accountId);
};

const importAccount = async (testingPage: Page, accountBytes: number[]) => {
  return await testingPage.evaluate(async (_accountBytes) => {
    const client = window.client;
    const bytes = new Uint8Array(_accountBytes);
    const accountFile = window.AccountFile.deserialize(bytes);
    await client.importAccountFile(accountFile);
  }, accountBytes);
};

test.describe("export and import the db", () => {
  test.describe.configure({ timeout: 720000 });
  test("export db with an account, find the account when re-importing", async ({
    page,
  }) => {
    const { accountCommitment: initialAccountCommitment, accountId } =
      await setupWalletAndFaucet(page);
    const dbDump = await exportDb(page);

    await clearStore(page);

    await importDb(dbDump, page);

    const { accountCommitment } = await getAccount(accountId, page);

    expect(accountCommitment).toEqual(initialAccountCommitment);
  });

  test("exportStore and importStore reject with Error instances on failures", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const captureError = async (fn: () => Promise<unknown>) => {
        try {
          await fn();
          return null;
        } catch (error) {
          return {
            isError: error instanceof Error,
            message: (error as Error)?.message,
          };
        }
      };

      const invalidJsonError = await captureError(() =>
        window.importStore(window.storeName, "not valid json")
      );

      const failingStoreName = `${window.storeName}_open_failure`;
      const originalOpen = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function () {
        throw new Error("simulated open failure");
      };
      let exportOpenError = null;
      let importOpenError = null;
      try {
        exportOpenError = await captureError(() =>
          window.exportStore(failingStoreName)
        );
        importOpenError = await captureError(() =>
          window.importStore(failingStoreName, "{}")
        );
      } finally {
        IDBFactory.prototype.open = originalOpen;
      }

      const exportFailStoreName = `${window.storeName}_export_failure`;
      await window.exportStore(exportFailStoreName);
      const originalGetAll = IDBObjectStore.prototype.getAll;
      IDBObjectStore.prototype.getAll = function () {
        throw new Error("simulated export read failure");
      };
      let exportReadError = null;
      let exportConstraintError = null;
      try {
        exportReadError = await captureError(() =>
          window.exportStore(exportFailStoreName)
        );
        IDBObjectStore.prototype.getAll = function () {
          throw new DOMException(
            "simulated constraint failure",
            "ConstraintError"
          );
        };
        exportConstraintError = await captureError(() =>
          window.exportStore(exportFailStoreName)
        );
      } finally {
        IDBObjectStore.prototype.getAll = originalGetAll;
      }

      return {
        invalidJsonError,
        exportOpenError,
        importOpenError,
        exportReadError,
        exportConstraintError,
      };
    });

    expect(result.invalidJsonError?.isError).toBe(true);
    expect(result.invalidJsonError?.message).toContain(
      "failed to import store"
    );
    expect(result.invalidJsonError?.message).not.toContain("JsValue(");
    expect(result.exportOpenError?.isError).toBe(true);
    expect(result.exportOpenError?.message).toContain("failed to open store");
    expect(result.exportOpenError?.message).toContain("simulated open failure");
    expect(result.exportOpenError?.message).not.toContain("JsValue(");
    expect(result.importOpenError?.isError).toBe(true);
    expect(result.importOpenError?.message).toContain("failed to open store");
    expect(result.importOpenError?.message).toContain("simulated open failure");
    expect(result.importOpenError?.message).not.toContain("JsValue(");
    expect(result.exportReadError?.isError).toBe(true);
    expect(result.exportReadError?.message).toContain("failed to export store");
    expect(result.exportReadError?.message).toContain(
      "Error: simulated export read failure"
    );
    expect(result.exportReadError?.message).not.toContain("JsValue(");
    expect(result.exportConstraintError?.isError).toBe(true);
    expect(result.exportConstraintError?.message).toContain(
      "Failed to export store: ConstraintError: simulated constraint failure"
    );
    expect(result.exportConstraintError?.message).not.toContain("JsValue(");
  });
});

test.describe("export and import account", () => {
  test.describe.configure({ timeout: 720000 });
  test("should export and import a private account", async ({ page }) => {
    const walletSeed = new Uint8Array(32);
    crypto.getRandomValues(walletSeed);

    const storageMode = StorageMode.PRIVATE;
    const authSchemeId = 2;

    const initialWallet = await createNewWallet(page, {
      storageMode,
      authSchemeId,
      walletSeed,
    });
    const faucet = await createNewFaucet(page);

    const { targetAccountBalance: initialBalance } =
      await fundAccountFromFaucet(page, initialWallet.id, faucet.id);
    const { accountCommitment: initialCommitment } = await getAccount(
      initialWallet.id,
      page
    );
    const exportedAccount = await exportAccount(page, initialWallet.id);
    await clearStore(page);

    await importAccount(page, exportedAccount);

    const { accountCommitment: restoredCommitment } = await getAccount(
      initialWallet.id,
      page
    );

    const restoredBalance = await getAccountBalance(
      page,
      initialWallet.id,
      faucet.id
    );

    expect(restoredCommitment).toEqual(initialCommitment);
    expect(restoredBalance.toString()).toEqual(initialBalance);
  });
});

test.describe("export and import note", () => {
  test.describe.configure({ timeout: 720000 });
  const exportTypes = [
    ["Id", "NoteId"],
    ["Full", "NoteWithProof"],
    ["Details", "NoteDetails"],
  ];

  const exportNote = async (
    testingPage: Page,
    noteId: string,
    exportType: string
  ) => {
    return await testingPage.evaluate(
      async ({ noteId, exportType }) => {
        const format =
          window.NoteExportFormat[
            exportType as keyof typeof window.NoteExportFormat
          ];
        const noteFile = await window.client.exportNoteFile(noteId, format);
        return noteFile.noteType();
      },
      { noteId, exportType }
    );
  };

  const exportNoteSerialized = async (
    testingPage: Page,
    noteId: string,
    exportType: string
  ) => {
    return await testingPage.evaluate(
      async ({ noteId, exportType }) => {
        const format =
          window.NoteExportFormat[
            exportType as keyof typeof window.NoteExportFormat
          ];
        const noteFile = await window.client.exportNoteFile(noteId, format);
        return noteFile.serialize();
      },
      { noteId, exportType }
    );
  };

  const importSerializedNote = async (
    testingPage: Page,
    serializedNote: Uint8Array
  ) => {
    return await testingPage.evaluate(
      async ({ serializedNote }) => {
        const noteFile = window.NoteFile.deserialize(serializedNote);
        const importedNoteId = await window.client.importNoteFile(noteFile);
        return importedNoteId.toString();
      },
      { serializedNote }
    );
  };

  exportTypes.forEach(([exportType, expectedNoteType]) => {
    test(`export note as note file -- export type: ${exportType}`, async ({
      page,
    }) => {
      const { createdNoteId: noteId } = await setupMintedNote(page);

      await expect(exportNote(page, noteId, exportType)).resolves.toBe(
        expectedNoteType
      );
    });
  });

  test(`exporting non-existing note fails`, async ({ page }) => {
    // Random note id taken from testnet
    const noteId =
      "0x60b06dbb6c7435ab1d439df972e483bca43bc21654dce2611de98ec3896beaed";
    await expect(exportNote(page, noteId, "Full")).rejects.toThrowError(
      "No output note found"
    );
  });

  test(`exporting and then importing note`, async ({ page }) => {
    // Capture a store snapshot that already carries the genesis block header
    // but predates the minted note.
    await page.evaluate(async () => {
      await window.client.syncState();
    });
    const genesisOnlyDb = await exportDb(page);

    const { createdNoteId: noteId } = await setupMintedNote(page);

    const serializedNoteFile = await exportNoteSerialized(page, noteId, "Full");

    // Clear the store and restore the pre-mint snapshot, so the note import
    // below runs against a store that knows the chain's genesis but not the
    // note.
    await clearStore(page);
    await importDb(genesisOnlyDb, page);
    await expect(async () => {
      return await page.evaluate(
        async ({ noteId }) => {
          return await window.client.getOutputNote(noteId);
        },
        { noteId }
      );
    }).rejects.toThrow("Note not found");

    await importSerializedNote(page, serializedNoteFile);

    const reimported = await getInputNote(noteId, page);
    expect(reimported.noteId).toBe(noteId);
  });

  test(`export input note`, async ({ page }) => {
    const { consumedNoteId: noteId } = await setupConsumedNote(page);
    const exportInputNote = async () => {
      return await page.evaluate(
        async ({ noteId }) => {
          const client = window.client;
          const inputNoteRecord = await client.getInputNote(noteId);
          return window.NoteFile.fromInputNote(
            inputNoteRecord.toInputNote()
          ).noteType();
        },
        { noteId }
      );
    };

    await expect(exportInputNote()).resolves.toBe("NoteWithProof");
  });

  test(`export output note`, async ({ page }) => {
    const { consumedNoteId: noteId } = await setupConsumedNote(page);
    const exportInputNote = async () => {
      return await page.evaluate(
        async ({ noteId }) => {
          const client = window.client;
          const account1 = await client.newWallet(
            window.AccountStorageMode.private(),
            window.AuthScheme.AuthRpoFalcon512
          );
          const account2 = await client.newWallet(
            window.AccountStorageMode.private(),
            window.AuthScheme.AuthRpoFalcon512
          );
          const faucet = await client.newFaucet(
            window.AccountStorageMode.private(),
            false,
            "DAG",
            "DAG",
            8,
            BigInt(10000000),
            window.AuthScheme.AuthRpoFalcon512
          );

          const p2IdNote = window.Note.createP2IDNote(
            account1.id(),
            account2.id(),
            new window.NoteAssets([
              new window.FungibleAsset(faucet.id(), BigInt(1)),
            ]),
            window.NoteType.Public,
            new window.NoteAttachment()
          );
          return window.NoteFile.fromOutputNote(
            window.OutputNote.full(p2IdNote)
          ).noteType();
        },
        { noteId }
      );
    };

    await expect(exportInputNote()).resolves.toBe("NoteDetails");
  });
});
