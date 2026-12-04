// @ts-nocheck
import test, { mockTest } from "./playwright.global.setup";
import { expect } from "@playwright/test";

// Shared MASM code used across tests — same counter contract as the tutorial.
const COUNTER_CODE = `
  use miden::protocol::active_account
  use miden::protocol::native_account
  use miden::core::word
  use miden::core::sys

  const COUNTER_SLOT = word("miden::tutorials::counter")

  #! Inputs:  []
  #! Outputs: [count]
  @account_procedure
  pub proc get_count
      push.COUNTER_SLOT[0..2] exec.active_account::get_item
      # => [count]

      exec.sys::truncate_stack
      # => [count]
  end

  #! Inputs:  []
  #! Outputs: []
  @account_procedure
  pub proc increment_count
      push.COUNTER_SLOT[0..2] exec.active_account::get_item
      # => [count]

      add.1
      # => [count+1]

      push.COUNTER_SLOT[0..2] exec.native_account::set_item
      # => []

      exec.sys::truncate_stack
      # => []
  end
`;

const COUNTER_SLOT_NAME = "miden::tutorials::counter";

// A component whose only export is not marked `@account_procedure`, so it
// compiles to a component with no account procedures.
const STORAGE_ONLY_CODE = `
  use miden::core::sys

  pub proc helper
      exec.sys::truncate_stack
  end
`;
const STORAGE_ONLY_SLOT_NAME = "miden::tests::storage_only";

// ════════════════════════════════════════════════════════════════
// compile.component()
// ════════════════════════════════════════════════════════════════

test.describe("compile.component()", () => {
  test("returns an AccountComponent with correct procedure hashes", async ({
    page,
  }) => {
    const result = await page.evaluate(
      async ({ code, slotName }) => {
        const client = await window.MidenClient.createMock();
        const component = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotName)],
        });

        const getCountHash = component.getProcedureHash("get_count");
        const incrementHash = component.getProcedureHash("increment_count");

        return {
          hasGetCount: getCountHash != null,
          hasIncrement: incrementHash != null,
          // Hashes are hex strings — check they look like hex words
          getCountHashLen: getCountHash?.length,
          incrementHashLen: incrementHash?.length,
        };
      },
      { code: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
    );

    expect(result.hasGetCount).toBe(true);
    expect(result.hasIncrement).toBe(true);
    // A Word rendered as hex is 66 hex chars (32 bytes + "0x" prefix)
    expect(result.getCountHashLen).toBe(66);
    expect(result.incrementHashLen).toBe(66);
  });

  test("withSupportsAllTypes() is applied — component works in a contract", async ({
    page,
  }) => {
    // If withSupportsAllTypes() weren't called, building the account below would
    // fail because the component wouldn't be compatible with the account type.
    const result = await page.evaluate(
      async ({ code, slotName }) => {
        const client = await window.MidenClient.createMock();
        const component = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotName)],
        });

        const seed = new Uint8Array(32);
        seed.fill(0xab);
        const auth = window.AuthSecretKey.rpoFalconWithRNG(seed);

        // This throws if withSupportsAllTypes() was not applied
        const account = await client.accounts.create({
          type: "ImmutableContract",
          storage: "public",
          seed,
          auth,
          components: [component],
        });

        return { id: account.id().toString() };
      },
      { code: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
    );

    expect(result.id).toBeDefined();
  });

  test("each call uses a fresh builder — slot accumulation does not occur", async ({
    page,
  }) => {
    // Two compile.component() calls with different slots must not merge.
    const result = await page.evaluate(
      async ({ code }) => {
        const client = await window.MidenClient.createMock();

        const slotA = "miden::tutorials::counter";
        const slotB = "miden::tutorials::count_reader";

        const compA = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotA)],
        });
        const compB = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotB)],
        });

        // Both should succeed independently (no cross-call contamination)
        return {
          aHasProc: compA.getProcedureHash("get_count") != null,
          bHasProc: compB.getProcedureHash("get_count") != null,
        };
      },
      { code: COUNTER_CODE }
    );

    expect(result.aHasProc).toBe(true);
    expect(result.bHasProc).toBe(true);
  });

  test("links a dependency module the component imports", async ({ page }) => {
    // Without linking, this component does not compile: it exec's a procedure
    // from another module. The link path itself is pinned by the unit test
    // (compiler.test.js), which asserts linkModule is used and buildLibrary is
    // not; every link path produces the same procedure digest, so a digest
    // comparison here could not tell them apart.
    const result = await page.evaluate(
      async ({ counterCode, slotName }) => {
        const NS = "external_contract::counter_contract";
        const componentCode = `
          use external_contract::counter_contract
          use miden::core::sys

          @account_procedure
          pub proc wrapped_increment
            exec.counter_contract::increment_count
            exec.sys::truncate_stack
          end
        `;

        const client = await window.MidenClient.createMock();
        const component = await client.compile.component({
          code: componentCode,
          slots: [window.StorageSlot.emptyValue(slotName)],
          libraries: [{ namespace: NS, code: counterCode }],
        });

        return { hash: component.getProcedureHash("wrapped_increment") };
      },
      { counterCode: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
    );

    expect(result.hash).not.toBeNull();
  });
});

// AccountComponent.compile takes the slots by value, so compile.component
// must hand it copies: the caller's StorageSlot objects stay usable.
mockTest.describe("compile.component() slots", () => {
  mockTest(
    "leaves the caller's slots usable for another call",
    async ({ page }) => {
      const result = await page.evaluate(
        async ({ code, slotName }) => {
          const client = await window.MidenClient.createMock();
          // One slot list reused, as a caller does when it defines the slots
          // once and compiles the same contract again.
          const slots = [window.StorageSlot.emptyValue(slotName)];
          const first = await client.compile.component({
            code,
            namespace: "external_contract::counter_contract",
            slots,
          });
          const second = await client.compile.component({
            code,
            namespace: "external_contract::counter_contract",
            slots,
          });
          return {
            first: first.getProcedureHash("get_count"),
            second: second.getProcedureHash("get_count"),
          };
        },
        { code: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
      );

      expect(result.first).toHaveLength(66);
      expect(result.second).toEqual(result.first);
    }
  );
});

// ════════════════════════════════════════════════════════════════
// compile.txScript()
// ════════════════════════════════════════════════════════════════

test.describe("compile.txScript()", () => {
  test("compiles a script without libraries", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const script = await client.compile.txScript({
        code: `
          use miden::core::sys
          @transaction_script
          pub proc main
            exec.sys::truncate_stack
          end
        `,
      });
      return { isDefined: script != null };
    });

    expect(result.isDefined).toBe(true);
  });

  test("compiles a script with a dynamic library", async ({ page }) => {
    const result = await page.evaluate(
      async ({ counterCode, slotName }) => {
        const client = await window.MidenClient.createMock();
        const script = await client.compile.txScript({
          code: `
            use external_contract::counter_contract
            @transaction_script
            pub proc main
              call.counter_contract::increment_count
            end
          `,
          libraries: [
            {
              namespace: "external_contract::counter_contract",
              code: counterCode,
            },
          ],
        });
        return { isDefined: script != null };
      },
      { counterCode: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
    );

    expect(result.isDefined).toBe(true);
  });

  test("each call uses a fresh builder — libraries from prior calls do not leak", async ({
    page,
  }) => {
    // Call txScript once with a library, then again without it.
    // If builders were shared, the second call would "accidentally" have the
    // first call's library and still succeed (or fail in unexpected ways).
    // With fresh builders the second call compiles cleanly in isolation.
    const result = await page.evaluate(
      async ({ counterCode }) => {
        const client = await window.MidenClient.createMock();

        // First call: link counter_contract library
        const scriptWithLib = await client.compile.txScript({
          code: `
            use external_contract::counter_contract
            @transaction_script
            pub proc main
              call.counter_contract::increment_count
            end
          `,
          libraries: [
            {
              namespace: "external_contract::counter_contract",
              code: counterCode,
            },
          ],
        });

        // Second call: no libraries — must compile independently without any
        // residual state from the first call.
        const scriptNoLib = await client.compile.txScript({
          code: `
            use miden::core::sys
            @transaction_script
            pub proc main
              exec.sys::truncate_stack
            end
          `,
        });

        return {
          firstOk: scriptWithLib != null,
          secondOk: scriptNoLib != null,
        };
      },
      { counterCode: COUNTER_CODE }
    );

    expect(result.firstOk).toBe(true);
    expect(result.secondOk).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════
// compile.noteScript()
// ════════════════════════════════════════════════════════════════

// Minimal valid note script — exercises the compile path without depending
// on runtime note-script semantics. Note scripts now require a single
// public procedure annotated with @note_script (miden-standards 0.14.5+),
// not the bare begin/end form previously accepted.
const RECEIVE_NOTE_SCRIPT = `
  use miden::core::sys
  @note_script
  pub proc main
    exec.sys::truncate_stack
  end
`;

test.describe("compile.noteScript()", () => {
  test("compiles a script without libraries", async ({ page }) => {
    const result = await page.evaluate(
      async ({ code }) => {
        const client = await window.MidenClient.createMock();
        const script = await client.compile.noteScript({ code });
        return {
          isDefined: script != null,
          serializedLen: script?.serialize().length ?? 0,
        };
      },
      { code: RECEIVE_NOTE_SCRIPT }
    );

    expect(result.isDefined).toBe(true);
    expect(result.serializedLen).toBeGreaterThan(0);
  });

  test("compiles a script with a dynamic library", async ({ page }) => {
    const result = await page.evaluate(
      async ({ counterCode }) => {
        const client = await window.MidenClient.createMock();
        const script = await client.compile.noteScript({
          code: `
            use external_contract::counter_contract
            use miden::core::sys
            @note_script
            pub proc main
              call.counter_contract::increment_count
              exec.sys::truncate_stack
            end
          `,
          libraries: [
            {
              namespace: "external_contract::counter_contract",
              code: counterCode,
            },
          ],
        });
        return { isDefined: script != null };
      },
      { counterCode: COUNTER_CODE }
    );

    expect(result.isDefined).toBe(true);
  });

  test("Linking enum and raw strings are interchangeable", async ({ page }) => {
    const result = await page.evaluate(
      async ({ counterCode }) => {
        const client = await window.MidenClient.createMock();
        const { Linking } = window as any;

        const scriptEnum = await client.compile.noteScript({
          code: `
            use external_contract::counter_contract
            use miden::core::sys
            @note_script
            pub proc main
              call.counter_contract::increment_count
              exec.sys::truncate_stack
            end
          `,
          libraries: [
            {
              namespace: "external_contract::counter_contract",
              code: counterCode,
              linking: Linking.Dynamic,
            },
          ],
        });

        const scriptStr = await client.compile.noteScript({
          code: `
            use external_contract::counter_contract
            use miden::core::sys
            @note_script
            pub proc main
              call.counter_contract::increment_count
              exec.sys::truncate_stack
            end
          `,
          libraries: [
            {
              namespace: "external_contract::counter_contract",
              code: counterCode,
              linking: "dynamic",
            },
          ],
        });

        return {
          enumOk: scriptEnum != null,
          strOk: scriptStr != null,
        };
      },
      { counterCode: COUNTER_CODE }
    );

    expect(result.enumOk).toBe(true);
    expect(result.strOk).toBe(true);
  });

  test("each call uses a fresh builder — libraries from prior calls do not leak", async ({
    page,
  }) => {
    const result = await page.evaluate(
      async ({ counterCode, plainCode }) => {
        const client = await window.MidenClient.createMock();

        // First call: link counter_contract
        const scriptWithLib = await client.compile.noteScript({
          code: `
            use external_contract::counter_contract
            use miden::core::sys
            @note_script
            pub proc main
              call.counter_contract::increment_count
              exec.sys::truncate_stack
            end
          `,
          libraries: [
            {
              namespace: "external_contract::counter_contract",
              code: counterCode,
            },
          ],
        });

        // Second call: no libraries — must compile independently
        const scriptNoLib = await client.compile.noteScript({
          code: plainCode,
        });

        return {
          firstOk: scriptWithLib != null,
          secondOk: scriptNoLib != null,
        };
      },
      { counterCode: COUNTER_CODE, plainCode: RECEIVE_NOTE_SCRIPT }
    );

    expect(result.firstOk).toBe(true);
    expect(result.secondOk).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════
// accounts.create() — contract types
// ════════════════════════════════════════════════════════════════

test.describe("accounts.create() — ImmutableContract / MutableContract", () => {
  test("ImmutableContract: isPublic=true, isRegularAccount=true", async ({
    page,
  }) => {
    const result = await page.evaluate(
      async ({ code, slotName }) => {
        const client = await window.MidenClient.createMock();

        const component = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotName)],
        });

        const seed = new Uint8Array(32);
        seed.fill(0x01);
        const auth = window.AuthSecretKey.rpoFalconWithRNG(seed);

        const account = await client.accounts.create({
          type: "ImmutableContract",
          storage: "public",
          seed,
          auth,
          components: [component],
        });

        return {
          isFaucet: account.isFaucet(),
          isRegularAccount: account.isRegularAccount(),
          isPublic: account.isPublic(),
          isNew: account.isNew(),
        };
      },
      { code: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
    );

    expect(result.isFaucet).toBe(false);
    expect(result.isRegularAccount).toBe(true);
    expect(result.isPublic).toBe(true);
    expect(result.isNew).toBe(true);
  });

  test("MutableContract: isPublic=true, isRegularAccount=true", async ({
    page,
  }) => {
    const result = await page.evaluate(
      async ({ code, slotName }) => {
        const client = await window.MidenClient.createMock();

        const component = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotName)],
        });

        const seed = new Uint8Array(32);
        seed.fill(0x02);
        const auth = window.AuthSecretKey.rpoFalconWithRNG(seed);

        const account = await client.accounts.create({
          type: "MutableContract",
          storage: "public",
          seed,
          auth,
          components: [component],
        });

        return {
          isPublic: account.isPublic(),
          isRegularAccount: account.isRegularAccount(),
        };
      },
      { code: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
    );

    expect(result.isPublic).toBe(true);
    expect(result.isRegularAccount).toBe(true);
  });

  test("ImmutableContract defaults to public storage when storage is omitted", async ({
    page,
  }) => {
    const result = await page.evaluate(
      async ({ code, slotName }) => {
        const client = await window.MidenClient.createMock();

        const component = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotName)],
        });

        const seed = new Uint8Array(32);
        seed.fill(0x03);
        const auth = window.AuthSecretKey.rpoFalconWithRNG(seed);

        // No `storage` field — should default to "public"
        const account = await client.accounts.create({
          type: "ImmutableContract",
          seed,
          auth,
          components: [component],
        });

        return { isPublic: account.isPublic() };
      },
      { code: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
    );

    expect(result.isPublic).toBe(true);
  });

  test("contract with no extra components rejects with a clear error", async ({
    page,
  }) => {
    // The Miden protocol requires at least one non-auth procedure in contract
    // accounts, so creating a contract with only the auth component must fail.
    const errorMsg = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();

      const seed = new Uint8Array(32);
      seed.fill(0x04);
      const auth = window.AuthSecretKey.rpoFalconWithRNG(seed);

      try {
        await client.accounts.create({
          type: "ImmutableContract",
          storage: "public",
          seed,
          auth,
          // components intentionally omitted
        });
        return null; // should not reach here
      } catch (e: any) {
        return e.message ?? String(e);
      }
    });

    expect(errorMsg).not.toBeNull();
    expect(errorMsg).toContain("at least one non-auth procedure");
  });

  test("contract whose only component has no account procedure rejects", async ({
    page,
  }) => {
    const result = await page.evaluate(
      async ({ code, slotName }) => {
        const client = await window.MidenClient.createMock();

        const storageOnly = await client.compile.component({
          code,
          namespace: "external_contract::storage_only",
          slots: [window.StorageSlot.emptyValue(slotName)],
        });

        const seed = new Uint8Array(32);
        seed.fill(0x05);
        const auth = window.AuthSecretKey.rpoFalconWithRNG(seed);

        let message = null;
        try {
          await client.accounts.create({
            type: "ImmutableContract",
            storage: "public",
            seed,
            auth,
            components: [storageOnly],
          });
        } catch (e: any) {
          message = String(e?.message ?? e);
        }

        return {
          procedureCount: storageOnly.getProcedures().length,
          message,
        };
      },
      { code: STORAGE_ONLY_CODE, slotName: STORAGE_ONLY_SLOT_NAME }
    );

    expect(result.procedureCount).toBe(0);
    expect(result.message).toContain("at least one non-auth procedure");
  });

  test("same seed yields same account ID across two builds", async ({
    page,
  }) => {
    const result = await page.evaluate(
      async ({ code, slotName }) => {
        const seed = new Uint8Array(32);
        seed.fill(0x77);

        // Build #1: through the SDK (creates + persists)
        const client = await window.MidenClient.createMock();
        const component1 = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotName)],
        });
        const auth1 = window.AuthSecretKey.rpoFalconWithRNG(seed);
        const account1 = await client.accounts.create({
          type: "ImmutableContract",
          storage: "public",
          seed,
          auth: auth1,
          components: [component1],
        });
        const id1 = account1.id().toString();

        // Build #2: raw AccountBuilder (no persistence) to avoid IndexedDB
        // duplicate-key error — all mock clients share the same DB.
        const component2 = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotName)],
        });
        const auth2 = window.AuthSecretKey.rpoFalconWithRNG(seed);
        const authComp =
          window.AccountComponent.createAuthComponentFromSecretKey(auth2);
        const built = new window.AccountBuilder(seed)
          .storageMode(window.AccountStorageMode.public())
          .withAuthComponent(authComp)
          .withComponent(component2)
          .build();
        const id2 = built.account.id().toString();

        return { id1, id2, match: id1 === id2 };
      },
      { code: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
    );

    expect(result.match).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════
// transactions.execute()
// ════════════════════════════════════════════════════════════════

test.describe("transactions.execute()", () => {
  test("executes a custom script against an ImmutableContract and returns a txId", async ({
    page,
  }) => {
    const result = await page.evaluate(
      async ({ code, slotName }) => {
        const client = await window.MidenClient.createMock();

        // Create the counter contract
        const component = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotName)],
        });

        const seed = new Uint8Array(32);
        seed.fill(0x10);
        const auth = window.AuthSecretKey.rpoFalconWithRNG(seed);

        const account = await client.accounts.create({
          type: "ImmutableContract",
          storage: "public",
          seed,
          auth,
          components: [component],
        });

        // Advance one block so the account is committed
        client.proveBlock();
        await client.sync();

        // Compile the increment script from the exact code installed on the account.
        const script = await client.compile.txScript({
          code: `
            use external_contract::counter_contract
            @transaction_script
            pub proc main
              call.counter_contract::increment_count
            end
          `,
          libraries: [{ component }],
        });

        // Execute the transaction
        const { txId } = await client.transactions.execute({
          account: account.id(),
          script,
        });

        return { txHex: txId.toHex() };
      },
      { code: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
    );

    expect(result.txHex).toBeDefined();
    expect(result.txHex.length).toBeGreaterThan(0);
  });

  test("execute() increments storage slot on the contract", async ({
    page,
  }) => {
    const result = await page.evaluate(
      async ({ code, slotName }) => {
        const client = await window.MidenClient.createMock();

        const component = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotName)],
        });

        const seed = new Uint8Array(32);
        seed.fill(0x20);
        const auth = window.AuthSecretKey.rpoFalconWithRNG(seed);

        const account = await client.accounts.create({
          type: "ImmutableContract",
          storage: "public",
          seed,
          auth,
          components: [component],
        });

        client.proveBlock();
        await client.sync();

        const script = await client.compile.txScript({
          code: `
            use external_contract::counter_contract
            @transaction_script
            pub proc main
              call.counter_contract::increment_count
            end
          `,
          libraries: [{ component }],
        });

        await client.transactions.execute({ account: account.id(), script });

        client.proveBlock();
        await client.sync();

        // Read the updated storage
        const updated = await client.accounts.get(account.id());
        const countWord = updated?.storage().getItem(slotName);

        // The counter is stored in the first felt of the word
        const countValue = countWord
          ? Number(countWord.toFelts()[0].asInt())
          : 0;

        return { countValue };
      },
      { code: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
    );

    expect(result.countValue).toBe(1);
  });

  // The mock chain does not track accounts created via the SDK API, so
  // get_account_proof panics when resolving foreign accounts. This test
  // requires a real node or an enhanced mock that registers SDK-created
  // accounts in MockChain.committed_accounts.
  test.fixme("execute() with foreignAccounts accepts a plain { id } wrapper", async ({
    page,
  }) => {
    // Verifies that the wrapper-vs-WASM discrimination logic in execute() works:
    // passing { id: accountId } (plain object) correctly resolves the account ref.
    const result = await page.evaluate(
      async ({ code, slotName }) => {
        const client = await window.MidenClient.createMock();

        // Create a target contract (the "foreign" account)
        const component = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotName)],
        });
        const seed1 = new Uint8Array(32);
        seed1.fill(0x30);
        const auth1 = window.AuthSecretKey.rpoFalconWithRNG(seed1);
        const foreignContract = await client.accounts.create({
          type: "ImmutableContract",
          storage: "public",
          seed: seed1,
          auth: auth1,
          components: [component],
        });

        // Create a wallet that will execute the FPI-like script
        const wallet = await client.accounts.create();

        client.proveBlock();
        await client.sync();

        // A minimal script that just reads foreign account state (no mutation)
        // Using truncate_stack to avoid leaving anything on the operand stack.
        const script = await client.compile.txScript({
          code: `
            use miden::core::sys
            @transaction_script
            pub proc main
              exec.sys::truncate_stack
            end
          `,
        });

        // The key assertion: passing { id: foreignContract.id() } works
        const { txId } = await client.transactions.execute({
          account: wallet.id(),
          script,
          foreignAccounts: [{ id: foreignContract.id() }],
        });

        return { txHex: txId.toHex() };
      },
      { code: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
    );

    expect(result.txHex).toBeDefined();
    expect(result.txHex.length).toBeGreaterThan(0);
  });

  // Same mock limitation as above: SDK-created accounts are not in the mock
  // chain's committed list, causing get_account_proof to panic.
  test.fixme("execute() with a bare AccountId as foreignAccount (non-wrapper path)", async ({
    page,
  }) => {
    const result = await page.evaluate(
      async ({ code, slotName }) => {
        const client = await window.MidenClient.createMock();

        const component = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotName)],
        });
        const seed = new Uint8Array(32);
        seed.fill(0x40);
        const auth = window.AuthSecretKey.rpoFalconWithRNG(seed);
        const foreignContract = await client.accounts.create({
          type: "ImmutableContract",
          storage: "public",
          seed,
          auth,
          components: [component],
        });

        const wallet = await client.accounts.create();

        client.proveBlock();
        await client.sync();

        const script = await client.compile.txScript({
          code: `
            use miden::core::sys
            @transaction_script
            pub proc main
              exec.sys::truncate_stack
            end
          `,
        });

        // Pass the AccountId directly (not wrapped in { id })
        const { txId } = await client.transactions.execute({
          account: wallet.id(),
          script,
          foreignAccounts: [foreignContract.id()],
        });

        return { txHex: txId.toHex() };
      },
      { code: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
    );

    expect(result.txHex).toBeDefined();
    expect(result.txHex.length).toBeGreaterThan(0);
  });
});

// ════════════════════════════════════════════════════════════════
// transactions.executeProgram()
// ════════════════════════════════════════════════════════════════

test.describe("transactions.executeProgram()", () => {
  test("reads updated state after a mutating transaction", async ({ page }) => {
    const result = await page.evaluate(
      async ({ code, slotName }) => {
        const client = await window.MidenClient.createMock();

        const component = await client.compile.component({
          code,
          namespace: "external_contract::counter_contract",
          slots: [window.StorageSlot.emptyValue(slotName)],
        });

        const seed = new Uint8Array(32);
        seed.fill(0x60);
        const auth = window.AuthSecretKey.rpoFalconWithRNG(seed);

        const account = await client.accounts.create({
          type: "ImmutableContract",
          storage: "public",
          seed,
          auth,
          components: [component],
        });

        client.proveBlock();
        await client.sync();

        // Increment the counter
        const incrScript = await client.compile.txScript({
          code: `
            use external_contract::counter_contract
            @transaction_script
            pub proc main
              call.counter_contract::increment_count
            end
          `,
          libraries: [{ component }],
        });

        await client.transactions.execute({
          account: account.id(),
          script: incrScript,
        });

        client.proveBlock();
        await client.sync();

        // Now read the count via executeProgram — should be 1
        const readScript = await client.compile.txScript({
          code: `
            use external_contract::counter_contract
            @transaction_script
            pub proc main
              call.counter_contract::get_count
            end
          `,
          libraries: [{ component }],
        });

        const feltArray = await client.transactions.executeProgram({
          account: account.id(),
          script: readScript,
        });

        const count = feltArray.get(0).asInt();

        return { count: count.toString() };
      },
      { code: COUNTER_CODE, slotName: COUNTER_SLOT_NAME }
    );

    expect(result.count).toBe("1");
  });
});

// ════════════════════════════════════════════════════════════════
// Stable error codes for MASM failures
// ════════════════════════════════════════════════════════════════

test.describe("MASM error codes", () => {
  test("compile.txScript() rejects invalid MASM with code MASM_COMPILE_FAILED", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      try {
        await client.compile.txScript({
          code: `
            @transaction_script
            pub proc main
              not_an_instruction
            end
          `,
        });
        return null;
      } catch (e: any) {
        return { code: e.code ?? null, message: e.message ?? String(e) };
      }
    });

    expect(result).not.toBeNull();
    expect(result.code).toBe("MASM_COMPILE_FAILED");
    expect(result.message).toContain("failed to compile transaction script");
  });

  test("compile.component() rejects an invalid source library with code MASM_COMPILE_FAILED", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      try {
        await client.compile.component({
          code: "pub proc noop push.1 drop end",
          libraries: [
            {
              namespace: "external_contract::broken",
              code: "pub proc broken not_an_instruction end",
            },
          ],
        });
        return null;
      } catch (e: any) {
        return { code: e.code ?? null, message: e.message ?? String(e) };
      }
    });

    expect(result).not.toBeNull();
    expect(result.code).toBe("MASM_COMPILE_FAILED");
  });

  test("a library that fails to build carries MASM_COMPILE_FAILED as an Error", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const script = `
        @transaction_script
        pub proc main
          push.1 drop
        end
      `;
      // One source fails to parse and one fails to assemble: the two ways a build fails.
      const sources = [
        "pub proc broken not_an_instruction end",
        "pub proc broken exec.::missing::module::procedure end",
      ];
      const thrown = [];
      for (const code of sources) {
        try {
          await client.compile.txScript({
            code: script,
            libraries: [{ namespace: "external_contract::broken", code }],
          });
          thrown.push(null);
        } catch (e: any) {
          thrown.push({ isError: e instanceof Error, code: e?.code ?? null });
        }
      }
      return thrown;
    });

    expect(result).toEqual([
      { isError: true, code: "MASM_COMPILE_FAILED" },
      { isError: true, code: "MASM_COMPILE_FAILED" },
    ]);
  });

  test("an invalid module path is a validation error without a MASM code", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const attempt = async (run: () => Promise<unknown>) => {
        try {
          await run();
          return null;
        } catch (e: any) {
          return { code: e.code ?? null, message: e.message ?? String(e) };
        }
      };
      const client = await window.MidenClient.createMock();
      return {
        component: await attempt(() =>
          client.compile.component({
            code: "pub proc noop push.1 drop end",
            namespace: "not a valid path",
          })
        ),
        library: await attempt(() =>
          client.compile.txScript({
            code: `
              @transaction_script
              pub proc main
                push.1 drop
              end
            `,
            libraries: [
              {
                namespace: "not a valid path",
                code: "pub proc noop push.1 drop end",
              },
            ],
          })
        ),
      };
    });

    expect(result.component).not.toBeNull();
    expect(result.component.message).toContain(
      "invalid account component module path"
    );
    expect(result.component.code).toBeNull();
    expect(result.library).not.toBeNull();
    expect(result.library.message).toContain("invalid path");
    expect(result.library.code).toBeNull();
  });

  test("a failing assertion rejects with code TRANSACTION_EXECUTION_FAILED and its cause", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const client = await window.MidenClient.createMock();
      const wallet = await client.accounts.create();
      client.proveBlock();
      await client.sync();

      const script = await client.compile.txScript({
        code: `
          @transaction_script
          pub proc main
            push.0 push.1
            assert_eq
          end
        `,
      });

      try {
        await client.transactions.execute({ account: wallet.id(), script });
        return null;
      } catch (e: any) {
        return {
          code: e.code ?? null,
          message: e.message ?? String(e),
          help: e.help ?? null,
        };
      }
    });

    expect(result).not.toBeNull();
    expect(result.code).toBe("TRANSACTION_EXECUTION_FAILED");
    expect(result.message).toContain("failed to execute transaction");
    expect(result.message).toContain(
      "failed to execute transaction kernel program"
    );
    // The help names the fields this SDK has, not the removed debug mode.
    expect(result.help).toContain("error.masm");
    expect(result.help).not.toContain("gives the error code");
    expect(result.help).not.toContain("carries the same code");
    expect(result.help).toContain("numeric assertion code");
    expect(result.help).not.toMatch(/debug mode/i);
  });
});
