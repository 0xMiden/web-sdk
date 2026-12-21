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

const setup = () => {
  const state = {
    wallets: [
      {
        source: "embedded",
        accounts: [{ address: "0xabc", publicKey: "02" + "11".repeat(32) }],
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
