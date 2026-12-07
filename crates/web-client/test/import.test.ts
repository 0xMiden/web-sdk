// @ts-nocheck
import { test, expect } from "./test-setup";
import { isLocalhost, mockTest } from "./playwright.global.setup";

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

function grpcVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    const byte = v & 0x7f;
    v >>>= 7;
    bytes.push(byte | (v ? 0x80 : 0));
  } while (v);
  return Buffer.from(bytes);
}

function grpcBytesField(field: number, value: Buffer): Buffer {
  return Buffer.concat([
    grpcVarint((field << 3) | 2),
    grpcVarint(value.length),
    value,
  ]);
}

function grpcVarintField(field: number, value: number): Buffer {
  return Buffer.concat([grpcVarint(field << 3), grpcVarint(value)]);
}

function grpcFixed32Field(field: number, value: number): Buffer {
  const bytes = Buffer.alloc(5);
  bytes[0] = (field << 3) | 5;
  bytes.writeUInt32LE(value >>> 0, 1);
  return bytes;
}

function grpcFrame(message: Buffer, flags = 0): Buffer {
  const header = Buffer.alloc(5);
  header[0] = flags;
  header.writeUInt32BE(message.length, 1);
  return Buffer.concat([header, message]);
}

function mockGenesisHeaderResponse(): Buffer {
  const zeroWord = grpcBytesField(1, Buffer.alloc(32));
  const secpGenPubKey = Buffer.from(
    "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    "hex"
  );
  const pubKeyMsg = grpcBytesField(1, secpGenPubKey);
  const validatorConfig = Buffer.concat([
    grpcBytesField(1, pubKeyMsg),
    grpcVarintField(2, 1),
  ]);
  const feeParameters = grpcFixed32Field(1, 0);
  const blockNum = grpcFixed32Field(1, 0);
  const header = Buffer.concat([
    grpcVarintField(1, 1), // BlockVersion::V1
    grpcFixed32Field(2, 0), // timestamp
    grpcBytesField(3, blockNum),
    grpcBytesField(4, zeroWord),
    grpcBytesField(5, zeroWord),
    grpcBytesField(6, zeroWord),
    grpcBytesField(7, zeroWord),
    grpcBytesField(8, zeroWord),
    grpcBytesField(9, zeroWord),
    grpcBytesField(10, validatorConfig),
    grpcBytesField(11, feeParameters),
    grpcBytesField(12, zeroWord),
  ]);
  return grpcBytesField(1, header);
}

mockTest.describe("external keystore with getKey only", () => {
  mockTest(
    "rejects missing-insertKey writes and preserves matching-key imports",
    async ({ page }) => {
      let accountDetailsCalls = 0;
      const genesisPayload = mockGenesisHeaderResponse();
      await page.route(
        "http://localhost:8080/miden.node.v1.NodeService/*",
        async (route) => {
          const url = route.request().url();
          if (url.endsWith("/GetBlockHeaderByNumber")) {
            await route.fulfill({
              status: 200,
              contentType: "application/grpc-web+proto",
              body: Buffer.concat([
                grpcFrame(genesisPayload),
                grpcFrame(Buffer.from("grpc-status: 0\r\n"), 0x80),
              ]),
            });
            return;
          }
          if (url.endsWith("/GetAccountDetails")) {
            accountDetailsCalls += 1;
          }
          await route.fulfill({
            status: 200,
            contentType: "application/grpc-web+proto",
            body: grpcFrame(
              Buffer.from("grpc-status: 5\r\ngrpc-message: mock not found\r\n"),
              0x80
            ),
          });
        }
      );

      const result = await page.evaluate(async () => {
        const w = window;
        const mock = await w.MockWasmWebClient.createClient();
        const fixtureWallet = await mock.newWallet(
          w.AccountStorageMode.private(),
          w.AuthScheme.AuthRpoFalcon512
        );
        const fixtureIdHex = fixtureWallet.id().toString();
        const accountFile = await mock.exportAccountFile(
          w.AccountId.fromHex(fixtureIdHex)
        );
        const accountFileBytes = Array.from(accountFile.serialize());
        const commitments = await mock.keystore.getCommitments(
          w.AccountId.fromHex(fixtureIdHex)
        );
        const commitment = commitments[0];
        const commitmentHex = commitment.toHex();
        const fixtureKey = await mock.keystore.get(
          w.Word.fromHex(commitmentHex)
        );
        const secretKeyBytes = Array.from(fixtureKey.serialize());
        mock.terminate();

        const countIndexedDbRows = (dbName: string) =>
          new Promise<{ auths: number; mappings: number }>(
            (resolve, reject) => {
              const req = indexedDB.open(dbName);
              req.onerror = () => reject(req.error);
              req.onsuccess = () => {
                const db = req.result;
                try {
                  const tx = db.transaction(
                    ["accountAuth", "accountKeyMapping"],
                    "readonly"
                  );
                  const authReq = tx.objectStore("accountAuth").count();
                  const mapReq = tx.objectStore("accountKeyMapping").count();
                  tx.oncomplete = () => {
                    db.close();
                    resolve({
                      auths: authReq.result,
                      mappings: mapReq.result,
                    });
                  };
                  tx.onerror = () => {
                    db.close();
                    reject(tx.error);
                  };
                } catch (err) {
                  db.close();
                  reject(err);
                }
              };
            }
          );

        const runCase = async (
          tag: string,
          getKeyReturnMatched: boolean,
          fn: (ctx: {
            client: any;
            getKeyCalls: () => number;
          }) => Promise<unknown>
        ) => {
          const storeName = `GetOnlyKeystore_${tag}_${Date.now()}_${Math.random()}`;
          let getCalls = 0;
          const external =
            await w.WasmWebClient.createClientWithExternalKeystore(
              "http://localhost:8080",
              undefined,
              undefined,
              storeName,
              async () => {
                getCalls += 1;
                return getKeyReturnMatched
                  ? new Uint8Array(secretKeyBytes)
                  : undefined;
              },
              undefined,
              async () => {
                throw new Error("sign unused");
              },
              undefined,
              false
            );
          let error: string | null = null;
          let value: unknown = null;
          try {
            value = await fn({
              client: external,
              getKeyCalls: () => getCalls,
            });
          } catch (err) {
            error = err instanceof Error ? err.message : String(err);
          }

          const trackedAccounts = (await external.getAccounts()).length;
          const externalMappings = (
            await external.keystore.getCommitments(
              w.AccountId.fromHex(fixtureIdHex)
            )
          ).length;
          external.terminate();

          const local = await w.WasmWebClient.createClient(
            "http://localhost:8080",
            undefined,
            undefined,
            storeName,
            undefined,
            false
          );
          let hasLocalSecret = false;
          try {
            hasLocalSecret = Boolean(
              await local.keystore.get(w.Word.fromHex(commitmentHex))
            );
          } catch {
            hasLocalSecret = false;
          }
          const localMappings = (
            await local.keystore.getCommitments(
              w.AccountId.fromHex(fixtureIdHex)
            )
          ).length;
          local.terminate();
          const counts = await countIndexedDbRows(storeName);
          return {
            error,
            value,
            getCalls,
            trackedAccounts,
            externalMappings,
            hasLocalSecret,
            localMappings,
            indexedDbAuths: counts.auths,
            indexedDbMappings: counts.mappings,
          };
        };

        const importMissing = await runCase(
          "importMissing",
          false,
          async ({ client }) => {
            return await client.importAccountFile(
              w.AccountFile.deserialize(new Uint8Array(accountFileBytes))
            );
          }
        );

        const seedMissing = await runCase(
          "seedMissing",
          false,
          async ({ client }) => {
            const seed = new Uint8Array(32);
            seed[0] = 42;
            return await client.importPublicAccountFromSeed(
              seed,
              w.AuthScheme.AuthRpoFalcon512
            );
          }
        );

        const directInsert = await runCase(
          "directInsert",
          false,
          async ({ client }) => {
            const key = w.AuthSecretKey.deserialize(
              new Uint8Array(secretKeyBytes)
            );
            await client.keystore.insert(
              w.AccountId.fromHex(fixtureIdHex),
              key
            );
            return "inserted";
          }
        );

        const importMatched = await runCase(
          "importMatched",
          true,
          async ({ client }) => {
            const msg = await client.importAccountFile(
              w.AccountFile.deserialize(new Uint8Array(accountFileBytes))
            );
            const accounts = await client.getAccounts();
            const exported = await client.exportAccountFile(
              w.AccountId.fromHex(fixtureIdHex)
            );
            return {
              msg,
              trackedId: accounts[0]?.id().toString() ?? null,
              exportedKeyCount: exported.authSecretKeyCount(),
            };
          }
        );

        return {
          fixtureId: fixtureIdHex,
          importMissing,
          seedMissing,
          directInsert,
          importMatched,
        };
      });

      expect(result.importMissing.error).toMatch(/insertKey/i);
      expect(result.importMissing.getCalls).toBe(1);
      expect(result.importMissing.trackedAccounts).toBe(0);
      expect(result.importMissing.externalMappings).toBe(0);
      expect(result.importMissing.hasLocalSecret).toBe(false);
      expect(result.importMissing.localMappings).toBe(0);
      expect(result.importMissing.indexedDbAuths).toBe(0);
      expect(result.importMissing.indexedDbMappings).toBe(0);

      expect(result.seedMissing.error).toMatch(/insertKey/i);
      expect(accountDetailsCalls).toBe(0);
      expect(result.seedMissing.trackedAccounts).toBe(0);
      expect(result.seedMissing.hasLocalSecret).toBe(false);
      expect(result.seedMissing.localMappings).toBe(0);
      expect(result.seedMissing.indexedDbAuths).toBe(0);
      expect(result.seedMissing.indexedDbMappings).toBe(0);

      expect(result.directInsert.error).toMatch(/insertKey/i);
      expect(result.directInsert.externalMappings).toBe(0);
      expect(result.directInsert.hasLocalSecret).toBe(false);
      expect(result.directInsert.localMappings).toBe(0);
      expect(result.directInsert.indexedDbAuths).toBe(0);
      expect(result.directInsert.indexedDbMappings).toBe(0);

      expect(result.importMatched.error).toBeNull();
      expect(result.importMatched.value).toEqual({
        msg: `Imported account with ID: ${result.fixtureId}`,
        trackedId: result.fixtureId,
        exportedKeyCount: 1,
      });
      expect(result.importMatched.getCalls).toBe(2);
      expect(result.importMatched.trackedAccounts).toBe(1);
      expect(result.importMatched.externalMappings).toBe(1);
      expect(result.importMatched.hasLocalSecret).toBe(false);
      expect(result.importMatched.localMappings).toBe(1);
      expect(result.importMatched.indexedDbAuths).toBe(0);
      expect(result.importMatched.indexedDbMappings).toBe(1);
    }
  );
});
