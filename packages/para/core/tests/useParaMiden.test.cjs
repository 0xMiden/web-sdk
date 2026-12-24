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

const loadUseParaMiden = (mocks = {}) => {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (mocks[request]) return mocks[request];
    if (request.startsWith("@miden-sdk/miden-sdk")) {
      return mocks["@miden-sdk/miden-sdk"];
    }
    if (request.startsWith("@miden-sdk/para")) {
      return mocks["@miden-sdk/para"];
    }
    if (request.startsWith("@getpara/react-sdk-lite")) {
      return mocks["@getpara/react-sdk-lite"];
    }
    return originalLoad.apply(this, [request, parent, isMain]);
  };

  try {
    const filePath = path.resolve(__dirname, "../../react/src/useParaMiden.ts");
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
      useParaMiden: compiledModule.exports.useParaMiden,
      restore: () => {
        Module._load = originalLoad;
      },
    };
  } catch (error) {
    Module._load = originalLoad;
    throw error;
  }
};

const renderHook = async (useParaMiden, args) => {
  let latest;
  const renders = [];
  const Harness = ({ hookArgs }) => {
    latest = useParaMiden(...hookArgs);
    renders.push(latest);
    return null;
  };

  let testRenderer;
  await act(async () => {
    testRenderer = renderer.create(
      React.createElement(Harness, { hookArgs: args })
    );
    await flushPromises();
    await flushPromises();
  });

  const rerender = async (nextArgs) => {
    await act(async () => {
      testRenderer.update(React.createElement(Harness, { hookArgs: nextArgs }));
      await flushPromises();
      await flushPromises();
    });
  };

  const unmount = async () => {
    await act(async () => {
      testRenderer.unmount();
      await flushPromises();
    });
  };

  return {
    getLatest: () => latest,
    getRenders: () => renders,
    rerender,
    unmount,
  };
};

const createClientFactory = ({ mode = "resolve", error, events } = {}) => {
  const calls = [];
  const clients = [];
  const pending = [];
  let currentMode = mode;
  let currentError = error;

  const createParaMidenClient = (...args) => {
    calls.push(args);
    const walletId = args[1]?.[0]?.id ?? "default";
    if (events) events.push(`start:${walletId}`);
    if (currentMode === "reject") {
      return Promise.reject(currentError ?? new Error("create failed"));
    }
    const client = {
      id: `client-${walletId}`,
      terminate: test.mock.fn(() => {
        if (events) events.push(`terminate:${walletId}`);
      }),
    };
    clients.push(client);
    const result = { client, accountId: `acc-${walletId}` };
    if (currentMode === "defer") {
      return new Promise((resolve, reject) => {
        pending.push({
          args,
          client,
          resolve: () => resolve(result),
          reject,
        });
      });
    }
    return Promise.resolve(result);
  };

  return {
    createParaMidenClient,
    calls,
    clients,
    pending,
    setMode: (nextMode, nextError) => {
      currentMode = nextMode;
      currentError = nextError;
    },
  };
};

const buildMocks = (state, factory) => ({
  "@getpara/react-sdk-lite": {
    useClient: () => state.para,
    useAccount: () => ({
      isConnected: state.isConnected,
      embedded: { wallets: state.wallets },
    }),
  },
  "@miden-sdk/para": {
    createParaMidenClient: factory.createParaMidenClient,
  },
  "@miden-sdk/miden-sdk": {},
});

test("useParaMiden returns defaults when disconnected", async () => {
  const state = {
    para: null,
    isConnected: false,
    wallets: [],
  };
  const factory = createClientFactory();
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );

  try {
    const { getLatest } = await renderHook(useParaMiden, [
      "https://rpc.testnet.miden.io",
      "public",
    ]);

    assert.strictEqual(factory.calls.length, 0);
    const latest = getLatest();
    assert.strictEqual(latest.client, null);
    assert.strictEqual(latest.accountId, "");
    assert.strictEqual(latest.error, "");
    assert.deepEqual(latest.evmWallets, []);
  } finally {
    restore();
  }
});

test("useParaMiden filters EVM wallets and forwards options", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [
      { id: "evm-1", type: "EVM" },
      { id: "sol-1", type: "SOLANA" },
    ],
  };
  const factory = createClientFactory();
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  const opts = {
    accountSeed: "seed",
    noteTransportUrl: "https://transport.miden.io",
  };
  const confirmStep = test.mock.fn();

  try {
    const { getLatest } = await renderHook(useParaMiden, [
      "https://rpc.testnet.miden.io",
      "private",
      opts,
      false,
      confirmStep,
    ]);

    assert.strictEqual(factory.calls.length, 1);
    const [paraArg, walletsArg, optsArg, showSigningModalArg, confirmArg] =
      factory.calls[0];
    assert.strictEqual(paraArg, state.para);
    assert.strictEqual(walletsArg.length, 1);
    assert.strictEqual(walletsArg[0].id, "evm-1");
    assert.strictEqual(optsArg.endpoint, "https://rpc.testnet.miden.io");
    assert.strictEqual(optsArg.storageMode, "private");
    assert.strictEqual(optsArg.accountSeed, "seed");
    assert.strictEqual(optsArg.noteTransportUrl, "https://transport.miden.io");
    assert.strictEqual(showSigningModalArg, false);
    assert.strictEqual(typeof confirmArg, "function");
    const summary = { inputNotes: [], outputNotes: [] };
    await confirmArg(summary);
    assert.strictEqual(confirmStep.mock.callCount(), 1);
    assert.strictEqual(confirmStep.mock.calls[0].arguments[0], summary);

    const latest = getLatest();
    assert.strictEqual(latest.client, factory.clients[0]);
    assert.strictEqual(latest.accountId, "acc-evm-1");
  } finally {
    restore();
  }
});

test("useParaMiden surfaces createParaMidenClient failures", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-1", type: "EVM" }],
  };
  const factory = createClientFactory({
    mode: "reject",
    error: new Error("no evm wallets"),
  });
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );

  try {
    const { getLatest } = await renderHook(useParaMiden, [
      "https://rpc.testnet.miden.io",
      "public",
    ]);
    await flushPromises();
    await flushPromises();
    const latest = getLatest();
    assert.strictEqual(factory.calls.length, 1);
    assert.strictEqual(latest.accountId, "");
    assert.strictEqual(latest.error, "no evm wallets");
  } finally {
    restore();
  }
});

test("useParaMiden does not recreate client once initialized", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-1", type: "EVM" }],
  };
  const factory = createClientFactory();
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );

  try {
    const { rerender } = await renderHook(useParaMiden, [
      "https://rpc.testnet.miden.io",
      "public",
    ]);

    assert.strictEqual(factory.calls.length, 1);
    await rerender(["https://rpc.testnet.miden.io", "public"]);
    assert.strictEqual(factory.calls.length, 1);
  } finally {
    restore();
  }
});

test("useParaMiden terminates a client created after unmount and never stores it", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-1", type: "EVM" }],
  };
  const factory = createClientFactory({ mode: "defer" });
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );

  try {
    const { getLatest, unmount } = await renderHook(useParaMiden, [
      "https://rpc.testnet.miden.io",
      "public",
    ]);
    assert.strictEqual(factory.calls.length, 1);
    await unmount();

    factory.pending[0].resolve();
    await flushPromises();
    await flushPromises();

    assert.strictEqual(factory.clients[0].terminate.mock.callCount(), 1);
    assert.strictEqual(getLatest().client, null);
    assert.strictEqual(getLatest().accountId, "");
  } finally {
    restore();
  }
});

test("useParaMiden drops the client on logout and rebuilds it for the next Para user", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-a", type: "EVM" }],
  };
  const factory = createClientFactory();
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  const args = ["https://rpc.testnet.miden.io", "public"];

  try {
    const { getLatest, rerender } = await renderHook(useParaMiden, args);
    assert.strictEqual(getLatest().client.id, "client-evm-a");
    assert.strictEqual(getLatest().accountId, "acc-evm-a");

    state.isConnected = false;
    state.wallets = [];
    await rerender(args);
    assert.strictEqual(getLatest().client, null);
    assert.strictEqual(getLatest().accountId, "");
    assert.strictEqual(factory.clients[0].terminate.mock.callCount(), 1);

    state.isConnected = true;
    state.wallets = [{ id: "evm-b", type: "EVM" }];
    await rerender(args);
    assert.strictEqual(factory.calls.length, 2);
    assert.strictEqual(factory.calls[1][1][0].id, "evm-b");
    assert.strictEqual(getLatest().client.id, "client-evm-b");
    assert.strictEqual(getLatest().accountId, "acc-evm-b");
  } finally {
    restore();
  }
});

test("useParaMiden rebuilds the client when the Para wallet changes without a logout", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-a", type: "EVM" }],
  };
  const factory = createClientFactory();
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  const args = ["https://rpc.testnet.miden.io", "public"];

  try {
    const { getLatest, rerender } = await renderHook(useParaMiden, args);
    assert.strictEqual(getLatest().accountId, "acc-evm-a");

    state.wallets = [{ id: "evm-b", type: "EVM" }];
    await rerender(args);
    assert.strictEqual(factory.calls.length, 2);
    assert.strictEqual(factory.clients[0].terminate.mock.callCount(), 1);
    assert.strictEqual(getLatest().client.id, "client-evm-b");
    assert.strictEqual(getLatest().accountId, "acc-evm-b");
  } finally {
    restore();
  }
});

test("useParaMiden clears error on logout after failed setup and before next attempt", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-a", type: "EVM" }],
  };
  const factory = createClientFactory({
    mode: "reject",
    error: new Error("no evm wallets"),
  });
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  const args = ["https://rpc.testnet.miden.io", "public"];

  try {
    const { getLatest, rerender } = await renderHook(useParaMiden, args);
    assert.strictEqual(getLatest().error, "no evm wallets");
    assert.strictEqual(getLatest().client, null);

    state.isConnected = false;
    state.wallets = [];
    await rerender(args);
    assert.strictEqual(getLatest().error, "");
    assert.strictEqual(getLatest().accountId, "");
    assert.strictEqual(getLatest().client, null);

    factory.setMode("defer");
    state.isConnected = true;
    state.wallets = [{ id: "evm-b", type: "EVM" }];
    await rerender(args);
    assert.strictEqual(getLatest().error, "");
    factory.pending[0].resolve();
    await flushPromises();
    await flushPromises();
    assert.strictEqual(getLatest().client.id, "client-evm-b");
  } finally {
    restore();
  }
});

test("useParaMiden terminates an initialized client on unmount", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-a", type: "EVM" }],
  };
  const factory = createClientFactory();
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );

  try {
    const { getLatest, unmount } = await renderHook(useParaMiden, [
      "https://rpc.testnet.miden.io",
      "public",
    ]);
    assert.strictEqual(getLatest().client, factory.clients[0]);
    assert.strictEqual(factory.clients[0].terminate.mock.callCount(), 0);

    await unmount();
    assert.strictEqual(factory.clients[0].terminate.mock.callCount(), 1);
  } finally {
    restore();
  }
});

test("useParaMiden preserves resolved and pending clients across same-id reference churn", async () => {
  const state = {
    para: { id: "para-1" },
    isConnected: true,
    wallets: [{ id: "evm-a", type: "EVM" }],
  };
  const factory = createClientFactory({ mode: "defer" });
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  const confirmA = test.mock.fn();
  const confirmB = test.mock.fn();

  try {
    const { getLatest, rerender } = await renderHook(useParaMiden, [
      "https://rpc.testnet.miden.io",
      "public",
      { accountSeed: "s" },
      true,
      confirmA,
    ]);
    assert.strictEqual(factory.calls.length, 1);

    state.wallets = [
      { id: "evm-a", type: "EVM" },
      { id: "sol-1", type: "SOLANA" },
    ];
    state.para = { id: "para-2" };
    await rerender([
      "https://rpc.testnet.miden.io",
      "public",
      { accountSeed: "s" },
      true,
      confirmB,
    ]);
    assert.strictEqual(factory.calls.length, 1);

    factory.pending[0].resolve();
    await flushPromises();
    await flushPromises();
    assert.strictEqual(getLatest().client, factory.clients[0]);

    state.wallets = [{ id: "evm-a", type: "EVM" }];
    await rerender([
      "https://rpc.testnet.miden.io",
      "public",
      { accountSeed: "s" },
      true,
      confirmB,
    ]);
    assert.strictEqual(factory.calls.length, 1);
    assert.strictEqual(factory.clients[0].terminate.mock.callCount(), 0);

    const summary = { inputNotes: [], outputNotes: [] };
    await factory.calls[0][4](summary);
    assert.strictEqual(confirmA.mock.callCount(), 0);
    assert.strictEqual(confirmB.mock.callCount(), 1);
  } finally {
    restore();
  }
});

test("useParaMiden rebuilds and terminates prior client when config changes", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-a", type: "EVM" }],
  };
  const factory = createClientFactory();
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );

  try {
    const { getLatest, rerender } = await renderHook(useParaMiden, [
      "https://rpc.testnet.miden.io",
      "public",
      { accountSeed: "s1", noteTransportUrl: "https://t1.miden.io" },
      true,
    ]);
    assert.strictEqual(factory.calls.length, 1);

    await rerender([
      "https://rpc.devnet.miden.io",
      "public",
      { accountSeed: "s1", noteTransportUrl: "https://t1.miden.io" },
      true,
    ]);
    assert.strictEqual(factory.calls.length, 2);
    assert.strictEqual(factory.clients[0].terminate.mock.callCount(), 1);
    assert.strictEqual(
      factory.calls[1][2].endpoint,
      "https://rpc.devnet.miden.io"
    );
    assert.strictEqual(getLatest().client, factory.clients[1]);

    await rerender([
      "https://rpc.devnet.miden.io",
      "private",
      { accountSeed: "s1", noteTransportUrl: "https://t1.miden.io" },
      true,
    ]);
    assert.strictEqual(factory.calls.length, 3);
    assert.strictEqual(factory.clients[1].terminate.mock.callCount(), 1);
    assert.strictEqual(factory.calls[2][2].storageMode, "private");

    await rerender([
      "https://rpc.devnet.miden.io",
      "private",
      { accountSeed: "s2", noteTransportUrl: "https://t1.miden.io" },
      false,
    ]);
    assert.strictEqual(factory.calls.length, 4);
    assert.strictEqual(factory.clients[2].terminate.mock.callCount(), 1);
    assert.strictEqual(factory.calls[3][2].accountSeed, "s2");
    assert.strictEqual(factory.calls[3][3], false);
  } finally {
    restore();
  }
});

test("useParaMiden serializes setup when wallet switches while createParaMidenClient is pending", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-a", type: "EVM" }],
  };
  const events = [];
  const factory = createClientFactory({ mode: "defer", events });
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  const args = ["https://rpc.testnet.miden.io", "public"];

  try {
    const { getLatest, rerender } = await renderHook(useParaMiden, args);
    assert.strictEqual(factory.calls.length, 1);
    assert.deepEqual(events, ["start:evm-a"]);

    state.wallets = [{ id: "evm-b", type: "EVM" }];
    await rerender(args);
    assert.strictEqual(factory.calls.length, 1);
    assert.strictEqual(getLatest().client, null);

    factory.pending[0].resolve();
    await flushPromises();
    await flushPromises();
    assert.strictEqual(factory.clients[0].terminate.mock.callCount(), 1);
    assert.strictEqual(factory.calls.length, 2);
    assert.deepEqual(events, ["start:evm-a", "terminate:evm-a", "start:evm-b"]);
    assert.strictEqual(getLatest().client, null);

    factory.pending[1].resolve();
    await flushPromises();
    await flushPromises();
    assert.strictEqual(getLatest().client.id, "client-evm-b");
    assert.strictEqual(getLatest().accountId, "acc-evm-b");
  } finally {
    restore();
  }
});

test("useParaMiden gates stale client, accountId, and error on the transition render before effects run", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-a", type: "EVM" }],
  };
  const factory = createClientFactory();
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  const args = [
    "https://rpc.testnet.miden.io",
    "public",
    {
      accountSeed: "s1",
      noteTransportUrl: "https://t1.miden.io",
      nodeTransportUrl: "https://n1.miden.io",
      seed: "seed-1",
    },
    true,
  ];

  try {
    const { getLatest, getRenders, rerender } = await renderHook(
      useParaMiden,
      args
    );
    assert.strictEqual(getLatest().client.id, "client-evm-a");
    assert.strictEqual(getLatest().accountId, "acc-evm-a");

    // Wallet change transition render must expose null client and empty accountId immediately.
    let before = getRenders().length;
    state.wallets = [{ id: "evm-b", type: "EVM" }];
    await rerender(args);
    let transition = getRenders()[before];
    assert.strictEqual(transition.client, null);
    assert.strictEqual(transition.accountId, "");
    assert.strictEqual(getLatest().client.id, "client-evm-b");

    // Config changes (nodeUrl, noteTransportUrl, nodeTransportUrl, seed, customSignConfirmStep presence)
    // must gate transition render immediately and trigger rebuilds.
    before = getRenders().length;
    await rerender([
      "https://rpc.devnet.miden.io",
      "public",
      {
        accountSeed: "s1",
        noteTransportUrl: "https://t2.miden.io",
        nodeTransportUrl: "https://n2.miden.io",
        seed: "seed-2",
      },
      true,
      () => {},
    ]);
    transition = getRenders()[before];
    assert.strictEqual(transition.client, null);
    assert.strictEqual(transition.accountId, "");
    assert.strictEqual(factory.calls.length, 3);
    assert.strictEqual(
      factory.calls[2][2].noteTransportUrl,
      "https://t2.miden.io"
    );
    assert.strictEqual(
      factory.calls[2][2].nodeTransportUrl,
      "https://n2.miden.io"
    );
    assert.strictEqual(factory.calls[2][2].seed, "seed-2");
    assert.strictEqual(typeof factory.calls[2][4], "function");

    // Toggling customSignConfirmStep back to undefined also invalidates and rebuilds.
    before = getRenders().length;
    await rerender([
      "https://rpc.devnet.miden.io",
      "public",
      {
        accountSeed: "s1",
        noteTransportUrl: "https://t2.miden.io",
        nodeTransportUrl: "https://n2.miden.io",
        seed: "seed-2",
      },
      true,
    ]);
    transition = getRenders()[before];
    assert.strictEqual(transition.client, null);
    assert.strictEqual(factory.calls.length, 4);
    assert.strictEqual(factory.calls[3][4], undefined);

    // Logout transition render must gate client and accountId immediately.
    before = getRenders().length;
    state.isConnected = false;
    state.wallets = [];
    await rerender(args);
    transition = getRenders()[before];
    assert.strictEqual(transition.client, null);
    assert.strictEqual(transition.accountId, "");

    // Failed setup -> logout transition render must clear error immediately.
    factory.setMode("reject", new Error("boom"));
    state.isConnected = true;
    state.wallets = [{ id: "evm-c", type: "EVM" }];
    await rerender(args);
    assert.strictEqual(getLatest().error, "boom");

    before = getRenders().length;
    state.isConnected = false;
    state.wallets = [];
    await rerender(args);
    transition = getRenders()[before];
    assert.strictEqual(transition.error, "");
    assert.strictEqual(transition.client, null);
    assert.strictEqual(transition.accountId, "");
  } finally {
    restore();
  }
});

test("useParaMiden does not expose terminated client on A -> B (pending) -> A transition", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-a", type: "EVM" }],
  };
  const factory = createClientFactory({ mode: "defer" });
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  const args = ["https://rpc.testnet.miden.io", "public"];

  try {
    const { getLatest, getRenders, rerender } = await renderHook(
      useParaMiden,
      args
    );
    factory.pending[0].resolve();
    await flushPromises();
    await flushPromises();
    assert.strictEqual(getLatest().client.id, "client-evm-a");

    // Switch A -> B while B is pending; A is terminated.
    state.wallets = [{ id: "evm-b", type: "EVM" }];
    await rerender(args);
    assert.strictEqual(factory.clients[0].terminate.mock.callCount(), 1);
    assert.strictEqual(getLatest().client, null);

    // Switch back B -> A while B is still pending; must never expose terminated client A.
    const before = getRenders().length;
    state.wallets = [{ id: "evm-a", type: "EVM" }];
    await rerender(args);
    assert.strictEqual(getRenders()[before].client, null);
    assert.strictEqual(getLatest().client, null);
    assert.strictEqual(getLatest().accountId, "");

    // Resolve B (superseded and terminated), then resolve the fresh A setup.
    factory.pending[1].resolve();
    await flushPromises();
    await flushPromises();
    assert.strictEqual(factory.clients[1].terminate.mock.callCount(), 1);

    factory.pending[2].resolve();
    await flushPromises();
    await flushPromises();
    assert.strictEqual(getLatest().client.id, "client-evm-a");
    assert.strictEqual(getLatest().client !== factory.clients[0], true);
  } finally {
    restore();
  }
});

test("useParaMiden ignores the values of a render that React did not commit", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-1", type: "EVM" }],
  };
  const factory = createClientFactory();
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  const steps = [];
  const rendered = [];
  let resume;
  let resumed = false;
  const suspended = new Promise((resolve) => {
    resume = () => {
      resumed = true;
      resolve();
    };
  });
  const Harness = ({ step, suspend }) => {
    useParaMiden("https://rpc.testnet.miden.io", "public", {}, true, () => {
      steps.push(step);
    });
    rendered.push(step);
    if (suspend && !resumed) throw suspended;
    return step;
  };
  const tree = (props) =>
    React.createElement(
      React.Suspense,
      { fallback: "loading" },
      React.createElement(Harness, props)
    );

  let testRenderer;
  try {
    await act(async () => {
      testRenderer = renderer.create(tree({ step: "committed" }), {
        unstable_isConcurrent: true,
      });
      await flushPromises();
    });
    const confirmStep = factory.calls[0][4];
    const summary = { inputNotes: [], outputNotes: [] };

    // The transition renders the hook with the next step, then suspends, so
    // the committed step stays on screen.
    await act(async () => {
      React.startTransition(() => {
        testRenderer.update(tree({ step: "next", suspend: true }));
      });
      await flushPromises();
    });
    assert.ok(rendered.includes("next"));
    assert.strictEqual(testRenderer.toJSON(), "committed");
    await confirmStep(summary);
    assert.deepStrictEqual(steps, ["committed"]);

    await act(async () => {
      resume();
      await flushPromises();
    });
    assert.strictEqual(testRenderer.toJSON(), "next");
    await confirmStep(summary);
    assert.deepStrictEqual(steps, ["committed", "next"]);
    assert.strictEqual(factory.calls.length, 1);
  } finally {
    if (testRenderer) {
      await act(async () => testRenderer.unmount());
    }
    restore();
  }
});

test("useParaMiden ignores uncommitted para, evmWallets, and opts in a queued setup", async () => {
  const committedPara = { id: "para-committed" };
  const uncommittedPara = { id: "para-uncommitted" };
  const walletA = [{ id: "evm-a", type: "EVM", marker: "init" }];
  const committedWallets = [{ id: "evm-b", type: "EVM", marker: "committed" }];
  const uncommittedWallets = [
    { id: "evm-b", type: "EVM", marker: "uncommitted" },
  ];
  const committedOpts = { accountSeed: "s1", marker: "committed" };
  const uncommittedOpts = { accountSeed: "s1", marker: "uncommitted" };

  const state = {
    para: committedPara,
    isConnected: true,
    wallets: walletA,
  };
  const factory = createClientFactory({ mode: "defer" });
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  const rendered = [];
  let resume;
  let resumed = false;
  const suspended = new Promise((resolve) => {
    resume = () => {
      resumed = true;
      resolve();
    };
  });
  const Harness = ({ para, wallets, opts, step, suspend }) => {
    state.para = para;
    state.wallets = wallets;
    useParaMiden("https://rpc.testnet.miden.io", "public", opts, true);
    rendered.push(step);
    if (suspend && !resumed) throw suspended;
    return step;
  };
  const tree = (props) =>
    React.createElement(
      React.Suspense,
      { fallback: "loading" },
      React.createElement(Harness, props)
    );

  let testRenderer;
  try {
    await act(async () => {
      testRenderer = renderer.create(
        tree({
          para: committedPara,
          wallets: walletA,
          opts: committedOpts,
          step: "init",
        }),
        { unstable_isConcurrent: true }
      );
      await flushPromises();
    });
    assert.strictEqual(factory.calls.length, 1);

    // Commit a wallet switch so evm-b setup is queued behind pending evm-a.
    await act(async () => {
      testRenderer.update(
        tree({
          para: committedPara,
          wallets: committedWallets,
          opts: committedOpts,
          step: "committed",
        })
      );
      await flushPromises();
    });
    assert.strictEqual(factory.calls.length, 1);

    // Suspend a transition with the same activeKey but uncommitted ref values.
    await act(async () => {
      React.startTransition(() => {
        testRenderer.update(
          tree({
            para: uncommittedPara,
            wallets: uncommittedWallets,
            opts: uncommittedOpts,
            step: "next",
            suspend: true,
          })
        );
      });
      await flushPromises();
    });
    assert.ok(rendered.includes("next"));
    assert.strictEqual(testRenderer.toJSON(), "committed");

    // Let the pending evm-a setup finish while the transition stays suspended.
    await act(async () => {
      factory.pending[0].resolve();
      await flushPromises();
      await flushPromises();
    });
    assert.strictEqual(factory.calls.length, 2);
    assert.strictEqual(factory.calls[1][0], committedPara);
    assert.strictEqual(factory.calls[1][1][0].marker, "committed");
    assert.strictEqual(factory.calls[1][2].marker, "committed");

    await act(async () => {
      resume();
      await flushPromises();
    });
    assert.strictEqual(testRenderer.toJSON(), "next");
    assert.strictEqual(factory.calls.length, 2);
  } finally {
    if (testRenderer) {
      await act(async () => testRenderer.unmount());
    }
    restore();
  }
});

test("useParaMiden rejects confirmStep after customSignConfirmStep is cleared or client unmounts", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-1", type: "EVM" }],
  };
  const factory = createClientFactory();
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  const steps = [];
  const summary = { inputNotes: [], outputNotes: [] };
  let capturedConfirmStep;
  let preCleanupOutcome;

  const HookHarness = ({ confirmStep }) => {
    useParaMiden(
      "https://rpc.testnet.miden.io",
      "public",
      {},
      false,
      confirmStep
    );
    return null;
  };
  const AfterLayout = ({ checkPreCleanup }) => {
    React.useLayoutEffect(() => {
      if (checkPreCleanup && capturedConfirmStep) {
        preCleanupOutcome = capturedConfirmStep(summary).then(
          () => ({ rejected: false }),
          (error) => ({ rejected: true, error })
        );
      }
    }, [checkPreCleanup]);
    return null;
  };
  const Tree = ({ confirmStep, checkPreCleanup = false }) =>
    React.createElement(
      React.Fragment,
      null,
      React.createElement(HookHarness, { confirmStep }),
      React.createElement(AfterLayout, { checkPreCleanup })
    );

  let testRenderer;
  try {
    await act(async () => {
      testRenderer = renderer.create(
        React.createElement(Tree, {
          confirmStep: () => {
            steps.push("a");
          },
        })
      );
      await flushPromises();
      await flushPromises();
    });
    capturedConfirmStep = factory.calls[0][4];
    await capturedConfirmStep(summary);
    assert.deepStrictEqual(steps, ["a"]);

    // Clear customSignConfirmStep: AfterLayout runs after useParaMiden's
    // useLayoutEffect clears the ref and before passive useEffect sets cancelled.
    await act(async () => {
      testRenderer.update(
        React.createElement(Tree, {
          confirmStep: undefined,
          checkPreCleanup: true,
        })
      );
      await flushPromises();
      await flushPromises();
    });
    assert.ok(preCleanupOutcome, "expected pre-cleanup invocation");
    const outcome = await preCleanupOutcome;
    assert.strictEqual(outcome.rejected, true);
    assert.match(String(outcome.error), /Signing cancelled/);
    assert.deepStrictEqual(steps, ["a"]);

    // Unmount with a defined callback so customSignConfirmStepRef stays set
    // and only the cancelled flag can reject the call.
    await act(async () => {
      testRenderer.update(
        React.createElement(Tree, {
          confirmStep: () => {
            steps.push("b");
          },
        })
      );
      await flushPromises();
      await flushPromises();
    });
    const confirmStepB = factory.calls[2][4];
    await act(async () => {
      testRenderer.unmount();
      testRenderer = undefined;
      await flushPromises();
    });
    await assert.rejects(() => confirmStepB(summary), /Signing cancelled/);
    assert.deepStrictEqual(steps, ["a"]);
  } finally {
    if (testRenderer) {
      await act(async () => testRenderer.unmount());
    }
    restore();
  }
});

test("make test runs the useParaMiden regression suite", () => {
  const makefile = fs.readFileSync(
    path.resolve(__dirname, "../../../../Makefile"),
    "utf8"
  );
  const target = /^test:[^\n]*\n((?:\t[^\n]*\n)*)/m.exec(makefile);
  assert.match(
    target?.[1] ?? "",
    /^\tnode --test .*\bpackages\/para\/core\/tests\/useParaMiden\.test\.cjs(?:\s|$)/m
  );
});

test("useParaMiden rejects confirmStep before passive cleanup on wallet switch and unmount", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-1", type: "EVM" }],
  };
  const factory = createClientFactory();
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  const steps = [];
  const summary = { inputNotes: [], outputNotes: [] };
  let confirmStepA;
  let confirmStepB;
  let switchOutcome;
  let unmountOutcome;

  const captureOutcome = (promise) =>
    promise.then(
      () => ({ rejected: false }),
      (error) => ({ rejected: true, error })
    );

  const HookHarness = ({ confirmStep }) => {
    useParaMiden(
      "https://rpc.testnet.miden.io",
      "public",
      {},
      false,
      confirmStep
    );
    return null;
  };
  const AfterLayout = ({ checkSwitch, checkUnmountOnCleanup }) => {
    React.useLayoutEffect(() => {
      if (checkSwitch && confirmStepA) {
        switchOutcome = captureOutcome(confirmStepA(summary));
      }
    }, [checkSwitch]);
    React.useLayoutEffect(() => {
      return () => {
        if (checkUnmountOnCleanup && confirmStepB) {
          unmountOutcome = captureOutcome(confirmStepB(summary));
        }
      };
    }, [checkUnmountOnCleanup]);
    return null;
  };
  const Tree = ({ confirmStep, checkSwitch = false, checkUnmount = false }) =>
    React.createElement(
      React.Fragment,
      null,
      React.createElement(HookHarness, { confirmStep }),
      React.createElement(AfterLayout, {
        checkSwitch,
        checkUnmountOnCleanup: checkUnmount,
      })
    );

  let testRenderer;
  try {
    await act(async () => {
      testRenderer = renderer.create(
        React.createElement(Tree, {
          confirmStep: () => {
            steps.push("a");
          },
          checkUnmount: true,
        })
      );
      await flushPromises();
      await flushPromises();
    });
    confirmStepA = factory.calls[0][4];

    // Switch wallet while keeping customSignConfirmStep defined.
    state.wallets = [{ id: "evm-2", type: "EVM" }];
    await act(async () => {
      testRenderer.update(
        React.createElement(Tree, {
          confirmStep: () => {
            steps.push("b");
          },
          checkSwitch: true,
          checkUnmount: true,
        })
      );
      await flushPromises();
      await flushPromises();
    });
    assert.ok(switchOutcome, "expected switch pre-cleanup invocation");
    const switchRes = await switchOutcome;
    assert.strictEqual(switchRes.rejected, true);
    assert.match(String(switchRes.error), /Signing cancelled/);
    assert.deepStrictEqual(steps, []);

    confirmStepB = factory.calls[1][4];
    await act(async () => {
      testRenderer.unmount();
      testRenderer = undefined;
      await flushPromises();
    });
    assert.ok(unmountOutcome, "expected unmount pre-cleanup invocation");
    const unmountRes = await unmountOutcome;
    assert.strictEqual(unmountRes.rejected, true);
    assert.match(String(unmountRes.error), /Signing cancelled/);
    assert.deepStrictEqual(steps, []);
  } finally {
    if (testRenderer) {
      await act(async () => testRenderer.unmount());
    }
    restore();
  }
});

test("useParaMiden skips a queued setupClient superseded in the layout-to-passive window", async () => {
  const state = {
    para: { id: "para-a" },
    isConnected: true,
    wallets: [{ id: "evm-a", type: "EVM" }],
  };
  const factory = createClientFactory({ mode: "defer" });
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  let endpointsBeforePassive;

  const HookHarness = ({ nodeUrl, opts }) => {
    useParaMiden(nodeUrl, "public", opts, true);
    return null;
  };
  const AfterLayout = ({ resolvePending }) => {
    React.useLayoutEffect(() => {
      if (resolvePending) {
        factory.pending[0].resolve();
        // Wait enough microtasks for pending[0] -> setupA -> setupB to run
        // while passive cleanup is still queued behind the commit.
        Promise.resolve()
          .then(() => Promise.resolve())
          .then(() => Promise.resolve())
          .then(() => Promise.resolve())
          .then(() => {
            endpointsBeforePassive = factory.calls.map((c) => c[2].endpoint);
          });
      }
    }, [resolvePending]);
    return null;
  };
  const Tree = ({ nodeUrl, opts, resolvePending = false }) =>
    React.createElement(
      React.Fragment,
      null,
      React.createElement(HookHarness, { nodeUrl, opts }),
      React.createElement(AfterLayout, { resolvePending })
    );

  let testRenderer;
  try {
    await act(async () => {
      testRenderer = renderer.create(
        React.createElement(Tree, {
          nodeUrl: "https://rpc-a.miden.io",
          opts: { marker: "A" },
        })
      );
      await flushPromises();
    });
    assert.strictEqual(factory.calls.length, 1);

    // Commit B so setup B is queued behind pending setup A.
    state.para = { id: "para-b" };
    state.wallets = [{ id: "evm-b", type: "EVM" }];
    await act(async () => {
      testRenderer.update(
        React.createElement(Tree, {
          nodeUrl: "https://rpc-b.miden.io",
          opts: { marker: "B" },
        })
      );
      await flushPromises();
    });
    assert.strictEqual(factory.calls.length, 1);

    // Commit C and resolve pending A before passive cleanup drains.
    // Passive effects stay deferred until act() drains its microtask queue,
    // so sampling after a few microtasks observes setup B if it ran early.
    state.para = { id: "para-c" };
    state.wallets = [{ id: "evm-c", type: "EVM" }];
    await act(async () => {
      testRenderer.update(
        React.createElement(Tree, {
          nodeUrl: "https://rpc-c.miden.io",
          opts: { marker: "C" },
          resolvePending: true,
        })
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await flushPromises();
      await flushPromises();
    });
    assert.ok(!endpointsBeforePassive.includes("https://rpc-b.miden.io"));
    assert.deepStrictEqual(
      factory.calls.map((c) => c[2].endpoint),
      ["https://rpc-a.miden.io", "https://rpc-c.miden.io"]
    );
    assert.strictEqual(factory.calls[1][2].marker, "C");
  } finally {
    if (testRenderer) {
      await act(async () => testRenderer.unmount());
    }
    restore();
  }
});

test("useParaMiden rejects confirmStep if cancelled while async callback is pending", async () => {
  const state = {
    para: { id: "para" },
    isConnected: true,
    wallets: [{ id: "evm-1", type: "EVM" }],
  };
  const factory = createClientFactory();
  const { useParaMiden, restore } = loadUseParaMiden(
    buildMocks(state, factory)
  );
  const summary = { inputNotes: [], outputNotes: [] };
  const pending = [];
  const deferredStep = () =>
    new Promise((resolve, reject) => {
      pending.push({ resolve, reject });
    });

  try {
    const { rerender, unmount } = await renderHook(useParaMiden, [
      "https://rpc.testnet.miden.io",
      "public",
      {},
      false,
      deferredStep,
    ]);
    const confirmStep = factory.calls[0][4];

    // Active session forwards resolved value.
    const activePromise = confirmStep(summary);
    pending[0].resolve("approved");
    assert.strictEqual(await activePromise, "approved");

    // Active session propagates rejection.
    const errorPromise = confirmStep(summary);
    pending[1].reject(new Error("user denied"));
    await assert.rejects(() => errorPromise, /user denied/);

    // Session switch while pending rejects with Signing cancelled.
    const stalePromise = confirmStep(summary).then(
      () => ({ rejected: false }),
      (error) => ({ rejected: true, error })
    );
    state.wallets = [{ id: "evm-2", type: "EVM" }];
    await rerender([
      "https://rpc.testnet.miden.io",
      "public",
      {},
      false,
      deferredStep,
    ]);
    pending[2].resolve("late-approval");
    const staleOutcome = await stalePromise;
    assert.strictEqual(staleOutcome.rejected, true);
    assert.match(String(staleOutcome.error), /Signing cancelled/);

    await unmount();
  } finally {
    restore();
  }
});
