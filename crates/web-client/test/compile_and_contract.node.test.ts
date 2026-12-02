// @ts-nocheck
import { test, expect } from "./test-setup";
import { createMidenClient } from "./test-helpers";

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
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const component = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });

    const getCountHash = component.getProcedureHash("get_count");
    const incrementHash = component.getProcedureHash("increment_count");

    expect(getCountHash).not.toBeNull();
    expect(incrementHash).not.toBeNull();
    // A Word rendered as hex is 66 hex chars (32 bytes + "0x" prefix)
    expect(getCountHash?.length).toBe(66);
    expect(incrementHash?.length).toBe(66);
  });

  test("withSupportsAllTypes() is applied — component works in a contract", async ({
    sdk,
  }) => {
    // If withSupportsAllTypes() weren't called, building the account below would
    // fail because the component wouldn't be compatible with the account type.
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const component = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });

    const seed = new Uint8Array(32);
    seed.fill(0xab);
    const auth = sdk.AuthSecretKey.rpoFalconWithRNG(seed);

    // This throws if withSupportsAllTypes() was not applied
    const account = await client.accounts.create({
      type: "ImmutableContract",
      storage: "public",
      seed,
      auth,
      components: [component],
    });

    expect(account.id().toString()).toBeDefined();
  });

  test("each call uses a fresh builder — slot accumulation does not occur", async ({
    sdk,
  }) => {
    // Two compile.component() calls with different slots must not merge.
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const slotA = "miden::tutorials::counter";
    const slotB = "miden::tutorials::count_reader";

    const compA = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(slotA)],
    });
    const compB = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(slotB)],
    });

    // Both should succeed independently (no cross-call contamination)
    expect(compA.getProcedureHash("get_count")).not.toBeNull();
    expect(compB.getProcedureHash("get_count")).not.toBeNull();
  });

  test("links a dependency module the component imports", async ({ sdk }) => {
    // Without linking, this component does not compile: it exec's a procedure
    // from another module. The link path itself is pinned by the unit test
    // (compiler.test.js), which asserts linkModule is used and buildLibrary is
    // not; every link path produces the same procedure digest, so a digest
    // comparison here could not tell them apart.
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");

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

    const client = await MidenClient.createMock();
    const component = await client.compile.component({
      code: componentCode,
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
      libraries: [{ namespace: NS, code: COUNTER_CODE }],
    });

    expect(component.getProcedureHash("wrapped_increment")).not.toBeNull();
  });
});

test.describe("compile.component({ package })", () => {
  // A package built from the same source: the compiled component code, round
  // tripped through its serialized form like a `.masp` read from disk.
  const packageBytes = async (sdk, client) => {
    const source = await client.compile.component({
      code: COUNTER_CODE,
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });
    return source.componentCode().asPackage().serialize();
  };

  test("a package yields the same procedure hashes as its source", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const source = await client.compile.component({
      code: COUNTER_CODE,
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });
    const bytes = await packageBytes(sdk, client);

    const fromBytes = await client.compile.component({
      package: bytes,
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });
    const pkg = sdk.Package.deserialize(bytes);
    const fromPackage = await client.compile.component({
      package: pkg,
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });
    // The same Package object is reusable after a compile call.
    const again = await client.compile.component({
      package: pkg,
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });

    for (const component of [fromBytes, fromPackage, again]) {
      expect(component.getProcedureHash("get_count")).toBe(
        source.getProcedureHash("get_count")
      );
      expect(component.getProcedureHash("increment_count")).toBe(
        source.getProcedureHash("increment_count")
      );
    }
  });

  test("a package component creates a contract", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const bytes = await packageBytes(sdk, client);
    const component = await client.compile.component({
      package: bytes,
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });
    const seed = new Uint8Array(32).fill(0x02);
    const account = await client.accounts.create({
      type: "ImmutableContract",
      storage: "public",
      seed,
      auth: sdk.AuthSecretKey.rpoFalconWithRNG(seed),
      components: [component],
    });
    expect(account.id().toString()).toBeDefined();
  });

  test("txScript and noteScript build from a package, as Package or bytes", async ({
    sdk,
    client: rawClient,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const txSource = `
      use miden::core::sys
      @transaction_script
      pub proc main
        exec.sys::truncate_stack
      end
    `;
    // A raw mock client builds the libraries; the package under test goes through MidenClient.
    const builder = await rawClient.createCodeBuilder();
    const txBytes = builder
      .buildLibrary("pkg::tx", txSource)
      .asPackage()
      .serialize();
    const noteBytes = builder
      .buildLibrary("pkg::note", RECEIVE_NOTE_SCRIPT)
      .asPackage()
      .serialize();

    const txFromBytes = await client.compile.txScript({ package: txBytes });
    const txFromPackage = await client.compile.txScript({
      package: sdk.Package.deserialize(txBytes),
    });
    expect(txFromBytes.root().toHex()).toBe(txFromPackage.root().toHex());

    const noteFromBytes = await client.compile.noteScript({
      package: noteBytes,
    });
    const noteFromPackage = await client.compile.noteScript({
      package: sdk.Package.deserialize(noteBytes),
    });
    expect(noteFromBytes.root().toHex()).toBe(noteFromPackage.root().toHex());
    // The same sources compile to the same script roots.
    const txSourceScript = await client.compile.txScript({ code: txSource });
    const noteSourceScript = await client.compile.noteScript({
      code: RECEIVE_NOTE_SCRIPT,
    });
    expect(txFromBytes.root().toHex()).toBe(txSourceScript.root().toHex());
    expect(noteFromBytes.root().toHex()).toBe(noteSourceScript.root().toHex());
  });

  test("a package without the script attribute is rejected by txScript and noteScript", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const bytes = await packageBytes(sdk, client);
    await expect(client.compile.txScript({ package: bytes })).rejects.toThrow();
    await expect(
      client.compile.noteScript({ package: bytes })
    ).rejects.toThrow();
  });

  test("rejects source and package together", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const bytes = await packageBytes(sdk, client);
    await expect(
      client.compile.component({ code: COUNTER_CODE, package: bytes })
    ).rejects.toThrow(/either `code` or `package`/);
  });
});

// ════════════════════════════════════════════════════════════════
// compile.txScript()
// ════════════════════════════════════════════════════════════════

test.describe("compile.txScript()", () => {
  test("compiles a script without libraries", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const script = await client.compile.txScript({
      code: `
        use miden::core::sys
        @transaction_script
        pub proc main
          exec.sys::truncate_stack
        end
      `,
    });
    expect(script).not.toBeNull();
  });

  test("compiles a script with a dynamic library", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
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
          code: COUNTER_CODE,
        },
      ],
    });
    expect(script).not.toBeNull();
  });

  test("each call uses a fresh builder — libraries from prior calls do not leak", async ({
    sdk,
  }) => {
    // Call txScript once with a library, then again without it.
    // If builders were shared, the second call would "accidentally" have the
    // first call's library and still succeed (or fail in unexpected ways).
    // With fresh builders the second call compiles cleanly in isolation.
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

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
          code: COUNTER_CODE,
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

    expect(scriptWithLib).not.toBeNull();
    expect(scriptNoLib).not.toBeNull();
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

// Linking enum values (mirrors `Linking` from js/index.js). Inlined here so the
// node sdk wrapper doesn't need to re-export the JS-only enum.
const Linking = Object.freeze({ Dynamic: "dynamic", Static: "static" });

test.describe("compile.noteScript()", () => {
  test("compiles a script without libraries", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const script = await client.compile.noteScript({
      code: RECEIVE_NOTE_SCRIPT,
    });
    expect(script).not.toBeNull();
    expect(script.serialize().length).toBeGreaterThan(0);
  });

  test("compiles a script with a dynamic library", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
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
          code: COUNTER_CODE,
        },
      ],
    });
    expect(script).not.toBeNull();
  });

  test("Linking enum and raw strings are interchangeable", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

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
          code: COUNTER_CODE,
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
          code: COUNTER_CODE,
          linking: "dynamic",
        },
      ],
    });

    expect(scriptEnum).not.toBeNull();
    expect(scriptStr).not.toBeNull();
  });

  test("each call uses a fresh builder — libraries from prior calls do not leak", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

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
          code: COUNTER_CODE,
        },
      ],
    });

    // Second call: no libraries — must compile independently
    const scriptNoLib = await client.compile.noteScript({
      code: RECEIVE_NOTE_SCRIPT,
    });

    expect(scriptWithLib).not.toBeNull();
    expect(scriptNoLib).not.toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════
// accounts.create() — contract types
// ════════════════════════════════════════════════════════════════

test.describe("accounts.create() — ImmutableContract / MutableContract", () => {
  test("ImmutableContract: isPublic=true, isRegularAccount=true", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const component = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });

    const seed = new Uint8Array(32);
    seed.fill(0x01);
    const auth = sdk.AuthSecretKey.rpoFalconWithRNG(seed);

    const account = await client.accounts.create({
      type: "ImmutableContract",
      storage: "public",
      seed,
      auth,
      components: [component],
    });

    expect(account.isFaucet()).toBe(false);
    expect(account.isRegularAccount()).toBe(true);
    expect(account.isPublic()).toBe(true);
    expect(account.isNew()).toBe(true);
  });

  test("MutableContract: isPublic=true, isRegularAccount=true", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const component = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });

    const seed = new Uint8Array(32);
    seed.fill(0x02);
    const auth = sdk.AuthSecretKey.rpoFalconWithRNG(seed);

    const account = await client.accounts.create({
      type: "MutableContract",
      storage: "public",
      seed,
      auth,
      components: [component],
    });

    expect(account.isPublic()).toBe(true);
    expect(account.isRegularAccount()).toBe(true);
  });

  test("ImmutableContract defaults to public storage when storage is omitted", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const component = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });

    const seed = new Uint8Array(32);
    seed.fill(0x03);
    const auth = sdk.AuthSecretKey.rpoFalconWithRNG(seed);

    // No `storage` field — should default to "public"
    const account = await client.accounts.create({
      type: "ImmutableContract",
      seed,
      auth,
      components: [component],
    });

    expect(account.isPublic()).toBe(true);
  });

  test("contract with no extra components rejects with a clear error", async ({
    sdk,
  }) => {
    // The Miden protocol requires at least one non-auth procedure in contract
    // accounts, so creating a contract with only the auth component must fail.
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const seed = new Uint8Array(32);
    seed.fill(0x04);
    const auth = sdk.AuthSecretKey.rpoFalconWithRNG(seed);

    try {
      await client.accounts.create({
        type: "ImmutableContract",
        storage: "public",
        seed,
        auth,
        // components intentionally omitted
      });
      expect(true).toBe(false); // should not reach here
    } catch (e: any) {
      const msg = e.message ?? String(e);
      expect(msg).toContain("at least one non-auth procedure");
    }
  });

  test("contract whose only component has no account procedure rejects", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const storageOnly = await client.compile.component({
      code: STORAGE_ONLY_CODE,
      namespace: "external_contract::storage_only",
      slots: [sdk.StorageSlot.emptyValue(STORAGE_ONLY_SLOT_NAME)],
    });

    const seed = new Uint8Array(32);
    seed.fill(0x05);
    const auth = sdk.AuthSecretKey.rpoFalconWithRNG(seed);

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

    expect(storageOnly.getProcedures().length).toBe(0);
    expect(message).toContain("at least one non-auth procedure");
  });

  test("a storage-only component beside a callable one creates the contract", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const storageOnly = await client.compile.component({
      code: STORAGE_ONLY_CODE,
      namespace: "external_contract::storage_only",
      slots: [sdk.StorageSlot.emptyValue(STORAGE_ONLY_SLOT_NAME)],
    });
    const counter = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });

    const seed = new Uint8Array(32);
    seed.fill(0x06);
    const auth = sdk.AuthSecretKey.rpoFalconWithRNG(seed);

    const account = await client.accounts.create({
      type: "ImmutableContract",
      storage: "public",
      seed,
      auth,
      components: [storageOnly, counter],
    });

    expect(account.isPublic()).toBe(true);
  });

  test("same seed yields same account ID across two builds", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");

    const seed = new Uint8Array(32);
    seed.fill(0x77);

    // Build #1: through the SDK (creates + persists)
    const client = await MidenClient.createMock();
    const component1 = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });
    const auth1 = sdk.AuthSecretKey.rpoFalconWithRNG(seed);
    const account1 = await client.accounts.create({
      type: "ImmutableContract",
      storage: "public",
      seed,
      auth: auth1,
      components: [component1],
    });
    const id1 = account1.id().toString();

    // Build #2: raw AccountBuilder (no persistence) to avoid
    // duplicate-key error — all mock clients share the same DB.
    const component2 = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });
    const auth2 = sdk.AuthSecretKey.rpoFalconWithRNG(seed);
    const authComp =
      sdk.AccountComponent.createAuthComponentFromSecretKey(auth2);
    const built = new sdk.AccountBuilder(seed)
      .storageMode(sdk.AccountStorageMode.public())
      .withAuthComponent(authComp)
      .withComponent(component2)
      .build();
    const id2 = built.account.id().toString();

    expect(id1).toBe(id2);
  });
});

// ════════════════════════════════════════════════════════════════
// contracts.deploy()
// ════════════════════════════════════════════════════════════════

test.describe("contracts.deploy()", () => {
  test("generates seed and auth, and matches accounts.create defaults", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const component = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });

    const first = await client.contracts.deploy({ components: [component] });
    const second = await client.contracts.deploy({ components: [component] });

    expect(first.seed).toHaveLength(32);
    expect(first.auth).not.toBe("none");
    expect(first.account.isRegularAccount()).toBe(true);
    // accounts.create's contract default, not a private account.
    expect(first.account.isPublic()).toBe(true);
    expect(first.account.id().toString()).not.toBe(
      second.account.id().toString()
    );
    expect(
      (await client.accounts.get(first.account.id()))?.id().toString()
    ).toBe(first.account.id().toString());
  });

  test("honours a given seed, storage and NoAuth", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
    const component = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });
    const seed = new Uint8Array(32).fill(0x05);

    const { account, auth } = await client.contracts.deploy({
      components: [component],
      seed,
      auth: "none",
      storage: "private",
    });

    expect(auth).toBe("none");
    expect(account.isPublic()).toBe(false);
    // A second client: the same account cannot be tracked twice by one.
    const other = await MidenClient.createMock();
    const again = await other.accounts.create({
      seed,
      auth: "none",
      storage: "private",
      components: [component],
    });
    expect(again.id().toString()).toBe(account.id().toString());
  });

  test("rejects missing components and a component without a procedure", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    await expect(client.contracts.deploy({} as any)).rejects.toThrow(
      /requires `components`/
    );
    await expect(client.contracts.deploy({ components: [] })).rejects.toThrow(
      /non-auth procedure/
    );
  });
});

// ════════════════════════════════════════════════════════════════
// transactions.execute()
// ════════════════════════════════════════════════════════════════

test.describe("transactions.execute()", () => {
  test("executes a custom script against an ImmutableContract and returns a txId", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    // Create the counter contract
    const component = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });

    const seed = new Uint8Array(32);
    seed.fill(0x10);
    const auth = sdk.AuthSecretKey.rpoFalconWithRNG(seed);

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

    expect(txId.toHex()).toBeDefined();
    expect(txId.toHex().length).toBeGreaterThan(0);
  });

  test("execute() increments storage slot on the contract", async ({ sdk }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const component = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });

    const seed = new Uint8Array(32);
    seed.fill(0x20);
    const auth = sdk.AuthSecretKey.rpoFalconWithRNG(seed);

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
    const countWord = updated?.storage().getItem(COUNTER_SLOT_NAME);

    // The counter is stored in the first felt of the word
    const countValue = countWord ? Number(countWord.toFelts()[0].asInt()) : 0;

    expect(countValue).toBe(1);
  });

  // The mock chain does not track accounts created via the SDK API, so
  // get_account_proof panics when resolving foreign accounts. This test
  // requires a real node or an enhanced mock that registers SDK-created
  // accounts in MockChain.committed_accounts.
  test.fixme("execute() with foreignAccounts accepts a plain { id } wrapper", async ({
    sdk,
  }) => {
    // Verifies that the wrapper-vs-WASM discrimination logic in execute() works:
    // passing { id: accountId } (plain object) correctly resolves the account ref.
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    // Create a target contract (the "foreign" account)
    const component = await client.compile.component({
      code: COUNTER_CODE,
      namespace: "external_contract::counter_contract",
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });
    const seed1 = new Uint8Array(32);
    seed1.fill(0x30);
    const auth1 = sdk.AuthSecretKey.rpoFalconWithRNG(seed1);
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

    expect(txId.toHex()).toBeDefined();
    expect(txId.toHex().length).toBeGreaterThan(0);
  });

  // Same mock limitation as above: SDK-created accounts are not in the mock
  // chain's committed list, causing get_account_proof to panic.
  test.fixme("execute() with a bare AccountId as foreignAccount (non-wrapper path)", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const component = await client.compile.component({
      code: COUNTER_CODE,
      slots: [sdk.StorageSlot.emptyValue(COUNTER_SLOT_NAME)],
    });
    const seed = new Uint8Array(32);
    seed.fill(0x40);
    const auth = sdk.AuthSecretKey.rpoFalconWithRNG(seed);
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

    expect(txId.toHex()).toBeDefined();
    expect(txId.toHex().length).toBeGreaterThan(0);
  });
});

// ════════════════════════════════════════════════════════════════
// transactions.executeProgram()
// ════════════════════════════════════════════════════════════════

test.describe("transactions.executeProgram()", () => {
  test("reads updated state after a mutating transaction", async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name === "nodejs",
      "browser-only: uses page.evaluate"
    );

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

// napi cannot attach a `code`, so the stable code prefixes the message.
test.describe("MASM error codes", () => {
  test("compile.txScript() rejects invalid MASM with a MASM_COMPILE_FAILED prefix", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    let message = null;
    try {
      await client.compile.txScript({
        code: `
          @transaction_script
          pub proc main
            not_an_instruction
          end
        `,
      });
    } catch (e: any) {
      message = e.message ?? String(e);
    }

    expect(message).not.toBeNull();
    expect(message).toMatch(
      /^MASM_COMPILE_FAILED: .*failed to compile transaction script/s
    );
  });

  test("compile.component() rejects an invalid source library with a MASM_COMPILE_FAILED prefix", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    let message = null;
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
    } catch (e: any) {
      message = e.message ?? String(e);
    }

    expect(message).not.toBeNull();
    expect(message).toMatch(/^MASM_COMPILE_FAILED: /);
  });

  test("an inline txScript library that fails to build carries the MASM_COMPILE_FAILED prefix", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    let message = null;
    try {
      await client.compile.txScript({
        code: `
          @transaction_script
          pub proc main
            push.1 drop
          end
        `,
        libraries: [
          {
            namespace: "external_contract::broken",
            code: "pub proc broken not_an_instruction end",
          },
        ],
      });
    } catch (e: any) {
      message = e.message ?? String(e);
    }

    expect(message).not.toBeNull();
    expect(message).toMatch(/^MASM_COMPILE_FAILED: /);
  });

  test("an invalid module path is a validation error without a MASM code prefix", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();

    const attempt = async (run: () => Promise<unknown>) => {
      try {
        await run();
        return null;
      } catch (e: any) {
        return e.message ?? String(e);
      }
    };
    const component = await attempt(() =>
      client.compile.component({
        code: "pub proc noop push.1 drop end",
        namespace: "not a valid path",
      })
    );
    const library = await attempt(() =>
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
    );

    expect(component).toContain("invalid account component module path");
    expect(component).not.toMatch(/^MASM_COMPILE_FAILED/);
    expect(library).toContain("invalid path");
    expect(library).not.toMatch(/^MASM_COMPILE_FAILED/);
  });

  test("a failing assertion rejects with a TRANSACTION_EXECUTION_FAILED prefix and its cause", async ({
    sdk,
  }) => {
    const MidenClient = await createMidenClient(sdk);
    test.skip(!MidenClient, "requires napi binary (Node.js only)");
    const client = await MidenClient.createMock();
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

    let message = null;
    try {
      await client.transactions.execute({ account: wallet.id(), script });
    } catch (e: any) {
      message = e.message ?? String(e);
    }

    expect(message).not.toBeNull();
    expect(message).toMatch(
      /^TRANSACTION_EXECUTION_FAILED: .*failed to execute transaction kernel program/s
    );
    // The help names the fields this SDK has, not the removed debug mode.
    expect(message).toContain(
      "[help: The transaction program failed in the VM"
    );
    expect(message).not.toContain("gives the error code");
    expect(message).not.toContain("carries the same code");
    expect(message).toContain("numeric assertion code");
    expect(message).not.toMatch(/debug mode/i);
  });
});
