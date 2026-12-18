// @ts-nocheck
import { test, expect } from "./test-setup";

// FEE CONVERSION SALT TESTS
// =======================================================================================================
//
// Since protocol 0.16 the auth args of a signature-authenticated transaction
// carry the commitment `hash(CONVERSION_INFO || SALT)` that
// `miden::standards::fee::load_conversion_info` requires, with the preimage in
// the advice map. Without it `fee::pay_fee` aborts with
// `ERR_FEE_CONVERSION_INFO_MISSING` on any chain whose `verification_base_fee`
// is non-zero.
//
// Callers no longer supply the conversion info: fees are always settled in the
// chain's native fee asset at rate 1/1, and miden-client builds that info and
// commits it through the auth args itself while preparing the transaction. What
// a caller may still declare is the SALT it is committed under, which matters
// only for the multisig flavours that reuse the salt as their transaction
// summary's replay guard.
//
// That is why these assertions are about the DECLARATION rather than the
// commitment. The commitment does not exist at build time — it is written
// during preparation, after anything here can observe it. A request has no
// getter for its auth args or its salt, so the tests compare whole requests
// with `TransactionRequest.equals` and read explicit auth args back from the
// advice map. These tests also run against the mock
// chain, which builds its blocks with `verification_base_fee = 0`, so the fee
// branch is skipped entirely; assertions are expressed against the base fee the
// header actually reports rather than the zero the mock chain happens to use,
// so the file stays correct if the mock chain is ever changed to charge.

test.describe("multisig auth args", () => {
  // The auth args are what the approvers sign over, so every value the SDK
  // injects into them has to be pinnable by a caller who is REPRODUCING a
  // proposal rather than receiving one. These run against the mock chain: the
  // assertions are about the request the builder produces, not execution.
  test("the same salt and bound block reproduce the same auth args", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk, helpers }) => {
      const { multisigAccountId } =
        await helpers.setupMultisigWithConsumableNote();
      // A fresh Word per call, every call: the salt parameter is OWNED, so
      // wasm-bindgen moves the handle and a second call passes a consumed one,
      // which arrives as `None` and silently draws a salt instead. Reusing one
      // Word here made this very test measure nothing after its first call.
      const salt = () => new sdk.Word(sdk.u64Array([1, 2, 3, 4]));

      // `run` hands the callback the RAW client, not MidenClient, so this is the
      // positional export: (account, approvalExpirationDelta, feeConversionSalt,
      // boundBlockNum, maxFee). MidenClient's options object fails loudly in napi here
      // and is silently coerced to Some(0) in wasm.
      // `withFeeAwareAuth` declares no block number, so two of its requests
      // differ only in their auth args.
      const bare = () => new sdk.TransactionRequestBuilder().build();
      const requestAt = (block) =>
        client.withFeeAwareAuth(
          bare(),
          multisigAccountId,
          undefined,
          salt(),
          block
        );
      const defaulted = () =>
        client.withFeeAwareAuth(
          bare(),
          multisigAccountId,
          undefined,
          undefined,
          1
        );

      const pinnedA = await requestAt(1);
      const pinnedB = await requestAt(1);
      const otherBlock = await requestAt(2);
      const defaultedA = await defaulted();
      const defaultedB = await defaulted();

      return {
        pinnedHasAuthArgs: !pinnedA.equals(bare()),
        pinnedEqual: pinnedA.equals(pinnedB),
        otherBlockEqual: otherBlock.equals(pinnedA),
        defaultedEqual: defaultedA.equals(defaultedB),
        defaultedEqualsPinned: defaultedA.equals(pinnedA),
      };
    });

    // Two parties who agree on both values derive the same summary.
    expect(result.pinnedHasAuthArgs).toBe(true);
    expect(result.pinnedEqual).toBe(true);
    // Two who agree on neither cannot: the salt is drawn fresh per build. This
    // is the assertion that makes the pinning above non-vacuous.
    expect(result.defaultedEqual).toBe(false);
    expect(result.defaultedEqualsPinned).toBe(false);
    // And the bound block is really pinned, not merely passed: varying it
    // alone changes the auth args.
    expect(result.otherBlockEqual).toBe(false);
  });

  // The bound block has to be in the transaction's partial blockchain, and
  // declaring it on the request is what lets the proposal execute at a later
  // tip. A plain account binds no block and gets no auth args, so its request
  // declares nothing a bare builder would not.
  test("the bound block is declared for a multisig and nothing for a plain account", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk, helpers }) => {
      const { multisigAccountId } =
        await helpers.setupMultisigWithConsumableNote();
      const { wallet } = await helpers.setupWalletAndFaucet();
      const salt = () => new sdk.Word(sdk.u64Array([9, 10, 11, 12]));

      const pinned = (
        await client.feeAwareTransactionRequestBuilder(
          multisigAccountId,
          undefined,
          salt(),
          1
        )
      ).build();
      const defaulted = (
        await client.feeAwareTransactionRequestBuilder(multisigAccountId)
      ).build();
      const syncHeight = await client.getSyncHeight();

      const plain = (
        await client.feeAwareTransactionRequestBuilder(wallet.id())
      ).build();

      return {
        pinned: Array.from(pinned.blockNumbers()),
        defaulted: Array.from(defaulted.blockNumbers()),
        syncHeight,
        plain: Array.from(plain.blockNumbers()),
        plainIsBare: plain.equals(new sdk.TransactionRequestBuilder().build()),
      };
    });

    expect(result.pinned).toEqual([1]);
    // The mock chain is past its genesis here, so the default cannot collide
    // with the pinned block and the two assertions test different paths.
    expect(result.syncHeight).toBeGreaterThan(1);
    expect(result.defaulted).toEqual([result.syncHeight]);
    expect(result.plain).toEqual([]);
    expect(result.plainIsBare).toBe(true);
  });

  test("the approval expiration is off by default and rejects zero", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk, helpers }) => {
      const { multisigAccountId } =
        await helpers.setupMultisigWithConsumableNote();
      // Fresh per call, for the reason given in the previous test: reusing one
      // made `withExpiry !== withoutExpiry` pass because the salts differed,
      // not because the delta reached the preimage.
      const salt = () => new sdk.Word(sdk.u64Array([5, 6, 7, 8]));
      const requestFor = async (delta) =>
        (
          await client.feeAwareTransactionRequestBuilder(
            multisigAccountId,
            delta,
            salt(),
            1
          )
        ).build();

      let zeroError = null;
      try {
        await requestFor(0);
      } catch (err) {
        zeroError = String(err?.message ?? err);
      }

      const withoutExpiry = await requestFor(undefined);
      const withExpiry = await requestFor(100);
      return {
        sameDeltaEqual: withExpiry.equals(await requestFor(100)),
        expiryChangesRequest: !withExpiry.equals(withoutExpiry),
        zeroError,
      };
    });

    // A delta is part of the signed preimage, so setting one must change the
    // auth args. Equal requests would mean the option never reached the kernel.
    expect(result.sameDeltaEqual).toBe(true);
    expect(result.expiryChangesRequest).toBe(true);
    // Zero is refused where the caller can see why, not silently read as "never".
    expect(result.zeroError).toContain("approvalExpirationDelta");
    // The message is assembled from string literals concatenated across source
    // lines. A stray run of spaces at a join would survive silently into what
    // the caller sees, so assert there is none.
    expect(result.zeroError).not.toMatch(/ {2,}/);
  });
});

test.describe("auth args on a finished request", () => {
  // A wallet receives a finished request from a dApp and must set the
  // multisig auth args on it without a rebuild. `withAuthArgs` is the generic
  // setter and `withFeeAwareAuth` builds the multisig args on top of it. These
  // run against the mock chain.

  test("withAuthArgs commits the preimage and keeps every other field", async ({
    run,
  }) => {
    const result = await run(async ({ sdk }) => {
      const values = [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n];
      const preimage = () =>
        new sdk.FeltArray(values.map((value) => new sdk.Felt(value)));
      const commitment = () => sdk.Eidos.hashElements(preimage());

      const salt = () => new sdk.Word(sdk.u64Array([7, 7, 7, 7]));
      const declared = () =>
        new sdk.TransactionRequestBuilder()
          .withBlockNumbers([3])
          .withFeeConversionSalt(salt())
          .build();
      const original = sdk.TransactionRequest.deserialize(
        declared().serialize()
      );
      const withArgs = original.withAuthArgs(preimage());
      const restored = sdk.TransactionRequest.deserialize(withArgs.serialize());

      return {
        storedPreimage: (withArgs.adviceMap().get(commitment()) ?? []).map(
          (felt) => felt.asInt().toString()
        ),
        expectedPreimage: values.map((value) => value.toString()),
        // The request a builder gives for the same block numbers and auth
        // args, with no salt.
        replacesSalt: withArgs.equals(
          new sdk.TransactionRequestBuilder()
            .withBlockNumbers([3])
            .withAuthArgs(preimage())
            .build()
        ),
        blockNumbers: Array.from(withArgs.blockNumbers()),
        originalUnchanged: original.equals(declared()),
        restoredEqual: restored.equals(withArgs),
      };
    });

    // The preimage is stored under the commitment miden-client computes for it.
    expect(result.storedPreimage).toEqual(result.expectedPreimage);
    // The auth args replace the declared salt, and nothing else changes.
    expect(result.replacesSalt).toBe(true);
    expect(result.blockNumbers).toEqual([3]);
    // The request that was passed in stays the same.
    expect(result.originalUnchanged).toBe(true);
    expect(result.restoredEqual).toBe(true);
  });

  test("withFeeAwareAuth sets the builder's auth args on a multisig request", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk, helpers }) => {
      const { multisigAccountId } =
        await helpers.setupMultisigWithConsumableNote();
      const { wallet } = await helpers.setupWalletAndFaucet();
      // A fresh Word per call: the salt parameter is owned and moved across
      // the WASM boundary.
      const salt = () => new sdk.Word(sdk.u64Array([1, 2, 3, 4]));
      const declaredSalt = () => new sdk.Word(sdk.u64Array([9, 9, 9, 9]));
      // The builder declares the bound block, so the dApp request declares
      // the same one to make the two requests comparable.
      const builderRequest = async (saltWord) =>
        (
          await client.feeAwareTransactionRequestBuilder(
            multisigAccountId,
            undefined,
            saltWord,
            1
          )
        ).build();

      // The dApp's request, received as bytes.
      const dappRequest = (blockNumbers) =>
        sdk.TransactionRequest.deserialize(
          new sdk.TransactionRequestBuilder()
            .withBlockNumbers(blockNumbers)
            .build()
            .serialize()
        );
      const dappRequestWithSalt = () =>
        sdk.TransactionRequest.deserialize(
          new sdk.TransactionRequestBuilder()
            .withBlockNumbers([1])
            .withFeeConversionSalt(declaredSalt())
            .build()
            .serialize()
        );

      // `run` gives the raw client, so the options are positional:
      // (request, account, approvalExpirationDelta, feeConversionSalt,
      // boundBlockNum).
      const pinned = await client.withFeeAwareAuth(
        dappRequest([1]),
        multisigAccountId,
        undefined,
        salt(),
        1
      );
      const otherBlocks = await client.withFeeAwareAuth(
        dappRequest([2]),
        multisigAccountId,
        undefined,
        salt(),
        1
      );
      const fromDeclaredSalt = await client.withFeeAwareAuth(
        dappRequestWithSalt(),
        multisigAccountId,
        undefined,
        undefined,
        1
      );
      const plain = await client.withFeeAwareAuth(
        dappRequestWithSalt(),
        wallet.id()
      );

      return {
        pinnedMatchesBuilder: pinned.equals(await builderRequest(salt())),
        otherBlockNumbers: Array.from(otherBlocks.blockNumbers()),
        declaredMatchesBuilder: fromDeclaredSalt.equals(
          await builderRequest(declaredSalt())
        ),
        plainUnchanged: plain.equals(dappRequestWithSalt()),
      };
    });

    // The same salt and bound block give the same auth args as the builder,
    // and the auth args replace any declared salt.
    expect(result.pinnedMatchesBuilder).toBe(true);
    // The bound block is not declared. miden-client adds it at execution.
    expect(result.otherBlockNumbers).toEqual([2]);
    // Without a salt option, the salt that the request declares is used.
    expect(result.declaredMatchesBuilder).toBe(true);
    // A plain account gets the request back unchanged.
    expect(result.plainUnchanged).toBe(true);
  });

  test("withFeeAwareAuth refuses a request that already has an auth arg", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk, helpers }) => {
      const { multisigAccountId } =
        await helpers.setupMultisigWithConsumableNote();
      const request = new sdk.TransactionRequestBuilder()
        .withAuthArgs(
          new sdk.FeltArray([5n, 6n, 7n, 8n].map((v) => new sdk.Felt(v)))
        )
        .build();
      try {
        await client.withFeeAwareAuth(request, multisigAccountId);
        return { threw: false };
      } catch (error) {
        return {
          threw: true,
          code: error.code ?? null,
          message: String(error.message ?? error),
        };
      }
    });

    expect(result.threw).toBe(true);
    // The WASM build attaches the code; the Node binding prefixes the message.
    expect(
      result.code === "AUTH_ALREADY_SET" ||
        result.message.startsWith("AUTH_ALREADY_SET")
    ).toBe(true);
    expect(result.message).not.toMatch(/ {2,}/);
  });

  test("withFeeAwareAuth takes approvalExpirationDelta and refuses zero like the builder", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk, helpers }) => {
      const { multisigAccountId } =
        await helpers.setupMultisigWithConsumableNote();
      // A fresh Word per call: the salt parameter is owned and moved across
      // the WASM boundary.
      const salt = () => new sdk.Word(sdk.u64Array([5, 6, 7, 8]));
      const dappRequest = () =>
        sdk.TransactionRequest.deserialize(
          new sdk.TransactionRequestBuilder()
            .withBlockNumbers([1])
            .build()
            .serialize()
        );
      // Positional, as above, with the salt and the bound block pinned.
      const finished = (delta) =>
        client.withFeeAwareAuth(
          dappRequest(),
          multisigAccountId,
          delta,
          salt(),
          1
        );
      const built = async (delta) =>
        (
          await client.feeAwareTransactionRequestBuilder(
            multisigAccountId,
            delta,
            salt(),
            1
          )
        ).build();
      const errorOf = async (call) => {
        try {
          await call();
          return null;
        } catch (err) {
          return String(err?.message ?? err);
        }
      };

      const withExpiry = await finished(100);
      return {
        matchesBuilder: withExpiry.equals(await built(100)),
        expiryChangesRequest: !withExpiry.equals(await finished(undefined)),
        zeroError: await errorOf(() => finished(0)),
        builderZeroError: await errorOf(() => built(0)),
      };
    });

    // The delta reaches the auth args: the builder's request for the same
    // delta, salt and bound block, and not the one without a delta.
    expect(result.matchesBuilder).toBe(true);
    expect(result.expiryChangesRequest).toBe(true);
    // Zero is refused with the builder's error, not read as "never".
    expect(result.zeroError).toContain("approvalExpirationDelta");
    expect(result.zeroError).toBe(result.builderZeroError);
  });

  test("a refused withFeeAwareAuth draws nothing from the client RNG", async ({
    run,
  }) => {
    const result = await run(async ({ sdk, helpers }) => {
      // Two clients with the same seed draw the same salts, so a draw that
      // only one of them makes shows as a difference in the next salt. Mock
      // clients in one browser page share a store, so each client gets its
      // own multisig.
      const addMultisig = async (midenClient) => {
        const seed = new Uint8Array(32);
        crypto.getRandomValues(seed);
        const approvers = [
          sdk.AuthSecretKey.rpoFalconWithRNG(),
          sdk.AuthSecretKey.rpoFalconWithRNG(),
        ];
        const multisigComponent = sdk.createAuthFalcon512RpoMultisig(
          new sdk.AuthFalcon512RpoMultisigConfig(
            approvers.map((key) => key.publicKey().toCommitment()),
            2
          )
        );
        const { account } = new sdk.AccountBuilder(seed)
          .storageMode(sdk.AccountStorageMode.private())
          .withAuthComponent(multisigComponent)
          .withBasicWalletComponent()
          .build();
        const accountId = account.id();
        await midenClient.accounts.insert({ account });
        return accountId;
      };
      // With the bound block pinned, the request differs only by the salt the
      // builder draws for it. The bytes carry the auth args, and requests
      // built the same way encode the same way.
      const nextRequest = async (midenClient, multisig) =>
        Array.from(
          (
            await midenClient.feeAwareTransactionRequestBuilder(multisig, {
              boundBlockNum: 1,
            })
          )
            .build()
            .serialize()
        ).join(",");

      const refusing = await helpers.createMidenMockClient({
        seed: "withFeeAwareAuth refusal",
      });
      const control = await helpers.createMidenMockClient({
        seed: "withFeeAwareAuth refusal",
      });
      const refusingMultisig = await addMultisig(refusing);
      const controlMultisig = await addMultisig(control);

      // An auth arg and no salt option: building the auth args before the
      // refusal would draw a salt.
      const request = new sdk.TransactionRequestBuilder()
        .withAuthArgs(
          new sdk.FeltArray([5n, 6n, 7n, 8n].map((v) => new sdk.Felt(v)))
        )
        .build();
      let refusal = null;
      try {
        await refusing.withFeeAwareAuth(request, refusingMultisig);
      } catch (error) {
        refusal = {
          code: error.code ?? null,
          message: String(error.message ?? error),
        };
      }

      return {
        refusal,
        afterRefusal: await nextRequest(refusing, refusingMultisig),
        control: await nextRequest(control, controlMultisig),
        controlNext: await nextRequest(control, controlMultisig),
      };
    });

    expect(
      result.refusal?.code === "AUTH_ALREADY_SET" ||
        result.refusal?.message.startsWith("AUTH_ALREADY_SET")
    ).toBe(true);
    // Each build draws a fresh salt, so equal requests are the same draw.
    expect(result.controlNext).not.toBe(result.control);
    expect(result.afterRefusal).toBe(result.control);
  });

  test("a multisig executes a dApp request without a salt after withFeeAwareAuth", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk, helpers }) => {
      const { multisigAccountId } =
        await helpers.setupMultisigWithConsumableNote();
      const dappRequest = sdk.TransactionRequest.deserialize(
        new sdk.TransactionRequestBuilder().build().serialize()
      );

      // Without auth args or a salt, miden-client refuses a multisig request.
      let bareError = null;
      try {
        await client.executeForSummary(multisigAccountId, dappRequest);
      } catch (err) {
        bareError = String(err?.message ?? err);
      }

      const request = await client.withFeeAwareAuth(
        dappRequest,
        multisigAccountId
      );
      const original = await client.executeForSummary(
        multisigAccountId,
        request
      );

      // At a later tip the request declares no bound block, so this works
      // only because miden-client tracks the bound block of the auth args.
      await client.proveBlock();
      await client.proveBlock();
      await client.syncState();
      const atTip = await client.executeForSummary(multisigAccountId, request);

      return {
        bareError,
        declared: Array.from(request.blockNumbers()),
        original: original.toCommitment().toHex(),
        atTip: atTip.toCommitment().toHex(),
      };
    });

    expect(result.bareError).toContain("reuses the fee conversion salt");
    expect(result.declared).toEqual([]);
    expect(result.atTip).toBe(result.original);
  });
});

test.describe("fee conversion salt", () => {
  test("block headers expose the chain's fee parameters", async ({ run }) => {
    const result = await run(async ({ client, sdk, helpers }) => {
      const { wallet, faucet } = await helpers.setupWalletAndFaucet();

      const request = await client.newMintTransactionRequest(
        wallet.id(),
        faucet.id(),
        sdk.NoteType.Private,
        BigInt(5)
      );
      // The reference block of an execution is the latest block of the store.
      const executed = await client.executeTransaction(faucet.id(), request);
      const header = executed.executedTransaction().blockHeader();

      // Since 0.17 the fee asset lives in the protocol configuration, not in the
      // header, so the client reports it rather than the block.
      const feeFaucetId = await client.feeFaucetId();

      return {
        baseFee: header.verificationBaseFee(),
        // Round-trip the id through the SDK's own parser rather than pattern
        // matching the string: a garbled or all-zero id would still look like
        // an account id to a regex.
        feeFaucetRoundTrips:
          sdk.AccountId.fromHex(feeFaucetId.toString()).toString() ===
          feeFaucetId.toString(),
        // Pinning the value to the faucet the client was configured with needs
        // an input the test chose, which the mock chain does not give it; that
        // assertion lives in miden_client_api.test.ts against a client created
        // with a known faucet.
      };
    });

    // `verification_base_fee` is a u32 on the wire, so it must survive as an
    // exact non-negative integer rather than an arbitrary JS number.
    expect(Number.isInteger(result.baseFee)).toBe(true);
    expect(result.baseFee).toBeGreaterThanOrEqual(0);
    expect(result.baseFee).toBeLessThanOrEqual(0xffffffff);
    expect(result.feeFaucetRoundTrips).toBe(true);
  });

  test("withFeeConversionSalt declares the salt and survives serialization", async ({
    run,
  }) => {
    // The salt is DECLARED, not committed: miden-client writes the commitment
    // into the auth args while preparing the transaction, so a freshly built
    // request carries the salt and no auth args. Round-tripping through
    // serialization is the property the multisig transport flow depends on —
    // a proposal reaches its co-signers as bytes, and the salt their summary
    // was derived under has to survive the trip.
    const result = await run(async ({ sdk }) => {
      const salt = (first) =>
        sdk.Word.newFromFelts([
          new sdk.Felt(first),
          new sdk.Felt(22n),
          new sdk.Felt(33n),
          new sdk.Felt(44n),
        ]);
      const withSalt = (first) =>
        new sdk.TransactionRequestBuilder()
          .withFeeConversionSalt(salt(first))
          .build();

      const built = withSalt(11n);
      const roundTripped = sdk.TransactionRequest.deserialize(
        built.serialize()
      );

      return {
        declaresSalt: !built.equals(
          new sdk.TransactionRequestBuilder().build()
        ),
        sameSaltEqual: built.equals(withSalt(11n)),
        otherSaltEqual: built.equals(withSalt(12n)),
        roundTripEqual: roundTripped.equals(built),
      };
    });

    expect(result.declaresSalt).toBe(true);
    expect(result.sameSaltEqual).toBe(true);
    expect(result.otherSaltEqual).toBe(false);
    expect(result.roundTripEqual).toBe(true);
  });

  test("withAuthArgs and withFeeConversionSalt are mutually exclusive", async ({
    run,
  }) => {
    // miden-client keeps these two in the same slot and has each setter clear
    // the other, so the exclusion is enforced by construction and the last call
    // simply wins. This used to be an error case in this binding — a request
    // could declare conversion info and then have its commitment replaced,
    // leaving the preimage keyed by a word nothing looked up — and the guard
    // that caught it was deleted because the shape can no longer be built.
    // This test is what pins that claim.
    const result = await run(async ({ sdk }) => {
      const salt = () =>
        sdk.Word.newFromFelts([
          new sdk.Felt(11n),
          new sdk.Felt(22n),
          new sdk.Felt(33n),
          new sdk.Felt(44n),
        ]);
      const authArgs = () =>
        new sdk.FeltArray([55n, 66n, 77n, 88n].map((v) => new sdk.Felt(v)));

      const saltLast = new sdk.TransactionRequestBuilder()
        .withAuthArgs(authArgs())
        .withFeeConversionSalt(salt())
        .build();

      const authArgLast = new sdk.TransactionRequestBuilder()
        .withFeeConversionSalt(salt())
        .withAuthArgs(authArgs())
        .build();

      const saltOnly = new sdk.TransactionRequestBuilder()
        .withFeeConversionSalt(salt())
        .build();
      const authArgsOnly = new sdk.TransactionRequestBuilder()
        .withAuthArgs(authArgs())
        .build();
      const commitment = () => sdk.Eidos.hashElements(authArgs());

      return {
        saltLastIsSaltOnly: saltLast.equals(saltOnly),
        saltLastHasPreimage: saltLast.adviceMap().get(commitment()) != null,
        authArgLastIsAuthArgsOnly: authArgLast.equals(authArgsOnly),
        authArgLastHasPreimage:
          authArgLast.adviceMap().get(commitment()) != null,
      };
    });

    // Salt called last: it wins and the auth args are cleared, with their
    // preimage.
    expect(result.saltLastIsSaltOnly).toBe(true);
    expect(result.saltLastHasPreimage).toBe(false);

    // Auth args called last: they win and the declaration is cleared.
    expect(result.authArgLastIsAuthArgsOnly).toBe(true);
    expect(result.authArgLastHasPreimage).toBe(true);
  });

  test("withAuthArgs stores the preimage under its commitment", async ({
    run,
  }) => {
    const result = await run(async ({ sdk }) => {
      const values = [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n];

      const request = new sdk.TransactionRequestBuilder()
        .withAuthArgs(new sdk.FeltArray(values.map((v) => new sdk.Felt(v))))
        .build();

      const commitment = sdk.Eidos.hashElements(
        new sdk.FeltArray(values.map((v) => new sdk.Felt(v)))
      );
      const preimage = request.adviceMap().get(commitment);

      return {
        setsAuthArgs: !request.equals(
          new sdk.TransactionRequestBuilder().build()
        ),
        preimage: preimage?.map((f) => f.asInt().toString()) ?? null,
      };
    });

    expect(result.setsAuthArgs).toBe(true);
    expect(result.preimage).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
  });

  test("withAuthArgs rejects input that is not a non-empty multiple of 4 felts", async ({
    run,
  }) => {
    const result = await run(async ({ sdk }) => {
      let notWholeWordsError = null;
      try {
        new sdk.TransactionRequestBuilder().withAuthArgs(
          new sdk.FeltArray([1n, 2n, 3n].map((v) => new sdk.Felt(v)))
        );
      } catch (e) {
        notWholeWordsError = String(e);
      }

      let emptyError = null;
      try {
        new sdk.TransactionRequestBuilder().withAuthArgs(new sdk.FeltArray([]));
      } catch (e) {
        emptyError = String(e);
      }

      return { notWholeWordsError, emptyError };
    });

    expect(result.notWholeWordsError).toContain("multiple of 4 felts");
    expect(result.emptyError).toContain("multiple of 4 felts");
  });

  test("feeNote and userOutputNotes split the kernel's fee note off", async ({
    run,
  }) => {
    // STRUCTURAL, like the rest of this file: the mock chain builds blocks with
    // verification_base_fee = 0, so no fee note exists and `feeNote()` must be undefined.
    // What that DOES prove is the half that regressed in practice -- that the split never
    // drops a user note -- and it pins the invariant the wallet now depends on: index 0 of
    // `userOutputNotes()` is the author's note, whatever order the kernel used. The
    // fee-present case needs a charging chain and is covered wallet-side.
    const result = await run(async ({ client, sdk, helpers }) => {
      const { wallet, faucet } = await helpers.setupWalletAndFaucet();

      const request = await client.newMintTransactionRequest(
        wallet.id(),
        faucet.id(),
        sdk.NoteType.Public,
        BigInt(7)
      );
      const executed = (
        await client.executeTransaction(faucet.id(), request)
      ).executedTransaction();

      const all = executed.outputNotes().notes();
      const user = executed.userOutputNotes();
      return {
        allIds: all.map((n) => n.id().toString()),
        userIds: user.map((n) => n.id().toString()),
        // Compared with `== null` so the napi (`null`) and wasm-bindgen (`undefined`)
        // bindings agree.
        hasFeeNote: executed.feeNote() != null,
      };
    });

    expect(result.hasFeeNote).toBe(false);
    // No fee note on this chain, so the split is the identity -- and critically it did not
    // swallow the mint's own output note, which is the failure a bad predicate produces.
    expect(result.userIds).toEqual(result.allIds);
    expect(result.userIds.length).toBeGreaterThan(0);
  });

  test("an untouched builder declares neither auth args nor salt", async ({
    run,
  }) => {
    // Without an explicit call the builder must invent neither, or a caller
    // choosing its own (the multisig flow, where the salt is the replay guard)
    // would be silently overridden — and miden-client would stop committing the
    // native conversion info it commits precisely when both are absent.
    const result = await run(async ({ sdk }) => {
      const request = () => new sdk.TransactionRequestBuilder().build();
      const salt = new sdk.Word(sdk.u64Array([1, 2, 3, 4]));
      const authArgs = new sdk.FeltArray(
        [1n, 2n, 3n, 4n].map((v) => new sdk.Felt(v))
      );
      return {
        differsFromSalt: !request().equals(
          new sdk.TransactionRequestBuilder()
            .withFeeConversionSalt(salt)
            .build()
        ),
        differsFromAuthArgs: !request().equals(
          new sdk.TransactionRequestBuilder().withAuthArgs(authArgs).build()
        ),
      };
    });

    expect(result.differsFromSalt).toBe(true);
    expect(result.differsFromAuthArgs).toBe(true);
  });

  test("convenience constructors leave the fee to miden-client on this account", async ({
    run,
  }) => {
    // The constructors declare nothing unless the executing account must choose
    // its own salt — the multisig flavours. `setupWalletAndFaucet` yields a
    // single-sig wallet, so the request must come back byte-identical to one
    // from a bare builder: no salt, and no auth arg. The mock chain's zero base
    // fee is not what makes that true; since 0.17 a multisig would carry auth
    // args here too. miden-client commits
    // the native conversion info itself under its fixed default salt, which is
    // exactly what a single-sig account wants and what keeps its signed summary
    // reproducible.
    const result = await run(async ({ client, sdk, helpers }) => {
      const { wallet, faucet } = await helpers.setupWalletAndFaucet();

      const request = await client.newMintTransactionRequest(
        wallet.id(),
        faucet.id(),
        sdk.NoteType.Private,
        BigInt(5)
      );
      const executed = await client.executeTransaction(faucet.id(), request);

      // A request has no getter for its auth args or its salt, so read both
      // off what `withFeeAwareAuth` does with a copy on a multisig: it refuses
      // explicit auth args, reuses a declared salt, and otherwise draws a
      // fresh salt on every call.
      const { multisigAccountId } =
        await helpers.setupMultisigWithConsumableNote();
      const declarations = async (candidate) => {
        const withAuth = () =>
          client.withFeeAwareAuth(
            sdk.TransactionRequest.deserialize(candidate.serialize()),
            multisigAccountId,
            undefined,
            undefined,
            1
          );
        try {
          const first = await withAuth();
          return { hasAuthArg: false, hasSalt: first.equals(await withAuth()) };
        } catch (err) {
          return { hasAuthArg: true, hasSalt: false };
        }
      };
      const salted = new sdk.TransactionRequestBuilder()
        .withFeeConversionSalt(new sdk.Word(sdk.u64Array([1, 2, 3, 4])))
        .build();

      return {
        baseFee: executed
          .executedTransaction()
          .blockHeader()
          .verificationBaseFee(),
        saltedHasSalt: (await declarations(salted)).hasSalt,
        ...(await declarations(request)),
      };
    });

    // Pin the type before comparing. `verificationBaseFee` is a `u32`, so it
    // arrives as a number; were it ever `undefined`, `undefined > 0` is `false`
    // and the assertions below would pass for the wrong reason on every chain.
    expect(typeof result.baseFee).toBe("number");
    expect(result.baseFee).toBe(0);

    // The probe tells a declared salt apart from none.
    expect(result.saltedHasSalt).toBe(true);
    // A single-sig account never needs a declared salt, at any base fee.
    expect(result.hasSalt).toBe(false);
    expect(result.hasAuthArg).toBe(false);
  });
});

test.describe("TransactionRequest.equals", () => {
  test("compares structure, not serialized bytes", async ({ run }) => {
    const result = await run(async ({ sdk }) => {
      const salt = (n) => new sdk.Word(sdk.u64Array([n, 2, 3, 4]));
      const withSalt = (n) =>
        new sdk.TransactionRequestBuilder()
          .withFeeConversionSalt(salt(n))
          .build();

      // Two encodings of one request: add the same Merkle store nodes to the
      // encoded request in two orders. An untouched request is a single `v1`
      // field (1) holding a `TransactionRequestV1`. Protobuf merges a message
      // field that appears twice, so a second `merkle_store` field (7) appended
      // to `v1` adds its nodes to the request's empty store.
      const base = new Uint8Array(
        new sdk.TransactionRequestBuilder().build().serialize()
      );
      let v1Length = 0;
      let v1Start = 1;
      for (let shift = 0; ; shift += 7) {
        const byte = base[v1Start++];
        v1Length |= (byte & 0x7f) << shift;
        if (!(byte & 0x80)) break;
      }
      if (base[0] !== 0x0a || v1Start + v1Length !== base.length) {
        throw new Error("unexpected TransactionRequest encoding");
      }
      const v1 = Array.from(base.slice(v1Start));

      const varint = (n) => {
        const out = [];
        for (; n > 0x7f; n >>>= 7) out.push((n & 0x7f) | 0x80);
        out.push(n);
        return out;
      };
      // A length-delimited field: its tag, its length, then its bytes.
      const field = (number, bytes) => [
        (number << 3) | 2,
        ...varint(bytes.length),
        ...bytes,
      ];
      // A `Word` message, whose `encoded` field holds four u64 limbs.
      const word = (limbs) => {
        const encoded = new Array(32).fill(0);
        limbs.forEach((limb, k) => {
          encoded[k * 8] = limb;
        });
        return field(1, encoded);
      };
      // A `MerkleStoreNode`: its `value`, `left` and `right` words.
      const node = (n) => [
        ...field(1, word([n, 1, 1, 1])),
        ...field(2, word([n, 2, 2, 2])),
        ...field(3, word([n, 3, 3, 3])),
      ];
      const request = (ids) => {
        const store = ids.flatMap((n) => field(1, node(n)));
        const bytes = new Uint8Array(field(1, [...v1, ...field(7, store)]));
        return { bytes, request: sdk.TransactionRequest.deserialize(bytes) };
      };

      const ids = Array.from({ length: 64 }, (_, k) => k + 1);
      const forward = request(ids);
      const reversed = request([...ids].reverse());
      const missing = request(ids.slice(1));
      const a = forward.bytes;
      const b = reversed.bytes;
      return {
        sameEntries: forward.request.equals(reversed.request),
        bytesDiffer: a.length === b.length && a.some((v, k) => v !== b[k]),
        missingEntry: forward.request.equals(missing.request),
        sameSalt: withSalt(1).equals(withSalt(1)),
        otherSalt: withSalt(1).equals(withSalt(9)),
      };
    });

    expect(result.sameEntries).toBe(true);
    expect(result.bytesDiffer).toBe(true);
    expect(result.missingEntry).toBe(false);
    expect(result.sameSalt).toBe(true);
    expect(result.otherSalt).toBe(false);
  });
});
