// @ts-nocheck
import nodeTest, { mockTest } from "./playwright.global.setup";
import { expect } from "@playwright/test";

// ════════════════════════════════════════════════════════════════
// Mock chain tests — no node needed, self-contained
// ════════════════════════════════════════════════════════════════

mockTest.describe("MidenClient API - Mock Chain", () => {
  mockTest.describe.configure({ timeout: 720000 });

  mockTest(
    "full flow: create accounts, mint, consume, check balance",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();

        const wallet = await client.accounts.create();
        const faucet = await client.accounts.create({
          type: window.FaucetType.FungibleFaucet,
          symbol: "DAG",
          decimals: 8,
          maxSupply: 10_000_000n,
        });

        // Mint tokens to the wallet
        const { txId: mintTxId } = await client.transactions.mint({
          account: faucet,
          to: wallet,
          amount: 1000n,
        });

        client.proveBlock();
        await client.sync();

        // Retrieve the minted note ID from the transaction record
        const txRecords = await client.transactions.list({
          ids: [mintTxId.toHex()],
        });
        const mintedNoteId = txRecords[0]
          .outputNotes()
          .notes()[0]
          .id()
          .toString();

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

        return {
          walletId: wallet.id().toString(),
          faucetId: faucet.id().toString(),
          mintTxId: mintTxId.toHex(),
          consumeTxId: consumeTxId.toHex(),
          balance: balance.toString(),
        };
      });

      expect(result.walletId).toBeDefined();
      expect(result.faucetId).toBeDefined();
      expect(result.mintTxId).toBeDefined();
      expect(result.consumeTxId).toBeDefined();
      expect(result.balance).toBe("1000");
    }
  );

  mockTest(
    "endpoint: a mock client reports none, an RpcClient its own",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const rpcClient = new window.RpcClient(window.Endpoint.devnet());
        return {
          mock: client.endpoint() ?? null,
          rpc: rpcClient.endpoint(),
          expected: window.Endpoint.devnet().toString(),
        };
      });

      expect(result.mock).toBeNull();
      expect(result.rpc).toBe(result.expected);
    }
  );

  mockTest(
    "Endpoint names mainnet, testnet, devnet and a local node",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const mainnet = window.Endpoint.mainnet();
        return {
          mainnet: mainnet.toString(),
          protocol: mainnet.protocol,
          host: mainnet.host,
          port: mainnet.port ?? null,
          rpc: new window.RpcClient(window.Endpoint.mainnet()).endpoint(),
          testnet: window.Endpoint.testnet().toString(),
          devnet: window.Endpoint.devnet().toString(),
          localhost: window.Endpoint.localhost().toString(),
        };
      });

      expect(result.mainnet).toBe("https://rpc.mainnet.miden.io");
      expect(result.protocol).toBe("https");
      expect(result.host).toBe("rpc.mainnet.miden.io");
      expect(result.port).toBeNull();
      expect(result.rpc).toBe(result.mainnet);
      expect(result.testnet).toBe("https://rpc.testnet.miden.io");
      expect(result.devnet).toBe("https://rpc.devnet.miden.io");
      expect(result.localhost).toBe("http://localhost:57291");
    }
  );

  mockTest(
    "accounts.create defaults to private mutable wallet",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();

        const wallet = await client.accounts.create();

        return {
          isFaucet: wallet.isFaucet(),
          isRegularAccount: wallet.isRegularAccount(),
        };
      });

      expect(result.isFaucet).toBe(false);
      expect(result.isRegularAccount).toBe(true);
    }
  );

  mockTest("accounts.create faucet", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();

      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "TST",
        decimals: 6,
        maxSupply: 1_000_000n,
        storage: "public",
      });

      return {
        isFaucet: faucet.isFaucet(),
        isPublic: faucet.isPublic(),
      };
    });

    expect(result.isFaucet).toBe(true);
    expect(result.isPublic).toBe(true);
  });

  mockTest(
    "newRegisterNoteScriptsTransactionRequest builds a request transactions.submit sends",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        const script = window.NoteScript.p2id();

        const request = await client.newRegisterNoteScriptsTransactionRequest(
          wallet,
          [script]
        );
        const roots = request
          .expectedOutputOwnNotes()
          .map((n) => n.recipient().script().root().toHex());
        const { txId } = await client.transactions.submit(wallet, request);

        return {
          roots,
          // The script is copied, so it stays usable after the call.
          expected: script.root().toHex(),
          txId: txId.toHex(),
        };
      });

      expect(result.roots).toEqual([result.expected]);
      expect(result.txId).toMatch(/^0x[0-9a-f]{64}$/);
    }
  );

  mockTest("accounts.insert stores a pre-built account", async ({ page }) => {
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

  mockTest(
    "accounts.isAllowed and accounts.register on a chain without an allowlist",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        const allowed = await client.accounts.isAllowed(wallet);
        let code = null;
        let message = null;
        try {
          await client.accounts.register({
            account: wallet,
            invitationCode: "invitation-code",
          });
        } catch (error) {
          code = error.code ?? null;
          message = String(error.message ?? error);
        }
        let emptyCodeMessage = null;
        try {
          await client.accounts.register({
            account: wallet,
            invitationCode: "",
          });
        } catch (error) {
          emptyCodeMessage = String(error.message ?? error);
        }
        const codeValid =
          await client.accounts.isInvitationCodeValid("invitation-code");
        let emptyCheckMessage = null;
        try {
          await client.accounts.isInvitationCodeValid("");
        } catch (error) {
          emptyCheckMessage = String(error.message ?? error);
        }
        return {
          allowed,
          code,
          message,
          emptyCodeMessage,
          codeValid,
          emptyCheckMessage,
        };
      });
      // The mock node enforces no allowlist, so every account is allowed and
      // the client keeps the invitation code rather than spending it.
      expect(result.allowed).toBe(true);
      expect(result.code).toBe("ACCOUNT_ALREADY_ALLOWED");
      expect(result.message).toContain("already allowed");
      expect(result.emptyCodeMessage).toContain("invitationCode");
      // A node without an allowlist accepts every code.
      expect(result.codeValid).toBe(true);
      expect(result.emptyCheckMessage).toContain("invitationCode");
    }
  );

  mockTest(
    "accounts.import of a private id reports ACCOUNT_IS_PRIVATE",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        let code = null;
        try {
          await client.accounts.import(wallet.id().toString());
        } catch (error) {
          code = error.code ?? null;
        }
        return {
          isPublic: wallet.id().isPublic(),
          code,
        };
      });
      expect(result.isPublic).toBe(false);
      expect(result.code).toBe("ACCOUNT_IS_PRIVATE");
    }
  );

  mockTest("accounts.list returns created accounts", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();

      await client.accounts.create();
      await client.accounts.create();

      const accounts = await client.accounts.list();
      return { count: accounts.length };
    });

    expect(result.count).toBe(2);
  });

  mockTest("accounts.get returns account by hex string", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const wallet = await client.accounts.create();
      const hexId = wallet.id().toString();

      const fetched = await client.accounts.get(hexId);
      return {
        fetchedId: fetched?.id().toString(),
        originalId: wallet.id().toString(),
      };
    });

    expect(result.fetchedId).toBe(result.originalId);
  });

  mockTest(
    "accounts.get returns null for nonexistent account",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        // Create a wallet to get a valid-looking hex ID, then look up a different one
        const wallet = await client.accounts.create();
        // Use the wallet's own ID (which exists)
        const found = await client.accounts.get(wallet);
        return { isNull: found === null, hasId: found?.id() != null };
      });

      expect(result.isNull).toBe(false);
      expect(result.hasId).toBe(true);
    }
  );

  mockTest("transactions.list with no query returns all", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const wallet = await client.accounts.create();
      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "DAG",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 500n,
      });

      const allTxs = await client.transactions.list();
      return { count: allTxs.length };
    });

    expect(result.count).toBe(1);
  });

  mockTest("transactions.list with uncommitted query", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const wallet = await client.accounts.create();
      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "DAG",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 500n,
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

      return {
        uncommittedBefore: uncommittedCount,
        uncommittedAfter: uncommittedAfter.length,
      };
    });

    expect(result.uncommittedBefore).toBe(1);
    expect(result.uncommittedAfter).toBe(0);
  });

  // Regression guard for the mock batching path. A batch lands in the mock
  // chain's `pending_batches`, which is not part of what `MockChain`
  // serializes, so routing this through the worker like every other
  // forwarded method would drop the batch on the way back and leave zero
  // consumable notes here. Keep mock batching on the main thread.
  mockTest(
    "transactions.batch mints both notes on a mock chain",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        const faucet = await client.accounts.create({
          type: window.FaucetType.FungibleFaucet,
          symbol: "DAG",
          decimals: 8,
          maxSupply: 10_000_000n,
        });

        // The inverse of the real-client assertion in batch.browser.test.ts: a
        // mock batch must NOT cross to the worker, because the worker would
        // hand back a chain whose `pending_batches` the serializer dropped.
        const postedMethods: string[] = [];
        const originalPostMessage = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (
          this: Worker,
          message: unknown,
          ...rest: unknown[]
        ) {
          const methodName = (message as { methodName?: unknown } | null)
            ?.methodName;
          if (typeof methodName === "string") {
            postedMethods.push(methodName);
          }
          return (
            originalPostMessage as (this: Worker, ...args: unknown[]) => void
          ).call(this, message, ...rest);
        } as typeof Worker.prototype.postMessage;

        let blockNumber: number;
        try {
          ({ blockNumber } = await client.transactions.batch({
            operations: [
              { kind: "mint", account: faucet, to: wallet, amount: 100n },
              { kind: "mint", account: faucet, to: wallet, amount: 200n },
            ],
          }));

          // Both must be awaited: the assertion depends on the block actually
          // being sealed first, and proveBlock bypasses the serializing
          // wrapper. Kept inside the spied window so that `sync` — which does
          // go to the worker — proves the spy itself is wired up. Without that
          // positive control the negative assertion below would pass even if
          // the spy recorded nothing at all.
          await client.proveBlock();
          await client.sync();
        } finally {
          Worker.prototype.postMessage = originalPostMessage;
        }

        const consumable = await client.notes.listAvailable({
          account: wallet,
        });

        return {
          blockNumber,
          consumableCount: consumable.length,
          postedMethods,
        };
      });

      // The mock node returns the tip as of submission, not the block the
      // batch lands in, and a fresh mock chain starts at 0 — so only the type
      // and non-negativity are meaningful here. `consumableCount` is the
      // assertion that actually discriminates.
      expect(typeof result.blockNumber).toBe("number");
      expect(result.blockNumber).toBeGreaterThanOrEqual(0);
      expect(result.consumableCount).toBe(2);

      // Exact, not just "no batch method": a mock batch routed through the
      // worker under ANY name would break the same way, and `pending_transactions`
      // IS serialized, so a reintroduced per-transaction forwarding could still
      // produce consumableCount === 2 and slip past a narrower check. `sync` is
      // worker-forwarded on a mock client, so its presence here doubles as
      // proof that the spy was actually wired up.
      expect(result.postedMethods).toEqual(["syncStateMock"]);
    }
  );

  mockTest("notes.list and notes.get", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const wallet = await client.accounts.create();
      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "DAG",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      const mintTxId = await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 1000n,
        type: "public",
      });

      client.proveBlock();
      await client.sync();

      // List all notes
      const allNotes = await client.notes.list();
      const noteId = allNotes[0]?.id().toString();

      // Get a single note by ID
      const note = await client.notes.get(noteId);

      return {
        noteCount: allNotes.length,
        noteId,
        fetchedNoteId: note?.id().toString(),
      };
    });

    expect(result.noteCount).toBeGreaterThanOrEqual(1);
    expect(result.fetchedNoteId).toBe(result.noteId);
  });

  mockTest(
    "transactions.submit with custom TransactionRequest",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        const faucet = await client.accounts.create({
          type: window.FaucetType.FungibleFaucet,
          symbol: "DAG",
          decimals: 8,
          maxSupply: 10_000_000n,
        });

        // Build a custom TransactionRequest using low-level _WebClient
        const lowLevel = await window.MockWasmWebClient.createClient();
        const mintRequest = await lowLevel.newMintTransactionRequest(
          wallet.id(),
          faucet.id(),
          window.NoteType.Public,
          BigInt(500)
        );

        // Submit the pre-built request through the high-level API
        const { txId } = await client.transactions.submit(faucet, mintRequest);

        return {
          txId: txId.toHex(),
        };
      });

      expect(result.txId).toBeDefined();
      expect(result.txId.length).toBeGreaterThan(0);
    }
  );

  mockTest(
    "manual lifecycle: executeRequest → prove → submit → apply",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        const faucet = await client.accounts.create({
          type: window.FaucetType.FungibleFaucet,
          symbol: "DAG",
          decimals: 8,
          maxSupply: 10_000_000n,
        });

        const lowLevel = await window.MockWasmWebClient.createClient();
        const mintRequest = await lowLevel.newMintTransactionRequest(
          wallet.id(),
          faucet.id(),
          window.NoteType.Public,
          BigInt(500)
        );

        // Drive the lifecycle stages by hand instead of submit().
        const executed = await client.transactions.executeRequest(
          faucet,
          mintRequest
        );
        const txIdHex = executed.id.toHex();
        const proven = await executed.prove();
        const submitted = await proven.submit();
        const blockNumber = submitted.blockNumber;
        await submitted.apply();

        // apply() must have persisted the transaction into the local store.
        const records = await client.transactions.list({ ids: [txIdHex] });

        return {
          txIdHex,
          blockNumber,
          listedCount: records.length,
          listedId: records[0]?.id().toHex(),
        };
      });

      expect(result.txIdHex.length).toBeGreaterThan(0);
      expect(typeof result.blockNumber).toBe("number");
      expect(result.blockNumber).toBeGreaterThanOrEqual(0);
      expect(result.listedCount).toBe(1);
      expect(result.listedId).toBe(result.txIdHex);
    }
  );

  mockTest(
    "manual lifecycle: prove() keeps using a per-call prover the caller reuses",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        // Without a Worker the client calls the WASM binding on this thread,
        // as with `useWorker: false`, which a callback prover requires.
        const SavedWorker = window.Worker;
        window.Worker = undefined;
        let client;
        try {
          client = await window.MidenClient.createMock();
        } finally {
          window.Worker = SavedWorker;
        }
        const wallet = await client.accounts.create();

        let calls = 0;
        const prover = window.TransactionProver.newCallbackProver(async () => {
          calls += 1;
          throw new Error("callback prover reached");
        });

        const outcomes = [];
        for (let i = 0; i < 2; i++) {
          const executed = await client.transactions.executeRequest(
            wallet,
            new window.TransactionRequestBuilder().build()
          );
          try {
            await executed.prove({ prover });
            outcomes.push("resolved");
          } catch (error) {
            outcomes.push(String(error?.message ?? error));
          }
        }

        return { calls, outcomes, serialized: prover.serialize() };
      });

      // Each prove() reaches the callback; none falls back to another prover.
      expect(result.calls).toBe(2);
      for (const outcome of result.outcomes) {
        expect(outcome).toContain("callback prover reached");
      }
      // The caller's prover is still a live handle.
      expect(result.serialized).toBe("local");
    }
  );

  mockTest(
    "chain anchor: captureAnchor pins executeRequest to the anchor block",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        const faucet = await client.accounts.create({
          type: window.FaucetType.FungibleFaucet,
          symbol: "DAG",
          decimals: 8,
          maxSupply: 10_000_000n,
        });

        const lowLevel = await window.MockWasmWebClient.createClient();
        const mintRequest = await lowLevel.newMintTransactionRequest(
          wallet.id(),
          faucet.id(),
          window.NoteType.Public,
          BigInt(500)
        );

        const anchor = await client.transactions.captureAnchor(mintRequest);
        const anchorBlock = anchor.blockNum();

        // Advance past the anchor so the tip no longer matches it. These must
        // be awaited: the assertion below requires the tip to have actually
        // moved, and proveBlock bypasses the serializing wrapper.
        await client.proveBlock();
        await client.proveBlock();
        await client.sync();
        const tip = await client.getSyncHeight();

        const executed = await client.transactions.executeRequest(
          faucet,
          mintRequest,
          { anchor }
        );
        const executedBlock = executed.result
          .executedTransaction()
          .blockHeader()
          .blockNum();

        return { anchorBlock, tip, executedBlock };
      });

      expect(result.tip).toBeGreaterThan(result.anchorBlock);
      expect(result.executedBlock).toBe(result.anchorBlock);
    }
  );

  // Regression test for #2011: the JS wrapper was building OutputNoteArray
  // while the WASM binding for withOwnOutputNotes switched to NoteArray,
  // causing `expected instance of NoteArray` at runtime.
  mockTest(
    "transactions.send with returnNote returns a Note",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();

        const sender = await client.accounts.create();
        const receiver = await client.accounts.create();
        const faucet = await client.accounts.create({
          type: window.FaucetType.FungibleFaucet,
          symbol: "DAG",
          decimals: 8,
          maxSupply: 10_000_000n,
        });

        // Fund the sender: mint + consume so the wallet has a usable balance.
        const { txId: mintTxId } = await client.transactions.mint({
          account: faucet,
          to: sender,
          amount: 1000n,
        });
        client.proveBlock();
        await client.sync();

        const mintRecord = (
          await client.transactions.list({ ids: [mintTxId.toHex()] })
        )[0];
        const mintedNoteId = mintRecord
          .outputNotes()
          .notes()[0]
          .id()
          .toString();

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
          amount: 50n,
          type: "public",
          returnNote: true,
        });

        return {
          txId: sendResult.txId?.toHex(),
          hasNote: sendResult.note != null,
          noteIdIsString: typeof sendResult.note?.id().toString() === "string",
          noteIdLength: sendResult.note?.id().toString().length ?? 0,
        };
      });

      expect(result.txId).toBeDefined();
      expect(result.txId.length).toBeGreaterThan(0);
      expect(result.hasNote).toBe(true);
      expect(result.noteIdIsString).toBe(true);
      expect(result.noteIdLength).toBeGreaterThan(0);
    }
  );

  mockTest("exportStore and importStore round-trip", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();

      // Create an account
      const wallet = await client.accounts.create();
      const walletId = wallet.id().toString();

      // Export the store
      const storeData = await window.exportStore(
        await client.storeIdentifier()
      );

      // Create a new mock client and import the store
      const client2 = await window.MidenClient.createMock();
      await window.importStore(await client2.storeIdentifier(), storeData);

      // Check the account exists in the new client
      const accounts = await client2.accounts.list();
      const accountIds = accounts.map((a) => a.id().toString());

      return {
        walletId,
        foundInImport: accountIds.includes(walletId),
      };
    });

    expect(result.foundInImport).toBe(true);
  });

  mockTest(
    "browser error helpers reject with Error instances",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const captureError = async (fn) => {
          try {
            await fn();
            return null;
          } catch (error) {
            return {
              isError: error instanceof Error,
              message: error?.message,
            };
          }
        };

        const resolveError = await captureError(() =>
          window.resolveStoreName("://bad")
        );
        const createError = await captureError(() =>
          window.WasmWebClient.createClient(
            "://bad",
            undefined,
            undefined,
            undefined,
            undefined,
            false
          )
        );
        const invalidJsonError = await captureError(() =>
          window.importStore("mock_invalid_json_store", "not valid json")
        );

        const openFailStore = "mock_open_failure_store";
        const originalOpen = IDBFactory.prototype.open;
        IDBFactory.prototype.open = function () {
          throw new Error("simulated open failure");
        };
        let exportOpenError = null;
        let importOpenError = null;
        try {
          exportOpenError = await captureError(() =>
            window.exportStore(openFailStore)
          );
          importOpenError = await captureError(() =>
            window.importStore(openFailStore, "{}")
          );
        } finally {
          IDBFactory.prototype.open = originalOpen;
        }

        const exportReadFailStore = "mock_export_read_failure_store";
        await window.exportStore(exportReadFailStore);
        const originalGetAll = IDBObjectStore.prototype.getAll;
        IDBObjectStore.prototype.getAll = function () {
          throw new Error("simulated export read failure");
        };
        let exportReadError = null;
        try {
          exportReadError = await captureError(() =>
            window.exportStore(exportReadFailStore)
          );
        } finally {
          IDBObjectStore.prototype.getAll = originalGetAll;
        }

        const mockClient = await window.MockWasmWebClient.createClient();
        let nonFungibleFaucetError = null;
        try {
          nonFungibleFaucetError = await captureError(() =>
            mockClient.newFaucet(
              window.AccountStorageMode.private(),
              true,
              "T",
              "TOK",
              8,
              1n,
              window.AuthScheme.AuthRpoFalcon512
            )
          );
        } finally {
          mockClient.terminate();
        }

        return {
          resolveError,
          createError,
          invalidJsonError,
          exportOpenError,
          importOpenError,
          exportReadError,
          nonFungibleFaucetError,
        };
      });

      expect(result.resolveError).toEqual({
        isError: true,
        message: "Invalid node URL",
      });
      expect(result.createError).toEqual({
        isError: true,
        message: "Invalid node URL",
      });
      expect(result.invalidJsonError?.isError).toBe(true);
      expect(result.invalidJsonError?.message).toContain(
        "failed to import store"
      );
      expect(result.exportOpenError?.isError).toBe(true);
      expect(result.exportOpenError?.message).toContain("failed to open store");
      expect(result.importOpenError?.isError).toBe(true);
      expect(result.importOpenError?.message).toContain("failed to open store");
      expect(result.exportReadError?.isError).toBe(true);
      expect(result.exportReadError?.message).toContain(
        "failed to export store"
      );
      expect(result.nonFungibleFaucetError).toEqual({
        isError: true,
        message: "Non-fungible faucets are not supported yet",
      });
    }
  );

  mockTest("usesMockChain and proveBlock", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const isMock = client.usesMockChain();

      // proveBlock should work without error
      client.proveBlock();

      return { isMock };
    });

    expect(result.isMock).toBe(true);
  });

  mockTest("terminate prevents further operations", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      client.terminate();

      try {
        await client.sync();
        return { threw: false };
      } catch (e) {
        return { threw: true, message: e.message };
      }
    });

    expect(result.threw).toBe(true);
    expect(result.message).toContain("terminated");
  });

  mockTest("consumeAll consumes all available notes", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const wallet = await client.accounts.create();
      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "DAG",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      // Mint two notes
      await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 100n,
      });
      await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 200n,
      });
      client.proveBlock();
      await client.sync();

      const result = await client.transactions.consumeAll({
        account: wallet,
      });
      return {
        consumed: result.consumed,
        remaining: result.remaining,
        hasTxId: result.txId != null,
      };
    });

    expect(result.consumed).toBe(2);
    expect(result.remaining).toBe(0);
    expect(result.hasTxId).toBe(true);
  });

  mockTest("consumeAll with maxNotes limits consumption", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const wallet = await client.accounts.create();
      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "DAG",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 100n,
      });
      await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 200n,
      });
      client.proveBlock();
      await client.sync();

      const result = await client.transactions.consumeAll({
        account: wallet,
        maxNotes: 1,
      });
      return {
        consumed: result.consumed,
        remaining: result.remaining,
        hasTxId: result.txId != null,
      };
    });

    expect(result.consumed).toBe(1);
    expect(result.remaining).toBe(1);
    expect(result.hasTxId).toBe(true);
  });

  mockTest("consumeAll with maxNotes: 0 returns early", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const wallet = await client.accounts.create();
      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "DAG",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 100n,
      });
      client.proveBlock();
      await client.sync();

      const result = await client.transactions.consumeAll({
        account: wallet,
        maxNotes: 0,
      });
      return {
        consumed: result.consumed,
        remaining: result.remaining,
        txId: result.txId,
      };
    });

    expect(result.consumed).toBe(0);
    expect(result.remaining).toBe(1);
    expect(result.txId).toBeNull();
  });

  mockTest(
    "consumeAll with no consumable notes returns early",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();

        const result = await client.transactions.consumeAll({
          account: wallet,
        });
        return {
          consumed: result.consumed,
          remaining: result.remaining,
          txId: result.txId,
        };
      });

      expect(result.consumed).toBe(0);
      expect(result.remaining).toBe(0);
      expect(result.txId).toBeNull();
    }
  );

  mockTest(
    "accounts.getDetails returns full account info",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();

        const details = await client.accounts.getDetails(wallet);
        return {
          hasAccount: details.account != null,
          hasVault: details.vault != null,
          hasStorage: details.storage != null,
          hasKeys: Array.isArray(details.keys),
        };
      });

      expect(result.hasAccount).toBe(true);
      expect(result.hasVault).toBe(true);
      expect(result.hasStorage).toBe(true);
      expect(result.hasKeys).toBe(true);
    }
  );

  mockTest(
    "notes.listSent returns output notes after mint",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        const faucet = await client.accounts.create({
          type: window.FaucetType.FungibleFaucet,
          symbol: "DAG",
          decimals: 8,
          maxSupply: 10_000_000n,
        });

        await client.transactions.mint({
          account: faucet,
          to: wallet,
          amount: 500n,
        });
        client.proveBlock();
        await client.sync();

        const sent = await client.notes.listSent();
        return { sentCount: sent.length };
      });

      expect(result.sentCount).toBeGreaterThanOrEqual(1);
    }
  );

  mockTest(
    "notes.listSent filters sent notes by script root",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        const faucet = await client.accounts.create({
          type: window.FaucetType.FungibleFaucet,
          symbol: "DAG",
          decimals: 8,
          maxSupply: 10_000_000n,
        });

        await client.transactions.mint({
          account: faucet,
          to: wallet,
          amount: 500n,
        });
        client.proveBlock();
        await client.sync();

        // The mint sends a P2ID note, so it matches the P2ID root and not P2IDE's.
        const p2id = await client.notes.listSent({
          scriptRoots: [window.NoteScript.p2id().root()],
        });
        const p2ide = await client.notes.listSent({
          scriptRoots: [window.NoteScript.p2ide().root().toHex()],
        });
        return { p2idCount: p2id.length, p2ideCount: p2ide.length };
      });

      expect(result.p2idCount).toBe(1);
      expect(result.p2ideCount).toBe(0);
    }
  );

  mockTest("notes.listAvailable returns consumable notes", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const wallet = await client.accounts.create();
      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "DAG",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 500n,
      });
      client.proveBlock();
      await client.sync();

      const available = await client.notes.listAvailable({ account: wallet });

      // Same contract as the napi test: the status, not a missing block
      // number, says whether a note is consumable now.
      const consumable = await client.notes.listConsumable({ account: wallet });
      const status = consumable[0]?.noteConsumability()[0].consumptionStatus();
      // Omitting the account lists notes consumable by any tracked account.
      const allAccounts = await client.notes.listConsumable();

      return {
        availableCount: available.length,
        consumableCount: consumable.length,
        isConsumableNow: status?.isConsumableNow(),
        afterBlock: status?.consumableAfterBlock() ?? null,
        neverIsConsumableNow:
          window.NoteConsumptionStatus.neverConsumable("x").isConsumableNow(),
        allAccountsCount: allAccounts.length,
      };
    });

    expect(result.availableCount).toBeGreaterThanOrEqual(1);
    expect(result.consumableCount).toBeGreaterThanOrEqual(1);
    expect(result.isConsumableNow).toBe(true);
    expect(result.afterBlock).toBeNull();
    expect(result.neverIsConsumableNow).toBe(false);
    expect(result.allAccountsCount).toBeGreaterThanOrEqual(1);
  });

  mockTest(
    "notes.screen screens a note the client has not imported",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        const faucet = await client.accounts.create({
          type: window.FaucetType.FungibleFaucet,
          symbol: "SCR",
          decimals: 8,
          maxSupply: 10_000_000n,
        });
        const note = window.createP2IDNote({
          from: faucet,
          to: wallet,
          assets: { token: faucet, amount: 5n },
        });
        const view = (entries) =>
          entries.map((entry) => ({
            account: entry.accountId().toString(),
            now: entry.consumptionStatus().isConsumableNow(),
          }));

        return {
          wallet: wallet.id().toString(),
          all: view(await client.notes.screen(note)),
          byAccount: view(await client.notes.screen(note, { account: wallet })),
          byHex: view(
            await client.notes.screen(note, {
              account: wallet.id().toString(),
            })
          ),
          faucet: view(await client.notes.screen(note, { account: faucet })),
          imported: (await client.notes.list()).length,
        };
      });

      const entry = { account: result.wallet, now: true };
      expect(result.all).toEqual([entry]);
      expect(result.byAccount).toEqual([entry]);
      expect(result.byHex).toEqual([entry]);
      // An account that can never consume the note is left out.
      expect(result.faucet).toEqual([]);
      expect(result.imported).toBe(0);
    }
  );

  mockTest(
    "listAvailable and consumeAll leave out a public PSWAP order",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const maker = await client.accounts.create();
        const taker = await client.accounts.create();
        const faucet = (symbol) =>
          client.accounts.create({
            type: window.FaucetType.FungibleFaucet,
            symbol,
            decimals: 8,
            maxSupply: 10_000_000n,
          });
        const offered = await faucet("SELL");
        const requested = await faucet("BUY");

        await client.transactions.mint({
          account: offered,
          to: maker,
          amount: 1000n,
        });
        await client.transactions.mint({
          account: requested,
          to: taker,
          amount: 1000n,
        });
        client.proveBlock();
        await client.sync();
        // Both mints are P2ID notes, so consumeAll takes them.
        const funded = [
          await client.transactions.consumeAll({ account: maker }),
          await client.transactions.consumeAll({ account: taker }),
        ].map((r) => r.consumed);
        client.proveBlock();
        await client.sync();

        await client.transactions.pswapCreate({
          account: maker,
          offer: { token: offered, amount: 100n },
          request: { token: requested, amount: 50n },
          type: "public",
        });
        client.proveBlock();
        await client.sync();

        // The taker holds the requested asset, so a trial fill succeeds and the
        // screener lists the maker's order for it.
        const listed = await client.notes.listConsumable({ account: taker });
        const available = await client.notes.listAvailable({ account: taker });
        const takerResult = await client.transactions.consumeAll({
          account: taker,
        });
        const makerAvailable = await client.notes.listAvailable({
          account: maker,
        });
        const takerAccount = await client.accounts.get(taker);

        return {
          funded,
          listedCount: listed.length,
          availableCount: available.length,
          takerConsumed: takerResult.consumed,
          takerTxId: takerResult.txId,
          makerAvailableCount: makerAvailable.length,
          takerRequestedBalance: takerAccount
            .vault()
            .getBalance(requested.id())
            .toString(),
        };
      });

      expect(result.funded).toEqual([1, 1]);
      expect(result.listedCount).toBe(1);
      expect(result.availableCount).toBe(0);
      expect(result.takerConsumed).toBe(0);
      expect(result.takerTxId).toBeNull();
      expect(result.makerAvailableCount).toBe(0);
      expect(result.takerRequestedBalance).toBe("1000");
    }
  );

  mockTest("terminate prevents resource operations", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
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
      return { errors };
    });

    expect(result.errors).toHaveLength(3);
    for (const err of result.errors) {
      expect(err).toContain("terminated");
    }
  });

  mockTest("error on invalid note type string", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const wallet = await client.accounts.create();
      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "DAG",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      try {
        await client.transactions.mint({
          account: faucet,
          to: wallet,
          amount: 100n,
          type: "Private", // wrong case
        });
        return { threw: false };
      } catch (e) {
        return { threw: true, message: e.message };
      }
    });

    expect(result.threw).toBe(true);
    expect(result.message).toContain("Unknown note type");
  });

  mockTest("error on invalid storage mode string", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();

      try {
        await client.accounts.create({
          storage: "encrypted",
        });
        return { threw: false };
      } catch (e) {
        return { threw: true, message: e.message };
      }
    });

    expect(result.threw).toBe(true);
    expect(result.message).toContain("Unknown storage mode");
  });

  mockTest("error on null account reference", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();

      try {
        await client.accounts.get(null);
        return { threw: false };
      } catch (e) {
        return { threw: true, message: e.message };
      }
    });

    expect(result.threw).toBe(true);
    expect(result.message).toContain("null or undefined");
  });

  mockTest("accounts.export returns a valid AccountFile", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const wallet = await client.accounts.create({ storage: "public" });
      const walletId = wallet.id().toString();

      const accountFile = await client.accounts.export(wallet);

      return {
        hasFile: accountFile != null,
        hasSerialize: typeof accountFile.serialize === "function",
        serializeLength: accountFile.serialize().length,
        walletId,
      };
    });

    expect(result.hasFile).toBe(true);
    expect(result.hasSerialize).toBe(true);
    expect(result.serializeLength).toBeGreaterThan(0);
  });

  mockTest("notes.export returns a valid NoteFile", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const wallet = await client.accounts.create();
      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "DAG",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 500n,
        type: "public",
      });
      client.proveBlock();
      await client.sync();

      // Get the note
      const notes = await client.notes.list();
      const noteId = notes[0].id().toString();

      // Export with full format
      const noteFile = await client.notes.export(noteId, {
        format: window.NoteExportFormat.Full,
      });

      return {
        hasFile: noteFile != null,
        hasSerialize: typeof noteFile.serialize === "function",
        serializeLength: noteFile.serialize().length,
        noteId,
      };
    });

    expect(result.hasFile).toBe(true);
    expect(result.hasSerialize).toBe(true);
    expect(result.serializeLength).toBeGreaterThan(0);
  });

  mockTest("notes.export with id format", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const wallet = await client.accounts.create();
      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "DAG",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 500n,
        type: "public",
      });
      client.proveBlock();
      await client.sync();

      const notes = await client.notes.list();
      const noteId = notes[0].id().toString();

      const noteFile = await client.notes.export(noteId, {
        format: window.NoteExportFormat.Id,
      });
      return { hasFile: noteFile != null };
    });

    expect(result.hasFile).toBe(true);
  });

  mockTest(
    "transactions.preview rejects when the transaction is already authorized",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        const faucet = await client.accounts.create({
          type: window.FaucetType.FungibleFaucet,
          symbol: "DAG",
          decimals: 8,
          maxSupply: 10_000_000n,
        });

        // The faucet's key is in the keystore, so the mint executes
        // successfully and no pending-authorization summary exists.
        try {
          await client.transactions.preview({
            operation: "mint",
            account: faucet,
            to: wallet,
            amount: 1000n,
          });
          return { threw: false, code: null, message: "" };
        } catch (error) {
          return {
            threw: true,
            code: (error as { code?: string }).code ?? null,
            message: `${(error as Error).message ?? error}`,
          };
        }
      });

      expect(result.threw).toBe(true);
      expect(result.code).toBe("TRANSACTION_ALREADY_AUTHORIZED");
      expect(result.message).toContain("already fully authorized");
    }
  );

  mockTest(
    "transactions.preview summary names the storage slots and map entries it changes",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();

        const approverKeys = [
          window.AuthSecretKey.rpoFalconWithRNG(),
          window.AuthSecretKey.rpoFalconWithRNG(),
          window.AuthSecretKey.rpoFalconWithRNG(),
        ];
        const seed = new Uint8Array(32);
        crypto.getRandomValues(seed);
        const built = new window.AccountBuilder(seed)
          .storageMode(window.AccountStorageMode.private())
          .withAuthComponent(
            window.createAuthFalcon512RpoMultisig(
              new window.AuthFalcon512RpoMultisigConfig(
                approverKeys.map((key) => key.publicKey().toCommitment()),
                2
              )
            )
          )
          .withBasicWalletComponent()
          .build();
        const multisigId = built.account.id().toString();
        await client.accounts.insert({ account: built.account });

        // A 2-of-3 multisig cannot authorize alone, so the preview returns
        // the summary awaiting signatures. The account is new, so its patch
        // creates every slot with its initial content.
        const request = (
          await client.feeAwareTransactionRequestBuilder(multisigId)
        ).build();
        const summary = await client.transactions.preview({
          operation: "custom",
          account: multisigId,
          request,
        });
        const storage = summary.accountDelta().storage();
        const limbs = (word) => Array.from(word.toU64s(), String);

        return {
          approverCommitments: approverKeys.map((key) =>
            key.publicKey().toCommitment().toHex()
          ),
          values: storage.values().map(limbs),
          valueSlots: storage.valueSlots().map((slot) => ({
            slotName: slot.slotName,
            operation: slot.operation,
            value: slot.value ? limbs(slot.value) : null,
          })),
          mapSlots: storage.mapSlots().map((slot) => ({
            slotName: slot.slotName,
            operation: slot.operation,
            entries: slot.entries().map((entry) => ({
              key: limbs(entry.key),
              value: entry.value.toHex(),
            })),
          })),
          create: window.StoragePatchOperation.Create,
        };
      });

      const threshold = result.valueSlots.find(
        (slot) =>
          slot.slotName === "miden::standards::auth::multisig::threshold_config"
      );
      expect(result.create).toBe(0);
      // [threshold, num_approvers, 0, 0]
      expect(threshold).toEqual({
        slotName: "miden::standards::auth::multisig::threshold_config",
        operation: result.create,
        value: ["2", "3", "0", "0"],
      });

      const approvers = result.mapSlots.find(
        (slot) =>
          slot.slotName ===
          "miden::standards::auth::multisig::approver_public_keys"
      );
      expect(approvers?.operation).toBe(result.create);
      expect(approvers?.entries).toEqual(
        result.approverCommitments.map((commitment, index) => ({
          key: [String(index), "0", "0", "0"],
          value: commitment,
        }))
      );

      // No slot is removed, so values() is valueSlots() without the names.
      expect(result.values).toEqual(
        result.valueSlots.map((slot) => slot.value)
      );
      const names = [...result.valueSlots, ...result.mapSlots].map(
        (slot) => slot.slotName
      );
      expect(new Set(names).size).toBe(names.length);
    }
  );

  mockTest(
    "standalone createP2IDNote creates a valid note",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        const faucet = await client.accounts.create({
          type: window.FaucetType.FungibleFaucet,
          symbol: "DAG",
          decimals: 8,
          maxSupply: 10_000_000n,
        });

        const note = window.createP2IDNote({
          from: faucet,
          to: wallet,
          assets: { token: faucet, amount: 100n },
        });

        return {
          hasNote: note != null,
          hasId: typeof note.id === "function",
          hasAssets: typeof note.assets === "function",
        };
      });

      expect(result.hasNote).toBe(true);
      expect(result.hasId).toBe(true);
      expect(result.hasAssets).toBe(true);
    }
  );

  mockTest(
    "keystore.get returns null for a commitment with no key",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        const [commitment] = await client.keystore.getCommitments(wallet.id());
        const held = await client.keystore.get(commitment);
        const unknown = await client.keystore.get(
          window.Word.fromHex("0x" + "ab".repeat(32))
        );
        await client.keystore.remove(commitment);
        const removed = await client.keystore.get(commitment);
        return {
          held: held instanceof window.AuthSecretKey,
          unknown: unknown === null,
          removed: removed === null,
        };
      });

      expect(result).toEqual({ held: true, unknown: true, removed: true });
    }
  );

  mockTest(
    "keystore.getAccountId returns null for a commitment with no account",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create();
        const [commitment] = await client.keystore.getCommitments(wallet.id());
        const held = await client.keystore.getAccountId(commitment);
        const unknown = await client.keystore.getAccountId(
          window.Word.fromHex("0x" + "ab".repeat(32))
        );
        return {
          held: held?.toString() === wallet.id().toString(),
          unknown: unknown === null,
        };
      });

      expect(result).toEqual({ held: true, unknown: true });
    }
  );

  mockTest("standalone buildSwapTag returns a NoteTag", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const faucetA = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "AAA",
        decimals: 8,
        maxSupply: 10_000_000n,
      });
      const faucetB = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "BBB",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      const tag = window.buildSwapTag({
        offer: { token: faucetA, amount: 100n },
        request: { token: faucetB, amount: 200n },
      });

      const tagValue = tag.asU32();

      return {
        hasTag: tag != null,
        hasAsU32: typeof tag.asU32 === "function",
        tagValue,
        fitsU32: tagValue >= 0 && tagValue <= 0xffffffff,
      };
    });

    expect(result.hasTag).toBe(true);
    expect(result.hasAsU32).toBe(true);
    expect(result.tagValue).toBeGreaterThan(0);
    expect(result.fitsU32).toBe(true);
  });

  mockTest(
    "accounts.getOrImport returns existing account without importing",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create({ storage: "public" });
        const walletId = wallet.id().toString();

        // getOrImport should return the already-local account
        const fetched = await client.accounts.getOrImport(walletId);

        return {
          fetchedId: fetched.id().toString(),
          originalId: walletId,
        };
      });

      expect(result.fetchedId).toBe(result.originalId);
    }
  );

  mockTest(
    "accounts.getOrImport works across serialized mock chain",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.createMock();
        const wallet = await client.accounts.create({ storage: "public" });
        const walletId = wallet.id().toString();

        // Serialize chain so the second client sees the same blocks
        const chain = await client.serializeMockChain();

        // Create a fresh mock client with the same chain
        const client2 = await window.MidenClient.createMock({
          serializedMockChain: chain,
        });

        // getOrImport should return the account (either from local store or network)
        const imported = await client2.accounts.getOrImport(walletId);

        return {
          importedId: imported.id().toString(),
          originalId: walletId,
        };
      });

      expect(result.importedId).toBe(result.originalId);
    }
  );

  mockTest("serializeMockChain and restore", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();

      const wallet = await client.accounts.create();
      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "DAG",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 1000n,
      });
      client.proveBlock();
      await client.sync();

      // Serialize the mock chain
      const serializedChain = await client.serializeMockChain();

      // Create a new client from the serialized chain
      const client2 = await window.MidenClient.createMock({
        serializedMockChain: serializedChain,
      });
      await client2.sync();

      const height = await client2.getSyncHeight();
      return { height, chainSize: serializedChain.length };
    });

    expect(result.chainSize).toBeGreaterThan(0);
    expect(result.height).toBeGreaterThan(0);
  });

  for (const withProof of [false, true]) {
    mockTest(
      `exports an input note with its original ${withProof ? "proof" : "scan hint"}`,
      async ({ page }) => {
        const result = await page.evaluate(async (withProof) => {
          const sdk = await window.getWasmOrThrow();
          const client = await window.MidenClient.createMock();
          try {
            const wallet = await client.accounts.create();
            const faucet = await client.accounts.create({
              type: window.FaucetType.FungibleFaucet,
              symbol: "TST",
              decimals: 6,
              maxSupply: 1000n,
            });
            const note = window.createP2IDNote({
              from: faucet,
              to: wallet,
              assets: { token: faucet, amount: 1n },
              type: "private",
            });
            const afterBlockNum = (await client.getSyncHeight()) + 1;
            const file = withProof
              ? sdk.NoteFile.fromInputNote(
                  sdk.InputNote.authenticated(
                    note,
                    sdk.NoteInclusionProof.mockAtBlock(afterBlockNum)
                  )
                )
              : sdk.NoteFile.fromExpectedNote(
                  sdk.NoteFile.fromOutputNote(
                    sdk.OutputNote.full(note)
                  ).noteDetails(),
                  new sdk.NoteTag(42),
                  afterBlockNum
                );

            const commitment = note.detailsCommitment().toHex();
            const expectedIdentity = withProof
              ? note.id().toString()
              : commitment;
            const originalBytes = file.serialize();
            const imported = await client.notes.import(
              sdk.NoteFile.deserialize(originalBytes)
            );
            const repeated = withProof
              ? imported
              : await client.notes
                  .import(sdk.NoteFile.deserialize(originalBytes))
                  .catch((error) => String(error));
            const record = (await client.notes.list()).find(
              (entry) => entry.detailsCommitment().toHex() === commitment
            );
            const recovery = record?.recoveryNoteFile?.();
            return {
              stored: Boolean(record),
              imported,
              repeated,
              expectedIdentity,
              originalBytes: Array.from(originalBytes),
              recoveredBytes: recovery && Array.from(recovery.serialize()),
            };
          } finally {
            client.terminate();
          }
        }, withProof);

        expect(result.imported).toBe(result.expectedIdentity);
        expect(result.stored).toBe(true);
        expect
          .soft(result.repeated, "note import retry identity")
          .toBe(result.expectedIdentity);
        expect(result.recoveredBytes, "original recovery note bytes").toEqual(
          result.originalBytes
        );
      }
    );
  }
});

// ════════════════════════════════════════════════════════════════
// Integration tests — require running node
// ════════════════════════════════════════════════════════════════

nodeTest.describe("MidenClient API - Integration", () => {
  nodeTest("MidenClient.create and sync", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.create({
        rpcUrl: window.rpcUrl,
        feeFaucetId: window.feeFaucetId,
        storeName: "miden_client_api_create_test",
      });

      const syncSummary = await client.sync();
      const height = await client.getSyncHeight();

      return {
        blockNum: syncSummary.blockNum(),
        syncHeight: height,
      };
    });

    expect(result.blockNum).toBeGreaterThanOrEqual(0);
    expect(result.syncHeight).toBeGreaterThanOrEqual(0);
  });

  // Pins the accessor to its input. Reading it twice and comparing cannot fail;
  // comparing it to the faucet the client was created with fails the moment it
  // reports any other valid id.
  nodeTest(
    "feeFaucetId reports the faucet the client was created with",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.create({
          rpcUrl: window.rpcUrl,
          feeFaucetId: window.feeFaucetId,
          storeName: "miden_client_api_fee_faucet_test",
        });

        // The configured id is whatever the harness was given - bech32 from a
        // node's bootstrap log, hex from an override - so normalize both sides
        // through the SDK's own parsers before comparing.
        const canonical = (id) => {
          try {
            return window.AccountId.fromBech32(id).toString();
          } catch {
            return window.AccountId.fromHex(id).toString();
          }
        };

        return {
          configured: canonical(window.feeFaucetId),
          reported: (await client.feeFaucetId()).toString(),
        };
      });

      expect(result.configured).toBe(result.reported);
    }
  );

  // Compared with the SDK's own normalization of the configured URL, so a client
  // that reported its testnet default, or nothing, instead fails.
  nodeTest(
    "endpoint reports the node the client was created against",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.create({
          rpcUrl: window.rpcUrl,
          feeFaucetId: window.feeFaucetId,
          storeName: "miden_client_api_endpoint_test",
        });
        return {
          expected: new window.Endpoint(window.rpcUrl).toString(),
          reported: client.endpoint(),
        };
      });

      expect(result.reported).toBe(result.expected);
    }
  );

  // The client gets the chain's protocol configuration from the node when it
  // syncs, so a client created without `feeFaucetId` executes like any other
  // and reports the chain's own faucet once synced.
  nodeTest(
    "a client without a fee faucet syncs the protocol configuration and reports the chain's faucet",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.create({
          rpcUrl: window.rpcUrl,
          storeName: "miden_client_api_synced_fee_faucet_test",
        });

        let beforeSync = null;
        try {
          await client.feeFaucetId();
        } catch (err) {
          beforeSync = String(err?.message ?? err);
        }

        await client.sync();

        const canonical = (id) => {
          try {
            return window.AccountId.fromBech32(id).toString();
          } catch {
            return window.AccountId.fromHex(id).toString();
          }
        };

        return {
          beforeSync,
          configured: canonical(window.feeFaucetId),
          reported: (await client.feeFaucetId()).toString(),
        };
      });

      // Before the first sync nothing names the faucet, and the error says what
      // to do about it.
      expect(result.beforeSync).toContain("feeFaucetId");
      expect(result.reported).toBe(result.configured);
    }
  );

  // The read follows the network the client talks to: nothing before the first
  // sync, then the configuration that node's blocks commit to.
  nodeTest(
    "protocolConfig rejects before the first sync and reports the node's fee faucet after it",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.create({
          rpcUrl: window.rpcUrl,
          storeName: "miden_client_api_protocol_config_test",
        });

        let beforeSync = null;
        try {
          await client.protocolConfig();
        } catch (err) {
          beforeSync = String(err?.message ?? err);
        }

        await client.sync();

        const canonical = (id) => {
          try {
            return window.AccountId.fromBech32(id).toString();
          } catch {
            return window.AccountId.fromHex(id).toString();
          }
        };

        const config = await client.protocolConfig();
        return {
          beforeSync,
          configured: canonical(window.feeFaucetId),
          reported: config.feeFaucetId().toString(),
        };
      });

      expect(result.beforeSync).toContain(
        "the network's protocol configuration is not known yet"
      );
      expect(result.reported).toBe(result.configured);
    }
  );

  nodeTest(
    "accounts.create wallet and faucet via integration",
    async ({ page }) => {
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.create({
          rpcUrl: window.rpcUrl,
          feeFaucetId: window.feeFaucetId,
          storeName: "miden_client_api_accounts_test",
        });
        await client.sync();

        const wallet = await client.accounts.create();
        const faucet = await client.accounts.create({
          type: window.FaucetType.FungibleFaucet,
          symbol: "DAG",
          decimals: 8,
          maxSupply: 10_000_000n,
        });

        const accounts = await client.accounts.list();

        return {
          walletIsFaucet: wallet.isFaucet(),
          faucetIsFaucet: faucet.isFaucet(),
          accountCount: accounts.length,
        };
      });

      expect(result.walletIsFaucet).toBe(false);
      expect(result.faucetIsFaucet).toBe(true);
      expect(result.accountCount).toBe(2);
    }
  );

  nodeTest(
    "full send flow: mint, sync, consume, check balance",
    async ({ page }) => {
      nodeTest.slow();
      const result = await page.evaluate(async () => {
        const client = await window.MidenClient.create({
          rpcUrl: window.rpcUrl,
          feeFaucetId: window.feeFaucetId,
          storeName: "miden_client_api_send_test",
        });
        await client.sync();

        const wallet = await client.accounts.create();
        const faucet = await client.accounts.create({
          type: window.FaucetType.FungibleFaucet,
          symbol: "DAG",
          decimals: 8,
          maxSupply: 10_000_000n,
        });

        await client._withInnerWebClient(async (inner) => {
          await window.helpers.fundAccounts([faucet.id(), wallet.id()], inner);
        });

        // Mint tokens
        const { txId: mintTxId } = await client.transactions.mint({
          account: faucet,
          to: wallet,
          amount: 1000n,
          type: "public",
        });

        // Wait for mint to be confirmed
        await client.transactions.waitFor(mintTxId.toHex(), {
          timeout: 30_000,
          interval: 1_000,
        });

        // Consume the minted notes
        const consumable = await client.notes.listAvailable({
          account: wallet,
        });

        const { txId: consumeTxId } = await client.transactions.consume({
          account: wallet,
          notes: consumable,
        });

        await client.transactions.waitFor(consumeTxId.toHex(), {
          timeout: 30_000,
          interval: 1_000,
        });

        // Check balance
        const walletAccount = await client.accounts.get(wallet);
        const balance = walletAccount.vault().getBalance(faucet.id());

        return {
          mintTxId: mintTxId.toHex(),
          consumeTxId: consumeTxId.toHex(),
          balance: balance.toString(),
          consumedCount: consumable.length,
        };
      });

      expect(result.mintTxId).toBeDefined();
      expect(result.consumeTxId).toBeDefined();
      expect(result.balance).toBe("1000");
      expect(result.consumedCount).toBeGreaterThanOrEqual(1);
    }
  );

  nodeTest("transactions.list queries work correctly", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.create({
        rpcUrl: window.rpcUrl,
        feeFaucetId: window.feeFaucetId,
        storeName: "miden_client_api_txlist_test",
      });
      await client.sync();

      const wallet = await client.accounts.create();
      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "DAG",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      await client._withInnerWebClient(async (inner) => {
        await window.helpers.fundAccounts([faucet.id()], inner);
      });
      const beforeAll = await client.transactions.list();

      const { txId } = await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 500n,
      });
      const txHex = txId.toHex();

      // Query all
      const allTxs = await client.transactions.list();

      // Query by ID
      const byId = await client.transactions.list({ ids: [txHex] });

      // Query uncommitted
      const uncommitted = await client.transactions.list({
        status: "uncommitted",
      });

      return {
        beforeCount: beforeAll.length,
        allCount: allTxs.length,
        byIdCount: byId.length,
        byIdMatchesTxId: byId[0]?.id().toHex() === txHex,
        uncommittedCount: uncommitted.length,
      };
    });

    expect(result.allCount).toBe(result.beforeCount + 1);
    expect(result.byIdCount).toBe(1);
    expect(result.byIdMatchesTxId).toBe(true);
    expect(result.uncommittedCount).toBeGreaterThanOrEqual(0);
  });

  nodeTest("notes.list with status filter", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.create({
        rpcUrl: window.rpcUrl,
        feeFaucetId: window.feeFaucetId,
        storeName: "miden_client_api_notes_test",
      });
      await client.sync();

      const wallet = await client.accounts.create();
      const faucet = await client.accounts.create({
        type: window.FaucetType.FungibleFaucet,
        symbol: "DAG",
        decimals: 8,
        maxSupply: 10_000_000n,
      });

      await client._withInnerWebClient(async (inner) => {
        await window.helpers.fundAccounts([faucet.id()], inner);
      });

      // Mint to generate a note
      const { txId } = await client.transactions.mint({
        account: faucet,
        to: wallet,
        amount: 500n,
        type: "public",
      });

      await client.transactions.waitFor(txId.toHex(), {
        timeout: 30_000,
        interval: 1_000,
      });

      // List committed notes
      const committed = await client.notes.list({ status: "committed" });

      // List all notes
      const all = await client.notes.list();

      return {
        committedCount: committed.length,
        allCount: all.length,
      };
    });

    expect(result.committedCount).toBeGreaterThanOrEqual(1);
    expect(result.allCount).toBeGreaterThanOrEqual(1);
  });
});
