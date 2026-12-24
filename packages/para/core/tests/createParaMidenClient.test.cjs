const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("module");
const ts = require("typescript");

/**
 * Transpiles src/midenClient.ts and loads it with the given module mocks. The
 * creator imports the SDK lazily, so the mocks stay installed until restore().
 */
const loadMidenClient = (mocks) => {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (mocks[request]) return mocks[request];
    return originalLoad.apply(this, [request, parent, isMain]);
  };

  try {
    const filePath = path.resolve(__dirname, "../src/midenClient.ts");
    const source = fs.readFileSync(filePath, "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
      fileName: filePath,
    });

    const compiledModule = new Module(filePath, module);
    compiledModule.filename = filePath;
    compiledModule.paths = Module._nodeModulePaths(path.dirname(filePath));
    compiledModule._compile(outputText, filePath);
    return {
      createParaMidenClient: compiledModule.exports.createParaMidenClient,
      signCb: compiledModule.exports.signCb,
      restore: () => {
        Module._load = originalLoad;
      },
    };
  } catch (error) {
    Module._load = originalLoad;
    throw error;
  }
};

const makeClient = (sync) => ({
  sync,
  terminate: test.mock.fn(),
  accounts: {
    import: async () => {},
    get: async () => ({ id: "existing" }),
    insert: async () => {},
  },
});

const buildMocks = (client) => {
  const account = { id: () => ({ toString: () => "0xaccount" }) };
  const builder = {
    withAuthComponent: () => builder,
    storageMode: () => builder,
    withBasicWalletComponent: () => builder,
    build: () => ({ account }),
  };
  return {
    "@miden-sdk/miden-sdk": {
      MidenClient: { create: async () => client },
      AccountBuilder: function AccountBuilder() {
        return builder;
      },
      AccountComponent: { createAuthComponentFromCommitment: () => ({}) },
      AccountStorageMode: { private: () => ({}), public: () => ({}) },
    },
    "@getpara/web-sdk": { hexStringToBase64: (hex) => hex },
    "@noble/hashes/sha3.js": { keccak_256: () => new Uint8Array() },
    "@noble/hashes/utils.js": {
      bytesToHex: () => "",
      hexToBytes: () => new Uint8Array(),
    },
    "./modalClient.js": {
      accountSelectionModal: async () => 0,
      signingModal: async () => true,
    },
    "./utils.js": {
      accountSeedFromStr: () => undefined,
      evmPkToCommitment: async () => ({}),
      fromHexSig: () => new Uint8Array(),
      getUncompressedPublicKeyFromWallet: async () => "0xpublickey",
      resolveEvmWallets: (_para, wallets) => wallets,
      txSummaryToJson: () => ({}),
    },
  };
};

const create = (createParaMidenClient) =>
  createParaMidenClient(
    { id: "para" },
    [{ id: "evm-1", type: "EVM" }],
    { endpoint: "https://rpc.testnet.miden.io", storageMode: "public" },
    false
  );

// The mocks `signCb` needs, with `requireSuccessfulSignature` as Para 3.18
// implements it (core-sdk dist/esm/utils/signing.js): it returns the signature
// or throws TransactionReviewRequired for a request that awaits review.
const buildSignMocks = (fromHexSigCalls) => {
  const mocks = buildMocks(makeClient(async () => {}));
  mocks["@miden-sdk/miden-sdk"].SigningInputs = {
    deserialize: () => ({
      toCommitment: () => ({ toHex: () => `0x${"00".repeat(32)}` }),
      transactionSummaryPayload: () => ({}),
    }),
  };
  mocks["@getpara/web-sdk"] = {
    hexStringToBase64: (hex) => hex,
    requireSuccessfulSignature: (result) => {
      if ("signature" in result) return result.signature;
      const error = new Error("transaction review required");
      error.name = "TransactionReviewRequired";
      error.transactionReviewUrl = result.transactionReviewUrl;
      error.pendingTransactionId = result.pendingTransactionId;
      throw error;
    },
  };
  mocks["./utils.js"].fromHexSig = (hex) => {
    fromHexSigCalls.push(hex);
    return new Uint8Array([1]);
  };
  return mocks;
};

test("make test runs the Para signing regression suite", () => {
  const makefile = fs.readFileSync(
    path.resolve(__dirname, "../../../../Makefile"),
    "utf8"
  );
  const target = /^test:[^\n]*\n((?:\t[^\n]*\n)*)/m.exec(makefile);
  assert.match(
    target?.[1] ?? "",
    /^\tnode --test .*\bpackages\/para\/core\/tests\/createParaMidenClient\.test\.cjs(?:\s|$)/m
  );
});

test("signCb rejects with Para's TransactionReviewRequired when signing awaits review", async () => {
  const fromHexSigCalls = [];
  const { signCb, restore } = loadMidenClient(buildSignMocks(fromHexSigCalls));
  try {
    // Para's "handoff" review mode resolves a request that needs review this way.
    const para = {
      signMessage: async () => ({
        pendingTransactionId: "pending-1",
        transactionReviewUrl: "https://review.example/pending-1",
      }),
    };
    await assert.rejects(
      signCb(para, { id: "evm-1" }, false)(new Uint8Array(), new Uint8Array()),
      {
        name: "TransactionReviewRequired",
        pendingTransactionId: "pending-1",
        transactionReviewUrl: "https://review.example/pending-1",
      }
    );
    assert.deepEqual(fromHexSigCalls, []);
  } finally {
    restore();
  }
});

test("signCb returns the converted signature when Para signs", async () => {
  const fromHexSigCalls = [];
  const { signCb, restore } = loadMidenClient(buildSignMocks(fromHexSigCalls));
  try {
    const para = { signMessage: async () => ({ signature: "abcd" }) };
    const sig = await signCb(
      para,
      { id: "evm-1" },
      false
    )(new Uint8Array(), new Uint8Array());
    assert.deepEqual(sig, new Uint8Array([1]));
    assert.deepEqual(fromHexSigCalls, ["abcd"]);
  } finally {
    restore();
  }
});

test("createParaMidenClient terminates its client when account setup fails", async () => {
  const failure = new Error("sync failed");
  const client = makeClient(async () => {
    throw failure;
  });
  const { createParaMidenClient, restore } = loadMidenClient(
    buildMocks(client)
  );

  try {
    await assert.rejects(create(createParaMidenClient), (error) => {
      assert.strictEqual(error, failure);
      return true;
    });
    assert.strictEqual(client.terminate.mock.callCount(), 1);
  } finally {
    restore();
  }
});

test("createParaMidenClient leaves the client it returns alive", async () => {
  const client = makeClient(async () => {});
  const { createParaMidenClient, restore } = loadMidenClient(
    buildMocks(client)
  );

  try {
    const result = await create(createParaMidenClient);
    assert.strictEqual(result.client, client);
    assert.strictEqual(result.accountId, "0xaccount");
    assert.strictEqual(client.terminate.mock.callCount(), 0);
  } finally {
    restore();
  }
});

/**
 * Builds the client with `opts` and returns the options `MidenClient.create`
 * received.
 */
const createOptionsFor = async (opts) => {
  const client = makeClient(async () => {});
  const mocks = buildMocks(client);
  let received;
  mocks["@miden-sdk/miden-sdk"].MidenClient = {
    create: async (options) => {
      received = options;
      return client;
    },
  };
  const { createParaMidenClient, restore } = loadMidenClient(mocks);
  try {
    await createParaMidenClient(
      { id: "para" },
      [{ id: "evm-1", type: "EVM" }],
      { storageMode: "public", ...opts },
      false
    );
  } finally {
    restore();
  }
  return received;
};

for (const [endpoint, transport] of [
  ["https://rpc.mainnet.miden.io", "https://transport.mainnet.miden.io"],
  ["mainnet", "https://transport.mainnet.miden.io"],
  [" MainNet ", "https://transport.mainnet.miden.io"],
  ["https://rpc.devnet.miden.io", "https://transport.devnet.miden.io"],
  ["devnet", "https://transport.devnet.miden.io"],
  ["https://rpc.testnet.miden.io", "https://transport.miden.io"],
  ["testnet", "https://transport.miden.io"],
  [undefined, "https://transport.miden.io"],
  ["https://rpc.example.com", "https://transport.miden.io"],
  ["/rpc.Api", "https://transport.miden.io"],
  ["not a url", "https://transport.miden.io"],
]) {
  test(`createParaMidenClient defaults the note transport for endpoint ${JSON.stringify(endpoint)} to ${transport}`, async () => {
    const options = await createOptionsFor({ endpoint });
    assert.strictEqual(options.noteTransportUrl, transport);
    assert.strictEqual(options.rpcUrl, endpoint);
  });
}

test("createParaMidenClient refuses to take a key it cannot keep", async () => {
  const { keystore } = await createOptionsFor({});
  await assert.rejects(
    keystore.insertKey("pk", "sk"),
    /only signs with the Para wallet key/
  );
});

test("createParaMidenClient keeps an explicit noteTransportUrl on mainnet", async () => {
  const options = await createOptionsFor({
    endpoint: "https://rpc.mainnet.miden.io",
    noteTransportUrl: "https://transport.example.com",
  });
  assert.strictEqual(options.noteTransportUrl, "https://transport.example.com");
});

test("createParaMidenClient keeps an explicit noteTransportUrl for a relative proxy endpoint", async () => {
  const options = await createOptionsFor({
    endpoint: "/rpc.Api",
    noteTransportUrl: "https://transport.mainnet.miden.io",
  });
  assert.strictEqual(options.rpcUrl, "/rpc.Api");
  assert.strictEqual(
    options.noteTransportUrl,
    "https://transport.mainnet.miden.io"
  );
});

for (const endpoint of [undefined, ""]) {
  test(`createParaMidenClient omits unset optional keys for endpoint ${JSON.stringify(endpoint)}`, async () => {
    const options = await createOptionsFor({ endpoint });
    for (const key of [
      "rpcUrl",
      "proverUrl",
      "storeName",
      "seed",
      "callbackTimeoutMs",
    ]) {
      assert.strictEqual(
        Object.hasOwn(options, key),
        false,
        `expected ${key} to be omitted`
      );
    }
  });
}

test("createParaMidenClient omits empty proverUrl so createTestnet default is preserved", async () => {
  const options = await createOptionsFor({
    endpoint: undefined,
    proverUrl: "",
  });
  assert.strictEqual(Object.hasOwn(options, "proverUrl"), false);
});

test("createParaMidenClient forwards explicit proverUrl, storeName, and callbackTimeoutMs", async () => {
  const options = await createOptionsFor({
    endpoint: "https://rpc.testnet.miden.io",
    proverUrl: "testnet",
    storeName: "custom-db",
    callbackTimeoutMs: 0,
  });
  assert.strictEqual(options.rpcUrl, "https://rpc.testnet.miden.io");
  assert.strictEqual(options.proverUrl, "testnet");
  assert.strictEqual(options.storeName, "custom-db");
  assert.strictEqual(options.callbackTimeoutMs, 0);

  const customProver = await createOptionsFor({
    endpoint: "https://rpc.testnet.miden.io",
    proverUrl: "https://prover.example.com",
    storeName: "",
  });
  assert.strictEqual(customProver.proverUrl, "https://prover.example.com");
  assert.strictEqual(customProver.storeName, "");
});

test("createParaMidenClient forwards seed when accountSeedFromStr returns a value", async () => {
  const seedBytes = new Uint8Array(32).fill(7);
  const client = makeClient(async () => {});
  const mocks = buildMocks(client);
  let received;
  mocks["./utils.js"].accountSeedFromStr = (value) =>
    value === "my-seed" ? seedBytes : undefined;
  mocks["@miden-sdk/miden-sdk"].MidenClient = {
    create: async (options) => {
      received = options;
      return client;
    },
  };
  const { createParaMidenClient, restore } = loadMidenClient(mocks);
  try {
    await createParaMidenClient(
      { id: "para" },
      [{ id: "evm-1", type: "EVM" }],
      { storageMode: "public", seed: "my-seed" },
      false
    );
  } finally {
    restore();
  }
  assert.strictEqual(received.seed, seedBytes);
});

for (const [autoSync, storageMode, expectedSyncs] of [
  [undefined, "public", 2],
  [true, "public", 2],
  [false, "public", 0],
  [false, "private", 0],
]) {
  test(`createParaMidenClient passes autoSync false and calls client.sync ${expectedSyncs} times when opts.autoSync is ${String(autoSync)} (${storageMode})`, async () => {
    const sync = test.mock.fn(async () => {});
    const client = makeClient(sync);
    const mocks = buildMocks(client);
    let received;
    mocks["@miden-sdk/miden-sdk"].MidenClient = {
      create: async (options) => {
        received = options;
        return client;
      },
    };
    const { createParaMidenClient, restore } = loadMidenClient(mocks);
    try {
      await createParaMidenClient(
        { id: "para" },
        [{ id: "evm-1", type: "EVM" }],
        {
          endpoint: "https://rpc.testnet.miden.io",
          storageMode,
          ...(storageMode === "private" ? { accountSeed: "seed-1" } : {}),
          ...(autoSync !== undefined ? { autoSync } : {}),
        },
        false
      );
    } finally {
      restore();
    }
    assert.strictEqual(received.autoSync, false);
    assert.strictEqual(sync.mock.callCount(), expectedSyncs);
  });
}

const sliceBetween = (content, startMarker, endMarker, label) => {
  const start = content.indexOf(startMarker);
  assert.ok(start >= 0, `${label}: missing marker ${startMarker}`);
  if (!endMarker) return content.slice(start);
  const end = content.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `${label}: missing end marker ${endMarker}`);
  return content.slice(start, end);
};

for (const [label, relPath, extract] of [
  [
    "packages/para/core/src/midenClient.ts",
    "../src/midenClient.ts",
    (c) =>
      sliceBetween(
        c,
        "const NOTE_TRANSPORT_URLS",
        "export async function createParaMidenClient",
        "midenClient.ts"
      ),
  ],
  [
    "packages/para/core/src/types.ts",
    "../src/types.ts",
    (c) =>
      sliceBetween(
        c,
        "export interface MidenClientOpts",
        "export type MidenAccountStorageMode",
        "types.ts"
      ),
  ],
  [
    "packages/para/core/AGENTS.md",
    "../AGENTS.md",
    (c) =>
      sliceBetween(
        c,
        "The third argument is `Opts`:",
        "The rest of the public surface",
        "AGENTS.md"
      ),
  ],
  [
    "packages/para/core/skills/para-signer/SKILL.md",
    "../skills/para-signer/SKILL.md",
    (c) =>
      sliceBetween(c, "`Opts` fields:", "In React, `useParaMiden(", "SKILL.md"),
  ],
  [
    "CHANGELOG.md",
    "../../../../CHANGELOG.md",
    (c) => {
      const line = c
        .split("\n")
        .find(
          (entry) =>
            entry.startsWith("* [FIX][para]") &&
            entry.includes("/rpc.Api") &&
            entry.includes("noteTransportUrl")
        );
      assert.ok(line, "CHANGELOG.md: missing Para note transport entry");
      return line;
    },
  ],
]) {
  test(`${label} documents explicit noteTransportUrl requirement for proxied or relative endpoints`, () => {
    const content = fs.readFileSync(path.resolve(__dirname, relPath), "utf8");
    const section = extract(content);
    assert.match(section, /proxied|proxy/i);
    assert.match(section, /\/rpc\.Api/);
    assert.match(section, /noteTransportUrl/);
  });
}

for (const [label, relPath, extract] of [
  [
    "packages/para/core/src/types.ts",
    "../src/types.ts",
    (c) =>
      sliceBetween(
        c,
        "export interface MidenClientOpts",
        "export type MidenAccountStorageMode",
        "types.ts"
      ),
  ],
  [
    "packages/para/core/AGENTS.md",
    "../AGENTS.md",
    (c) =>
      sliceBetween(
        c,
        "The third argument is `Opts`:",
        "The rest of the public surface",
        "AGENTS.md"
      ),
  ],
  [
    "packages/para/core/skills/para-signer/SKILL.md",
    "../skills/para-signer/SKILL.md",
    (c) =>
      sliceBetween(c, "`Opts` fields:", "In React, `useParaMiden(", "SKILL.md"),
  ],
  [
    "CHANGELOG.md",
    "../../../../CHANGELOG.md",
    (c) => {
      const line = c
        .split("\n")
        .find(
          (entry) =>
            entry.startsWith("* [FEATURE][para]") &&
            entry.includes("proverUrl") &&
            entry.includes("storeName") &&
            entry.includes("autoSync")
        );
      assert.ok(
        line,
        "CHANGELOG.md: missing Para proverUrl/storeName/autoSync entry"
      );
      return line;
    },
  ],
]) {
  test(`${label} documents proverUrl, storeName, and autoSync accurately`, () => {
    const content = fs.readFileSync(path.resolve(__dirname, relPath), "utf8");
    const section = extract(content);
    assert.match(section, /proverUrl/);
    assert.match(section, /storeName/);
    assert.match(section, /autoSync/);
    assert.match(section, /MidenClientDB_/);
    assert.match(section, /external\s+keystore/i);
    assert.doesNotMatch(section, /dataDir/);
    assert.match(section, /accounts\.import/);
    assert.match(section, /pre-sync/i);
  });
}

test("packages/para/core/src/types.ts keeps backticked /rpc.Api and ClientOptions proverUrl type", () => {
  const content = fs.readFileSync(
    path.resolve(__dirname, "../src/types.ts"),
    "utf8"
  );
  assert.match(content, /`"\/rpc\.Api"`/);
  assert.match(content, /proverUrl\?:\s*ClientOptions\["proverUrl"\]/);
});
