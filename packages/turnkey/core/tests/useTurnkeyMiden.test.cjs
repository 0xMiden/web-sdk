const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("module");
const ts = require("typescript");
const React = require("react");
const renderer = require("react-test-renderer");

const { act } = renderer;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const flushPromises = () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/**
 * Loads useTurnkeyMiden with mocked dependencies.
 */
const loadUseTurnkeyMiden = (mocks) => {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "react") return React;
    if (request.startsWith("@miden-sdk/miden-sdk")) {
      return mocks["@miden-sdk/miden-sdk"];
    }
    if (request.startsWith("@miden-sdk/turnkey")) {
      return mocks["@miden-sdk/turnkey"];
    }
    if (request.startsWith("@turnkey/react-wallet-kit")) {
      return mocks["@turnkey/react-wallet-kit"];
    }
    if (request.startsWith("@turnkey/core")) return {};
    return originalLoad.apply(this, [request, parent, isMain]);
  };

  try {
    const filePath = path.resolve(
      __dirname,
      "../../react/src/useTurnkeyMiden.ts"
    );
    const source = fs.readFileSync(filePath, "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
      },
      fileName: filePath,
    });

    const compiledModule = new Module(filePath, module);
    compiledModule.filename = filePath;
    compiledModule.paths = Module._nodeModulePaths(path.dirname(filePath));
    compiledModule._compile(outputText, filePath);
    return {
      useTurnkeyMiden: compiledModule.exports.useTurnkeyMiden,
      restore: () => {
        Module._load = originalLoad;
      },
    };
  } catch (error) {
    Module._load = originalLoad;
    throw error;
  }
};

const renderHook = async (useTurnkeyMiden, args) => {
  let latest;
  const Harness = () => {
    latest = useTurnkeyMiden(...args);
    return null;
  };

  let testRenderer;
  await act(async () => {
    testRenderer = renderer.create(React.createElement(Harness));
    await flushPromises();
    await flushPromises();
  });

  return {
    getLatest: () => latest,
    rerender: async () => {
      await act(async () => {
        testRenderer.update(React.createElement(Harness));
        await flushPromises();
        await flushPromises();
      });
    },
    unmount: async () => {
      await act(async () => {
        testRenderer.unmount();
        await flushPromises();
      });
    },
  };
};

const evmAccount = {
  address: "0xabc",
  curve: "CURVE_SECP256K1",
  addressFormat: "ADDRESS_FORMAT_ETHEREUM",
  publicKey: "02" + "11".repeat(32),
};
const solanaAccount = {
  address: "So1ana",
  curve: "CURVE_ED25519",
  addressFormat: "ADDRESS_FORMAT_SOLANA",
  publicKey: "22".repeat(32),
};

const setup = () => {
  const state = {
    wallets: [
      {
        source: "embedded",
        accounts: [evmAccount],
      },
    ],
    httpClient: { id: "http" },
    session: { organizationId: "org-1", token: "token-1" },
  };

  const calls = [];
  const clients = [];
  const createMidenTurnkeyClient = async (config, opts) => {
    calls.push({ config, opts });
    const client = {
      id: `client-${calls.length}`,
      terminate: test.mock.fn(),
    };
    clients.push(client);
    return { client, accountId: `acc-${calls.length}` };
  };

  const mocks = {
    "@miden-sdk/miden-sdk": {
      AccountStorageMode: {
        public: () => ({ mode: "public" }),
        private: () => ({ mode: "private" }),
      },
    },
    "@miden-sdk/turnkey": { createMidenTurnkeyClient },
    "@turnkey/react-wallet-kit": {
      useTurnkey: () => ({
        wallets: state.wallets,
        httpClient: state.httpClient,
        session: state.session,
      }),
    },
  };

  return { state, calls, clients, mocks };
};

test("useTurnkeyMiden keeps its client when Turnkey refreshes the session", async () => {
  const { state, calls, clients, mocks } = setup();
  const { useTurnkeyMiden, restore } = loadUseTurnkeyMiden(mocks);

  try {
    const { getLatest, rerender, unmount } = await renderHook(useTurnkeyMiden, [
      "https://rpc.testnet.miden.io",
    ]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].config.organizationId, "org-1");
    assert.strictEqual(getLatest().client, clients[0]);
    assert.strictEqual(getLatest().accountId, "acc-1");

    // A session refresh hands back a new session object for the same
    // organization.
    state.session = { organizationId: "org-1", token: "token-2" };
    await rerender();

    assert.strictEqual(calls.length, 1);
    assert.strictEqual(clients[0].terminate.mock.callCount(), 0);
    assert.strictEqual(getLatest().client, clients[0]);
    assert.strictEqual(getLatest().accountId, "acc-1");

    await unmount();
  } finally {
    restore();
  }
});

test("useTurnkeyMiden rebuilds its client when the session's organization changes", async () => {
  const { state, calls, clients, mocks } = setup();
  const { useTurnkeyMiden, restore } = loadUseTurnkeyMiden(mocks);

  try {
    const { getLatest, rerender, unmount } = await renderHook(useTurnkeyMiden, [
      "https://rpc.testnet.miden.io",
    ]);
    assert.strictEqual(calls.length, 1);

    state.session = { organizationId: "org-2", token: "token-2" };
    await rerender();

    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].config.organizationId, "org-2");
    assert.strictEqual(clients[0].terminate.mock.callCount(), 1);
    assert.strictEqual(getLatest().client, clients[1]);
    assert.strictEqual(getLatest().accountId, "acc-2");

    await unmount();
  } finally {
    restore();
  }
});

test("useTurnkeyMiden skips accounts whose key cannot back a Miden account", async () => {
  const bitcoinAccount = {
    ...evmAccount,
    address: "bc1q",
    addressFormat: "ADDRESS_FORMAT_BITCOIN_MAINNET_P2WPKH",
  };
  const embedded = (...accounts) => ({ source: "embedded", accounts });
  const cases = [
    ["Solana first", [embedded(solanaAccount, evmAccount)], evmAccount],
    [
      "Solana-only first wallet",
      [embedded(solanaAccount), embedded(evmAccount)],
      evmAccount,
    ],
    // Any secp256k1 key works, so the first one stays selected: picking the
    // Ethereum account instead would move the user to another Miden account.
    [
      "secp256k1 account of another chain first",
      [embedded(bitcoinAccount, evmAccount)],
      bitcoinAccount,
    ],
  ];

  for (const [name, wallets, expected] of cases) {
    const { state, calls, clients, mocks } = setup();
    state.wallets = wallets;
    const { useTurnkeyMiden, restore } = loadUseTurnkeyMiden(mocks);

    try {
      const { getLatest, unmount } = await renderHook(useTurnkeyMiden, [
        "https://rpc.testnet.miden.io",
      ]);
      assert.strictEqual(calls.length, 1, name);
      assert.strictEqual(calls[0].config.account, expected, name);
      assert.strictEqual(getLatest().client, clients[0], name);
      await unmount();
    } finally {
      restore();
    }
  }
});

test("useTurnkeyMiden warns and builds no client without a secp256k1 account", async () => {
  const { state, calls, mocks } = setup();
  state.wallets = [{ source: "embedded", accounts: [solanaAccount] }];
  const { useTurnkeyMiden, restore } = loadUseTurnkeyMiden(mocks);
  const warn = test.mock.method(console, "warn", () => {});

  try {
    const { getLatest, unmount } = await renderHook(useTurnkeyMiden, [
      "https://rpc.testnet.miden.io",
    ]);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(getLatest().client, null);
    assert.match(warn.mock.calls[0].arguments[0], /secp256k1/);
    await unmount();
  } finally {
    warn.mock.restore();
    restore();
  }
});

test("useTurnkeyMiden skips wallets with missing accounts and nullish entries", async () => {
  const cases = [
    [
      "missing accounts before embedded evmAccount",
      [{ source: "embedded" }, { source: "embedded", accounts: [evmAccount] }],
      evmAccount,
    ],
    [
      "nullish account entries before evmAccount",
      [{ source: "embedded", accounts: [null, undefined, evmAccount] }],
      evmAccount,
    ],
  ];

  for (const [name, wallets, expected] of cases) {
    const { state, calls, clients, mocks } = setup();
    state.wallets = wallets;
    const { useTurnkeyMiden, restore } = loadUseTurnkeyMiden(mocks);

    try {
      const { getLatest, unmount } = await renderHook(useTurnkeyMiden, [
        "https://rpc.testnet.miden.io",
      ]);
      assert.strictEqual(calls.length, 1, name);
      assert.strictEqual(calls[0].config.account, expected, name);
      assert.strictEqual(getLatest().client, clients[0], name);
      await unmount();
    } finally {
      restore();
    }
  }

  const { state, calls, mocks } = setup();
  state.wallets = [{ source: "embedded" }];
  const { useTurnkeyMiden, restore } = loadUseTurnkeyMiden(mocks);
  const warn = test.mock.method(console, "warn", () => {});

  try {
    const { getLatest, unmount } = await renderHook(useTurnkeyMiden, [
      "https://rpc.testnet.miden.io",
    ]);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(getLatest().client, null);
    assert.strictEqual(getLatest().accountId, null);
    assert.match(warn.mock.calls[0].arguments[0], /secp256k1/);
    await unmount();
  } finally {
    warn.mock.restore();
    restore();
  }
});

test("useTurnkeyMiden terminates client and resets state when secp256k1 account disappears", async () => {
  const { state, calls, clients, mocks } = setup();
  const { useTurnkeyMiden, restore } = loadUseTurnkeyMiden(mocks);
  const warn = test.mock.method(console, "warn", () => {});

  try {
    const { getLatest, rerender, unmount } = await renderHook(useTurnkeyMiden, [
      "https://rpc.testnet.miden.io",
    ]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(getLatest().client, clients[0]);
    assert.strictEqual(getLatest().accountId, "acc-1");

    state.wallets = [{ source: "embedded", accounts: [solanaAccount] }];
    await rerender();

    assert.strictEqual(calls.length, 1);
    assert.strictEqual(clients[0].terminate.mock.callCount(), 1);
    assert.strictEqual(getLatest().client, null);
    assert.strictEqual(getLatest().accountId, null);
    assert.match(warn.mock.calls[0].arguments[0], /secp256k1/);
    await unmount();
  } finally {
    warn.mock.restore();
    restore();
  }
});

test("useTurnkeyMiden keeps its client when Turnkey refreshes the wallet list", async () => {
  const { state, calls, clients, mocks } = setup();
  const { useTurnkeyMiden, restore } = loadUseTurnkeyMiden(mocks);

  try {
    const { getLatest, rerender, unmount } = await renderHook(useTurnkeyMiden, [
      "https://rpc.testnet.miden.io",
    ]);
    assert.strictEqual(calls.length, 1);

    // A refresh fetches every wallet again, so all the objects are new. It
    // also adds what was connected or created in the meantime.
    state.wallets = [
      { source: "connected", accounts: [{ ...evmAccount, address: "0xmm" }] },
      ...structuredClone(state.wallets),
      { source: "embedded", accounts: [{ ...evmAccount, address: "0xnew" }] },
    ];
    await rerender();

    assert.strictEqual(calls.length, 1);
    assert.strictEqual(clients[0].terminate.mock.callCount(), 0);
    assert.strictEqual(getLatest().client, clients[0]);
    assert.strictEqual(getLatest().accountId, "acc-1");
    assert.strictEqual(getLatest().embeddedWallets.length, 2);

    await unmount();
    assert.strictEqual(clients[0].terminate.mock.callCount(), 1);
  } finally {
    restore();
  }
});

test("useTurnkeyMiden rebuilds its client when the wallet account changes", async () => {
  const { state, calls, clients, mocks } = setup();
  const { useTurnkeyMiden, restore } = loadUseTurnkeyMiden(mocks);

  try {
    const { getLatest, rerender, unmount } = await renderHook(useTurnkeyMiden, [
      "https://rpc.testnet.miden.io",
    ]);
    assert.strictEqual(getLatest().accountId, "acc-1");

    const addressOnlyAccount = {
      ...evmAccount,
      address: "0xdef",
    };
    state.wallets = [{ source: "embedded", accounts: [addressOnlyAccount] }];
    await rerender();

    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].config.account, addressOnlyAccount);
    assert.strictEqual(clients[0].terminate.mock.callCount(), 1);
    assert.strictEqual(getLatest().client, clients[1]);
    assert.strictEqual(getLatest().accountId, "acc-2");

    const publicKeyOnlyAccount = {
      ...addressOnlyAccount,
      publicKey: "03" + "33".repeat(32),
    };
    state.wallets = [{ source: "embedded", accounts: [publicKeyOnlyAccount] }];
    await rerender();

    assert.strictEqual(calls.length, 3);
    assert.strictEqual(calls[2].config.account, publicKeyOnlyAccount);
    assert.strictEqual(clients[1].terminate.mock.callCount(), 1);
    assert.strictEqual(getLatest().client, clients[2]);
    assert.strictEqual(getLatest().accountId, "acc-3");

    // Turnkey empties the list on logout.
    state.wallets = [];
    await rerender();

    assert.strictEqual(calls.length, 3);
    assert.strictEqual(clients[2].terminate.mock.callCount(), 1);
    assert.strictEqual(getLatest().client, null);
    assert.strictEqual(getLatest().accountId, null);

    await unmount();
  } finally {
    restore();
  }
});

test("useTurnkeyMiden serializes overlapping client setups", async () => {
  const { state, calls, clients, mocks } = setup();
  const deferreds = [];
  mocks["@miden-sdk/turnkey"].createMidenTurnkeyClient = (config, opts) => {
    calls.push({ config, opts });
    const client = {
      id: `client-${calls.length}`,
      terminate: test.mock.fn(),
    };
    clients.push(client);
    const accountId = `acc-${calls.length}`;
    return new Promise((resolve) => {
      deferreds.push(() => resolve({ client, accountId }));
    });
  };
  const { useTurnkeyMiden, restore } = loadUseTurnkeyMiden(mocks);

  try {
    const { getLatest, rerender, unmount } = await renderHook(useTurnkeyMiden, [
      "https://rpc.testnet.miden.io",
    ]);
    assert.strictEqual(calls.length, 1);

    state.session = { organizationId: "org-2", token: "token-2" };
    await rerender();

    // The replacement setup waits until the superseded call finishes and
    // terminates its client.
    assert.strictEqual(calls.length, 1);

    // Superseding org-2 before org-1 settles skips org-2 altogether.
    state.session = { organizationId: "org-3", token: "token-3" };
    await rerender();
    assert.strictEqual(calls.length, 1);

    await act(async () => {
      deferreds[0]();
      await flushPromises();
      await flushPromises();
    });

    assert.strictEqual(clients[0].terminate.mock.callCount(), 1);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].config.organizationId, "org-3");

    await act(async () => {
      deferreds[1]();
      await flushPromises();
      await flushPromises();
    });

    assert.strictEqual(getLatest().client, clients[1]);
    assert.strictEqual(getLatest().accountId, "acc-2");

    await unmount();
    assert.strictEqual(clients[1].terminate.mock.callCount(), 1);
  } finally {
    restore();
  }
});

test("useTurnkeyMiden recovers from a rejected client setup", async () => {
  const { state, calls, clients, mocks } = setup();
  mocks["@miden-sdk/turnkey"].createMidenTurnkeyClient = async (
    config,
    opts
  ) => {
    calls.push({ config, opts });
    if (calls.length === 1) {
      clients.push(null);
      throw new Error("boom");
    }
    const client = {
      id: `client-${calls.length}`,
      terminate: test.mock.fn(),
    };
    clients.push(client);
    return { client, accountId: `acc-${calls.length}` };
  };
  const { useTurnkeyMiden, restore } = loadUseTurnkeyMiden(mocks);
  const errorMock = test.mock.method(console, "error", () => {});

  try {
    const { getLatest, rerender, unmount } = await renderHook(useTurnkeyMiden, [
      "https://rpc.testnet.miden.io",
    ]);
    assert.strictEqual(calls.length, 1);
    const loadErrors = errorMock.mock.calls.filter((call) =>
      /Failed to load Miden client/.test(String(call.arguments[0]))
    );
    assert.strictEqual(loadErrors.length, 1);
    assert.strictEqual(getLatest().client, null);

    state.session = { organizationId: "org-2", token: "token-2" };
    await rerender();

    assert.strictEqual(calls.length, 2);
    assert.strictEqual(getLatest().client, clients[1]);
    assert.strictEqual(getLatest().accountId, "acc-2");

    await unmount();
  } finally {
    errorMock.mock.restore();
    restore();
  }
});

test("useTurnkeyMiden syncs accountRef in a preceding commit effect", () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../react/src/useTurnkeyMiden.ts"),
    "utf8"
  );
  assert.doesNotMatch(source, /\buseLayoutEffect\b/);
  const syncEffect =
    /useEffect\(\(\) => \{\s*accountRef\.current = account;\s*\}, \[account\]\);/;
  const syncMatch = syncEffect.exec(source);
  assert.ok(syncMatch, "expected accountRef sync useEffect");
  const clientEffectIndex = source.indexOf(
    "useEffect(() => {",
    syncMatch.index + 1
  );
  assert.ok(
    clientEffectIndex > syncMatch.index,
    "expected accountRef sync effect before client effect"
  );
  const withoutSync = source.replace(syncEffect, "");
  assert.doesNotMatch(withoutSync, /accountRef\.current\s*=/);
});

test("make test runs the useTurnkeyMiden regression suite", () => {
  const makefile = fs.readFileSync(
    path.resolve(__dirname, "../../../../Makefile"),
    "utf8"
  );
  const target = /^test:[^\n]*\n((?:\t[^\n]*\n)*)/m.exec(makefile);
  assert.match(
    target?.[1] ?? "",
    /^\tnode --test .*\bpackages\/turnkey\/core\/tests\/useTurnkeyMiden\.test\.cjs(?:\s|$)/m
  );
});
