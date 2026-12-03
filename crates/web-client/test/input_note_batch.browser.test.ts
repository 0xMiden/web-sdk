// @ts-nocheck
import { test, expect } from "@playwright/test";

test("rolls back input notes and scripts when the second note write fails", async ({
  page,
}) => {
  await page.goto("http://localhost:8080");

  const result = await page.evaluate(async () => {
    const sdk = await import("./index.js");
    await sdk.MidenClient.ready();
    const storeName = "input-note-batch-rollback";
    const sender = sdk.TestUtils.createMockAccountId();
    const metadata = new sdk.NoteMetadata(
      sender,
      sdk.NoteType.Private,
      new sdk.NoteTag(0)
    );
    const scripts = [sdk.NoteScript.p2id(), sdk.NoteScript.p2ide()];
    const notes = scripts.map(
      (script, i) =>
        new sdk.Note(
          new sdk.NoteAssets([]),
          metadata,
          new sdk.NoteRecipient(
            new sdk.Word([BigInt(i + 1), 0n, 0n, 0n]),
            script,
            new sdk.NoteStorage(new sdk.FeltArray([]))
          )
        )
    );
    const expectedNotes = notes.map((note) => note.detailsCommitment().toHex());
    const expectedScripts = scripts.map((script) => script.root().toHex());
    const noteBatch = new sdk.NoteArray(notes);

    const requestResult = (request) =>
      new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const readKeys = async () => {
      const db = await requestResult(indexedDB.open(storeName));
      try {
        const tx = db.transaction(["inputNotes", "notesScripts"]);
        return await Promise.all([
          requestResult(tx.objectStore("inputNotes").getAllKeys()),
          requestResult(tx.objectStore("notesScripts").getAllKeys()),
        ]);
      } finally {
        db.close();
      }
    };

    const put = IDBObjectStore.prototype.put;
    let writes = 0;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === "inputNotes" && ++writes === 2) {
        throw new DOMException(
          "Injected second note write failure",
          "QuotaExceededError"
        );
      }
      return put.apply(this, args);
    };
    let failure;
    try {
      await sdk.TestUtils.upsertInputNotes(storeName, noteBatch);
    } catch (error) {
      failure = String(error);
    } finally {
      IDBObjectStore.prototype.put = put;
    }

    const afterFailure = await readKeys();
    await sdk.TestUtils.upsertInputNotes(storeName, noteBatch);
    const afterRetry = await readKeys();
    return {
      afterFailure,
      afterRetry,
      expectedNotes,
      expectedScripts,
      failure,
      writes,
    };
  });

  expect(result.writes).toBe(2);
  expect(result.failure).toContain("Injected second note write failure");
  expect(result.afterFailure, "failed batch persisted IndexedDB keys").toEqual([
    [],
    [],
  ]);
  expect(result.afterRetry).toEqual([
    result.expectedNotes.sort(),
    result.expectedScripts.sort(),
  ]);
});
