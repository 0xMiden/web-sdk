// @ts-nocheck
import { test, expect } from "./test-setup";

// MULTISIG PROPOSAL TESTS
// =======================================================================================================

test.describe("multisig proposal", () => {
  // The fee-aware builder declares the bound block of a multisig proposal
  // through these block numbers.
  test("declared block numbers round-trip through the builder and serialization", async ({
    run,
  }) => {
    const result = await run(async ({ sdk }) => {
      const request = new sdk.TransactionRequestBuilder()
        .withBlockNumbers([5, 1])
        .withBlockNumbers([5, 3])
        .build();
      const restored = sdk.TransactionRequest.deserialize(request.serialize());
      const bare = new sdk.TransactionRequestBuilder().build();

      return {
        declared: Array.from(request.blockNumbers()),
        restored: Array.from(restored.blockNumbers()),
        bare: Array.from(bare.blockNumbers()),
        plainArrays: [request, restored, bare].map((r) =>
          Array.isArray(r.blockNumbers())
        ),
      };
    });

    // Repeated calls accumulate, duplicates collapse, and the set is ordered.
    expect(result.declared).toEqual([1, 3, 5]);
    expect(result.restored).toEqual([1, 3, 5]);
    expect(result.bare).toEqual([]);
    // The getter is split per platform so both bindings return number[];
    // wasm-bindgen would otherwise hand the browser a Uint32Array.
    expect(result.plainArrays).toEqual([true, true, true]);
  });

  // A multisig proposal binds its summary to the block its auth args name, and
  // the fee-aware builder declares that block on the request. Re-executing at
  // a later tip must reproduce the summary the approvers signed.
  test("a multisig proposal reproduces its summary at a later tip", async ({
    run,
  }) => {
    const result = await run(async ({ client, helpers }) => {
      const { multisigAccountId } =
        await helpers.setupMultisigWithConsumableNote();

      const request = (
        await client.feeAwareTransactionRequestBuilder(multisigAccountId)
      ).build();
      const boundBlock = await client.getSyncHeight();
      const original = await client.executeForSummary(
        multisigAccountId,
        request
      );

      await client.proveBlock();
      await client.proveBlock();
      await client.syncState();
      const tip = await client.getSyncHeight();

      const atTip = await client.executeForSummary(multisigAccountId, request);

      return {
        boundBlock,
        declared: Array.from(request.blockNumbers()),
        tip,
        original: original.toCommitment().toHex(),
        atTip: atTip.toCommitment().toHex(),
        summaryBlockAtTip: atTip.blockNum(),
      };
    });

    expect(result.declared).toEqual([result.boundBlock]);
    expect(result.tip).toBeGreaterThan(result.boundBlock);
    expect(result.atTip).toBe(result.original);
    // The summary names the bound block, not the block the execution ran at.
    expect(result.summaryBlockAtTip).toBe(result.boundBlock);
  });

  // The node-backed counterpart of the test above, and the regression for
  // web-sdk#432. A node serves account state only ~50 blocks back, so a
  // proposal re-executed at its bound block stopped working once the chain
  // moved past that window. Executing at the tip fetches the bound block's
  // header and MMR path from the node instead, which it keeps. The proposal
  // binds block 1, which is past the window as soon as the chain is 52 blocks
  // tall, so the test waits only for the blocks a young chain still lacks.
  // Needs a running node (CI's test node, or `TEST_MIDEN_RPC_URL`) and skips
  // without one. The chain charges fees and the multisig starts with an empty
  // vault, so the proposal consumes a note that pays it the fee asset.
  test("a multisig proposal reproduces its summary on a node after the bound block leaves the history window", async ({
    run,
  }) => {
    // A chain that just started still has to reach block 52, at the test
    // node's block interval.
    test.setTimeout(1_020_000);
    const result = await run(async ({ sdk, helpers }) => {
      const integration = await helpers.createIntegrationClient();
      if (!integration) return { skip: true };
      const { client } = integration;
      await client.syncState();

      const walletSeed = new Uint8Array(32);
      crypto.getRandomValues(walletSeed);
      const approverKeys = [
        sdk.AuthSecretKey.rpoFalconWithRNG(),
        sdk.AuthSecretKey.rpoFalconWithRNG(),
      ];
      const multisigComponent = sdk.createAuthFalcon512RpoMultisig(
        new sdk.AuthFalcon512RpoMultisigConfig(
          approverKeys.map((key) => key.publicKey().toCommitment()),
          2
        )
      );
      const built = new sdk.AccountBuilder(walletSeed)
        .storageMode(sdk.AccountStorageMode.private())
        .withAuthComponent(multisigComponent)
        .withBasicWalletComponent()
        .build();
      const multisigId = built.account.id();
      await client.newAccount(built.account, false);
      for (const key of approverKeys) {
        await client.keystore.insert(multisigId, key);
      }

      const sent = await helpers.sendFundingNotes([multisigId]);
      let fundingNote = null;
      if (sent && sent.targetNotes.length > 0) {
        const noteId = sent.targetNotes[0].noteId;
        const noteDeadline = Date.now() + 30_000;
        while (!fundingNote) {
          await client.syncState();
          let record = await client.getInputNote(noteId);
          if (!record) {
            try {
              const noteFile = await sent.funderClient.exportNoteFile(
                noteId,
                sdk.NoteExportFormat.Full
              );
              await client.importNoteFile(
                sdk.NoteFile.deserialize(noteFile.serialize())
              );
              record = await client.getInputNote(noteId);
            } catch {
              // The funder may not have the note's proof yet; sync again.
            }
          }
          if (record) {
            fundingNote = record.toNote();
            break;
          }
          if (Date.now() >= noteDeadline) {
            throw new Error(`funding note ${noteId} did not reach the client`);
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }

      // Positional on the raw client: (account, approvalExpirationDelta,
      // feeConversionSalt, boundBlockNum).
      const boundBlock = 1;
      const builder = await client.feeAwareTransactionRequestBuilder(
        multisigId,
        undefined,
        undefined,
        boundBlock
      );
      if (fundingNote) {
        builder.withInputNotes(
          new sdk.NoteAndArgsArray([new sdk.NoteAndArgs(fundingNote, null)])
        );
      }
      const request = builder.build();

      // Syncs until the chain reaches `target`.
      const waitForBlock = async (target) => {
        const deadline = Date.now() + 900_000;
        let tip = await client.getSyncHeight();
        while (tip < target) {
          if (Date.now() > deadline) {
            throw new Error(`chain stalled at ${tip}, waiting for ${target}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 3_000));
          await client.syncState();
          tip = await client.getSyncHeight();
        }
        return tip;
      };

      // One block past the node's 50-block account history.
      const originalTip = await waitForBlock(boundBlock + 51);
      const original = await client.executeForSummary(multisigId, request);

      const tip = await waitForBlock(originalTip + 1);
      const atTip = await client.executeForSummary(multisigId, request);

      return {
        skip: false,
        boundBlock,
        originalTip,
        tip,
        original: original.toCommitment().toHex(),
        atTip: atTip.toCommitment().toHex(),
        summaryBlockAtTip: atTip.blockNum(),
      };
    });
    if (result.skip) {
      test.skip(true, "requires running node");
      return;
    }

    expect(result.originalTip).toBeGreaterThan(result.boundBlock + 50);
    expect(result.tip).toBeGreaterThan(result.originalTip);
    expect(result.atTip).toBe(result.original);
    // The summary names the bound block, not the block the execution ran at.
    expect(result.summaryBlockAtTip).toBe(result.boundBlock);
  });

  // A proposal's bound block has to be at or below the executing client's
  // sync height, so a co-signer that has not synced that far cannot preview
  // it yet. The docs quote this error; pin it, and pin that syncing clears it.
  test("a multisig proposal fails at the tip until the client syncs to its bound block", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk, helpers }) => {
      const { multisigAccountId } =
        await helpers.setupMultisigWithConsumableNote();
      const syncHeight = await client.getSyncHeight();

      const request = (
        await client.feeAwareTransactionRequestBuilder(
          multisigAccountId,
          undefined,
          new sdk.Word(sdk.u64Array([5, 6, 7, 8])),
          syncHeight + 1
        )
      ).build();

      let earlyError = null;
      try {
        await client.executeForSummary(multisigAccountId, request);
      } catch (err) {
        earlyError = String(err?.message ?? err);
      }

      await client.proveBlock();
      await client.syncState();
      const synced = await client.getSyncHeight();
      const summary = await client.executeForSummary(
        multisigAccountId,
        request
      );

      return {
        syncHeight,
        declared: Array.from(request.blockNumbers()),
        earlyError,
        synced,
        commitment: summary.toCommitment().toHex(),
      };
    });

    expect(result.declared).toEqual([result.syncHeight + 1]);
    expect(result.earlyError).toContain("is after transaction reference block");
    expect(result.synced).toBeGreaterThanOrEqual(result.syncHeight + 1);
    expect(result.commitment).toMatch(/^0x[0-9a-f]+$/);
  });
});
