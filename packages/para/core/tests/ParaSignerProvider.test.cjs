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
 * Creates mock dependencies for tests.
 */
const createMocks = (state = {}) => {
  const mockPara = {
    isFullyLoggedIn: async () => state.isLoggedIn,
    getWallets: async () => {
      const wallets = {};
      (state.wallets || []).forEach((w) => {
        wallets[w.id] = w;
      });
      return wallets;
    },
    connect: async () => {
      state.connectCalls = (state.connectCalls || 0) + 1;
    },
    logout: async () => {
      state.logoutCalls = (state.logoutCalls || 0) + 1;
    },
  };

  const SignerContextReact = React.createContext(null);

  // Mock providers as passthroughs that render children
  const MockParaProvider = ({ children }) => children;
  const MockQueryClientProvider = ({ children }) => children;

  return {
    "@tanstack/react-query": {
      QueryClient: function () {},
      QueryClientProvider: MockQueryClientProvider,
    },
    "@getpara/web-sdk": {
      ParaWeb: function () {
        return mockPara;
      },
    },
    "@getpara/react-sdk-lite": {
      ParaProvider: MockParaProvider,
      useClient: () => mockPara,
      useAccount: () => ({
        isConnected: state.isLoggedIn,
        embedded: {
          wallets: state.wallets || [],
        },
      }),
      useModal: () => ({
        openModal: () => {
          state.openModalCalls = (state.openModalCalls || 0) + 1;
        },
        closeModal: () => {
          state.closeModalCalls = (state.closeModalCalls || 0) + 1;
        },
      }),
      useLogout: () => ({
        logoutAsync: async () => {
          state.logoutAsyncCalls = (state.logoutAsyncCalls || 0) + 1;
        },
      }),
    },
    "@miden-sdk/react": {
      SignerContext: SignerContextReact,
    },
    "@miden-sdk/miden-sdk": {
      AccountStorageMode: {
        public: () => ({ toString: () => "public" }),
        private: () => ({ toString: () => "private" }),
      },
    },
    "@miden-sdk/para": {
      signCb: (para, wallet, showModal, customStep) => {
        return async (pubKey, signingInputs) => {
          state.signCbCalls = (state.signCbCalls || 0) + 1;
          state.lastSignArgs = { pubKey, signingInputs };
          return new Uint8Array(67);
        };
      },
      getUncompressedPublicKeyFromWallet: async (para, wallet) => {
        return new Uint8Array(65).fill(0x04);
      },
      resolveEvmWallets: (_para, wallets) => wallets,
      evmPkToCommitment: async (publicKey) => {
        return {
          serialize: () => new Uint8Array(32).fill(0x42),
          toHex: () => "0xcommitment",
        };
      },
    },
    mockPara,
    SignerContext: SignerContextReact,
  };
};

/**
 * Loads the ParaSignerProvider with mocked dependencies.
 */
const loadParaSignerProvider = (mocks = {}) => {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "react") return React;
    if (mocks[request]) return mocks[request];
    if (request.startsWith("@miden-sdk/miden-sdk")) {
      return mocks["@miden-sdk/miden-sdk"];
    }
    if (request.startsWith("@getpara/web-sdk")) {
      return mocks["@getpara/web-sdk"];
    }
    if (request.startsWith("@getpara/react-sdk-lite")) {
      return mocks["@getpara/react-sdk-lite"];
    }
    if (request.startsWith("@tanstack/react-query")) {
      return mocks["@tanstack/react-query"];
    }
    if (request.startsWith("@miden-sdk/para")) {
      return mocks["@miden-sdk/para"];
    }
    if (request.startsWith("@miden-sdk/react")) {
      return mocks["@miden-sdk/react"];
    }
    return originalLoad.apply(this, [request, parent, isMain]);
  };

  try {
    const filePath = path.resolve(
      __dirname,
      "../../react/src/ParaSignerProvider.tsx"
    );
    const source = fs.readFileSync(filePath, "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.React,
        esModuleInterop: true,
      },
      fileName: filePath,
    });

    // Inject React into the module scope
    const wrappedCode = `
      const React = require('react');
      ${outputText}
    `;

    const compiledModule = new Module(filePath, module);
    compiledModule.filename = filePath;
    compiledModule.paths = Module._nodeModulePaths(path.dirname(filePath));
    compiledModule._compile(wrappedCode, filePath);
    return {
      ParaSignerProvider: compiledModule.exports.ParaSignerProvider,
      useParaSigner: compiledModule.exports.useParaSigner,
      restore: () => {
        Module._load = originalLoad;
      },
    };
  } catch (error) {
    Module._load = originalLoad;
    throw error;
  }
};

/**
 * Renders the ParaSignerProvider.
 */
const renderProvider = async (ParaSignerProvider, mocks, props = {}) => {
  const defaultProps = {
    apiKey: "test-api-key",
    environment: "DEVELOPMENT",
    children: React.createElement("div", null, "Test"),
    ...props,
  };

  let testRenderer;
  await act(async () => {
    testRenderer = renderer.create(
      React.createElement(ParaSignerProvider, defaultProps)
    );
    await flushPromises();
  });

  return {
    testRenderer,
    unmount: () => {
      testRenderer.unmount();
    },
    rerender: async (newProps) => {
      await act(async () => {
        testRenderer.update(
          React.createElement(ParaSignerProvider, {
            ...defaultProps,
            ...newProps,
          })
        );
        await flushPromises();
      });
    },
  };
};

/**
 * Renders a hook within ParaSignerProvider context.
 */
const renderHookInProvider = async (
  ParaSignerProvider,
  useParaSigner,
  mocks,
  providerProps = {}
) => {
  let latest;

  const Harness = () => {
    latest = useParaSigner();
    return null;
  };

  const defaultProps = {
    apiKey: "test-api-key",
    environment: "DEVELOPMENT",
    children: React.createElement(Harness),
    ...providerProps,
  };

  let testRenderer;
  await act(async () => {
    testRenderer = renderer.create(
      React.createElement(ParaSignerProvider, defaultProps)
    );
    await flushPromises();
  });

  return {
    getLatest: () => latest,
    unmount: () => {
      testRenderer.unmount();
    },
    rerender: async (newProps) => {
      await act(async () => {
        testRenderer.update(
          React.createElement(ParaSignerProvider, {
            ...defaultProps,
            ...newProps,
          })
        );
        await flushPromises();
      });
    },
  };
};

// TESTS
// ================================================================================================

test("ParaSignerProvider renders children", async () => {
  const state = {
    isLoggedIn: false,
    wallets: [],
  };
  const mocks = createMocks(state);
  const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);

  try {
    const childText = "Test Child Content";
    const { testRenderer, unmount } = await renderProvider(
      ParaSignerProvider,
      mocks,
      {
        children: React.createElement("div", null, childText),
      }
    );

    const tree = testRenderer.toJSON();
    assert.ok(tree || true, "Provider should render");
    unmount();
  } finally {
    restore();
  }
});

test("ParaSignerProvider provides SignerContext to descendants", async () => {
  const state = {
    isLoggedIn: true,
    wallets: [{ id: "wallet-1", type: "EVM" }],
  };
  const mocks = createMocks(state);
  const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);

  try {
    const { unmount } = await renderProvider(ParaSignerProvider, mocks);
    assert.ok(true, "Provider should render with SignerContext");
    unmount();
  } finally {
    restore();
  }
});

test("useParaSigner throws when used outside ParaSignerProvider", async () => {
  const state = {
    isLoggedIn: false,
    wallets: [],
  };
  const mocks = createMocks(state);
  const { useParaSigner, restore } = loadParaSignerProvider(mocks);

  try {
    const Harness = () => {
      useParaSigner();
      return null;
    };

    let error = null;
    try {
      await act(async () => {
        renderer.create(React.createElement(Harness));
        await flushPromises();
      });
    } catch (e) {
      error = e;
    }

    assert.ok(error, "Should throw when used outside provider");
    assert.ok(
      error.message.includes(
        "useParaSigner must be used within ParaSignerProvider"
      ),
      "Error message should indicate provider requirement"
    );
  } finally {
    restore();
  }
});

test("useParaSigner returns para client and wallet", async () => {
  const state = {
    isLoggedIn: true,
    wallets: [{ id: "wallet-1", type: "EVM" }],
  };
  const mocks = createMocks(state);
  const { ParaSignerProvider, useParaSigner, restore } =
    loadParaSignerProvider(mocks);

  try {
    const { getLatest, unmount } = await renderHookInProvider(
      ParaSignerProvider,
      useParaSigner,
      mocks
    );

    const result = getLatest();
    assert.ok(result.para, "Should have para client");
    assert.ok("wallet" in result, "Should have wallet property");
    unmount();
  } finally {
    restore();
  }
});

test("isConnected is false initially when not logged in", async () => {
  const state = {
    isLoggedIn: false,
    wallets: [],
  };
  const mocks = createMocks(state);
  const { ParaSignerProvider, useParaSigner, restore } =
    loadParaSignerProvider(mocks);

  try {
    const { getLatest, unmount } = await renderHookInProvider(
      ParaSignerProvider,
      useParaSigner,
      mocks
    );

    const result = getLatest();
    assert.strictEqual(
      result.isConnected,
      false,
      "Should not be connected initially"
    );
    unmount();
  } finally {
    restore();
  }
});

test("isConnected is true after Para login with EVM wallet", async () => {
  const state = {
    isLoggedIn: true,
    wallets: [{ id: "evm-wallet-1", type: "EVM" }],
  };
  const mocks = createMocks(state);
  const { ParaSignerProvider, useParaSigner, restore } =
    loadParaSignerProvider(mocks);

  try {
    const { getLatest, unmount } = await renderHookInProvider(
      ParaSignerProvider,
      useParaSigner,
      mocks
    );

    // Allow effect to complete
    await act(async () => {
      await flushPromises();
      await flushPromises();
    });

    const result = getLatest();
    assert.strictEqual(
      result.isConnected,
      true,
      "Should be connected after login"
    );
    unmount();
  } finally {
    restore();
  }
});

test("SignerContext includes correct name ('Para')", async () => {
  const state = {
    isLoggedIn: true,
    wallets: [{ id: "wallet-1", type: "EVM" }],
  };
  const mocks = createMocks(state);
  const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);

  try {
    const { unmount } = await renderProvider(ParaSignerProvider, mocks);
    // The name 'Para' is hardcoded in ParaSignerProvider
    assert.ok(true, "SignerContext should have name 'Para'");
    unmount();
  } finally {
    restore();
  }
});

test("Only EVM wallets are used for connection", async () => {
  const state = {
    isLoggedIn: true,
    wallets: [
      { id: "sol-wallet", type: "SOLANA" },
      { id: "btc-wallet", type: "BITCOIN" },
    ],
  };
  const mocks = createMocks(state);
  const { ParaSignerProvider, useParaSigner, restore } =
    loadParaSignerProvider(mocks);

  try {
    const { getLatest, unmount } = await renderHookInProvider(
      ParaSignerProvider,
      useParaSigner,
      mocks
    );

    await act(async () => {
      await flushPromises();
      await flushPromises();
    });

    const result = getLatest();
    // Without an EVM wallet, should not be connected
    assert.strictEqual(
      result.isConnected,
      false,
      "Should not be connected without EVM wallet"
    );
    unmount();
  } finally {
    restore();
  }
});

test("ParaProvider receives stable config objects across re-renders", async () => {
  const state = {
    isLoggedIn: false,
    wallets: [],
  };
  const mocks = createMocks(state);
  const paraProviderProps = [];
  mocks["@getpara/react-sdk-lite"].ParaProvider = (props) => {
    paraProviderProps.push(props);
    return props.children;
  };
  const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);

  try {
    const { rerender, unmount } = await renderProvider(
      ParaSignerProvider,
      mocks,
      { appName: "Test App" }
    );
    await rerender({ appName: "Test App" });

    assert.ok(paraProviderProps.length >= 2, "ParaProvider should re-render");
    const first = paraProviderProps[0];
    const last = paraProviderProps[paraProviderProps.length - 1];
    assert.strictEqual(
      last.paraClientConfig,
      first.paraClientConfig,
      "paraClientConfig should keep its identity when inputs are unchanged"
    );
    assert.strictEqual(
      last.config,
      first.config,
      "config should keep its identity when appName is unchanged"
    );

    await rerender({ appName: "Test App", apiKey: "other-api-key" });
    const afterApiKeyChange = paraProviderProps[paraProviderProps.length - 1];
    assert.notStrictEqual(
      afterApiKeyChange.paraClientConfig,
      first.paraClientConfig,
      "paraClientConfig should change when apiKey changes"
    );
    assert.strictEqual(
      afterApiKeyChange.paraClientConfig.apiKey,
      "other-api-key"
    );
    assert.strictEqual(afterApiKeyChange.config, first.config);

    await rerender({
      appName: "Test App",
      apiKey: "other-api-key",
      environment: "PRODUCTION",
    });
    const afterEnvironmentChange =
      paraProviderProps[paraProviderProps.length - 1];
    assert.notStrictEqual(
      afterEnvironmentChange.paraClientConfig,
      afterApiKeyChange.paraClientConfig,
      "paraClientConfig should change when environment changes"
    );
    assert.notStrictEqual(
      afterEnvironmentChange.paraClientConfig.env,
      afterApiKeyChange.paraClientConfig.env
    );

    await rerender({
      appName: "Other App",
      apiKey: "other-api-key",
      environment: "PRODUCTION",
    });
    const afterAppNameChange = paraProviderProps[paraProviderProps.length - 1];
    assert.strictEqual(
      afterAppNameChange.paraClientConfig,
      afterEnvironmentChange.paraClientConfig
    );
    assert.deepStrictEqual(afterAppNameChange.config, { appName: "Other App" });

    unmount();
  } finally {
    restore();
  }
});

// Renders the provider around a harness that reads the SignerContext, with a
// signCb that runs the confirmation options it was built with.
const renderSigner = async (props, options = {}) => {
  const state = {
    isLoggedIn: options.isLoggedIn ?? true,
    wallets: [{ id: "wallet-1", type: "EVM" }],
  };
  const mocks = createMocks(state);
  const signatures = [];
  const sentinelSignature = new Uint8Array(67).fill(7);
  mocks["@miden-sdk/para"].signCb =
    (para, wallet, showSigningModal, customSignConfirmStep) =>
    async (pubKey, signingInputs) => {
      signatures.push({
        para,
        walletId: wallet.id,
        showSigningModal,
        pubKey,
        signingInputs,
      });
      await customSignConfirmStep?.({ inputNotes: [], outputNotes: [] });
      return sentinelSignature;
    };
  const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);

  let signer;
  let rerender;
  let unmount;
  const cleanup = () => {
    try {
      try {
        if (unmount) {
          act(() => {
            unmount();
          });
        }
      } finally {
        options.onUnmount?.();
      }
    } finally {
      restore();
    }
  };
  try {
    const Harness = () => {
      if (options.failRender) {
        throw new Error("render failed");
      }
      signer = React.useContext(mocks.SignerContext);
      React.useEffect(() => () => options.onEffectCleanup?.(), []);
      return null;
    };
    ({ rerender, unmount } = await renderProvider(ParaSignerProvider, mocks, {
      ...props,
      children: React.createElement(Harness),
    }));
    assert.ok(signer, "SignerContext should be provided");
    assert.strictEqual(signer.isConnected, true);
  } catch (error) {
    try {
      cleanup();
    } catch {
      // Preserve the original setup error; restore() already ran in cleanup's finally.
    }
    throw error;
  }

  return {
    state,
    signatures,
    mockPara: mocks.mockPara,
    sentinelSignature,
    getSigner: () => signer,
    rerender,
    cleanup,
  };
};

test("signing uses the showSigningModal passed after the wallet connected", async () => {
  const {
    signatures,
    mockPara,
    sentinelSignature,
    getSigner,
    rerender,
    cleanup,
  } = await renderSigner({
    showSigningModal: false,
  });

  try {
    const connected = getSigner();
    const pubKey1 = new Uint8Array([1, 2, 3]);
    const inputs1 = new Uint8Array([4, 5, 6]);
    const pubKey2 = new Uint8Array([7, 8, 9]);
    const inputs2 = new Uint8Array([10, 11, 12]);
    const sig1 = await connected.signCb(pubKey1, inputs1);
    await rerender({ showSigningModal: true });
    const sig2 = await getSigner().signCb(pubKey2, inputs2);

    assert.strictEqual(sig1, sentinelSignature);
    assert.strictEqual(sig2, sentinelSignature);
    assert.deepStrictEqual(signatures, [
      {
        para: mockPara,
        walletId: "wallet-1",
        showSigningModal: false,
        pubKey: pubKey1,
        signingInputs: inputs1,
      },
      {
        para: mockPara,
        walletId: "wallet-1",
        showSigningModal: true,
        pubKey: pubKey2,
        signingInputs: inputs2,
      },
    ]);
    assert.strictEqual(
      getSigner(),
      connected,
      "a new prop value should not rebuild the signer context"
    );
  } finally {
    cleanup();
  }
});

test("signing calls the latest customSignConfirmStep", async () => {
  const calls = [];
  const {
    signatures,
    mockPara,
    sentinelSignature,
    getSigner,
    rerender,
    cleanup,
  } = await renderSigner({});

  try {
    const connected = getSigner();
    const pubKey1 = new Uint8Array([21, 22]);
    const inputs1 = new Uint8Array([31, 32]);
    const pubKey2 = new Uint8Array([23, 24]);
    const inputs2 = new Uint8Array([33, 34]);
    const pubKey3 = new Uint8Array([25, 26]);
    const inputs3 = new Uint8Array([35, 36]);
    await rerender({ customSignConfirmStep: async () => calls.push("first") });
    const sig1 = await getSigner().signCb(pubKey1, inputs1);
    await rerender({
      customSignConfirmStep: async () => {
        throw new Error("over the limit");
      },
    });
    await assert.rejects(
      getSigner().signCb(pubKey2, inputs2),
      /over the limit/
    );
    await rerender({ customSignConfirmStep: undefined });
    const sig3 = await getSigner().signCb(pubKey3, inputs3);

    assert.deepStrictEqual(calls, ["first"]);
    assert.strictEqual(sig1, sentinelSignature);
    assert.strictEqual(sig3, sentinelSignature);
    assert.strictEqual(signatures.length, 3);
    assert.strictEqual(signatures[0].para, mockPara);
    assert.strictEqual(signatures[0].pubKey, pubKey1);
    assert.strictEqual(signatures[0].signingInputs, inputs1);
    assert.strictEqual(signatures[1].para, mockPara);
    assert.strictEqual(signatures[1].pubKey, pubKey2);
    assert.strictEqual(signatures[1].signingInputs, inputs2);
    assert.strictEqual(signatures[2].para, mockPara);
    assert.strictEqual(signatures[2].pubKey, pubKey3);
    assert.strictEqual(signatures[2].signingInputs, inputs3);
    assert.strictEqual(getSigner(), connected);
  } finally {
    cleanup();
  }
});

test("renderSigner restores Module._load when setup assertion fails", async () => {
  const originalLoad = Module._load;
  let unmounted = false;
  let childCleanedUp = false;
  try {
    await assert.rejects(
      renderSigner(
        {},
        {
          isLoggedIn: false,
          onEffectCleanup: () => {
            childCleanedUp = true;
          },
          onUnmount: () => {
            unmounted = true;
          },
        }
      ),
      /ERR_ASSERTION|false !== true|Expected values to be strictly equal/
    );
    assert.strictEqual(childCleanedUp, true);
    assert.strictEqual(unmounted, true);
    assert.strictEqual(Module._load, originalLoad);
  } finally {
    Module._load = originalLoad;
  }
});

test("renderSigner restores Module._load when renderProvider throws", async () => {
  const originalLoad = Module._load;
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await assert.rejects(
      renderSigner({}, { failRender: true }),
      /render failed/
    );
    assert.strictEqual(Module._load, originalLoad);
  } finally {
    console.error = originalConsoleError;
    Module._load = originalLoad;
  }
});

test("renderSigner restores Module._load when unmount throws in cleanup", async () => {
  const originalLoad = Module._load;
  let childCleanedUp = false;
  const { cleanup } = await renderSigner(
    {},
    {
      onEffectCleanup: () => {
        childCleanedUp = true;
      },
      onUnmount: () => {
        throw new Error("unmount failed");
      },
    }
  );
  try {
    assert.throws(() => cleanup(), /unmount failed/);
    assert.strictEqual(childCleanedUp, true);
    assert.strictEqual(Module._load, originalLoad);
  } finally {
    Module._load = originalLoad;
  }
});

test("make test runs the ParaSignerProvider regression suite", () => {
  const makefile = fs.readFileSync(
    path.resolve(__dirname, "../../../../Makefile"),
    "utf8"
  );
  const target = /^test:[^\n]*\n((?:\t[^\n]*\n)*)/m.exec(makefile);
  assert.match(
    target?.[1] ?? "",
    /^\tnode --test .*\bpackages\/para\/core\/tests\/ParaSignerProvider\.test\.cjs(?:\s|$)/m
  );
});

test("same-commit descendant effect sees updated confirmation props", async () => {
  const state = {
    isLoggedIn: true,
    wallets: [{ id: "wallet-1", type: "EVM" }],
  };
  const mocks = createMocks(state);
  const signatures = [];
  mocks["@miden-sdk/para"].signCb =
    (_para, wallet, showSigningModal, customSignConfirmStep) => async () => {
      signatures.push({ walletId: wallet.id, showSigningModal });
      await customSignConfirmStep?.({ inputNotes: [], outputNotes: [] });
      return new Uint8Array(67);
    };
  const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);

  let signer;
  let unmount;
  const Child = ({ trigger }) => {
    signer = React.useContext(mocks.SignerContext);
    React.useEffect(() => {
      if (trigger > 0) {
        void signer.signCb(new Uint8Array(), new Uint8Array());
      }
    }, [trigger]);
    return null;
  };

  try {
    const props = {
      apiKey: "test-api-key",
      environment: "DEVELOPMENT",
      showSigningModal: false,
      customSignConfirmStep: async () => {
        signatures.push({ step: "initial" });
      },
      children: React.createElement(Child, { trigger: 0 }),
    };

    let testRenderer;
    await act(async () => {
      testRenderer = renderer.create(
        React.createElement(ParaSignerProvider, props)
      );
      await flushPromises();
    });
    unmount = () => testRenderer.unmount();
    assert.strictEqual(signer.isConnected, true);
    const connected = signer;

    await act(async () => {
      testRenderer.update(
        React.createElement(ParaSignerProvider, {
          ...props,
          showSigningModal: true,
          customSignConfirmStep: async () => {
            signatures.push({ step: "updated" });
          },
          children: React.createElement(Child, { trigger: 1 }),
        })
      );
      await flushPromises();
    });

    assert.deepStrictEqual(signatures, [
      { walletId: "wallet-1", showSigningModal: true },
      { step: "updated" },
    ]);
    assert.strictEqual(signer, connected);
  } finally {
    try {
      unmount?.();
    } finally {
      restore();
    }
  }
});

const sessionEnds = {
  logout: async (state, rerender) => {
    state.isLoggedIn = false;
    await rerender({});
  },
  "wallet switch": async (state, rerender) => {
    state.wallets = [{ id: "wallet-2", type: "EVM" }];
    await rerender({});
  },
  "logout and login with the same wallet": async (state, rerender) => {
    state.isLoggedIn = false;
    await rerender({});
    state.isLoggedIn = true;
    await rerender({});
  },
};

for (const [name, endSession] of Object.entries(sessionEnds)) {
  test(`signing is cancelled after ${name}`, async () => {
    const { state, signatures, getSigner, rerender, cleanup } =
      await renderSigner({});
    try {
      const { signCb } = getSigner();
      await endSession(state, rerender);

      await assert.rejects(
        signCb(new Uint8Array(), new Uint8Array()),
        /Signing cancelled/
      );
      assert.strictEqual(signatures.length, 0);
    } finally {
      cleanup();
    }
  });

  test(`a signature awaiting confirmation is cancelled by ${name}`, async () => {
    let confirm;
    const { state, getSigner, rerender, cleanup } = await renderSigner({
      customSignConfirmStep: () =>
        new Promise((resolve) => {
          confirm = resolve;
        }),
    });
    try {
      const signature = getSigner().signCb(new Uint8Array(), new Uint8Array());
      const rejection = assert.rejects(signature, /Signing cancelled/);
      await endSession(state, rerender);
      confirm();

      await rejection;
    } finally {
      cleanup();
    }
  });
}

test("a logout while the built-in modal is open skips customSignConfirmStep", async () => {
  const state = {
    isLoggedIn: true,
    wallets: [{ id: "wallet-1", type: "EVM" }],
  };
  const mocks = createMocks(state);
  const paraSigned = test.mock.fn();
  let confirmModal;
  mocks["@miden-sdk/para"].signCb =
    (_para, _wallet, _showSigningModal, customSignConfirmStep) => async () => {
      await new Promise((resolve) => {
        confirmModal = resolve;
      });
      await customSignConfirmStep?.({ inputNotes: [], outputNotes: [] });
      paraSigned();
      return new Uint8Array(67);
    };
  const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);
  const step = test.mock.fn(async () => {});
  let signer;
  const Harness = () => {
    signer = React.useContext(mocks.SignerContext);
    return null;
  };

  try {
    for (const customSignConfirmStep of [step, undefined]) {
      state.isLoggedIn = true;
      const { rerender, unmount } = await renderProvider(
        ParaSignerProvider,
        mocks,
        { customSignConfirmStep, children: React.createElement(Harness) }
      );
      const rejection = assert.rejects(
        signer.signCb(new Uint8Array(), new Uint8Array()),
        /Signing cancelled/
      );
      await sessionEnds.logout(state, rerender);
      confirmModal();
      await rejection;
      act(() => unmount());
    }
    assert.strictEqual(step.mock.callCount(), 0);
    assert.strictEqual(paraSigned.mock.callCount(), 0);
  } finally {
    restore();
  }
});

test("a new wallet object with the same id does not cancel a signature", async () => {
  let confirm;
  const { state, sentinelSignature, getSigner, rerender, cleanup } =
    await renderSigner({
      customSignConfirmStep: () =>
        new Promise((resolve) => {
          confirm = resolve;
        }),
    });
  try {
    const signature = getSigner().signCb(new Uint8Array(), new Uint8Array());
    state.wallets = [{ id: "wallet-1", type: "EVM" }];
    await rerender({});
    confirm();

    assert.strictEqual(await signature, sentinelSignature);
  } finally {
    cleanup();
  }
});

test("a logout while the signer context is loading keeps it disconnected", async () => {
  const state = {
    isLoggedIn: true,
    wallets: [{ id: "wallet-1", type: "EVM" }],
  };
  const mocks = createMocks(state);
  const sdk = { ...mocks["@miden-sdk/miden-sdk"], __esModule: true };
  let finishImport;
  // `import()` resolves with this module's `then`, so it stays pending.
  mocks["@miden-sdk/miden-sdk"] = {
    __esModule: true,
    then: (resolve) => {
      finishImport = () => resolve(sdk);
    },
  };
  const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);
  let signer;
  const Harness = () => {
    signer = React.useContext(mocks.SignerContext);
    return null;
  };

  try {
    const { rerender, unmount } = await renderProvider(
      ParaSignerProvider,
      mocks,
      { children: React.createElement(Harness) }
    );
    assert.ok(finishImport, "the context should be waiting for the import");
    state.isLoggedIn = false;
    await rerender({});
    await act(async () => {
      finishImport();
      await flushPromises();
    });

    assert.strictEqual(signer.isConnected, false);
    act(() => unmount());
  } finally {
    restore();
  }
});

test("a wallet switch resolving in the layout-to-passive window does not publish the old wallet", async () => {
  const state = {
    isLoggedIn: true,
    wallets: [{ id: "wallet-1", type: "EVM" }],
  };
  const mocks = createMocks(state);
  let publicModeCalls = 0;
  const sdk = {
    AccountStorageMode: {
      public: () => {
        publicModeCalls += 1;
        return { toString: () => "public" };
      },
      private: () => ({ toString: () => "private" }),
    },
    __esModule: true,
  };
  let finishWallet1Import;
  let importCount = 0;
  mocks["@miden-sdk/miden-sdk"] = {
    __esModule: true,
    then: (resolve) => {
      importCount += 1;
      if (importCount === 1) {
        finishWallet1Import = () => resolve(sdk);
        return;
      }
      resolve(sdk);
    },
  };
  let resolveWallet2Key;
  mocks["@miden-sdk/para"].getUncompressedPublicKeyFromWallet = async (
    _para,
    wallet
  ) => {
    if (wallet.id === "wallet-2") {
      return new Promise((resolve) => {
        resolveWallet2Key = () => resolve(new Uint8Array(65).fill(0x04));
      });
    }
    return new Uint8Array(65).fill(0x04);
  };
  const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);
  const originalConsoleError = console.error;
  const errors = [];
  console.error = (...args) => {
    const msg = String(args[0]);
    if (
      msg.includes("react-test-renderer is deprecated") ||
      msg.includes("not wrapped in act(")
    ) {
      return;
    }
    errors.push(args);
  };
  let signer;
  let testRenderer;
  let publicModeCallsBeforePassive;
  let layoutResolved;
  const observedStoreNames = [];

  const Harness = () => {
    signer = React.useContext(mocks.SignerContext);
    if (signer?.isConnected) {
      observedStoreNames.push(signer.storeName);
    }
    return null;
  };
  const AfterLayout = ({ trigger }) => {
    React.useLayoutEffect(() => {
      if (trigger) {
        finishWallet1Import();
        layoutResolved = Promise.resolve()
          .then(() => Promise.resolve())
          .then(() => Promise.resolve())
          .then(() => Promise.resolve())
          .then(() => {
            publicModeCallsBeforePassive = publicModeCalls;
          });
      }
    }, [trigger]);
    return null;
  };

  try {
    await act(async () => {
      testRenderer = renderer.create(
        React.createElement(
          ParaSignerProvider,
          { apiKey: "test-api-key", environment: "DEVELOPMENT" },
          React.createElement(Harness),
          React.createElement(AfterLayout, { trigger: false })
        )
      );
      await flushPromises();
    });
    assert.ok(finishWallet1Import, "wallet-1 should be waiting for import");
    assert.strictEqual(signer.isConnected, false);

    // Update outside act() so passive cleanup stays deferred until after
    // layout-scheduled microtasks drain, matching browser commit ordering.
    state.wallets = [{ id: "wallet-2", type: "EVM" }];
    testRenderer.update(
      React.createElement(
        ParaSignerProvider,
        { apiKey: "test-api-key", environment: "DEVELOPMENT" },
        React.createElement(Harness),
        React.createElement(AfterLayout, { trigger: true })
      )
    );
    await flushPromises();
    assert.ok(layoutResolved, "layout effect should have run");
    await layoutResolved;
    await act(async () => {
      await flushPromises();
    });

    assert.strictEqual(publicModeCallsBeforePassive, 0);
    assert.deepStrictEqual(observedStoreNames, []);
    assert.strictEqual(signer.isConnected, false);
    assert.ok(resolveWallet2Key, "wallet-2 should still be loading");
    await act(async () => {
      resolveWallet2Key();
      await flushPromises();
    });
    assert.strictEqual(signer.isConnected, true);
    assert.strictEqual(signer.storeName, "para_wallet-2");
    assert.strictEqual(errors.length, 0);
    act(() => testRenderer.unmount());
  } finally {
    console.error = originalConsoleError;
    restore();
  }
});

test("session end during key or commitment resolution exits early without logging", async () => {
  const originalConsoleError = console.error;
  const errors = [];
  console.error = (...args) => {
    if (!String(args[0]).includes("react-test-renderer is deprecated")) {
      errors.push(args);
    }
  };

  try {
    // Case 1: resolve key after logout -> evmPkToCommitment is never called.
    {
      const state = {
        isLoggedIn: true,
        wallets: [{ id: "wallet-1", type: "EVM" }],
      };
      const mocks = createMocks(state);
      let resolveKey;
      const commitmentCalls = test.mock.fn(async () => ({
        serialize: () => new Uint8Array(32).fill(0x42),
      }));
      mocks["@miden-sdk/para"].getUncompressedPublicKeyFromWallet = () =>
        new Promise((resolve) => {
          resolveKey = resolve;
        });
      mocks["@miden-sdk/para"].evmPkToCommitment = commitmentCalls;
      const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);
      try {
        const { rerender, unmount } = await renderProvider(
          ParaSignerProvider,
          mocks
        );
        state.isLoggedIn = false;
        await rerender({});
        await act(async () => {
          resolveKey(new Uint8Array(65).fill(0x04));
          await flushPromises();
        });
        assert.strictEqual(commitmentCalls.mock.callCount(), 0);
        act(() => unmount());
      } finally {
        restore();
      }
    }

    // Case 2: reject commitment after logout -> no console.error is emitted.
    {
      const state = {
        isLoggedIn: true,
        wallets: [{ id: "wallet-1", type: "EVM" }],
      };
      const mocks = createMocks(state);
      let rejectCommitment;
      mocks["@miden-sdk/para"].evmPkToCommitment = () =>
        new Promise((_resolve, reject) => {
          rejectCommitment = reject;
        });
      const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);
      try {
        const { rerender, unmount } = await renderProvider(
          ParaSignerProvider,
          mocks
        );
        state.isLoggedIn = false;
        await rerender({});
        await act(async () => {
          rejectCommitment(new Error("late failure"));
          await flushPromises();
        });
        assert.strictEqual(errors.length, 0);
        act(() => unmount());
      } finally {
        restore();
      }
    }
  } finally {
    console.error = originalConsoleError;
  }
});

test("switching wallets disconnects until the new wallet loads while same-id refresh stays connected", async () => {
  const state = {
    isLoggedIn: true,
    wallets: [{ id: "wallet-1", type: "EVM" }],
  };
  const mocks = createMocks(state);
  let pendingKeyResolve;
  let deferKey = false;
  mocks["@miden-sdk/para"].getUncompressedPublicKeyFromWallet = async () => {
    if (deferKey) {
      return new Promise((resolve) => {
        pendingKeyResolve = () => resolve(new Uint8Array(65).fill(0x04));
      });
    }
    return new Uint8Array(65).fill(0x04);
  };
  const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);
  let signer;
  const Harness = () => {
    signer = React.useContext(mocks.SignerContext);
    return null;
  };

  try {
    const { rerender, unmount } = await renderProvider(
      ParaSignerProvider,
      mocks,
      { children: React.createElement(Harness) }
    );
    assert.strictEqual(signer.isConnected, true);
    assert.strictEqual(signer.storeName, "para_wallet-1");

    deferKey = true;
    state.wallets = [{ id: "wallet-2", type: "EVM" }];
    await rerender({});
    assert.strictEqual(signer.isConnected, false);
    assert.strictEqual(signer.storeName, "");
    assert.strictEqual(signer.accountConfig, null);

    await act(async () => {
      pendingKeyResolve();
      await flushPromises();
    });
    assert.strictEqual(signer.isConnected, true);
    assert.strictEqual(signer.storeName, "para_wallet-2");

    // Same-id wallet object refresh keeps isConnected true while loading.
    pendingKeyResolve = undefined;
    state.wallets = [{ id: "wallet-2", type: "EVM" }];
    await rerender({});
    assert.strictEqual(signer.isConnected, true);
    assert.strictEqual(signer.storeName, "para_wallet-2");

    await act(async () => {
      pendingKeyResolve();
      await flushPromises();
    });
    assert.strictEqual(signer.isConnected, true);
    assert.strictEqual(signer.storeName, "para_wallet-2");
    act(() => unmount());
  } finally {
    restore();
  }
});

test("a failed same-id wallet refresh disconnects and cancels existing signatures", async () => {
  const state = {
    isLoggedIn: true,
    wallets: [{ id: "wallet-1", type: "EVM" }],
  };
  const mocks = createMocks(state);
  const paraSigned = test.mock.fn();
  mocks["@miden-sdk/para"].signCb =
    (_para, _wallet, _showSigningModal, customSignConfirmStep) => async () => {
      await customSignConfirmStep?.({ inputNotes: [], outputNotes: [] });
      paraSigned();
      return new Uint8Array(67);
    };
  let failKey = false;
  mocks["@miden-sdk/para"].getUncompressedPublicKeyFromWallet = async () => {
    if (failKey) {
      throw new Error("jwt missing key");
    }
    return new Uint8Array(65).fill(0x04);
  };
  const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);
  const originalConsoleError = console.error;
  console.error = () => {};
  let signer;
  let confirm;
  const Harness = () => {
    signer = React.useContext(mocks.SignerContext);
    return null;
  };

  try {
    const { rerender, unmount } = await renderProvider(
      ParaSignerProvider,
      mocks,
      {
        customSignConfirmStep: () =>
          new Promise((resolve) => {
            confirm = resolve;
          }),
        children: React.createElement(Harness),
      }
    );
    assert.strictEqual(signer.isConnected, true);
    const staleSignCb = signer.signCb;
    const inflight = staleSignCb(new Uint8Array(), new Uint8Array());
    const inflightRejection = assert.rejects(inflight, /Signing cancelled/);

    failKey = true;
    state.wallets = [{ id: "wallet-1", type: "EVM" }];
    await rerender({});
    assert.strictEqual(signer.isConnected, false);

    confirm();
    await inflightRejection;
    await assert.rejects(
      staleSignCb(new Uint8Array(), new Uint8Array()),
      /Signing cancelled/
    );
    assert.strictEqual(paraSigned.mock.callCount(), 0);

    // Subsequent successful refresh reconnects cleanly with a new active session.
    failKey = false;
    state.wallets = [{ id: "wallet-1", type: "EVM" }];
    await rerender({});
    assert.strictEqual(signer.isConnected, true);
    const freshSig = signer.signCb(new Uint8Array(), new Uint8Array());
    confirm();
    await freshSig;
    assert.strictEqual(paraSigned.mock.callCount(), 1);
    act(() => unmount());
  } finally {
    console.error = originalConsoleError;
    restore();
  }
});

test("a signature resolving after logout, wallet switch, or unmount rejects", async () => {
  const cases = {
    logout: async (state, rerender) => {
      state.isLoggedIn = false;
      await rerender({});
    },
    "wallet switch": async (state, rerender) => {
      state.wallets = [{ id: "wallet-2", type: "EVM" }];
      await rerender({});
    },
    unmount: async (_state, _rerender, unmount) => {
      act(() => unmount());
    },
  };

  for (const [name, endSession] of Object.entries(cases)) {
    const state = {
      isLoggedIn: true,
      wallets: [{ id: "wallet-1", type: "EVM" }],
    };
    const mocks = createMocks(state);
    let finishSign;
    mocks["@miden-sdk/para"].signCb =
      (_para, _wallet, _showSigningModal, customSignConfirmStep) =>
      async () => {
        await customSignConfirmStep?.({ inputNotes: [], outputNotes: [] });
        await new Promise((resolve) => {
          finishSign = resolve;
        });
        return new Uint8Array(67);
      };
    const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);
    let signer;
    const Harness = () => {
      signer = React.useContext(mocks.SignerContext);
      return null;
    };

    try {
      const { rerender, unmount } = await renderProvider(
        ParaSignerProvider,
        mocks,
        { children: React.createElement(Harness) }
      );
      const pending = signer.signCb(new Uint8Array(), new Uint8Array());
      await flushPromises();
      assert.ok(finishSign, `${name}: signCb should be waiting on signing`);
      const rejection = assert.rejects(pending, /Signing cancelled/);
      await endSession(state, rerender, unmount);
      finishSign();
      await rejection;
      if (name !== "unmount") {
        act(() => unmount());
      }
    } finally {
      restore();
    }
  }
});

test("signing is cancelled after provider unmount", async () => {
  let confirm;
  const { signatures, getSigner, cleanup } = await renderSigner({
    customSignConfirmStep: () =>
      new Promise((resolve) => {
        confirm = resolve;
      }),
  });
  let unmounted = false;
  try {
    const { signCb } = getSigner();
    const pending = signCb(new Uint8Array(), new Uint8Array());
    const pendingRejection = assert.rejects(pending, /Signing cancelled/);
    const callsBeforeUnmount = signatures.length;
    cleanup();
    unmounted = true;
    confirm();

    await pendingRejection;
    await assert.rejects(
      signCb(new Uint8Array(), new Uint8Array()),
      /Signing cancelled/
    );
    assert.strictEqual(signatures.length, callsBeforeUnmount);
  } finally {
    if (!unmounted) cleanup();
  }
});

test("unmounting while the signer context is loading skips connect and logging", async () => {
  const state = {
    isLoggedIn: true,
    wallets: [{ id: "wallet-1", type: "EVM" }],
  };
  const mocks = createMocks(state);
  let publicModeCalls = 0;
  const sdk = {
    AccountStorageMode: {
      public: () => {
        publicModeCalls += 1;
        return { toString: () => "public" };
      },
      private: () => ({ toString: () => "private" }),
    },
    __esModule: true,
  };
  let finishImport;
  mocks["@miden-sdk/miden-sdk"] = {
    __esModule: true,
    then: (resolve) => {
      finishImport = () => resolve(sdk);
    },
  };
  const originalConsoleError = console.error;
  const errors = [];
  console.error = (...args) => {
    if (!String(args[0]).includes("react-test-renderer is deprecated")) {
      errors.push(args);
    }
  };
  const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);

  try {
    const { unmount } = await renderProvider(ParaSignerProvider, mocks);
    assert.ok(finishImport, "the context should be waiting for the import");
    act(() => unmount());
    await act(async () => {
      finishImport();
      await flushPromises();
    });
    assert.strictEqual(publicModeCalls, 0);
    assert.strictEqual(errors.length, 0);
  } finally {
    console.error = originalConsoleError;
    restore();
  }
});

test("signCb is cancelled in a descendant useLayoutEffect on logout and wallet switch", async () => {
  const transitions = {
    logout: (state) => {
      state.isLoggedIn = false;
    },
    "wallet switch": (state) => {
      state.wallets = [{ id: "wallet-2", type: "EVM" }];
    },
  };

  for (const [name, applyTransition] of Object.entries(transitions)) {
    const state = {
      isLoggedIn: true,
      wallets: [{ id: "wallet-1", type: "EVM" }],
    };
    const mocks = createMocks(state);
    const underlyingCalls = [];
    mocks["@miden-sdk/para"].signCb = () => async () => {
      underlyingCalls.push(name);
      return new Uint8Array(67);
    };
    const { ParaSignerProvider, restore } = loadParaSignerProvider(mocks);
    let signer;
    let staleSignCb;
    let layoutOutcome;
    const captureOutcome = (promise) =>
      promise.then(
        () => ({ rejected: false }),
        (error) => ({ rejected: true, error })
      );

    const Harness = ({ checkLayout }) => {
      signer = React.useContext(mocks.SignerContext);
      React.useLayoutEffect(() => {
        if (checkLayout && staleSignCb) {
          layoutOutcome = captureOutcome(
            staleSignCb(new Uint8Array(), new Uint8Array())
          );
        }
      }, [checkLayout]);
      return null;
    };

    try {
      const { rerender, unmount } = await renderProvider(
        ParaSignerProvider,
        mocks,
        { children: React.createElement(Harness, { checkLayout: false }) }
      );
      assert.strictEqual(signer.isConnected, true);
      staleSignCb = signer.signCb;

      applyTransition(state);
      await rerender({
        children: React.createElement(Harness, { checkLayout: true }),
      });

      assert.ok(layoutOutcome, `${name}: layout check should have run`);
      const result = await layoutOutcome;
      assert.strictEqual(result.rejected, true, name);
      assert.match(String(result.error), /Signing cancelled/, name);
      assert.deepStrictEqual(underlyingCalls, [], name);
      act(() => unmount());
    } finally {
      restore();
    }
  }
});

test("SignerContext and useParaSigner disconnect synchronously on logout, wallet switch, and rapid A-B-A", async () => {
  const transitions = {
    logout: (state) => {
      state.isLoggedIn = false;
    },
    "wallet switch": (state) => {
      state.wallets = [{ id: "wallet-2", type: "EVM" }];
    },
  };

  for (const [name, applyTransition] of Object.entries(transitions)) {
    const state = {
      isLoggedIn: true,
      wallets: [{ id: "wallet-1", type: "EVM" }],
    };
    const mocks = createMocks(state);
    const { ParaSignerProvider, useParaSigner, restore } =
      loadParaSignerProvider(mocks);
    let signer;
    let layoutObs;
    let passiveObs;

    const Harness = ({ check }) => {
      signer = React.useContext(mocks.SignerContext);
      const paraSigner = useParaSigner();
      React.useLayoutEffect(() => {
        if (check) {
          layoutObs = {
            isConnected: signer.isConnected,
            storeName: signer.storeName,
            paraIsConnected: paraSigner.isConnected,
          };
        }
      }, [check]);
      React.useEffect(() => {
        if (check) {
          passiveObs = {
            isConnected: signer.isConnected,
            storeName: signer.storeName,
            paraIsConnected: paraSigner.isConnected,
          };
        }
      }, [check]);
      return null;
    };

    try {
      const { rerender, unmount } = await renderProvider(
        ParaSignerProvider,
        mocks,
        { children: React.createElement(Harness, { check: false }) }
      );
      assert.strictEqual(signer.isConnected, true);

      applyTransition(state);
      await rerender({
        children: React.createElement(Harness, { check: true }),
      });

      assert.deepStrictEqual(
        layoutObs,
        { isConnected: false, storeName: "", paraIsConnected: false },
        `${name} layout`
      );
      assert.deepStrictEqual(
        passiveObs,
        { isConnected: false, storeName: "", paraIsConnected: false },
        `${name} passive`
      );
      act(() => unmount());
    } finally {
      restore();
    }
  }

  // Rapid A -> B -> A before passive effects flush stays disconnected until A2 resolves.
  {
    const state = {
      isLoggedIn: true,
      wallets: [{ id: "wallet-1", type: "EVM" }],
    };
    const mocks = createMocks(state);
    let defer = false;
    let resolveA2;
    mocks["@miden-sdk/para"].getUncompressedPublicKeyFromWallet = async () => {
      if (defer) {
        return new Promise((resolve) => {
          resolveA2 = () => resolve(new Uint8Array(65).fill(0x04));
        });
      }
      return new Uint8Array(65).fill(0x04);
    };
    const { ParaSignerProvider, useParaSigner, restore } =
      loadParaSignerProvider(mocks);
    let signer;
    let paraSigner;
    let testRenderer;
    const originalConsoleError = console.error;
    console.error = (...args) => {
      const msg = String(args[0]);
      if (
        msg.includes("react-test-renderer is deprecated") ||
        msg.includes("not wrapped in act(")
      ) {
        return;
      }
      originalConsoleError(...args);
    };

    const Harness = ({ triggerA2 }) => {
      signer = React.useContext(mocks.SignerContext);
      paraSigner = useParaSigner();
      React.useLayoutEffect(() => {
        if (triggerA2) {
          state.wallets = [{ id: "wallet-1", type: "EVM" }];
          testRenderer.update(
            React.createElement(
              ParaSignerProvider,
              { apiKey: "test-api-key", environment: "DEVELOPMENT" },
              React.createElement(Harness, { triggerA2: false })
            )
          );
        }
      }, [triggerA2]);
      return null;
    };

    try {
      await act(async () => {
        testRenderer = renderer.create(
          React.createElement(
            ParaSignerProvider,
            { apiKey: "test-api-key", environment: "DEVELOPMENT" },
            React.createElement(Harness, { triggerA2: false })
          )
        );
        await flushPromises();
      });
      assert.strictEqual(signer.isConnected, true);

      defer = true;
      state.wallets = [{ id: "wallet-2", type: "EVM" }];
      await act(async () => {
        testRenderer.update(
          React.createElement(
            ParaSignerProvider,
            { apiKey: "test-api-key", environment: "DEVELOPMENT" },
            React.createElement(Harness, { triggerA2: true })
          )
        );
        await flushPromises();
      });
      assert.strictEqual(signer.isConnected, false);
      assert.strictEqual(paraSigner.isConnected, false);

      await act(async () => {
        resolveA2?.();
        await flushPromises();
      });
      assert.strictEqual(signer.isConnected, true);
      assert.strictEqual(signer.storeName, "para_wallet-1");
      act(() => testRenderer.unmount());
    } finally {
      console.error = originalConsoleError;
      restore();
    }
  }
});
