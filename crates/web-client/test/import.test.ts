// @ts-nocheck
import { test, expect } from "./test-setup";

test.describe("import from seed", () => {
  test("should import same public account from seed", async ({ run }) => {
    test.slow();
    const result = await run(async ({ sdk, helpers }) => {
      const integration = await helpers.createIntegrationClient();
      if (!integration) return { skip: true };
      const { client: intClient } = integration;

      const walletSeed = new Uint8Array(32);
      crypto.getRandomValues(walletSeed);

      const initialWallet = await intClient.newWallet(
        sdk.AccountStorageMode.public(),
        sdk.AuthScheme.AuthRpoFalcon512,
        walletSeed
      );
      const initialWalletId = initialWallet.id();

      const faucet = await intClient.newFaucet(
        sdk.AccountStorageMode.public(),
        false,
        "DAG",
        "DAG",
        8,
        sdk.u64(10000000),
        sdk.AuthScheme.AuthRpoFalcon512
      );
      const faucetId = faucet.id();

      // Mint
      await intClient.syncState();
      await helpers.fundAccounts([faucetId, initialWalletId], intClient);
      const mintRequest = await intClient.newMintTransactionRequest(
        initialWalletId,
        faucetId,
        sdk.NoteType.Private,
        sdk.u64(1000)
      );
      let execResult = await intClient.executeTransaction(
        faucetId,
        mintRequest
      );
      let prover = sdk.TransactionProver.newLocalProver();
      let proven = await intClient.proveTransaction(execResult, prover);
      let height = await intClient.submitProvenTransaction(proven, execResult);
      let execUpdate = await intClient.applyTransaction(execResult, height);
      let txId = execUpdate.executedTransaction().id().toHex();
      const createdNoteId = execUpdate
        .createdNotes()
        .notes()[0]
        .id()
        .toString();

      // Wait for mint tx
      let timeWaited = 0;
      while (timeWaited < 45000) {
        await intClient.syncState();
        const uncommitted = await intClient.getTransactions(
          sdk.TransactionFilter.uncommitted()
        );
        const ids = uncommitted.map((tx) => tx.id().toHex());
        if (!ids.includes(txId)) break;
        await new Promise((r) => setTimeout(r, 1000));
        timeWaited += 1000;
      }

      // Consume
      await intClient.syncState();
      const inputNoteRecord = await intClient.getInputNote(createdNoteId);
      const note = inputNoteRecord.toNote();
      const consumeRequest = await intClient.newConsumeTransactionRequest(
        [note],
        initialWalletId
      );
      execResult = await intClient.executeTransaction(
        initialWalletId,
        consumeRequest
      );
      prover = sdk.TransactionProver.newLocalProver();
      proven = await intClient.proveTransaction(execResult, prover);
      height = await intClient.submitProvenTransaction(proven, execResult);
      execUpdate = await intClient.applyTransaction(execResult, height);
      txId = execUpdate.executedTransaction().id().toHex();

      // Wait for consume tx
      timeWaited = 0;
      while (timeWaited < 45000) {
        await intClient.syncState();
        const uncommitted = await intClient.getTransactions(
          sdk.TransactionFilter.uncommitted()
        );
        const ids = uncommitted.map((tx) => tx.id().toHex());
        if (!ids.includes(txId)) break;
        await new Promise((r) => setTimeout(r, 1000));
        timeWaited += 1000;
      }

      const initialAccount = await intClient.getAccount(initialWalletId);
      const initialBalance = initialAccount
        .vault()
        .getBalance(faucetId)
        .toString();
      const initialCommitment = initialAccount.to_commitment().toHex();

      // Create a fresh client (separate store) and import the wallet from seed
      const integration2 = await helpers.createIntegrationClient();
      if (!integration2) return { skip: true };
      const { client: freshClient } = integration2;

      await freshClient.syncState();
      const restoredAccount = await freshClient.importPublicAccountFromSeed(
        walletSeed,
        sdk.AuthScheme.AuthRpoFalcon512
      );

      const restoredAccountId = restoredAccount.id().toString();

      const restoredAccountObj = await freshClient.getAccount(
        sdk.AccountId.fromHex(restoredAccountId)
      );
      const restoredAccountCommitment = restoredAccountObj
        .to_commitment()
        .toHex();

      const restoredBalance = restoredAccountObj
        .vault()
        .getBalance(sdk.AccountId.fromHex(faucetId.toString()));

      return {
        skip: false,
        initialWalletIdStr: initialWalletId.toString(),
        restoredAccountId,
        initialBalance,
        restoredBalance: restoredBalance.toString(),
        initialCommitment,
        restoredAccountCommitment,
      };
    });
    if (result.skip) {
      test.skip(true, "requires running node");
      return;
    }
    expect(result.restoredAccountId).toEqual(result.initialWalletIdStr);
    expect(result.restoredBalance).toEqual(result.initialBalance);
    expect(result.restoredAccountCommitment).toEqual(result.initialCommitment);
  });

  test("raw client resolves friendly AuthScheme strings", async ({
    run,
  }, testInfo) => {
    // Covers the napi client wrapper; js/__tests__/client.test.js covers the
    // browser one. The import below runs on the client that created the
    // account, because the napi mock RPC serves no other client's accounts and
    // the IndexedDB store rejects re-importing an account it already tracks.
    test.skip(testInfo.project.name !== "nodejs", "napi client wrapper only");
    test.slow();
    const result = await run(async ({ client, sdk }) => {
      await client.syncState();

      const ecdsaWallet = await client.newWallet(
        sdk.AccountStorageMode.private(),
        "ecdsa"
      );

      // A public wallet can be imported from its seed once a transaction of
      // its own has put it on the mock chain.
      const walletSeed = new Uint8Array(32);
      crypto.getRandomValues(walletSeed);
      const wallet = await client.newWallet(
        sdk.AccountStorageMode.public(),
        "falcon",
        walletSeed
      );
      const faucet = await client.newFaucet(
        sdk.AccountStorageMode.private(),
        false,
        "DAG",
        "DAG",
        8,
        sdk.u64(10000000),
        "falcon"
      );

      const mintTransactionId = await client.submitNewTransaction(
        faucet.id(),
        await client.newMintTransactionRequest(
          wallet.id(),
          faucet.id(),
          sdk.NoteType.Public,
          sdk.u64(1000)
        )
      );
      await client.proveBlock();
      await client.syncState();
      const [mintRecord] = await client.getTransactions(
        sdk.TransactionFilter.ids([mintTransactionId])
      );
      const mintedNoteId = mintRecord.outputNotes().notes()[0].id().toString();
      const mintedNote = (await client.getInputNote(mintedNoteId)).toNote();
      await client.submitNewTransaction(
        wallet.id(),
        await client.newConsumeTransactionRequest([mintedNote], wallet.id())
      );
      await client.proveBlock();
      await client.syncState();

      const imported = await client.importPublicAccountFromSeed(
        walletSeed,
        "falcon"
      );
      return {
        ecdsaWalletId: ecdsaWallet.id().toString(),
        walletId: wallet.id().toString(),
        importedId: imported.id().toString(),
      };
    });
    expect(result.ecdsaWalletId).toBeTruthy();
    expect(result.importedId).toEqual(result.walletId);
  });
});

test.describe("import public account by id", () => {
  test("should import public account from id", async ({ run }) => {
    test.slow();
    const result = await run(async ({ sdk, helpers }) => {
      const integration = await helpers.createIntegrationClient();
      if (!integration) return { skip: true };
      const { client: intClient } = integration;

      const walletSeed = new Uint8Array(32);
      crypto.getRandomValues(walletSeed);

      const initialWallet = await intClient.newWallet(
        sdk.AccountStorageMode.public(),
        sdk.AuthScheme.AuthRpoFalcon512,
        walletSeed
      );
      const initialWalletId = initialWallet.id();

      const faucet = await intClient.newFaucet(
        sdk.AccountStorageMode.public(),
        false,
        "DAG",
        "DAG",
        8,
        sdk.u64(10000000),
        sdk.AuthScheme.AuthRpoFalcon512
      );
      const faucetId = faucet.id();

      // Mint
      await intClient.syncState();
      await helpers.fundAccounts([faucetId, initialWalletId], intClient);
      const mintRequest = await intClient.newMintTransactionRequest(
        initialWalletId,
        faucetId,
        sdk.NoteType.Private,
        sdk.u64(1000)
      );
      let execResult = await intClient.executeTransaction(
        faucetId,
        mintRequest
      );
      let prover = sdk.TransactionProver.newLocalProver();
      let proven = await intClient.proveTransaction(execResult, prover);
      let height = await intClient.submitProvenTransaction(proven, execResult);
      let execUpdate = await intClient.applyTransaction(execResult, height);
      let txId = execUpdate.executedTransaction().id().toHex();
      const createdNoteId = execUpdate
        .createdNotes()
        .notes()[0]
        .id()
        .toString();

      // Wait for mint tx
      let timeWaited = 0;
      while (timeWaited < 45000) {
        await intClient.syncState();
        const uncommitted = await intClient.getTransactions(
          sdk.TransactionFilter.uncommitted()
        );
        const ids = uncommitted.map((tx) => tx.id().toHex());
        if (!ids.includes(txId)) break;
        await new Promise((r) => setTimeout(r, 1000));
        timeWaited += 1000;
      }

      // Consume
      await intClient.syncState();
      const inputNoteRecord = await intClient.getInputNote(createdNoteId);
      const note = inputNoteRecord.toNote();
      const consumeRequest = await intClient.newConsumeTransactionRequest(
        [note],
        initialWalletId
      );
      execResult = await intClient.executeTransaction(
        initialWalletId,
        consumeRequest
      );
      prover = sdk.TransactionProver.newLocalProver();
      proven = await intClient.proveTransaction(execResult, prover);
      height = await intClient.submitProvenTransaction(proven, execResult);
      execUpdate = await intClient.applyTransaction(execResult, height);
      txId = execUpdate.executedTransaction().id().toHex();

      // Wait for consume tx
      timeWaited = 0;
      while (timeWaited < 45000) {
        await intClient.syncState();
        const uncommitted = await intClient.getTransactions(
          sdk.TransactionFilter.uncommitted()
        );
        const ids = uncommitted.map((tx) => tx.id().toHex());
        if (!ids.includes(txId)) break;
        await new Promise((r) => setTimeout(r, 1000));
        timeWaited += 1000;
      }

      const initialAccount = await intClient.getAccount(initialWalletId);
      const initialBalance = initialAccount
        .vault()
        .getBalance(faucetId)
        .toString();
      const initialCommitment = initialAccount.to_commitment().toHex();

      // Create a fresh client (separate store) and import by account ID
      const integration2 = await helpers.createIntegrationClient();
      if (!integration2) return { skip: true };
      const { client: freshClient } = integration2;

      const accountIdObj = sdk.AccountId.fromHex(initialWalletId.toString());
      await freshClient.importAccountById(accountIdObj);
      const restoredAccount = await freshClient.getAccount(accountIdObj);

      const restoredAccountId = restoredAccount.id().toString();
      const restoredAccountCommitment = restoredAccount.to_commitment().toHex();
      const restoredBalance = restoredAccount
        .vault()
        .getBalance(sdk.AccountId.fromHex(faucetId.toString()));

      return {
        skip: false,
        initialWalletIdStr: initialWalletId.toString(),
        restoredAccountId,
        initialBalance,
        restoredBalance: restoredBalance.toString(),
        initialCommitment,
        restoredAccountCommitment,
      };
    });
    if (result.skip) {
      test.skip(true, "requires running node");
      return;
    }
    expect(result.restoredAccountId).toEqual(result.initialWalletIdStr);
    expect(result.restoredBalance).toEqual(result.initialBalance);
    expect(result.restoredAccountCommitment).toEqual(result.initialCommitment);
  });
});

test.describe("import files", () => {
  test("importAccountFile and importNoteFile leave the file usable for another import", async ({
    run,
  }) => {
    const result = await run(async ({ sdk, helpers }) => {
      const source = await helpers.createFreshMockClient();
      const wallet = await source.newWallet(
        sdk.AccountStorageMode.private(),
        sdk.AuthScheme.AuthRpoFalcon512,
        new Uint8Array(32).fill(3)
      );
      const faucet = await source.newFaucet(
        sdk.AccountStorageMode.private(),
        false,
        "DAG",
        "DAG",
        8,
        sdk.u64(10000000),
        sdk.AuthScheme.AuthRpoFalcon512
      );
      const accountFile = await source.exportAccountFile(wallet.id());
      const note = sdk.Note.createP2IDNote(
        faucet.id(),
        wallet.id(),
        new sdk.NoteAssets([new sdk.FungibleAsset(faucet.id(), sdk.u64(1))]),
        sdk.NoteType.Private,
        new sdk.NoteAttachment()
      );
      const noteFile = sdk.NoteFile.fromNoteDetails(
        new sdk.NoteDetails(note.assets(), note.recipient())
      );

      // A call that receives a freed handle never settles, so bound each one
      // to report that instead of hanging the test.
      const settle = (promise, label) =>
        Promise.race([
          promise,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error(`${label} did not settle in 20 s`)),
              20000
            )
          ),
        ]);

      // Import the very same file objects into two clients, as a retry or a
      // restore into a second store would: the second import must not see
      // freed handles.
      const imported = [];
      for (let i = 0; i < 2; i++) {
        const target = await helpers.createFreshMockClient();
        await settle(
          target.importAccountFile(accountFile),
          `importAccountFile #${i + 1}`
        );
        const noteRef = await settle(
          target.importNoteFile(noteFile),
          `importNoteFile #${i + 1}`
        );
        const account = await target.getAccount(wallet.id());
        imported.push({
          accountId: account?.id().toString() ?? null,
          noteRef,
        });
      }

      return {
        wallet: wallet.id().toString(),
        imported,
        fileAccountId: accountFile.accountId().toString(),
        fileNoteType: noteFile.noteType(),
      };
    });

    expect(result.imported).toHaveLength(2);
    for (const entry of result.imported) {
      expect(entry.accountId).toBe(result.wallet);
      expect(entry.noteRef).toBe(result.imported[0].noteRef);
    }
    expect(result.fileAccountId).toBe(result.wallet);
    expect(typeof result.fileNoteType).toBe("string");
  });
});
