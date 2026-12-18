const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("module");
const ts = require("typescript");

/** Transpiles src/utils.ts and loads it with the given module mocks. */
const loadUtils = (mocks = {}) => {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (mocks[request]) return mocks[request];
    if (request.startsWith("@miden-sdk/miden-sdk")) {
      return mocks["@miden-sdk/miden-sdk"];
    }
    return originalLoad.apply(this, [request, parent, isMain]);
  };

  try {
    const filePath = path.resolve(__dirname, "../src/utils.ts");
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
    return compiledModule.exports;
  } finally {
    Module._load = originalLoad;
  }
};

const loadTranspiledTypeScript = (filePath, mocks = {}) => {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.hasOwn(mocks, request)) return mocks[request];
    return originalLoad.apply(this, [request, parent, isMain]);
  };

  try {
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
    return compiledModule.exports;
  } finally {
    Module._load = originalLoad;
  }
};

// ---------------------------------------------------------------------------
// ECDSA public-key commitment — golden vectors (0.19 line).
//
// Commitments computed with the Eidos hash of miden-crypto 1.0.0-rc.0, the
// version the 0.19 SDK uses. For every vector,
//   AuthSecretKey.ecdsaWithRNG(seed).publicKey().toCommitment()
//     === Eidos.hashElements(felts)
// where `felts` is the preimage this module builds. Both halves are pinned so
// a drift in either is caught:
//
//   * `felts`      — the preimage. 0.16 commits to the affine point as sixteen
//                    felts: x then y, each as eight 32-bit limbs in
//                    little-endian limb order. The 0.15 line hashed nine felts
//                    packed from the compressed SEC1 encoding, so these vectors
//                    differ from the ones on `main` by construction.
//   * hash family  — the protocol commits with Eidos. Committing with
//                    Poseidon2 yields a valid-looking Word that is simply wrong
//                    and only surfaces as an auth rejection at transaction time.
//
// Vectors pin the public key rather than the RNG seed: seed -> key derivation
// is version-dependent, key -> commitment is the thing under test.
// ---------------------------------------------------------------------------

const COMMITMENT_VECTORS = [
  {
    // y-parity tag 0x02
    compressed:
      "0272629d0d7b4ba577b47a34ba093ff89329118a0e0758c0cf2bf301f3b130556f",
    felts: [
      2972734831, 737346035, 123257039, 689015310, 155187347, 3027907770,
      2068555127, 1919065357, 4256860744, 511835788, 890578965, 3507652087,
      607363266, 4101945117, 1308351706, 903119011,
    ],
    commitment:
      "0x3dda81c6a0c9b0161f7cc9d360727a7e890ad54959bdc455a6ba0bdbffda512a",
  },
  {
    // y-parity tag 0x03
    compressed:
      "0320c9a32288e1624a28c120f0a730e9ce29f1c4c864db928763b1c4f089454972",
    felts: [
      2303019378, 1672594672, 1692111495, 703710408, 2805000654, 683745520,
      2296472138, 550085410, 4112167763, 1305572900, 1552739310, 3438780065,
      1018395274, 2922535159, 3370125428, 2816172105,
    ],
    commitment:
      "0x7f7fe8852eae1d0bfffe29c1d7925453137073ba5f89155ba976b47015fe731a",
  },
  {
    // y-parity tag 0x03
    compressed:
      "036d5c9138a34bc27fdedb102c504072336d28e3e44120ece60118e01ba41a45b5",
    felts: [
      2753185205, 18407451, 1092676838, 1831396324, 1346400819, 3738898476,
      2739651199, 1834783032, 885150403, 12298436, 1522802073, 4022597247,
      2463102216, 3471184399, 2848663670, 2189459926,
    ],
    commitment:
      "0xdd03eb63a918d54f9698442875eea901c31aa7818274722257555d9d111c2546",
  },
  {
    // y-parity tag 0x02
    compressed:
      "02761748840822b7eb5c93e7d86728f01a5846e06258cf14c9f5b314ede23858df",
    felts: [
      3795343583, 4122154221, 1489966281, 1481039970, 1730736154, 1553197016,
      136493035, 1981237380, 1603189426, 2068604335, 3380797629, 633710533,
      2753464866, 1707238462, 1397312103, 1770130893,
    ],
    commitment:
      "0x77be9224e7c2bd04bb370cb0665f62424b4be2e60da0a51115ed52c539fd7920",
  },
];

/** Minimal stand-in for the SDK's hashing surface that records what was called. */
const makeSdkSpy = () => {
  const calls = { eidos: [], poseidon2: [] };
  const record = (bucket) => (feltArray) => {
    calls[bucket].push(feltArray.values.map((felt) => Number(felt.value)));
    return { toHex: () => `0x${bucket}` };
  };
  return {
    calls,
    sdk: {
      Felt: class Felt {
        constructor(value) {
          this.value = value;
        }
      },
      FeltArray: class FeltArray {
        constructor(values) {
          this.values = values;
        }
      },
      Eidos: { hashElements: record("eidos") },
      Poseidon2: { hashElements: record("poseidon2") },
    },
  };
};

// `evmPkToCommitment` reaches the SDK through `await import(...)`, which
// TypeScript lowers to `Promise.resolve().then(() => require(...))`. That
// require therefore runs AFTER loadUtils has restored Module._load, so the
// mock has to stay installed across the await rather than only across the
// module compile.
const withMockedSdk = async (sdk, run) => {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request.startsWith("@miden-sdk/miden-sdk")) return sdk;
    return originalLoad.apply(this, [request, parent, isMain]);
  };
  try {
    return await run();
  } finally {
    Module._load = originalLoad;
  }
};

test("evmPkToCommitment builds the pinned Eidos preimage", async () => {
  for (const vector of COMMITMENT_VECTORS) {
    const { sdk, calls } = makeSdkSpy();
    const { evmPkToCommitment } = loadUtils({ "@miden-sdk/miden-sdk": sdk });

    await withMockedSdk(sdk, () => evmPkToCommitment(vector.compressed));

    assert.deepEqual(
      calls.eidos[0],
      vector.felts,
      `preimage drifted for ${vector.compressed}`
    );
  }
});

test("evmPkToCommitment hashes with Eidos and never Poseidon2", async () => {
  for (const vector of COMMITMENT_VECTORS) {
    const { sdk, calls } = makeSdkSpy();
    const { evmPkToCommitment } = loadUtils({ "@miden-sdk/miden-sdk": sdk });

    await withMockedSdk(sdk, () => evmPkToCommitment(vector.compressed));

    assert.strictEqual(
      calls.eidos.length,
      1,
      "expected exactly one Eidos hash"
    );
    assert.strictEqual(
      calls.poseidon2.length,
      0,
      "commitments must not be hashed with Poseidon2 — the protocol commits with Eidos"
    );
  }
});

test("fromTurnkeySig parses hex v values and packs r, s, v into 67 bytes", () => {
  const { fromTurnkeySig } = loadUtils();
  const r = "11".repeat(32);
  const s = "22".repeat(32);
  const expectedR = new Uint8Array(32).fill(0x11);
  const expectedS = new Uint8Array(32).fill(0x22);

  for (const [v, expectedV] of [
    ["1b", 27],
    ["1c", 28],
    ["00", 0],
    ["01", 1],
    ["0x1b", 27],
  ]) {
    const sigBuff = fromTurnkeySig({ r, s, v });
    assert.strictEqual(sigBuff.length, 67);
    assert.strictEqual(sigBuff[0], 1);
    assert.deepEqual(sigBuff.subarray(1, 33), expectedR);
    assert.deepEqual(sigBuff.subarray(33, 65), expectedS);
    assert.strictEqual(sigBuff[65], expectedV, `unexpected v byte for "${v}"`);
    assert.strictEqual(sigBuff[66], 0);
  }
});

test("example fromTurnkeySig parses hex v values with radix 16", () => {
  const filePath = path.resolve(__dirname, "../examples/react/lib/utils.ts");
  const { fromTurnkeySig } = loadTranspiledTypeScript(filePath, {
    clsx: { clsx: () => "" },
    "tailwind-merge": { twMerge: () => "" },
    "next/dist/shared/lib/router/router": { createKey: () => "" },
  });
  const r = "11".repeat(32);
  const s = "22".repeat(32);

  for (const [v, expectedV] of [
    ["1b", 27],
    ["1c", 28],
    ["00", 0],
    ["01", 1],
    ["0x1b", 27],
  ]) {
    const sigBuff = fromTurnkeySig({ r, s, v });
    assert.strictEqual(sigBuff[65], expectedV, `unexpected v byte for "${v}"`);
  }
});

for (const callbackTimeoutMs of [0, 120000]) {
  test(`createMidenTurnkeyClient forwards callbackTimeoutMs ${callbackTimeoutMs}`, async () => {
    const createdOptions = [];
    const sdk = {
      MidenClient: {
        create: async (options) => {
          createdOptions.push(options);
          throw new Error("stop after create");
        },
      },
    };
    const filePath = path.resolve(__dirname, "../src/midenClient.ts");
    const { createMidenTurnkeyClient } = loadTranspiledTypeScript(filePath, {
      "@turnkey/http": {
        isHttpClient: () => false,
        TurnkeyActivityError: class extends Error {},
      },
      "./utils.js": {},
    });

    await assert.rejects(
      withMockedSdk(sdk, () =>
        createMidenTurnkeyClient(
          { client: {}, organizationId: "org-1", account: {} },
          { endpoint: "testnet", storageMode: {}, callbackTimeoutMs }
        )
      ),
      /stop after create/
    );
    assert.strictEqual(createdOptions[0].callbackTimeoutMs, callbackTimeoutMs);
  });
}

test("useTurnkeyMiden forwards callbackTimeoutMs and rebuilds on change", async () => {
  const factoryCalls = [];
  const turnkey = {
    wallets: [{ source: "embedded", accounts: [{}] }],
    httpClient: {},
    session: { organizationId: "org-1" },
  };
  const filePath = path.resolve(
    __dirname,
    "../../react/src/useTurnkeyMiden.ts"
  );
  const { useTurnkeyMiden } = loadTranspiledTypeScript(filePath, {
    "@turnkey/react-wallet-kit": { useTurnkey: () => turnkey },
    "@miden-sdk/turnkey": {
      createMidenTurnkeyClient: async (...args) => {
        factoryCalls.push(args);
        return { client: { terminate() {} }, accountId: "account-1" };
      },
    },
  });
  const React = require("react");
  const { act, create } = require("react-test-renderer");
  const sdk = {
    AccountStorageMode: {
      public: () => ({ mode: "public" }),
      private: () => ({ mode: "private" }),
    },
  };
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    await withMockedSdk(sdk, async () => {
      const Probe = ({ callbackTimeoutMs }) => {
        useTurnkeyMiden("testnet", "public", { callbackTimeoutMs });
        return null;
      };
      let renderer;

      await act(async () => {
        renderer = create(React.createElement(Probe, { callbackTimeoutMs: 0 }));
      });
      assert.strictEqual(factoryCalls.length, 1);
      assert.strictEqual(factoryCalls[0][1].callbackTimeoutMs, 0);

      await act(async () => {
        renderer.update(
          React.createElement(Probe, { callbackTimeoutMs: 120000 })
        );
      });
      assert.strictEqual(factoryCalls.length, 2);
      assert.strictEqual(factoryCalls[1][1].callbackTimeoutMs, 120000);

      await act(async () => renderer.unmount());
    });
  } finally {
    if (previousActEnvironment === undefined) {
      delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    } else {
      globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    }
  }
});
