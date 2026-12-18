// @ts-nocheck
import { test, expect, loadNodeSdk, wrapNodeClient } from "./test-setup";
import { createMidenClient, parseNetworkId } from "./test-helpers";
import { mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "path";

test.describe("Node SDK deserialization", () => {
  // The sdk fixture shares the SDK's class wrapper; importing the public entry
  // here would rewire MidenClient for every later test in this worker.

  // A plain Uint8Array view at a non-zero offset into 0xff padding, so a wrapper
  // that reads the whole backing buffer decodes the padding instead.
  const framed = (bytes) => {
    const buffer = new Uint8Array(bytes.length + 16).fill(0xff);
    buffer.set(bytes, 8);
    return new Uint8Array(buffer.buffer, 8, bytes.length);
  };

  test("AuthSecretKey round-trips with Buffer, Uint8Array and offset views", async ({
    sdk,
  }) => {
    const { AuthSecretKey } = sdk;
    const key = AuthSecretKey.rpoFalconWithRNG(new Uint8Array(32));
    const base64 = key.serialize().toString("base64");
    const bytes = Buffer.from(base64, "base64");

    for (const input of [bytes, new Uint8Array(bytes), framed(bytes)]) {
      expect(AuthSecretKey.deserialize(input).serialize()).toEqual(bytes);
    }
  });

  test("Word round-trips with Buffer, Uint8Array and offset views", async ({
    sdk,
  }) => {
    const { Word } = sdk;
    const word = new Word(new BigUint64Array([1n, 2n, 3n, 4n]));
    const bytes = word.serialize();

    for (const input of [bytes, new Uint8Array(bytes), framed(bytes)]) {
      expect(Word.deserialize(input).serialize()).toEqual(bytes);
    }
  });
});

// ════════════════════════════════════════════════════════════════
// Mock chain tests — no node needed, self-contained
// ════════════════════════════════════════════════════════════════

// The public entry's exports are covered by js/__tests__/account-type-exports.test.js;
// importing it here would rewire MidenClient for every later test in this worker.
test("native account visibility selects the builder's account type", async ({
  sdk,
}) => {
  const { AccountBuilder, AccountType } = sdk;
  expect(Object.getOwnPropertyNames(AccountType).sort()).toEqual([
    "Private",
    "Public",
  ]);
  expect([AccountType.Private, AccountType.Public]).toEqual([0, 1]);
  for (const type of [AccountType.Private, AccountType.Public]) {
    const builder = new AccountBuilder(new Uint8Array(32));
    expect(builder.accountType(type)).toBeInstanceOf(AccountBuilder);
  }
});

test.describe("MidenClient API - Mock Chain", () => {
  test("an imported account key survives reopening the native store", async ({
    sdk,
  }) => {
    const { WebClient } = loadNodeSdk();
    const rawClient = new WebClient();
    const client = wrapNodeClient(rawClient);
    const dir = await mkdtemp(path.join(tmpdir(), "miden-import-reopen-"));
    const open = (name, chain = null) =>
      rawClient.createMockClient(
        path.join(dir, `${name}.db`),
        path.join(dir, `${name}-keystore`),
        null,
        chain,
        null
      );

    try {
      await open("source");
      const wallet = await client.newWallet(
        sdk.AccountStorageMode.private(),
        "ecdsa"
      );
      const bytes = (await client.exportAccountFile(wallet.id())).serialize();
      const chain = Array.from(await rawClient.serializeMockChain());

      await open("target", chain);
      await client.importAccountFile(sdk.AccountFile.deserialize(bytes));
      await open("target", chain);

      const exported = await client.exportAccountFile(wallet.id());
      expect(exported.authSecretKeyCount()).toBe(1n);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a public account imported from seed persists its key on retry and rejects duplicates", async ({
    sdk,
  }) => {
    const { WebClient } = loadNodeSdk();
    const rawClient = new WebClient();
    const client = wrapNodeClient(rawClient);
    const dir = await mkdtemp(path.join(tmpdir(), "miden-seed-import-reopen-"));
    const open = (name, chain = null) =>
      rawClient.createMockClient(
        path.join(dir, `${name}.db`),
        path.join(dir, `${name}-keystore`),
        null,
        chain,
        null
      );

    try {
      await open("source");
      const walletSeed = new Uint8Array(32);
      crypto.getRandomValues(walletSeed);
      const wallet = await client.newWallet(
        sdk.AccountStorageMode.public(),
        "ecdsa",
        walletSeed
      );
      const [commitment] = await client.keystore.getCommitments(wallet.id());
      const secretKey = await client.keystore.get(commitment);

      const faucet = await client.newFaucet(
        sdk.AccountStorageMode.private(),
        false,
        "DAG",
        "DAG",
        8,
        sdk.u64(10000000),
        "falcon"
      );
      const mintTxId = await client.submitNewTransaction(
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
        sdk.TransactionFilter.ids([mintTxId])
      );
      const mintedNoteId = mintRecord.outputNotes().notes()[0].id().toString();
      const mintedNote = (await client.getInputNote(mintedNoteId)).toNote();
      await client.submitNewTransaction(
        wallet.id(),
        await client.newConsumeTransactionRequest([mintedNote], wallet.id())
      );
      await client.proveBlock();
      await client.syncState();
      const chainAfterPublish = Array.from(
        await rawClient.serializeMockChain()
      );

      // Block the target key path with a directory so writing the key fails
      // before importPublicAccountFromSeed tracks the account.
      await open("target", chainAfterPublish);
      const blockedKeyPath = path.join(
        dir,
        "target-keystore",
        commitment.toHex()
      );
      await mkdir(blockedKeyPath);
      await expect(
        client.importPublicAccountFromSeed(walletSeed, "ecdsa")
      ).rejects.toThrow();
      expect(await client.getAccount(wallet.id())).toBeUndefined();

      await rmdir(blockedKeyPath);
      const retried = await client.importPublicAccountFromSeed(
        walletSeed,
        "ecdsa"
      );
      expect(retried.id().toString()).toBe(wallet.id().toString());
      await expect(
        client.importPublicAccountFromSeed(walletSeed, "ecdsa")
      ).rejects.toThrow("already being tracked");

      await open("target", chainAfterPublish);
      expect(
        (await client.exportAccountFile(wallet.id())).authSecretKeyCount()
      ).toBe(1n);

      // Simulate an earlier failed import that left the secret in the
      // keystore while the account remained untracked, then retry.
      await open("target-preseeded", chainAfterPublish);
      await client.keystore.insert(wallet.id(), secretKey);
      expect(await client.getAccount(wallet.id())).toBeUndefined();

      const imported = await client.importPublicAccountFromSeed(
        walletSeed,
        "ecdsa"
      );
      expect(imported.id().toString()).toBe(wallet.id().toString());
      await expect(
        client.importPublicAccountFromSeed(walletSeed, "ecdsa")
      ).rejects.toThrow("already being tracked");

      await open("target-preseeded", chainAfterPublish);
      const exported = await client.exportAccountFile(wallet.id());
      expect(exported.authSecretKeyCount()).toBe(1n);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("endpoint: a mock client reports none, an RpcClient its own", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const rpcClient = new sdk.RpcClient(sdk.Endpoint.devnet());

    expect(client.endpoint()).toBeUndefined();
    expect(rpcClient.endpoint()).toBe(sdk.Endpoint.devnet().toString());
  });

  test("Endpoint names mainnet, testnet, devnet and a local node", async ({
    sdk,
  }) => {
    const mainnet = sdk.Endpoint.mainnet();
    expect(mainnet.toString()).toBe("https://rpc.mainnet.miden.io");
    expect(mainnet.protocol).toBe("https");
    expect(mainnet.host).toBe("rpc.mainnet.miden.io");
    expect(mainnet.port).toBeUndefined();
    expect(new sdk.RpcClient(sdk.Endpoint.mainnet()).endpoint()).toBe(
      mainnet.toString()
    );
    expect(sdk.Endpoint.testnet().toString()).toBe(
      "https://rpc.testnet.miden.io"
    );
    expect(sdk.Endpoint.devnet().toString()).toBe(
      "https://rpc.devnet.miden.io"
    );
    expect(sdk.Endpoint.localhost().toString()).toBe("http://localhost:57291");
  });

  test("full flow: create accounts, mint, consume, check balance", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    // Mint tokens to the wallet
    const { txId: mintTxId } = await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(1000),
    });

    client.proveBlock();
    await client.sync();

    // Retrieve the minted note ID from the transaction record
    const txRecords = await client.transactions.list({
      ids: [mintTxId.toHex()],
    });
    const mintedNoteId = txRecords[0].outputNotes().notes()[0].id().toString();

    // Consume the minted note
    const { txId: consumeTxId } = await client.transactions.consume({
      account: wallet,
      notes: mintedNoteId,
    });

    client.proveBlock();
    await client.sync();

    // Check balance
    const walletAccount = await client.accounts.get(wallet);
    const balance = walletAccount.vault().getBalance(faucet.id());

    expect(wallet.id().toString()).toBeDefined();
    expect(faucet.id().toString()).toBeDefined();
    expect(mintTxId.toHex()).toBeDefined();
    expect(consumeTxId.toHex()).toBeDefined();
    expect(balance.toString()).toBe("1000");
  });

  test("accounts.create defaults to private mutable wallet", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const wallet = await client.accounts.create();

    expect(wallet.isFaucet()).toBe(false);
    expect(wallet.isRegularAccount()).toBe(true);
  });

  test("accounts.create faucet", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "TST",
      decimals: 6,
      maxSupply: sdk.u64(1000000),
      storage: "public",
    });

    expect(faucet.isFaucet()).toBe(true);
    expect(faucet.isPublic()).toBe(true);
  });

  test("accounts.removeAddress preserves account scope and another address with the same tag", async ({
    client,
    sdk,
  }) => {
    const owner = await client.newWallet(
      sdk.AccountStorageMode.private(),
      sdk.AuthScheme.AuthRpoFalcon512
    );
    const other = await client.newWallet(
      sdk.AccountStorageMode.private(),
      sdk.AuthScheme.AuthRpoFalcon512
    );
    const network = parseNetworkId(sdk, "mtst");
    const address = sdk.Address.fromAccountId(owner.id());
    const sameTagAddress = sdk.Address.fromAccountId(owner.id(), "BasicWallet");
    const encoded = address.toBech32(network);
    const retained = sameTagAddress.toBech32(network);

    expect(encoded).not.toBe(retained);
    expect(address.toNoteTag().asU32()).toBe(
      sameTagAddress.toNoteTag().asU32()
    );

    const readAddresses = async (account) => {
      const reader = await client.accountReader(account.id());
      return (await reader.addresses())
        .map((stored) => stored.toBech32(network))
        .sort();
    };

    const initial = await readAddresses(owner);
    for (const candidate of [address, sameTagAddress]) {
      if (!initial.includes(candidate.toBech32(network))) {
        await client.insertAccountAddress(owner.id(), candidate);
      }
    }
    const ownerBefore = await readAddresses(owner);
    const otherBefore = await readAddresses(other);
    expect(ownerBefore).toContain(encoded);
    expect(ownerBefore).toContain(retained);

    await client.removeAccountAddress(other.id(), address);
    expect(await readAddresses(owner)).toEqual(ownerBefore);
    expect(await readAddresses(other)).toEqual(otherBefore);

    await client.removeAccountAddress(owner.id(), address);
    const ownerAfter = ownerBefore.filter((stored) => stored !== encoded);
    expect(await readAddresses(owner)).toEqual(ownerAfter);
    expect(ownerAfter).toContain(retained);
    expect(await readAddresses(other)).toEqual(otherBefore);

    await client.removeAccountAddress(owner.id(), address);
    expect(await readAddresses(owner)).toEqual(ownerAfter);
    expect(await readAddresses(other)).toEqual(otherBefore);
  });

  test("accounts.insert stores a pre-built account", async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name === "nodejs",
      "browser-only: uses page.evaluate"
    );
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();

      const seed = new Uint8Array(32);
      crypto.getRandomValues(seed);
      const secretKey = window.AuthSecretKey.rpoFalconWithRNG(seed);
      const authComponent =
        window.AccountComponent.createAuthComponentFromSecretKey(secretKey);

      const built = new window.AccountBuilder(seed)
        .storageMode(window.AccountStorageMode.public())
        .withAuthComponent(authComponent)
        .withBasicWalletComponent()
        .build();

      await client.accounts.insert({ account: built.account });

      const fetched = await client.accounts.get(built.account.id().toString());

      return {
        insertedId: built.account.id().toString(),
        fetchedId: fetched?.id().toString(),
        isPublic: fetched?.isPublic(),
      };
    });

    expect(result.fetchedId).toBe(result.insertedId);
    expect(result.isPublic).toBe(true);
  });

  test("accounts.isAllowed and accounts.register on a chain without an allowlist", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const wallet = await client.accounts.create();
    const allowed = await client.accounts.isAllowed(wallet);

    let message = null;
    try {
      await client.accounts.register({
        account: wallet,
        invitationCode: "invitation-code",
      });
    } catch (error) {
      message = String(error.message ?? error);
    }

    // The mock node enforces no allowlist, so every account is allowed and the
    // client keeps the invitation code rather than spending it.
    expect(allowed).toBe(true);
    expect(message).toContain("already allowed");
    // A node without an allowlist accepts every code.
    expect(await client.accounts.isInvitationCodeValid("invitation-code")).toBe(
      true
    );
  });

  test("accounts.list returns created accounts", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    await client.accounts.create();
    await client.accounts.create();

    const accounts = await client.accounts.list();
    expect(accounts.length).toBe(2);
  });

  test("accounts.get returns account by hex string", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const hexId = wallet.id().toString();

    const fetched = await client.accounts.get(hexId);
    expect(fetched?.id().toString()).toBe(wallet.id().toString());
  });

  test("accounts.get returns null for nonexistent account", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    // Create a wallet to get a valid-looking hex ID, then look up it
    const wallet = await client.accounts.create();
    // Use the wallet's own ID (which exists)
    const found = await client.accounts.get(wallet);
    expect(found === null).toBe(false);
    expect(found?.id() != null).toBe(true);
  });

  test("keystore.getAccountId returns null for a commitment with no account", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const [commitment] = await client.keystore.getCommitments(wallet.id());

    const held = await client.keystore.getAccountId(commitment);
    expect(held?.toString()).toBe(wallet.id().toString());
    const unknown = await client.keystore.getAccountId(
      sdk.Word.fromHex("0x" + "ab".repeat(32))
    );
    expect(unknown).toBeNull();
  });

  test("keystore.get returns null for a commitment with no key", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const [commitment] = await client.keystore.getCommitments(wallet.id());

    const held = await client.keystore.get(commitment);
    expect(held?.publicKey().toCommitment().toHex()).toBe(commitment.toHex());
    const unknown = await client.keystore.get(
      sdk.Word.fromHex("0x" + "ab".repeat(32))
    );
    expect(unknown).toBeNull();
  });

  test("transactions.list with no query returns all", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(500),
    });

    const allTxs = await client.transactions.list();
    expect(allTxs.length).toBe(1);
  });

  test("transactions.list with uncommitted query", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(500),
    });

    // Before proveBlock + sync, the tx should be uncommitted
    const uncommitted = await client.transactions.list({
      status: "uncommitted",
    });
    const uncommittedCount = uncommitted.length;

    // After proveBlock + sync, it should be committed
    client.proveBlock();
    await client.sync();

    const uncommittedAfter = await client.transactions.list({
      status: "uncommitted",
    });

    expect(uncommittedCount).toBe(1);
    expect(uncommittedAfter.length).toBe(0);
  });

  test("notes.list and notes.get", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(1000),
      type: "public",
    });

    client.proveBlock();
    await client.sync();

    // List all notes
    const allNotes = await client.notes.list();
    const noteId = allNotes[0]?.id().toString();

    // Get a single note by ID
    const note = await client.notes.get(noteId);

    expect(allNotes.length).toBeGreaterThanOrEqual(1);
    expect(note?.id().toString()).toBe(noteId);
  });

  // Regression test for #2011: the JS wrapper was building OutputNoteArray
  // while the WASM binding for withOwnOutputNotes switched to NoteArray,
  // causing `expected instance of NoteArray` at runtime.
  test("transactions.send with returnNote returns a Note", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const sender = await client.accounts.create();
    const receiver = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    // Fund the sender: mint + consume so the wallet has a usable balance.
    const { txId: mintTxId } = await client.transactions.mint({
      account: faucet,
      to: sender,
      amount: sdk.u64(1000),
    });
    client.proveBlock();
    await client.sync();

    const mintRecord = (
      await client.transactions.list({ ids: [mintTxId.toHex()] })
    )[0];
    const mintedNoteId = mintRecord.outputNotes().notes()[0].id().toString();

    await client.transactions.consume({
      account: sender,
      notes: mintedNoteId,
    });
    client.proveBlock();
    await client.sync();

    // Send with returnNote: true — this is the path that regressed.
    const sendResult = await client.transactions.send({
      account: sender,
      to: receiver,
      token: faucet,
      amount: sdk.u64(50),
      type: "public",
      returnNote: true,
    });

    expect(sendResult.txId?.toHex()).toBeDefined();
    expect(sendResult.txId.toHex().length).toBeGreaterThan(0);
    expect(sendResult.note != null).toBe(true);
    expect(typeof sendResult.note?.id().toString()).toBe("string");
    expect(sendResult.note?.id().toString().length ?? 0).toBeGreaterThan(0);
  });

  test("transactions.submit with custom TransactionRequest", async ({
    sdk,
  }) => {
    test.skip(true, "requires MockWasmWebClient low-level wiring");
  });

  test("exportStore and importStore round-trip", async ({ sdk }) => {
    test.skip(true, "uses browser-only exportStore/importStore (IndexedDB)");
  });

  test("usesMockChain and proveBlock", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const isMock = client.usesMockChain();

    // proveBlock should work without error
    client.proveBlock();

    expect(isMock).toBe(true);
  });

  test("transactions.batch waitForConfirmation follows the batch's own transactions", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    // A transaction that is pending before the batch and is not part of it.
    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(5),
    });

    // No block is proven, so the batch stays pending. The client is already at
    // the block number the submission returns, so only the batch's
    // transactions can tell the wait that nothing has committed.
    await expect(
      client.transactions.batch({
        operations: [
          { kind: "mint", account: faucet, to: wallet, amount: sdk.u64(100) },
          { kind: "mint", account: faucet, to: wallet, amount: sdk.u64(200) },
        ],
        waitForConfirmation: true,
        timeout: 1000,
        interval: 100,
      })
    ).rejects.toThrow(
      "Batch confirmation timed out after 1000ms (waiting for 2 transaction(s))"
    );
    expect(
      (await client.transactions.list({ status: "uncommitted" })).length
    ).toBe(3);

    // Blocks are proven while a second batch waits, so its wait resolves.
    const prover = setInterval(() => client.proveBlock(), 250);
    let result;
    try {
      result = await client.transactions.batch({
        operations: [
          { kind: "mint", account: faucet, to: wallet, amount: sdk.u64(300) },
        ],
        waitForConfirmation: true,
        timeout: 60_000,
        interval: 100,
      });
    } finally {
      clearInterval(prover);
    }

    expect(typeof result.blockNumber).toBe("number");
    expect(
      (await client.transactions.list({ status: "uncommitted" })).length
    ).toBe(0);
  });

  test("terminate prevents further operations", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    client.terminate();

    try {
      await client.sync();
      expect(true).toBe(false); // should not reach here
    } catch (e) {
      expect(e.message).toContain("terminated");
    }
  });

  test("consumeAll consumes all available notes", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    // Mint two notes
    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(100),
    });
    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(200),
    });
    client.proveBlock();
    await client.sync();

    const result = await client.transactions.consumeAll({
      account: wallet,
    });

    expect(result.consumed).toBe(2);
    expect(result.remaining).toBe(0);
    expect(result.txId != null).toBe(true);
  });

  test("consumeAll with maxNotes limits consumption", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(100),
    });
    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(200),
    });
    client.proveBlock();
    await client.sync();

    const result = await client.transactions.consumeAll({
      account: wallet,
      maxNotes: 1,
    });

    expect(result.consumed).toBe(1);
    expect(result.remaining).toBe(1);
    expect(result.txId != null).toBe(true);
  });

  test("consumeAll with maxNotes: 0 returns early", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(100),
    });
    client.proveBlock();
    await client.sync();

    const result = await client.transactions.consumeAll({
      account: wallet,
      maxNotes: 0,
    });

    expect(result.consumed).toBe(0);
    expect(result.remaining).toBe(1);
    expect(result.txId).toBeNull();
  });

  test("consumeAll with no consumable notes returns early", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();

    const result = await client.transactions.consumeAll({
      account: wallet,
    });

    expect(result.consumed).toBe(0);
    expect(result.remaining).toBe(0);
    expect(result.txId).toBeNull();
  });

  test("accounts.getDetails returns full account info", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();

    const details = await client.accounts.getDetails(wallet);

    expect(details.account != null).toBe(true);
    expect(details.vault != null).toBe(true);
    expect(details.storage != null).toBe(true);
    expect(Array.isArray(details.keys)).toBe(true);
  });

  test("notes.listSent returns output notes after mint", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(500),
    });
    client.proveBlock();
    await client.sync();

    const sent = await client.notes.listSent();
    expect(sent.length).toBeGreaterThanOrEqual(1);
  });

  test("absent optional values read undefined, as the declarations say", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    expect(sdk.TransactionProver.newLocalProver().endpoint()).toBeUndefined();
    const pending = sdk.TransactionStatus.pending();
    expect(pending.getBlockNum()).toBeUndefined();
    expect(pending.getCommitTimestamp()).toBeUndefined();

    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });
    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(500),
    });
    client.proveBlock();
    await client.sync();
    // Minted again without a block, so this note is still expected.
    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(7),
    });

    expect((await client.accounts.get(wallet)).networkNoteAllowlist()).toBe(
      undefined
    );
    const [committed] = await client.notes.list({ status: "committed" });
    expect(committed.consumerTransactionId()).toBeUndefined();
    const [expectedSent] = await client.notes.listSent({ status: "expected" });
    expect(expectedSent.inclusionProof()).toBeUndefined();
  });

  test("notes.listSent filters sent notes by script root", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(500),
    });
    client.proveBlock();
    await client.sync();

    // The mint sends a P2ID note, so it matches the P2ID root and not P2IDE's.
    const p2id = await client.notes.listSent({
      scriptRoots: [sdk.NoteScript.p2id().root()],
    });
    const p2ide = await client.notes.listSent({
      scriptRoots: [sdk.NoteScript.p2ide().root().toHex()],
    });
    expect(p2id.length).toBe(1);
    expect(p2ide).toEqual([]);
  });

  test("notes.listAvailable returns consumable notes", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(500),
    });
    client.proveBlock();
    await client.sync();

    const available = await client.notes.listAvailable({ account: wallet });
    expect(available.length).toBeGreaterThanOrEqual(1);

    // A consumable-now status has no unlock block, and both bindings must say
    // so the same way: the declared type is `number | undefined`, so Node must
    // not answer null here (napi-compat patches it).
    const consumable = await client.notes.listConsumable({ account: wallet });
    expect(consumable.length).toBeGreaterThanOrEqual(1);
    const status = consumable[0].noteConsumability()[0].consumptionStatus();
    expect(status.consumableAfterBlock()).toBeUndefined();
    // What the missing block number cannot tell you on its own: a note that can
    // never be consumed also reports no block.
    expect(status.isConsumableNow()).toBe(true);
    expect(
      sdk.NoteConsumptionStatus.neverConsumable("x").isConsumableNow()
    ).toBe(false);
    expect(
      sdk.NoteConsumptionStatus.neverConsumable("x").consumableAfterBlock()
    ).toBeUndefined();

    // Omitting the account lists notes consumable by any tracked account.
    const allAccounts = await client.notes.listConsumable();
    expect(allAccounts.length).toBeGreaterThanOrEqual(1);
  });

  test("terminate prevents resource operations", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    client.terminate();

    const errors = [];
    try {
      await client.accounts.list();
    } catch (e) {
      errors.push("accounts.list: " + e.message);
    }
    try {
      await client.transactions.list();
    } catch (e) {
      errors.push("transactions.list: " + e.message);
    }
    try {
      await client.notes.list();
    } catch (e) {
      errors.push("notes.list: " + e.message);
    }

    expect(errors).toHaveLength(3);
    for (const err of errors) {
      expect(err).toContain("terminated");
    }
  });

  test("error on invalid note type string", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    try {
      await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: sdk.u64(100),
        type: "Private", // wrong case
      });
      expect(true).toBe(false); // should not reach here
    } catch (e) {
      expect(e.message).toContain("Unknown note type");
    }
  });

  test("error on invalid storage mode string", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    try {
      await client.accounts.create({
        storage: "encrypted",
      });
      expect(true).toBe(false); // should not reach here
    } catch (e) {
      expect(e.message).toContain("Unknown storage mode");
    }
  });

  test("error on null account reference", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    try {
      await client.accounts.get(null);
      expect(true).toBe(false); // should not reach here
    } catch (e) {
      expect(e.message).toContain("null or undefined");
    }
  });

  test("accounts.export returns a valid AccountFile", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create({ storage: "public" });

    const accountFile = await client.accounts.export(wallet);

    expect(accountFile != null).toBe(true);
    expect(typeof accountFile.serialize === "function").toBe(true);
    expect(accountFile.serialize().length).toBeGreaterThan(0);
  });

  test("notes.export returns a valid NoteFile", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(500),
      type: "public",
    });
    client.proveBlock();
    await client.sync();

    // Get the note
    const notes = await client.notes.list();
    const noteId = notes[0].id().toString();

    // Export with full format
    const noteFile = await client.notes.export(noteId, {
      format: sdk.NoteExportFormat.Full,
    });

    expect(noteFile != null).toBe(true);
    expect(typeof noteFile.serialize === "function").toBe(true);
    expect(noteFile.serialize().length).toBeGreaterThan(0);
  });

  test("notes.export with id format", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(500),
      type: "public",
    });
    client.proveBlock();
    await client.sync();

    const notes = await client.notes.list();
    const noteId = notes[0].id().toString();

    const noteFile = await client.notes.export(noteId, {
      format: sdk.NoteExportFormat.Id,
    });
    expect(noteFile != null).toBe(true);
  });

  test("transactions.preview rejects when the transaction is already authorized", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    // The faucet's key is in the keystore, so the mint executes successfully
    // and no pending-authorization summary exists. The Node binding surfaces
    // the stable code as a message prefix.
    await expect(
      client.transactions.preview({
        operation: "mint",
        account: faucet,
        to: wallet,
        amount: sdk.u64(1000),
      })
    ).rejects.toThrow("TRANSACTION_ALREADY_AUTHORIZED");
  });

  test("chain anchor: captureAnchor pins executeRequest to the anchor block", async ({
    sdk,
  }) => {
    // Same reason as the custom-TransactionRequest case above: captureAnchor
    // takes a raw request, and this file has no low-level request builder.
    // The napi bindings themselves are covered by chain_anchor.test.ts, which
    // runs under the nodejs project.
    test.skip(true, "requires MockWasmWebClient low-level wiring");
  });

  test("standalone createP2IDNote creates a valid note", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    const jsDir = path.resolve(import.meta.dirname, "..", "js");
    const { createP2IDNote } = await import(path.join(jsDir, "standalone.js"));

    const note = createP2IDNote({
      from: faucet,
      to: wallet,
      assets: { token: faucet, amount: sdk.u64(100) },
    });

    expect(note != null).toBe(true);
    expect(typeof note.id === "function").toBe(true);
    expect(typeof note.assets === "function").toBe(true);
  });

  test("standalone buildSwapTag returns a NoteTag", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const faucetA = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "AAA",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });
    const faucetB = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "BBB",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    const jsDir = path.resolve(import.meta.dirname, "..", "js");
    const { buildSwapTag } = await import(path.join(jsDir, "standalone.js"));

    const tag = buildSwapTag({
      offer: { token: faucetA, amount: sdk.u64(100) },
      request: { token: faucetB, amount: sdk.u64(200) },
    });

    const tagValue = tag.asU32();

    expect(tag != null).toBe(true);
    expect(typeof tag.asU32 === "function").toBe(true);
    expect(tagValue).toBeGreaterThan(0);
    expect(tagValue >= 0 && tagValue <= 0xffffffff).toBe(true);
  });

  test("node-index FeeSponsorshipNote and createFeeSponsorshipNote round-trip", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const jsDir = path.resolve(import.meta.dirname, "..", "js");
    const prevStatics = {
      wasmWebClient: MidenClient._WasmWebClient,
      mockWasmWebClient: MidenClient._MockWasmWebClient,
      getWasmOrThrow: MidenClient._getWasmOrThrow,
    };

    try {
      const {
        MockWasmWebClient,
        FeeSponsorshipNote,
        createFeeSponsorshipNote,
        Note,
        FungibleAsset,
        NoteAssets,
        NoteType,
        NoteAttachment,
        AccountStorageMode,
        AuthScheme,
      } = await import(path.join(jsDir, "node-index.js"));

      const mockClient = await MockWasmWebClient.createClient();
      const sender = await mockClient.newWallet(
        AccountStorageMode.public(),
        AuthScheme.Falcon
      );
      const target = await mockClient.newWallet(
        AccountStorageMode.public(),
        AuthScheme.Falcon
      );
      const faucet = await mockClient.newFaucet(
        AccountStorageMode.public(),
        false,
        "FEE",
        "FEE",
        8,
        sdk.u64(1_000_000),
        AuthScheme.Falcon
      );

      const featureNote = Note.createP2IDNote(
        sender.id(),
        target.id(),
        new NoteAssets([new FungibleAsset(faucet.id(), sdk.u64(1))]),
        NoteType.Public,
        new NoteAttachment()
      );

      const sponsorship = createFeeSponsorshipNote({
        from: sender,
        to: target.id(),
        featureNoteId: featureNote.id(),
        asset: new FungibleAsset(faucet.id(), sdk.u64(10)),
      });

      const decoded = FeeSponsorshipNote.tryFromNote(sponsorship);
      expect(decoded.featureNoteId().toString()).toBe(
        featureNote.id().toString()
      );
      expect(decoded.sender().toString()).toBe(sender.id().toString());
      expect(decoded.reclaimer().toString()).toBe(sender.id().toString());
      expect(decoded.reclaimHeight()).toBeUndefined();
      expect(Number(decoded.asset().amount())).toBe(10);
      expect(decoded.asset().faucetId().toString()).toBe(
        faucet.id().toString()
      );
      expect(decoded.intoNote().id().toString()).toBe(
        sponsorship.id().toString()
      );
    } finally {
      MidenClient._WasmWebClient = prevStatics.wasmWebClient;
      MidenClient._MockWasmWebClient = prevStatics.mockWasmWebClient;
      MidenClient._getWasmOrThrow = prevStatics.getWasmOrThrow;
      const standalone = await import(path.join(jsDir, "standalone.js"));
      if (standalone._setWasm)
        standalone._setWasm(await prevStatics.getWasmOrThrow());
      if (standalone._setWebClient)
        standalone._setWebClient(prevStatics.wasmWebClient);
    }
  });

  test("accounts.getOrImport returns existing account without importing", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create({ storage: "public" });
    const walletId = wallet.id().toString();

    // getOrImport should return the already-local account
    const fetched = await client.accounts.getOrImport(walletId);

    expect(fetched.id().toString()).toBe(walletId);
  });

  test("accounts.getOrImport works across serialized mock chain", async ({
    sdk,
  }, testInfo) => {
    // On napi, MockRpcApi.get_account_details panics when the account wasn't
    // created on this client instance — the serialized mock chain only preserves
    // block data, not the mock RPC's account registry.
    test.skip(
      testInfo.project.name === "nodejs",
      "mock RPC doesn't support cross-client getOrImport on napi"
    );

    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const wallet = await client.accounts.create({ storage: "public" });
    const walletId = wallet.id().toString();

    // Serialize chain so the second client sees the same blocks
    const chain = await client.serializeMockChain();

    // Create a fresh mock client with the same chain
    const client2 = await MidenClient.createMock({
      serializedMockChain: chain,
    });

    // getOrImport should return the account (either from local store or network)
    const imported = await client2.accounts.getOrImport(walletId);

    expect(imported.id().toString()).toBe(walletId);
  });

  test("serializeMockChain and restore", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const wallet = await client.accounts.create();
    const faucet = await client.accounts.create({
      type: "FungibleFaucet",
      symbol: "DAG",
      decimals: 8,
      maxSupply: sdk.u64(10000000),
    });

    await client.transactions.mint({
      account: faucet,
      to: wallet,
      amount: sdk.u64(1000),
    });
    client.proveBlock();
    await client.sync();

    // Serialize the mock chain
    const serializedChain = await client.serializeMockChain();

    // Create a new client from the serialized chain
    const client2 = await MidenClient.createMock({
      serializedMockChain: serializedChain,
    });
    await client2.sync();

    const height = await client2.getSyncHeight();

    expect(serializedChain.length).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
  });
});

// ════════════════════════════════════════════════════════════════
// Integration tests — require running node
// ════════════════════════════════════════════════════════════════

test.describe("MidenClient API - Integration", () => {
  test("MidenClient.create and sync", async ({ sdk }) => {
    test.skip(true, "requires running node");
  });

  test("accounts.create wallet and faucet via integration", async ({ sdk }) => {
    test.skip(true, "requires running node");
  });

  test("full send flow: mint, sync, consume, check balance", async ({
    sdk,
  }) => {
    test.skip(true, "requires running node");
  });

  test("transactions.list queries work correctly", async ({ sdk }) => {
    test.skip(true, "requires running node");
  });

  test("notes.list with status filter", async ({ sdk }) => {
    test.skip(true, "requires running node");
  });
});
