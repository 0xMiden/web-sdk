// @ts-nocheck
import { test, expect } from "./test-setup";

// GET_TRANSACTIONS TESTS
// =======================================================================================================

test.describe("get_transactions tests", () => {
  test("get_transactions retrieves all transactions successfully", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk, helpers }) => {
      const { wallet, faucet } = await helpers.setupWalletAndFaucet();
      const { mintTransactionId, consumeTransactionId } =
        await helpers.mockMintAndConsume(wallet.id(), faucet.id());

      const transactions = await client.getTransactions(
        sdk.TransactionFilter.all()
      );
      const transactionIds = transactions.map((tx) => tx.id().toHex());
      const uncommitted = await client.getTransactions(
        sdk.TransactionFilter.uncommitted()
      );

      return {
        transactionIds,
        mintTransactionId,
        consumeTransactionId,
        uncommittedLength: uncommitted.length,
      };
    });

    expect(result.transactionIds).toContain(result.mintTransactionId);
    expect(result.transactionIds).toContain(result.consumeTransactionId);
    expect(result.uncommittedLength).toEqual(0);
  });

  test("get_transactions retrieves uncommitted transactions successfully", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk, helpers }) => {
      const { wallet, faucet } = await helpers.setupWalletAndFaucet();
      const { mintTransactionId, consumeTransactionId } =
        await helpers.mockMintAndConsume(wallet.id(), faucet.id());
      const { transactionId: uncommittedTransactionId } =
        await helpers.mockMint(wallet.id(), faucet.id(), { skipSync: true });

      const transactions = await client.getTransactions(
        sdk.TransactionFilter.all()
      );
      const transactionIds = transactions.map((tx) => tx.id().toHex());
      const uncommitted = await client.getTransactions(
        sdk.TransactionFilter.uncommitted()
      );
      const uncommittedTransactionIds = uncommitted.map((tx) =>
        tx.id().toHex()
      );

      return {
        transactionIds,
        mintTransactionId,
        consumeTransactionId,
        uncommittedTransactionId,
        uncommittedTransactionIds,
      };
    });

    expect(result.transactionIds).toContain(result.mintTransactionId);
    expect(result.transactionIds).toContain(result.consumeTransactionId);
    expect(result.transactionIds).toContain(result.uncommittedTransactionId);
    expect(result.transactionIds.length).toEqual(3);

    expect(result.uncommittedTransactionIds).toContain(
      result.uncommittedTransactionId
    );
    expect(result.uncommittedTransactionIds.length).toEqual(1);
  });

  test("get_transactions retrieves no transactions successfully", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk }) => {
      const transactions = await client.getTransactions(
        sdk.TransactionFilter.all()
      );
      const uncommitted = await client.getTransactions(
        sdk.TransactionFilter.uncommitted()
      );

      return {
        transactionsLength: transactions.length,
        uncommittedLength: uncommitted.length,
      };
    });

    expect(result.transactionsLength).toEqual(0);
    expect(result.uncommittedLength).toEqual(0);
  });

  test("get_transactions filters by specific transaction IDs successfully", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk, helpers }) => {
      const { wallet, faucet } = await helpers.setupWalletAndFaucet();
      await helpers.mockMintAndConsume(wallet.id(), faucet.id());

      const allTransactions = await client.getTransactions(
        sdk.TransactionFilter.all()
      );
      const firstTransactionId = allTransactions[0].id();
      const firstTxIdHex = firstTransactionId.toHex();

      const filter = sdk.TransactionFilter.ids([firstTransactionId]);
      const filteredTransactions = await client.getTransactions(filter);
      const filteredTransactionIds = filteredTransactions.map((tx) =>
        tx.id().toHex()
      );

      return {
        allLength: allTransactions.length,
        filteredLength: filteredTransactionIds.length,
        filteredTransactionIds,
        firstTxIdHex,
      };
    });

    expect(result.allLength).toEqual(2);
    expect(result.filteredLength).toEqual(1);
    expect(result.filteredTransactionIds).toContain(result.firstTxIdHex);
  });
});

// COMPILE_TX_SCRIPT TESTS
// =======================================================================================================

test.describe("compile_tx_script tests", () => {
  test("compile_tx_script compiles script successfully", async ({ run }) => {
    const result = await run(async ({ client, sdk }) => {
      await client.newWallet(
        sdk.AccountStorageMode.private(),
        sdk.AuthScheme.AuthRpoFalcon512
      );

      const builder = await client.createCodeBuilder();
      // Note scripts use a single public procedure annotated with `@note_script`.
      const compiledScript = builder.compileNoteScript(`
        @note_script
        pub proc main
          push.0 push.0
          assert_eq
        end
      `);

      return { rootHexLength: compiledScript.root().toHex().length };
    });

    expect(result.rootHexLength).toBeGreaterThan(1);
  });

  test("compile_tx_script does not compile script successfully", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk }) => {
      await client.newWallet(
        sdk.AccountStorageMode.private(),
        sdk.AuthScheme.AuthRpoFalcon512
      );

      const builder = await client.createCodeBuilder();

      let errorMessage = null;
      try {
        builder.compileNoteScript("fakeScript");
      } catch (e) {
        errorMessage = String(e);
      }

      return { errorMessage };
    });

    expect(result.errorMessage).toMatch(/failed to compile note script:/);
  });
});

// PENDING TRANSACTIONS TESTS
// =======================================================================================================

test.describe("pending transactions tests", () => {
  test("insertPending reflects state immediately and discardPending rolls back via TransactionId and hex string", async ({
    run,
  }) => {
    const result = await run(async ({ sdk, helpers }) => {
      const storeName = `pending_tx_${Date.now()}_${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      const proposer = await helpers.createMidenMockClient({ storeName });

      try {
        const approverKey = sdk.AuthSecretKey.rpoFalconWithRNG();
        const guardianKey = sdk.AuthSecretKey.rpoFalconWithRNG();
        const seed = new Uint8Array(32);
        crypto.getRandomValues(seed);

        const config = new sdk.AuthGuardedMultisigConfig(
          [approverKey.publicKey().toCommitment()],
          1,
          guardianKey.publicKey().toCommitment(),
          sdk.AuthScheme.AuthRpoFalcon512
        );
        const { account: multisig } = new sdk.AccountBuilder(seed)
          .storageMode(sdk.AccountStorageMode.private())
          .withAuthComponent(sdk.createAuthGuardedMultisig(config))
          .withBasicWalletComponent()
          .build();

        await proposer.accounts.insert({ account: multisig });
        await proposer.keystore.insert(multisig.id(), approverKey);

        const faucet = await proposer.accounts.create({
          type: "FungibleFaucet",
          symbol: "DAG",
          decimals: 8,
          maxSupply: sdk.u64(1_000_000),
        });
        await proposer.transactions.mint({
          account: faucet,
          to: multisig.id(),
          amount: sdk.u64(100),
        });
        await proposer.proveBlock();
        await proposer.sync();

        const beforeAccount = await proposer.accounts.get(multisig.id());
        const beforeCommitment = beforeAccount.to_commitment().toHex();
        const beforeNonce = beforeAccount.nonce().toString();
        const beforeBalance = beforeAccount
          .vault()
          .getBalance(faucet.id())
          .toString();

        const committedNotesBefore = await proposer.notes.list({
          status: "committed",
        });
        const inputNote = committedNotesBefore[0];
        const noteId = inputNote.id().toString();
        const availableBefore = await proposer.notes.listAvailable({
          account: multisig.id(),
        });

        const buildPendingSummary = async () => {
          const builder = await proposer.feeAwareTransactionRequestBuilder(
            multisig.id(),
            { approvalExpirationDelta: 10 }
          );
          const request = builder
            .withInputNotes(
              new sdk.NoteAndArgsArray([
                new sdk.NoteAndArgs(inputNote.toNote(), null),
              ])
            )
            .build();
          return await proposer.transactions.preview({
            operation: "custom",
            account: multisig.id(),
            request,
          });
        };

        // Pass 1: insertPending updates state/notes immediately; discardPending rolls back by TransactionId.
        const summary1 = await buildPendingSummary();
        const pendingTxId1 =
          await proposer.transactions.insertPending(summary1);
        const pendingTxHex1 = pendingTxId1.toHex();

        const pendingListDuring1 = (
          await proposer.transactions.list({ status: "pending" })
        ).map((tx) => tx.id().toHex());
        const [txRecordDuring1] = await proposer.transactions.list({
          ids: [pendingTxId1],
        });
        const accountDuring1 = await proposer.accounts.get(multisig.id());
        const committedDuring1 = await proposer.notes.list({
          status: "committed",
        });
        const processingDuring1 = (
          await proposer.notes.list({ status: "processing" })
        ).map((n) => n.id().toString());
        const availableDuring1 = await proposer.notes.listAvailable({
          account: multisig.id(),
        });

        const discarded1 =
          await proposer.transactions.discardPending(pendingTxId1);
        const discardedAgain1 =
          await proposer.transactions.discardPending(pendingTxId1);
        const discardedUnknown = await proposer.transactions.discardPending(
          `0x${"00".repeat(32)}`
        );

        const accountAfterDiscard1 = await proposer.accounts.get(multisig.id());
        const committedAfterDiscard1 = (
          await proposer.notes.list({ status: "committed" })
        ).map((n) => n.id().toString());
        const processingAfterDiscard1 = await proposer.notes.list({
          status: "processing",
        });
        const availableAfterDiscard1 = (
          await proposer.notes.listAvailable({ account: multisig.id() })
        ).map((n) => n.id().toString());
        const pendingAfterDiscard1 = await proposer.transactions.list({
          status: "pending",
        });
        const [txRecordAfterDiscard1] = await proposer.transactions.list({
          ids: [pendingTxId1],
        });

        // Pass 2: re-insert after discard, then roll back via hex string ID.
        const summary2 = await buildPendingSummary();
        const pendingTxId2 =
          await proposer.transactions.insertPending(summary2);
        const pendingTxHex2 = pendingTxId2.toHex();
        const pendingListDuring2 = (
          await proposer.transactions.list({ status: "pending" })
        ).map((tx) => tx.id().toHex());

        const discarded2 =
          await proposer.transactions.discardPending(pendingTxHex2);
        const accountAfterDiscard2 = await proposer.accounts.get(multisig.id());
        const committedAfterDiscard2 = (
          await proposer.notes.list({ status: "committed" })
        ).map((n) => n.id().toString());

        return {
          noteId,
          committedCountBefore: committedNotesBefore.length,
          availableCountBefore: availableBefore.length,
          beforeCommitment,
          beforeNonce,
          beforeBalance,
          pendingTxHex1,
          pendingListDuring1,
          isPendingDuring1:
            txRecordDuring1?.transactionStatus().isPending() ?? false,
          commitmentDuring1: accountDuring1.to_commitment().toHex(),
          nonceDuring1: accountDuring1.nonce().toString(),
          balanceDuring1: accountDuring1
            .vault()
            .getBalance(faucet.id())
            .toString(),
          committedCountDuring1: committedDuring1.length,
          processingDuring1,
          availableCountDuring1: availableDuring1.length,
          discarded1,
          discardedAgain1,
          discardedUnknown,
          commitmentAfterDiscard1: accountAfterDiscard1.to_commitment().toHex(),
          nonceAfterDiscard1: accountAfterDiscard1.nonce().toString(),
          balanceAfterDiscard1: accountAfterDiscard1
            .vault()
            .getBalance(faucet.id())
            .toString(),
          committedAfterDiscard1,
          processingCountAfterDiscard1: processingAfterDiscard1.length,
          availableAfterDiscard1,
          pendingCountAfterDiscard1: pendingAfterDiscard1.length,
          isPendingAfterDiscard1:
            txRecordAfterDiscard1?.transactionStatus().isPending() ?? true,
          isDiscardedAfterDiscard1:
            txRecordAfterDiscard1?.transactionStatus().isDiscarded() ?? false,
          pendingTxHex2,
          pendingListDuring2,
          discarded2,
          commitmentAfterDiscard2: accountAfterDiscard2.to_commitment().toHex(),
          committedAfterDiscard2,
        };
      } finally {
        await proposer.terminate();
      }
    });

    expect(result.committedCountBefore).toBe(1);
    expect(result.availableCountBefore).toBe(1);
    expect(result.beforeBalance).toBe("0");

    expect(result.pendingListDuring1).toEqual([result.pendingTxHex1]);
    expect(result.isPendingDuring1).toBe(true);
    expect(result.commitmentDuring1).not.toBe(result.beforeCommitment);
    expect(BigInt(result.nonceDuring1)).toBe(BigInt(result.beforeNonce) + 1n);
    expect(result.balanceDuring1).toBe("100");
    expect(result.committedCountDuring1).toBe(0);
    expect(result.processingDuring1).toEqual([result.noteId]);
    expect(result.availableCountDuring1).toBe(0);

    expect(result.discarded1).toBe(true);
    expect(result.discardedAgain1).toBe(false);
    expect(result.discardedUnknown).toBe(false);
    expect(result.commitmentAfterDiscard1).toBe(result.beforeCommitment);
    expect(result.nonceAfterDiscard1).toBe(result.beforeNonce);
    expect(result.balanceAfterDiscard1).toBe("0");
    expect(result.committedAfterDiscard1).toEqual([result.noteId]);
    expect(result.processingCountAfterDiscard1).toBe(0);
    expect(result.availableAfterDiscard1).toEqual([result.noteId]);
    expect(result.pendingCountAfterDiscard1).toBe(0);
    expect(result.isPendingAfterDiscard1).toBe(false);
    expect(result.isDiscardedAfterDiscard1).toBe(true);

    expect(result.pendingTxHex2).not.toBe(result.pendingTxHex1);
    expect(result.pendingListDuring2).toEqual([result.pendingTxHex2]);
    expect(result.discarded2).toBe(true);
    expect(result.commitmentAfterDiscard2).toBe(result.beforeCommitment);
    expect(result.committedAfterDiscard2).toEqual([result.noteId]);
  });

  test("WebClient insertPendingTransaction and discardPendingTransaction handle persistence, rollback, and validation errors", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk }) => {
      const approverKey = sdk.AuthSecretKey.rpoFalconWithRNG();
      const guardianKey = sdk.AuthSecretKey.rpoFalconWithRNG();
      const guardedSeed = new Uint8Array(32);
      crypto.getRandomValues(guardedSeed);

      const { account: guardedAccount } = new sdk.AccountBuilder(guardedSeed)
        .storageMode(sdk.AccountStorageMode.private())
        .withAuthComponent(
          sdk.createAuthGuardedMultisig(
            new sdk.AuthGuardedMultisigConfig(
              [approverKey.publicKey().toCommitment()],
              1,
              guardianKey.publicKey().toCommitment(),
              sdk.AuthScheme.AuthRpoFalcon512
            )
          )
        )
        .withBasicWalletComponent()
        .build();
      await client.newAccount(guardedAccount, false);
      await client.addAccountSecretKeyToWebStore(
        guardedAccount.id(),
        approverKey
      );

      // Non-guarded 2-of-2 multisig with only one local key produces a valid unauthorized summary.
      const nonGuardedKey1 = sdk.AuthSecretKey.rpoFalconWithRNG();
      const nonGuardedKey2 = sdk.AuthSecretKey.rpoFalconWithRNG();
      const nonGuardedSeed = new Uint8Array(32);
      crypto.getRandomValues(nonGuardedSeed);
      const { account: nonGuardedAccount } = new sdk.AccountBuilder(
        nonGuardedSeed
      )
        .storageMode(sdk.AccountStorageMode.private())
        .withAuthComponent(
          sdk.createAuthFalcon512RpoMultisig(
            new sdk.AuthFalcon512RpoMultisigConfig(
              [
                nonGuardedKey1.publicKey().toCommitment(),
                nonGuardedKey2.publicKey().toCommitment(),
              ],
              2
            )
          )
        )
        .withBasicWalletComponent()
        .build();
      await client.newAccount(nonGuardedAccount, false);
      await client.addAccountSecretKeyToWebStore(
        nonGuardedAccount.id(),
        nonGuardedKey1
      );

      const faucet = await client.newFaucet(
        sdk.AccountStorageMode.private(),
        false,
        "DAG",
        "DAG",
        8,
        sdk.u64(1_000_000),
        sdk.AuthScheme.AuthRpoFalcon512
      );
      const mintReq = await client.newMintTransactionRequest(
        guardedAccount.id(),
        faucet.id(),
        sdk.NoteType.Private,
        sdk.u64(50)
      );
      await client.submitNewTransaction(faucet.id(), mintReq);
      await client.proveBlock();
      await client.syncState();

      // Rejection 1: non-guarded account summary must fail insertPendingTransaction.
      const nonGuardedReq = (
        await client.feeAwareTransactionRequestBuilder(
          nonGuardedAccount.id(),
          10
        )
      ).build();
      const nonGuardedSummary = await client.executeForSummary(
        nonGuardedAccount.id(),
        nonGuardedReq
      );
      let nonGuardedError = null;
      try {
        await client.insertPendingTransaction(nonGuardedSummary);
      } catch (error) {
        nonGuardedError = String(error?.message ?? error);
      }

      // Rejection 2: guarded summary without approvalExpirationDelta must fail insertPendingTransaction.
      const noExpirationReq = (
        await client.feeAwareTransactionRequestBuilder(guardedAccount.id())
      ).build();
      const noExpirationSummary = await client.executeForSummary(
        guardedAccount.id(),
        noExpirationReq
      );
      let noExpirationError = null;
      try {
        await client.insertPendingTransaction(noExpirationSummary);
      } catch (error) {
        noExpirationError = String(error?.message ?? error);
      }

      // Raw WebClient happy path + discard rollback.
      const beforeAccount = await client.getAccount(guardedAccount.id());
      const beforeCommitment = beforeAccount.to_commitment().toHex();
      const beforeNonce = beforeAccount.nonce().toString();
      const committedBefore = await client.getInputNotes(
        new sdk.NoteFilter(sdk.NoteFilterTypes.Committed, undefined)
      );
      const inputNote = committedBefore[0];
      const noteId = inputNote.id().toString();

      const validReq = (
        await client.feeAwareTransactionRequestBuilder(guardedAccount.id(), 10)
      )
        .withInputNotes(
          new sdk.NoteAndArgsArray([
            new sdk.NoteAndArgs(inputNote.toNote(), null),
          ])
        )
        .build();
      const validSummary = await client.executeForSummary(
        guardedAccount.id(),
        validReq
      );
      const txId = await client.insertPendingTransaction(validSummary);
      const txIdHex = txId.toHex();

      const uncommittedDuring = await client.getTransactions(
        sdk.TransactionFilter.uncommitted()
      );
      const duringAccount = await client.getAccount(guardedAccount.id());
      const processingDuring = await client.getInputNotes(
        new sdk.NoteFilter(sdk.NoteFilterTypes.Processing, undefined)
      );

      const discarded = await client.discardPendingTransaction(txId);
      const discardedSecond = await client.discardPendingTransaction(txId);
      const afterAccount = await client.getAccount(guardedAccount.id());
      const committedAfter = await client.getInputNotes(
        new sdk.NoteFilter(sdk.NoteFilterTypes.Committed, undefined)
      );
      const [txRecordAfter] = await client.getTransactions(
        sdk.TransactionFilter.ids([txId])
      );

      return {
        nonGuardedError,
        noExpirationError,
        noteId,
        txIdHex,
        uncommittedHexesDuring: uncommittedDuring.map((tx) => tx.id().toHex()),
        uncommittedPendingDuring:
          uncommittedDuring[0]?.transactionStatus().isPending() ?? false,
        beforeCommitment,
        beforeNonce,
        duringCommitment: duringAccount.to_commitment().toHex(),
        duringNonce: duringAccount.nonce().toString(),
        duringBalance: duringAccount.vault().getBalance(faucet.id()).toString(),
        processingDuringIds: processingDuring.map((n) => n.id().toString()),
        discarded,
        discardedSecond,
        afterCommitment: afterAccount.to_commitment().toHex(),
        afterNonce: afterAccount.nonce().toString(),
        afterBalance: afterAccount.vault().getBalance(faucet.id()).toString(),
        committedAfterIds: committedAfter.map((n) => n.id().toString()),
        isDiscardedAfter:
          txRecordAfter?.transactionStatus().isDiscarded() ?? false,
      };
    });

    expect(result.nonGuardedError).toBeTruthy();
    expect(result.nonGuardedError).toMatch(/guarded|AuthGuardedMultisig/i);
    expect(result.noExpirationError).toBeTruthy();
    expect(result.noExpirationError).toMatch(/expiration/i);

    expect(result.uncommittedHexesDuring).toEqual([result.txIdHex]);
    expect(result.uncommittedPendingDuring).toBe(true);
    expect(result.duringCommitment).not.toBe(result.beforeCommitment);
    expect(BigInt(result.duringNonce)).toBe(BigInt(result.beforeNonce) + 1n);
    expect(result.duringBalance).toBe("50");
    expect(result.processingDuringIds).toEqual([result.noteId]);

    expect(result.discarded).toBe(true);
    expect(result.discardedSecond).toBe(false);
    expect(result.afterCommitment).toBe(result.beforeCommitment);
    expect(result.afterNonce).toBe(result.beforeNonce);
    expect(result.afterBalance).toBe("0");
    expect(result.committedAfterIds).toEqual([result.noteId]);
    expect(result.isDiscardedAfter).toBe(true);
  });

  test("guardian execution and submitProvenTransaction commit a locally pending transaction on sync", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk, helpers }) => {
      const approverKey = sdk.AuthSecretKey.rpoFalconWithRNG();
      const guardianKey = sdk.AuthSecretKey.rpoFalconWithRNG();
      const seed = new Uint8Array(32);
      crypto.getRandomValues(seed);

      const { account: guardedAccount } = new sdk.AccountBuilder(seed)
        .storageMode(sdk.AccountStorageMode.private())
        .withAuthComponent(
          sdk.createAuthGuardedMultisig(
            new sdk.AuthGuardedMultisigConfig(
              [approverKey.publicKey().toCommitment()],
              1,
              guardianKey.publicKey().toCommitment(),
              sdk.AuthScheme.AuthRpoFalcon512
            )
          )
        )
        .withBasicWalletComponent()
        .build();

      await client.newAccount(guardedAccount, false);
      await client.addAccountSecretKeyToWebStore(
        guardedAccount.id(),
        approverKey
      );

      const faucet = await client.newFaucet(
        sdk.AccountStorageMode.private(),
        false,
        "DAG",
        "DAG",
        8,
        sdk.u64(1_000_000),
        sdk.AuthScheme.AuthRpoFalcon512
      );
      const mintReq = await client.newMintTransactionRequest(
        guardedAccount.id(),
        faucet.id(),
        sdk.NoteType.Private,
        sdk.u64(75)
      );
      await client.submitNewTransaction(faucet.id(), mintReq);
      await client.proveBlock();
      await client.syncState();

      // Snapshot pre-pending account, committed input note, and mock chain for the guardian signer.
      const prePendingAccountBytes = (
        await client.exportAccountFile(guardedAccount.id())
      ).serialize();
      const committedBefore = await client.getInputNotes(
        new sdk.NoteFilter(sdk.NoteFilterTypes.Committed, undefined)
      );
      const inputNote = committedBefore[0];
      const noteId = inputNote.id().toString();
      const noteFileBytes = (
        await client.exportNoteFile(noteId, sdk.NoteExportFormat.Full)
      ).serialize();
      const serializedMockChain = await client.serializeMockChain();

      // Proposer executes for summary and records the pending transaction locally.
      const request = (
        await client.feeAwareTransactionRequestBuilder(guardedAccount.id(), 10)
      )
        .withInputNotes(
          new sdk.NoteAndArgsArray([
            new sdk.NoteAndArgs(inputNote.toNote(), null),
          ])
        )
        .build();
      const requestBytes = request.serialize();
      const summary = await client.executeForSummary(
        guardedAccount.id(),
        request
      );
      const pendingTxId = await client.insertPendingTransaction(summary);
      const pendingTxIdHex = pendingTxId.toHex();

      const summaryCommitment = summary.toCommitment();
      const signingInputs = sdk.SigningInputs.newTransactionSummary(summary);
      const adviceMap = new sdk.AdviceMap();
      for (const signerKey of [approverKey, guardianKey]) {
        const signature = signerKey.signData(signingInputs);
        const signatureKey = sdk.Poseidon2.hashElements(
          new sdk.FeltArray([
            ...signerKey.publicKey().toCommitment().toFelts(),
            ...summaryCommitment.toFelts(),
          ])
        );
        adviceMap.insert(
          signatureKey,
          new sdk.FeltArray(signature.toPreparedSignature(summaryCommitment))
        );
      }
      const signedRequestBytes = sdk.TransactionRequest.deserialize(
        requestBytes
      )
        .extendAdviceMap(adviceMap)
        .serialize();

      const guardianStore = `guardian_pending_${Date.now()}_${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      const guardian = await helpers.createMidenMockClient({
        storeName: guardianStore,
        serializedMockChain,
      });

      let guardianTxIdHex;
      let guardianFinalCommitment;
      try {
        await guardian.sync();
        await guardian.accounts.import({
          file: sdk.AccountFile.deserialize(prePendingAccountBytes),
        });
        await guardian.notes.import(
          sdk.NoteFile.deserialize(new Uint8Array(noteFileBytes))
        );

        const executed = await guardian.transactions.executeRequest(
          guardedAccount.id(),
          sdk.TransactionRequest.deserialize(signedRequestBytes)
        );
        guardianTxIdHex = executed.id.toHex();
        guardianFinalCommitment = executed.result
          .executedTransaction()
          .finalAccountHeader()
          .to_commitment()
          .toHex();
        const proven = await executed.prove({
          prover: sdk.TransactionProver.newLocalProver(),
        });

        // Submit the guardian proof on the proposer chain without re-applying locally.
        await client.submitProvenTransaction(proven.proof, executed.result);
      } finally {
        await guardian.terminate();
      }

      const [beforeSyncTx] = await client.getTransactions(
        sdk.TransactionFilter.ids([sdk.TransactionId.fromHex(pendingTxIdHex)])
      );

      await client.proveBlock();
      await client.syncState();

      const [afterSyncTx] = await client.getTransactions(
        sdk.TransactionFilter.ids([sdk.TransactionId.fromHex(pendingTxIdHex)])
      );
      const discardAfterCommit = await client.discardPendingTransaction(
        sdk.TransactionId.fromHex(pendingTxIdHex)
      );
      const finalAccount = await client.getAccount(guardedAccount.id());
      const consumedAfter = await client.getInputNotes(
        new sdk.NoteFilter(sdk.NoteFilterTypes.Consumed, undefined)
      );

      return {
        noteId,
        pendingTxIdHex,
        guardianTxIdHex,
        guardianFinalCommitment,
        beforeSyncPending:
          beforeSyncTx?.transactionStatus().isPending() ?? false,
        beforeSyncCommitted:
          beforeSyncTx?.transactionStatus().isCommitted() ?? false,
        afterSyncPending: afterSyncTx?.transactionStatus().isPending() ?? true,
        afterSyncCommitted:
          afterSyncTx?.transactionStatus().isCommitted() ?? false,
        discardAfterCommit,
        finalCommitment: finalAccount.to_commitment().toHex(),
        finalBalance: finalAccount.vault().getBalance(faucet.id()).toString(),
        consumedAfterIds: consumedAfter.map((n) => n.id().toString()),
      };
    });

    expect(result.guardianTxIdHex).toBe(result.pendingTxIdHex);
    expect(result.beforeSyncPending).toBe(true);
    expect(result.beforeSyncCommitted).toBe(false);

    expect(result.afterSyncPending).toBe(false);
    expect(result.afterSyncCommitted).toBe(true);
    expect(result.discardAfterCommit).toBe(false);
    expect(result.finalCommitment).toBe(result.guardianFinalCommitment);
    expect(result.finalBalance).toBe("75");
    expect(result.consumedAfterIds).toEqual([result.noteId]);
  });
});
