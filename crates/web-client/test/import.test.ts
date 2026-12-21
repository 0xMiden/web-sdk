// @ts-nocheck
import { test, expect } from "./test-setup";
import { isLocalhost } from "./playwright.global.setup";

test("account file import can retry after a temporary key storage error", async ({
  run,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "nodejs" || !isLocalhost(),
    "requires browser keystore callbacks and a local test node"
  );

  const result = await run(async ({ client, sdk }) => {
    const wallet = await client.newWallet(
      sdk.AccountStorageMode.private(),
      sdk.AuthScheme.AuthRpoFalcon512
    );
    const file = await client.exportAccountFile(wallet.id());
    const bytes = file.serialize();
    const keys = new Map<string, Uint8Array>();
    let storageAvailable = false;
    let writes = 0;
    const restored = await sdk.WasmWebClient.createClientWithExternalKeystore(
      window.rpcUrl,
      undefined,
      undefined,
      `${window.storeName}-file-import`,
      async (commitment) => keys.get(commitment.toString()),
      async (commitment, key) => {
        if (!storageAvailable) throw new Error("key storage unavailable");
        writes++;
        keys.set(commitment.toString(), key);
      },
      undefined,
      undefined,
      false,
      undefined,
      window.feeFaucetId
    );

    const importFile = () =>
      restored.importAccountFile(sdk.AccountFile.deserialize(bytes));
    const readImportError = () =>
      importFile().then(
        () => null,
        (error) => (error instanceof Error ? error.message : String(error))
      );

    try {
      const error = await readImportError();
      const trackedAfterFailure = Boolean(
        await restored.getAccount(wallet.id())
      );

      storageAvailable = true;
      const retryError = await readImportError();
      const imported = await restored.getAccount(wallet.id());
      const duplicateError = await readImportError();
      return {
        error,
        trackedAfterFailure,
        retryError,
        imported: imported?.id().toString(),
        expectedId: wallet.id().toString(),
        duplicateError,
        writes,
      };
    } finally {
      restored.terminate();
    }
  });

  expect(result.error).toContain("key storage unavailable");
  expect(result.trackedAfterFailure).toBe(false);
  expect(result.retryError).toBeNull();
  expect(result.imported).toBe(result.expectedId);
  expect(result.duplicateError).toContain("already being tracked");
  expect(result.writes).toBe(1);
});

test("account file import resumes after saving only one of two keys", async ({
  run,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "nodejs" || !isLocalhost(),
    "requires browser keystore callbacks and a local test node"
  );

  const result = await run(async ({ client, sdk }) => {
    const wallet = await client.newWallet(
      sdk.AccountStorageMode.private(),
      sdk.AuthScheme.AuthRpoFalcon512
    );
    await client.keystore.insert(
      wallet.id(),
      sdk.AuthSecretKey.ecdsaWithRNG(null)
    );
    const file = await client.exportAccountFile(wallet.id());
    const bytes = file.serialize();
    const keys = new Map<string, Uint8Array>();
    const writeAttempts = new Map<string, number>();
    let failSecondWrite = true;
    const restored = await sdk.WasmWebClient.createClientWithExternalKeystore(
      window.rpcUrl,
      undefined,
      undefined,
      `${window.storeName}-multi-key-file-import`,
      async (commitment) => keys.get(commitment.toString()),
      async (commitment, key) => {
        const id = commitment.toString();
        writeAttempts.set(id, (writeAttempts.get(id) ?? 0) + 1);
        if (keys.has(id)) throw new Error("key already stored");
        if (failSecondWrite && keys.size === 1) {
          throw new Error("second key write unavailable");
        }
        keys.set(id, key);
      },
      undefined,
      undefined,
      false,
      undefined,
      window.feeFaucetId
    );

    const readImportError = () =>
      restored.importAccountFile(sdk.AccountFile.deserialize(bytes)).then(
        () => null,
        (error) => (error instanceof Error ? error.message : String(error))
      );

    try {
      const firstError = await readImportError();
      const keysAfterFailure = keys.size;

      failSecondWrite = false;
      const retryError = await readImportError();
      const restoredKeyCount = retryError
        ? null
        : (await restored.exportAccountFile(wallet.id())).authSecretKeyCount();
      return {
        firstError,
        keysAfterFailure,
        retryError,
        restoredKeyCount,
        writeAttempts: Array.from(writeAttempts.values()),
      };
    } finally {
      restored.terminate();
    }
  });

  expect(result.firstError).toContain("second key write unavailable");
  expect(result.keysAfterFailure).toBe(1);
  expect(result.retryError).toBeNull();
  expect(result.restoredKeyCount).toBe(2);
  expect(result.writeAttempts).toEqual([1, 2]);
});

test("account file import restores an external key dropped after its association was saved", async ({
  run,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "nodejs" || !isLocalhost(),
    "requires browser keystore callbacks and a local test node"
  );

  const results = await run(async ({ client, sdk }) => {
    const wallet = await client.newWallet(
      sdk.AccountStorageMode.private(),
      sdk.AuthScheme.AuthRpoFalcon512
    );
    await client.keystore.insert(
      wallet.id(),
      sdk.AuthSecretKey.ecdsaWithRNG(null)
    );
    const fileBytes = (await client.exportAccountFile(wallet.id())).serialize();
    const [commitment] = await client.keystore.getCommitments(wallet.id());
    const commitmentId = commitment.serialize().toString();
    const key = await client.keystore.get(commitment);
    let associationKeyWrites = 0;
    const restore = async (scenario: string) => {
      const keys = new Map<string, Uint8Array>();
      const restored = await sdk.WasmWebClient.createClientWithExternalKeystore(
        window.rpcUrl,
        undefined,
        undefined,
        `${window.storeName}-file-import-${scenario}`,
        scenario === "insert-only"
          ? undefined
          : async (id) => {
              if (scenario === "get-rejects")
                throw new Error("external getKey denied");
              return keys.get(id.toString());
            },
        async (id, bytes) => {
          if (scenario === "insert-only")
            throw new Error("external insertKey denied");
          const name = id.toString();
          if (scenario === "association" && name === commitmentId) {
            associationKeyWrites++;
          }
          if (keys.has(name)) throw new Error("key already stored");
          keys.set(name, bytes);
          if (scenario === "insert-then-rejects")
            throw new Error("external write outcome unknown");
        },
        undefined,
        undefined,
        false,
        undefined,
        window.feeFaucetId
      );

      try {
        if (scenario === "key") {
          await restored.keystore.insert(wallet.id(), key);
          keys.clear();
        } else if (scenario === "association") {
          keys.set(commitmentId, key.serialize());
        } else if (scenario === "mismatch") {
          keys.set(
            commitmentId,
            sdk.AuthSecretKey.ecdsaWithRNG(null).serialize()
          );
        }
        const error = await restored
          .importAccountFile(sdk.AccountFile.deserialize(fileBytes))
          .then(
            () => null,
            (err) => (err instanceof Error ? err.message : String(err))
          );
        const count =
          error || scenario === "get-rejects"
            ? null
            : (
                await restored.exportAccountFile(wallet.id())
              ).authSecretKeyCount();
        const tracked = Boolean(await restored.getAccount(wallet.id()));
        return { error, count, tracked };
      } finally {
        restored.terminate();
      }
    };
    return {
      missingKey: await restore("key"),
      missingAssociation: await restore("association"),
      insertedThenRejected: await restore("insert-then-rejects"),
      mismatch: await restore("mismatch"),
      getterError: await restore("get-rejects"),
      insertOnlyError: await restore("insert-only"),
      associationKeyWrites,
    };
  });

  expect(results.missingKey).toEqual({ error: null, count: 2, tracked: true });
  expect(results.missingAssociation).toEqual({
    error: null,
    count: 2,
    tracked: true,
  });
  expect(results.associationKeyWrites).toBe(0);
  expect(results.insertedThenRejected).toEqual({
    error: null,
    count: 2,
    tracked: true,
  });
  expect(results.mismatch.error).toContain("stored secret does not match");
  expect(results.mismatch.tracked).toBe(false);
  expect(results.getterError.error).toContain("external getKey denied");
  expect(results.getterError.tracked).toBe(false);
  expect(results.insertOnlyError.error).toContain("external insertKey denied");
  expect(results.insertOnlyError.tracked).toBe(false);
});

test("account file import writes the local secret when an insert-only keystore left the account mapping", async ({
  run,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "nodejs" || !isLocalhost(),
    "requires browser keystore callbacks and a local test node"
  );

  const result = await run(async ({ client, sdk }) => {
    const wallet = await client.newWallet(
      sdk.AccountStorageMode.private(),
      sdk.AuthScheme.AuthRpoFalcon512
    );
    const bytes = (await client.exportAccountFile(wallet.id())).serialize();
    const [commitment] = await client.keystore.getCommitments(wallet.id());
    const key = await client.keystore.get(commitment);
    const storeName = window.storeName + "-mapping-handoff";
    const externalKeys = new Map<string, Uint8Array>();
    const external = await sdk.WasmWebClient.createClientWithExternalKeystore(
      window.rpcUrl,
      undefined,
      undefined,
      storeName,
      undefined,
      (id, secret) => {
        externalKeys.set(id.toString(), secret);
      },
      undefined,
      undefined,
      false,
      undefined,
      window.feeFaucetId
    );
    try {
      await external.keystore.insert(wallet.id(), key);
    } finally {
      external.terminate();
      await external.waitForIdle();
    }

    const local = await sdk.WasmWebClient.createClient(
      window.rpcUrl,
      undefined,
      undefined,
      storeName,
      undefined,
      false,
      undefined,
      window.feeFaucetId
    );
    try {
      const mappings = await local.keystore.getCommitments(wallet.id());
      const trackedBeforeImport = Boolean(await local.getAccount(wallet.id()));
      await local.importAccountFile(sdk.AccountFile.deserialize(bytes));
      const exported = await local.exportAccountFile(wallet.id()).then(
        (file) => ({ keyCount: file.authSecretKeyCount(), exportError: null }),
        (error) => ({
          keyCount: null,
          exportError: error instanceof Error ? error.message : String(error),
        })
      );
      return {
        ...exported,
        externalKeys: externalKeys.size,
        mappedKeys: mappings.length,
        trackedBeforeImport,
        trackedAfterImport: Boolean(await local.getAccount(wallet.id())),
      };
    } finally {
      local.terminate();
    }
  });

  expect(result.externalKeys).toBe(1);
  expect(result.mappedKeys).toBe(1);
  expect(result.trackedBeforeImport).toBe(false);
  expect(result.trackedAfterImport).toBe(true);
  expect(result.exportError).toBeNull();
  expect(result.keyCount).toBe(1);
});

test("public seed import writes keys before RPC lookup and reuses saved keys on retry", async ({
  run,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "nodejs" || !isLocalhost(),
    "requires browser keystore callbacks and a local test node"
  );

  const result = await run(async ({ sdk }) => {
    const seed = new Uint8Array(32);
    crypto.getRandomValues(seed);
    const keys = new Map<string, Uint8Array>();
    let storageAvailable = false;
    let writes = 0;

    const restored = await sdk.WasmWebClient.createClientWithExternalKeystore(
      window.rpcUrl,
      undefined,
      undefined,
      `${window.storeName}-seed-import-order`,
      async (commitment) => keys.get(commitment.toString()),
      async (commitment, key) => {
        if (!storageAvailable) throw new Error("key storage unavailable");
        const id = commitment.toString();
        if (keys.has(id)) throw new Error("key already stored");
        writes++;
        keys.set(id, key);
      },
      undefined,
      undefined,
      false,
      undefined,
      window.feeFaucetId
    );

    const readImportError = () =>
      restored
        .importPublicAccountFromSeed(seed, sdk.AuthScheme.AuthRpoFalcon512)
        .then(
          () => null,
          (error) => (error instanceof Error ? error.message : String(error))
        );

    try {
      const storageError = await readImportError();
      const writesAfterStorageFailure = writes;
      const keysAfterStorageFailure = keys.size;

      storageAvailable = true;
      const rpcError = await readImportError();
      const writesAfterFirstRpcFailure = writes;
      const keysAfterFirstRpcFailure = keys.size;

      const retryRpcError = await readImportError();
      const writesAfterRetry = writes;

      const accounts = await restored.getAccounts();
      return {
        storageError,
        writesAfterStorageFailure,
        keysAfterStorageFailure,
        rpcError,
        writesAfterFirstRpcFailure,
        keysAfterFirstRpcFailure,
        retryRpcError,
        writesAfterRetry,
        trackedAccounts: accounts.length,
      };
    } finally {
      restored.terminate();
    }
  });

  expect(result.storageError).toContain("key storage unavailable");
  expect(result.writesAfterStorageFailure).toBe(0);
  expect(result.keysAfterStorageFailure).toBe(0);
  expect(result.rpcError).toContain("failed to import public account");
  expect(result.writesAfterFirstRpcFailure).toBe(1);
  expect(result.keysAfterFirstRpcFailure).toBe(1);
  expect(result.retryRpcError).toContain("failed to import public account");
  expect(result.writesAfterRetry).toBe(1);
  expect(result.trackedAccounts).toBe(0);
});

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

      try {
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

        const restoredKeyCount = Number(
          (
            await freshClient.exportAccountFile(
              sdk.AccountId.fromHex(restoredAccountId)
            )
          ).authSecretKeyCount()
        );
        const duplicateError = await freshClient
          .importPublicAccountFromSeed(
            walletSeed,
            sdk.AuthScheme.AuthRpoFalcon512
          )
          .then(
            () => null,
            (error) => (error instanceof Error ? error.message : String(error))
          );

        return {
          skip: false,
          initialWalletIdStr: initialWalletId.toString(),
          restoredAccountId,
          initialBalance,
          restoredBalance: restoredBalance.toString(),
          initialCommitment,
          restoredAccountCommitment,
          restoredKeyCount,
          duplicateError,
        };
      } finally {
        freshClient.terminate?.();
        intClient.terminate?.();
      }
    });
    if (result.skip) {
      test.skip(true, "requires running node");
      return;
    }
    expect(result.restoredAccountId).toEqual(result.initialWalletIdStr);
    expect(result.restoredBalance).toEqual(result.initialBalance);
    expect(result.restoredAccountCommitment).toEqual(result.initialCommitment);
    expect(result.restoredKeyCount).toBe(1);
    expect(result.duplicateError).toContain("already being tracked");
  });

  test("raw client resolves friendly AuthScheme strings", async ({
    run,
  }, testInfo) => {
    // Covers the napi client wrapper; js/__tests__/client.test.js covers the
    // browser one. Serialize the mock chain into a fresh mock client so the
    // seed import runs on a store that does not already track the account.
    test.skip(testInfo.project.name !== "nodejs", "napi client wrapper only");
    test.slow();
    const result = await run(async ({ client, sdk, helpers }) => {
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

      const alreadyTrackedError = await client
        .importPublicAccountFromSeed(walletSeed, "falcon")
        .then(
          () => null,
          (error) => (error instanceof Error ? error.message : String(error))
        );

      const serializedChain = Array.from(await client.serializeMockChain());
      const freshClient = await helpers.createFreshMockClient(serializedChain);
      const imported = await freshClient.importPublicAccountFromSeed(
        walletSeed,
        "falcon"
      );
      const importedKeyCount = Number(
        (await freshClient.exportAccountFile(wallet.id())).authSecretKeyCount()
      );
      const duplicateError = await freshClient
        .importPublicAccountFromSeed(walletSeed, "falcon")
        .then(
          () => null,
          (error) => (error instanceof Error ? error.message : String(error))
        );

      return {
        ecdsaWalletId: ecdsaWallet.id().toString(),
        walletId: wallet.id().toString(),
        importedId: imported.id().toString(),
        importedKeyCount,
        alreadyTrackedError,
        duplicateError,
      };
    });
    expect(result.ecdsaWalletId).toBeTruthy();
    expect(result.importedId).toEqual(result.walletId);
    expect(result.importedKeyCount).toBe(1);
    expect(result.alreadyTrackedError).toContain("already being tracked");
    expect(result.duplicateError).toContain("already being tracked");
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
