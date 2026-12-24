import { readFileSync } from "node:fs";
import { describe, it, expect, vi, beforeEach } from "vitest";
import ts from "typescript";
import {
  PREVIEW_BUILT_IN_OPERATIONS,
  TransactionsResource,
} from "../../resources/transactions.js";

// ── Source analysis ────────────────────────────────────────────────────────────
//
// The anchor rules key off hardcoded sets, so a method or operation added later
// could quietly sidestep them. These walk the real AST rather than matching
// text: a regex over source ties the check to parameter naming, indentation and
// identifier-safe labels, none of which the rules actually depend on.

function parseResource(source) {
  return ts.createSourceFile(
    "transactions.js",
    source,
    ts.ScriptTarget.Latest,
    true
  );
}

function findClass(sourceFile) {
  const found = sourceFile.statements.find(
    (s) => ts.isClassDeclaration(s) && s.name?.text === "TransactionsResource"
  );
  if (!found) throw new Error("TransactionsResource class not found");
  return found;
}

/**
 * Every async method that takes at least one parameter, and every method name
 * passed to `rejectUnexpectedAnchor`.
 */
function analyzeResource(source) {
  const sourceFile = parseResource(source);
  const declared = findClass(sourceFile)
    .members.filter(
      (m) =>
        ts.isMethodDeclaration(m) &&
        ts.isIdentifier(m.name) &&
        m.parameters.length > 0
    )
    .map((m) => m.name.text);

  const guarded = new Set();
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "rejectUnexpectedAnchor" &&
      node.arguments.length > 1 &&
      ts.isStringLiteral(node.arguments[1])
    ) {
      guarded.add(node.arguments[1].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return { declared, guarded };
}

/** The switch-case labels inside `preview`, excluding "custom". */
function previewCaseLabels(source) {
  const method = findClass(parseResource(source)).members.find(
    (m) =>
      ts.isMethodDeclaration(m) &&
      ts.isIdentifier(m.name) &&
      m.name.text === "preview"
  );
  if (!method) throw new Error("preview method not found");

  const labels = [];
  const visit = (node) => {
    // Only the switch that dispatches on the operation; a nested switch in a
    // helper would not be reached because this starts at the method body.
    if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) {
      labels.push(node.expression.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(method.body);

  return labels.filter((l) => l !== "custom");
}

// ── Wasm mock factory ──────────────────────────────────────────────────────────

function makeNoteArray() {
  const items = [];
  return {
    push: vi.fn((note) => items.push(note)),
    _items: items,
  };
}

let lastBuilder = null;

function makeTxRequestBuilder() {
  const self = {
    withOwnOutputNotes: vi.fn().mockReturnThis(),
    withInputNotes: vi.fn().mockReturnThis(),
    withCustomScript: vi.fn().mockReturnThis(),
    withForeignAccounts: vi.fn().mockReturnThis(),
    build: vi.fn().mockReturnValue("txRequest"),
  };
  return self;
}

const P2ID_ROOT = "0xp2id";
const P2IDE_ROOT = "0xp2ide";
const PSWAP_ROOT = "0xpswap";

const scriptWithRoot = (root) => ({ root: () => ({ toHex: () => root }) });

// An InputNoteRecord for `note` whose recipient runs the script with `root`.
const noteRecord = (note, root = P2ID_ROOT) => ({
  toNote: vi.fn().mockReturnValue(note),
  details: () => ({
    recipient: () => ({ script: () => scriptWithRoot(root) }),
  }),
});

function makeWasm(overrides = {}) {
  const networkTarget = {
    targetId: vi.fn(() => "targetIdObj"),
    toAttachment: vi.fn(() => "targetAttachment"),
  };
  return {
    AccountId: {
      fromHex: vi.fn((hex) => ({ hex, toString: () => hex })),
      fromBech32: vi.fn((b) => ({ bech32: b, toString: () => b })),
    },
    NoteScript: {
      p2id: vi.fn(() => scriptWithRoot(P2ID_ROOT)),
      p2ide: vi.fn(() => scriptWithRoot(P2IDE_ROOT)),
    },
    EthAddress: {
      fromHex: vi.fn((hex) => ({ hex, toHex: () => hex })),
    },
    NoteType: { Public: "Public", Private: "Private" },
    Note: {
      createP2IDNote: vi.fn().mockReturnValue("p2idNote"),
      withAttachments: vi.fn().mockReturnValue("networkNote"),
      createClaimNote: vi.fn().mockReturnValue("claimNote"),
    },
    NoteAssets: vi.fn().mockReturnValue("noteAssets"),
    FungibleAsset: vi.fn().mockReturnValue("fungibleAsset"),
    NoteAttachment: vi.fn().mockImplementation((v) => ({ attachment: v })),
    NoteArray: vi.fn().mockImplementation(makeNoteArray),
    NoteAndArgs: vi.fn().mockImplementation((note, args) => ({ note, args })),
    NoteAndArgsArray: vi.fn().mockReturnValue("noteAndArgsArray"),
    BatchItem: vi
      .fn()
      .mockImplementation((accountId, request) => ({ accountId, request })),
    TransactionRequestBuilder: vi.fn().mockImplementation(makeTxRequestBuilder),
    TransactionFilter: {
      all: vi.fn().mockReturnValue("filterAll"),
      uncommitted: vi.fn().mockReturnValue("filterUncommitted"),
      ids: vi.fn().mockReturnValue("filterIds"),
      query: vi.fn().mockReturnValue("filterQuery"),
    },
    TransactionId: {
      fromHex: vi.fn((hex) => ({ hex, toHex: () => hex })),
    },
    ForeignAccount: {
      public: vi.fn().mockReturnValue("foreignAcc"),
    },
    // The real array is push-based and consumes what it is given, so the double
    // records pushes: createNetworkNote has to declare the target network account,
    // and a returned string would hide whether it did.
    ForeignAccountArray: vi.fn().mockImplementation(function () {
      const pushed = [];
      return { pushed, push: (account) => pushed.push(account) };
    }),
    AccountStorageRequirements: vi.fn().mockReturnValue("storageReqs"),
    AdviceInputs: vi.fn().mockReturnValue("adviceInputs"),
    NetworkAccountTarget: vi.fn().mockImplementation(() => networkTarget),
    NoteTag: { withAccountTarget: vi.fn(() => "networkTag") },
    NoteMetadata: vi.fn().mockImplementation(() => "metadata"),
    NoteStorage: vi.fn().mockImplementation(() => "storage"),
    FeltArray: vi.fn().mockImplementation((items) => ({ feltArray: items })),
    Felt: vi.fn().mockImplementation((value) => ({ felt: value })),
    NoteRecipient: { fromScript: vi.fn(() => "recipientFromScript") },
    __networkTarget: networkTarget,
    ...overrides,
  };
}

// ── Inner mock factory ─────────────────────────────────────────────────────────

// Every `new*TransactionRequest` binding is `async fn` in Rust, so a resource
// method that forgets the `await` hands the next WASM call a Promise. Real
// wasm-bindgen rejects that ("expected instance of TransactionRequest"); a mock
// that accepts anything does not, which is what let dropped awaits reach
// production. Mirror the real failure so the suite can see it.
function assertIsRequest(request, method) {
  if (request && typeof request.then === "function") {
    throw new Error(
      `${method}: expected instance of TransactionRequest, got a Promise — ` +
        `the request constructor's result was not awaited`
    );
  }
}

// The request argument's position for each method that consumes one.
const REQUEST_ARG_POSITION = {
  executeTransaction: 1,
  executeTransactionAt: 1,
  executeForSummary: 1,
  executeForSummaryAt: 1,
  chainAnchorForRequest: 0,
};

// Applied after `overrides` are merged: a test supplying its own
// `executeTransaction` would otherwise reinstate a permissive mock and lose the
// guard for exactly the method under test.
function applyRequestGuards(inner) {
  for (const [method, argIndex] of Object.entries(REQUEST_ARG_POSITION)) {
    const impl = inner[method];
    if (typeof impl !== "function") continue;
    inner[method] = vi.fn(async (...args) => {
      assertIsRequest(args[argIndex], method);
      return impl(...args);
    });
  }
  return inner;
}

/**
 * Stands in for a wasm-bindgen `AccountId`: a method that takes it by value
 * frees the handle, and any later use of that handle fails.
 */
class FakeAccountId {
  constructor(hex) {
    this.hex = hex;
    this.freed = false;
  }

  toString() {
    if (this.freed) throw new Error("null pointer passed to rust");
    return this.hex;
  }

  free() {
    this.freed = true;
  }
}

/** A by-value wasm method: frees the AccountId it is given, like wasm-bindgen. */
function consumeAccountId(result) {
  return vi.fn(async (accountId) => {
    if (accountId) {
      if (accountId.freed) throw new Error("null pointer passed to rust");
      accountId.free();
    }
    return result;
  });
}

function makeInner(overrides = {}) {
  const txResult = {
    id: vi.fn().mockReturnValue({ toHex: () => "txHex" }),
  };
  return applyRequestGuards({
    executeTransaction: vi.fn().mockResolvedValue(txResult),
    proveTransaction: vi.fn().mockResolvedValue("provenTx"),
    submitProvenTransaction: vi.fn().mockResolvedValue(100),
    applyTransaction: vi.fn().mockResolvedValue(undefined),
    newSendTransactionRequest: vi.fn().mockResolvedValue("sendRequest"),
    newMintTransactionRequest: vi.fn().mockResolvedValue("mintRequest"),
    newB2AggTransactionRequest: vi.fn().mockResolvedValue("b2aggRequest"),
    newXReserveBurnTransactionRequest: vi
      .fn()
      .mockResolvedValue("xreserveBurnRequest"),
    newConsumeTransactionRequest: vi.fn().mockResolvedValue("consumeRequest"),
    // Keep the builder the resource actually used, so a test can assert what was
    // declared on it rather than only that one was asked for.
    feeAwareTransactionRequestBuilder: vi.fn().mockImplementation(async () => {
      lastBuilder = makeTxRequestBuilder();
      return lastBuilder;
    }),
    newSwapTransactionRequest: vi.fn().mockResolvedValue("swapRequest"),
    newPswapCreateTransactionRequest: vi
      .fn()
      .mockResolvedValue("pswapCreateRequest"),
    newPswapConsumeTransactionRequest: vi
      .fn()
      .mockResolvedValue("pswapConsumeRequest"),
    newPswapCancelTransactionRequest: vi
      .fn()
      .mockResolvedValue("pswapCancelRequest"),
    getTransactions: vi.fn().mockResolvedValue([]),
    getInputNote: vi
      .fn()
      .mockResolvedValue({ toNote: vi.fn().mockReturnValue("noteFromRecord") }),
    getConsumableNotes: vi.fn().mockResolvedValue([]),
    executeForSummary: vi.fn().mockResolvedValue("summary"),
    executeForSummaryAt: vi.fn().mockResolvedValue("anchoredSummary"),
    executeTransactionAt: vi.fn().mockResolvedValue(txResult),
    chainAnchorForRequest: vi.fn().mockResolvedValue("anchor"),
    executeProgram: vi.fn().mockResolvedValue("programResult"),
    syncState: vi.fn().mockResolvedValue(undefined),
    syncChain: vi.fn().mockResolvedValue(undefined),
    _txResult: txResult,
    ...overrides,
  });
}

/**
 * Stands in for a wasm-bindgen `TransactionProver`: `proveTransaction` takes it
 * by value, so passing it frees the handle and any later use of it fails.
 */
class FakeProver {
  static deserialize(descriptor) {
    return new FakeProver(descriptor);
  }

  constructor(descriptor) {
    this.descriptor = descriptor;
    this.freed = false;
  }

  serialize() {
    if (this.freed) throw new Error("null pointer passed to rust");
    return this.descriptor;
  }

  clone() {
    if (this.freed) throw new Error("null pointer passed to rust");
    const copy = new FakeProver(this.descriptor);
    copy.source = this;
    return copy;
  }

  free() {
    this.freed = true;
  }
}

/** A `proveTransaction` that consumes its prover the way wasm-bindgen does. */
function consumingProveTransaction() {
  return vi.fn(async (_result, prover) => {
    if (prover) {
      if (prover.freed) throw new Error("null pointer passed to rust");
      prover.freed = true;
    }
    return "provenTx";
  });
}

function makeClient(overrides = {}) {
  return {
    assertNotTerminated: vi.fn(),
    defaultProver: null,
    ...overrides,
  };
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function makeResource(
  innerOverrides = {},
  clientOverrides = {},
  wasmOverrides = {}
) {
  const inner = makeInner(innerOverrides);
  const client = makeClient(clientOverrides);
  const wasm = makeWasm(wasmOverrides);
  const getWasm = vi.fn().mockResolvedValue(wasm);
  const resource = new TransactionsResource(inner, getWasm, client);
  return { resource, inner, client, wasm, getWasm };
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe("TransactionsResource", () => {
  describe("send — default path", () => {
    it("builds send request and submits", async () => {
      const { resource, inner } = makeResource();
      const result = await resource.send({
        account: "0xsender",
        to: "0xrecipient",
        token: "0xfaucet",
        type: "public",
        amount: 100,
      });
      expect(inner.newSendTransactionRequest).toHaveBeenCalled();
      expect(inner.executeTransaction).toHaveBeenCalled();
      expect(inner.proveTransaction).toHaveBeenCalled();
      expect(inner.submitProvenTransaction).toHaveBeenCalled();
      expect(inner.applyTransaction).toHaveBeenCalled();
      expect(result.txId).toBeDefined();
      expect(result.note).toBeNull();
    });

    it("waits for confirmation when waitForConfirmation=true", async () => {
      const { resource, inner } = makeResource();
      const committedStatus = {
        isCommitted: () => true,
        isDiscarded: () => false,
      };
      const tx = { transactionStatus: () => committedStatus };
      inner.getTransactions.mockResolvedValue([tx]);
      const result = await resource.send({
        account: "0xsender",
        to: "0xrecipient",
        token: "0xfaucet",
        type: "public",
        amount: 100,
        waitForConfirmation: true,
        timeout: 30000,
      });
      expect(inner.syncChain).toHaveBeenCalled();
      expect(result.txId).toBeDefined();
    });

    it("uses defaultProver from client when set", async () => {
      const prover = new FakeProver("remote|https://prover.example");
      const { resource, inner } = makeResource({}, { defaultProver: prover });
      await resource.send({
        account: "0xsender",
        to: "0xrecipient",
        token: "0xfaucet",
        type: "public",
        amount: 100,
      });
      expect(inner.proveTransaction).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ descriptor: prover.descriptor })
      );
      // The shared default is copied, not handed over to be consumed.
      expect(inner.proveTransaction.mock.calls[0][1]).not.toBe(prover);
    });

    it("keeps proving with the default prover across transactions", async () => {
      const prover = new FakeProver("remote|https://prover.example");
      const { resource, inner } = makeResource(
        { proveTransaction: consumingProveTransaction() },
        { defaultProver: prover }
      );
      const send = () =>
        resource.send({
          account: "0xsender",
          to: "0xrecipient",
          token: "0xfaucet",
          type: "public",
          amount: 100,
        });
      await send();
      await send();
      expect(inner.proveTransaction).toHaveBeenCalledTimes(2);
      for (const call of inner.proveTransaction.mock.calls) {
        expect(call[1].descriptor).toBe("remote|https://prover.example");
      }
      expect(prover.freed).toBe(false);
    });

    it("uses per-call prover over client.defaultProver", async () => {
      const defaultProver = new FakeProver("local");
      const callProver = new FakeProver("remote|https://custom.example");
      const { resource, inner } = makeResource({}, { defaultProver });
      await resource.send({
        account: "0xsender",
        to: "0xrecipient",
        token: "0xfaucet",
        type: "public",
        amount: 100,
        prover: callProver,
      });
      const passed = inner.proveTransaction.mock.calls[0][1];
      expect(passed.source).toBe(callProver);
      expect(passed).not.toBe(callProver);
    });

    it("keeps proving with a per-call prover the caller reuses", async () => {
      const callProver = new FakeProver("remote|https://custom.example");
      const { resource, inner } = makeResource({
        proveTransaction: consumingProveTransaction(),
      });
      const send = () =>
        resource.send({
          account: "0xsender",
          to: "0xrecipient",
          token: "0xfaucet",
          type: "public",
          amount: 100,
          prover: callProver,
        });
      await send();
      await send();
      expect(inner.proveTransaction).toHaveBeenCalledTimes(2);
      for (const call of inner.proveTransaction.mock.calls) {
        expect(call[1].source).toBe(callProver);
      }
      expect(callProver.freed).toBe(false);
    });

    it("copies a per-call prover with clone(), so a callback prover keeps its callback", async () => {
      // A callback prover serializes as "local", so the descriptor round-trip
      // would turn it into the built-in local prover.
      const callProver = new FakeProver("local");
      const deserializeSpy = vi.spyOn(FakeProver, "deserialize");
      try {
        const { resource, inner } = makeResource();
        await resource.send({
          account: "0xsender",
          to: "0xrecipient",
          token: "0xfaucet",
          type: "public",
          amount: 100,
          prover: callProver,
        });
        expect(deserializeSpy).not.toHaveBeenCalled();
        expect(inner.proveTransaction.mock.calls[0][1].source).toBe(callProver);
      } finally {
        deserializeSpy.mockRestore();
      }
    });

    it("passes a per-call prover directly in worker mode", async () => {
      const callProver = new FakeProver("remote|https://custom.example");
      const { resource, inner } = makeResource({ worker: {} });
      await resource.send({
        account: "0xsender",
        to: "0xrecipient",
        token: "0xfaucet",
        type: "public",
        amount: 100,
        prover: callProver,
      });
      expect(inner.proveTransaction).toHaveBeenCalledWith(
        expect.anything(),
        callProver
      );
      expect(callProver.freed).toBe(false);
    });

    it("copies defaultProver when passed explicitly as opts.prover", async () => {
      const prover = new FakeProver("remote|https://prover.example");
      const { resource, inner } = makeResource(
        { proveTransaction: consumingProveTransaction() },
        { defaultProver: prover }
      );
      await resource.send({
        account: "0xsender",
        to: "0xrecipient",
        token: "0xfaucet",
        type: "public",
        amount: 100,
        prover,
      });
      expect(prover.freed).toBe(false);
      await resource.send({
        account: "0xsender",
        to: "0xrecipient",
        token: "0xfaucet",
        type: "public",
        amount: 100,
      });
      expect(inner.proveTransaction).toHaveBeenCalledTimes(2);
      expect(prover.freed).toBe(false);
    });

    it("passes defaultProver directly without copying in worker mode", async () => {
      const prover = new FakeProver("remote|https://prover.example");
      const deserializeSpy = vi.spyOn(FakeProver, "deserialize");
      try {
        const { resource, inner } = makeResource(
          { worker: {} },
          { defaultProver: prover }
        );
        await resource.send({
          account: "0xsender",
          to: "0xrecipient",
          token: "0xfaucet",
          type: "public",
          amount: 100,
        });
        await resource.send({
          account: "0xsender",
          to: "0xrecipient",
          token: "0xfaucet",
          type: "public",
          amount: 100,
          prover,
        });
        expect(deserializeSpy).not.toHaveBeenCalled();
        expect(inner.proveTransaction).toHaveBeenNthCalledWith(
          1,
          expect.anything(),
          prover
        );
        expect(inner.proveTransaction).toHaveBeenNthCalledWith(
          2,
          expect.anything(),
          prover
        );
        expect(prover.freed).toBe(false);
      } finally {
        deserializeSpy.mockRestore();
      }
    });

    it("frees internal copy on pre-consumption rejection without freeing defaultProver or caller prover", async () => {
      const defaultProver = new FakeProver("remote|https://prover.example");
      const failBeforeConsume = vi
        .fn()
        .mockRejectedValue(new Error("worker init failed"));
      const { resource, inner } = makeResource(
        { proveTransaction: failBeforeConsume },
        { defaultProver }
      );
      await expect(
        resource.send({
          account: "0xsender",
          to: "0xrecipient",
          token: "0xfaucet",
          type: "public",
          amount: 100,
        })
      ).rejects.toThrow("worker init failed");
      const copied = inner.proveTransaction.mock.calls[0][1];
      expect(copied).not.toBe(defaultProver);
      expect(copied.freed).toBe(true);
      expect(defaultProver.freed).toBe(false);

      const callProver = new FakeProver("remote|https://custom.example");
      await expect(
        resource.send({
          account: "0xsender",
          to: "0xrecipient",
          token: "0xfaucet",
          type: "public",
          amount: 100,
          prover: callProver,
        })
      ).rejects.toThrow("worker init failed");
      expect(callProver.freed).toBe(false);
    });
  });

  describe("apply failure after a successful submit", () => {
    const storeError = new Error("IndexedDB quota exceeded");
    const calls = {
      send: (resource) =>
        resource.send({
          account: "0xsender",
          to: "0xrecipient",
          token: "0xfaucet",
          type: "public",
          amount: 100,
        }),
      mint: (resource) =>
        resource.mint({
          account: "0xfaucet",
          to: "0xrecipient",
          type: "public",
          amount: 500,
        }),
      consume: (resource) =>
        resource.consume({ account: "0xaccHex", notes: ["0xnote1"] }),
      custom: (resource) =>
        resource.execute({ account: "0xaccHex", script: "txScript" }),
    };

    const rejection = async (promise) => {
      try {
        await promise;
      } catch (error) {
        return error;
      }
      throw new Error("expected the call to reject");
    };

    it.each(Object.keys(calls))(
      "%s wraps it with ApplyTransactionAfterSubmitFailed",
      async (name) => {
        const { resource, inner } = makeResource({
          submitProvenTransaction: vi.fn().mockResolvedValue(42),
          applyTransaction: vi.fn().mockRejectedValue(storeError),
        });

        const caught = await rejection(calls[name](resource));

        expect(caught.code).toBe("ApplyTransactionAfterSubmitFailed");
        expect(caught.cause).toBe(storeError);
        expect(caught.transactionId).toBe("txHex");
        expect(caught.submissionHeight).toBe(42);
        expect(caught.message).toContain(
          "accepted into the node's mempool at block 42"
        );
        expect(inner.applyTransaction).toHaveBeenCalledWith(
          inner._txResult,
          42
        );
      }
    );

    it("leaves a submit failure unwrapped and never applies", async () => {
      const submitError = new Error("node rejected the transaction");
      const { resource, inner } = makeResource({
        submitProvenTransaction: vi.fn().mockRejectedValue(submitError),
      });

      const caught = await rejection(calls.send(resource));

      expect(caught).toBe(submitError);
      expect(caught.code).toBeUndefined();
      expect(inner.applyTransaction).not.toHaveBeenCalled();
    });

    it("leaves an execution failure unwrapped and never submits", async () => {
      const executeError = new Error("execution failed");
      const { resource, inner } = makeResource({
        executeTransaction: vi.fn().mockRejectedValue(executeError),
      });

      const caught = await rejection(calls.send(resource));

      expect(caught).toBe(executeError);
      expect(caught.code).toBeUndefined();
      expect(inner.submitProvenTransaction).not.toHaveBeenCalled();
    });
  });

  describe("send — returnNote path", () => {
    it("throws when reclaimAfter is set with returnNote=true", async () => {
      const { resource } = makeResource();
      await expect(
        resource.send({
          account: "0xsender",
          to: "0xrecipient",
          token: "0xfaucet",
          type: "public",
          amount: 100,
          returnNote: true,
          reclaimAfter: 1000,
        })
      ).rejects.toThrow("reclaimAfter and timelockUntil are not supported");
    });

    it("throws when timelockUntil is set with returnNote=true", async () => {
      const { resource } = makeResource();
      await expect(
        resource.send({
          account: "0xsender",
          to: "0xrecipient",
          token: "0xfaucet",
          type: "public",
          amount: 100,
          returnNote: true,
          timelockUntil: 9999,
        })
      ).rejects.toThrow("reclaimAfter and timelockUntil are not supported");
    });

    it("builds P2ID note and returns note object", async () => {
      const { resource, inner, wasm } = makeResource();
      const result = await resource.send({
        account: "0xsender",
        to: "0xrecipient",
        token: "0xfaucet",
        type: "public",
        amount: 50,
        returnNote: true,
      });
      expect(wasm.Note.createP2IDNote).toHaveBeenCalled();
      expect(result.note).toBe("p2idNote");
      expect(result.txId).toBeDefined();

      // This path assembles its own request, so it must start from a fee-aware
      // builder for the sender — the account whose auth procedure pays. A bare
      // `new wasm.TransactionRequestBuilder()` aborts with
      // ERR_FEE_CONVERSION_INFO_MISSING wherever the chain charges a fee.
      expect(inner.feeAwareTransactionRequestBuilder).toHaveBeenCalledWith(
        expect.objectContaining({ hex: "0xsender" })
      );
    });
  });

  describe("createNetworkNote", () => {
    it("throws when both recipient and script are provided", async () => {
      const { resource } = makeResource();
      await expect(
        resource.createNetworkNote({
          account: "0xsender",
          target: "0xtarget",
          recipient: "customRecipient",
          script: "myScript",
        })
      ).rejects.toThrow(/recipient.*script.*not both/i);
    });

    it("throws when neither recipient nor script is provided", async () => {
      const { resource } = makeResource();
      await expect(
        resource.createNetworkNote({
          account: "0xsender",
          target: "0xtarget",
        })
      ).rejects.toThrow(/recipient.*script/i);
    });

    it("builds a network note from a script (recipient path) and submits", async () => {
      const { resource, inner, wasm } = makeResource();
      const result = await resource.createNetworkNote({
        account: "0xsender",
        target: "0xtarget",
        script: "myScript",
        inputs: [1n],
      });

      expect(wasm.NetworkAccountTarget).toHaveBeenCalledWith(
        expect.anything(),
        undefined
      );
      // Since 0.17 the kernel prices the note through a procedure call on the
      // target, so the emitting request declares it as a foreign account, which
      // pins that state at the reference block rather than depending on the
      // client resolving the account lazily.
      // `new AccountStorageRequirements()` returns the constructed double, not the
      // mock's return value, so only the account is matched exactly here.
      expect(wasm.ForeignAccount.public).toHaveBeenCalledWith(
        "targetIdObj",
        expect.anything()
      );
      const declared = lastBuilder.withForeignAccounts.mock.calls[0][0];
      expect(declared.pushed).toEqual(["foreignAcc"]);
      expect(wasm.NoteTag.withAccountTarget).toHaveBeenCalledWith(
        "targetIdObj"
      );
      expect(wasm.NoteMetadata).toHaveBeenCalledWith(
        expect.anything(),
        "Public",
        "networkTag"
      );
      expect(wasm.Felt).toHaveBeenCalledWith(1n);
      expect(wasm.FeltArray).toHaveBeenCalledWith([{ felt: 1n }]);
      expect(wasm.NoteStorage).toHaveBeenCalledWith({
        feltArray: [{ felt: 1n }],
      });
      expect(wasm.NoteRecipient.fromScript).toHaveBeenCalledWith(
        "myScript",
        expect.anything() // NoteStorage instance
      );
      expect(wasm.Note.withAttachments).toHaveBeenCalledWith(
        expect.anything(), // NoteAssets instance
        expect.anything(), // NoteMetadata instance
        "recipientFromScript",
        ["targetAttachment"]
      );
      expect(inner.executeTransaction).toHaveBeenCalled();
      expect(result.note).toBe("networkNote");
      expect(result.txId).toBeDefined();

      // Assembles its own request, so it must start from a fee-aware builder for
      // the sender — the account whose auth procedure pays.
      expect(inner.feeAwareTransactionRequestBuilder).toHaveBeenCalledWith(
        expect.objectContaining({ hex: "0xsender" })
      );
    });

    // The constructor takes the hint by value: given the caller's own hint, the
    // browser frees it, and the next note created with it silently gets
    // `always`.
    it("passes a fresh copy of executionHint for each note, never the caller's hint", async () => {
      const { resource, wasm } = makeResource();
      const copies = [{ copy: 1 }, { copy: 2 }];
      const executionHint = {
        clone: vi.fn(() => copies[executionHint.clone.mock.calls.length - 1]),
      };

      for (let i = 0; i < 2; i++) {
        await resource.createNetworkNote({
          account: "0xsender",
          target: "0xtarget",
          executionHint,
          script: "s",
        });
      }

      expect(executionHint.clone).toHaveBeenCalledTimes(2);
      const passed = wasm.NetworkAccountTarget.mock.calls.map(
        (call) => call[1]
      );
      expect(passed).toEqual(copies);
      expect(passed).not.toContain(executionHint);
    });

    it("uses a pre-built recipient without building one from a script", async () => {
      const { resource, wasm } = makeResource();
      await resource.createNetworkNote({
        account: "0xsender",
        target: "0xtarget",
        recipient: "customRecipient",
      });
      expect(wasm.NoteRecipient.fromScript).not.toHaveBeenCalled();
      expect(wasm.Note.withAttachments).toHaveBeenCalledWith(
        expect.anything(), // NoteAssets instance
        expect.anything(), // NoteMetadata instance
        "customRecipient",
        ["targetAttachment"]
      );
    });

    it("appends an extra attachment after the required NetworkAccountTarget one", async () => {
      const { resource, wasm } = makeResource();
      await resource.createNetworkNote({
        account: "0xsender",
        target: "0xtarget",
        script: "s",
        attachment: [9n],
      });
      expect(wasm.Note.withAttachments).toHaveBeenCalledWith(
        expect.anything(), // NoteAssets instance
        expect.anything(), // NoteMetadata instance
        "recipientFromScript",
        ["targetAttachment", { attachment: [9n] }]
      );
    });

    it("threads assets into NoteAssets instead of defaulting to empty", async () => {
      const { resource, wasm } = makeResource();
      await resource.createNetworkNote({
        account: "0xsender",
        target: "0xtarget",
        script: "s",
        assets: { token: "0xtoken", amount: 5 },
      });
      expect(wasm.FungibleAsset).toHaveBeenCalledWith(
        expect.anything(),
        BigInt(5)
      );
      expect(wasm.NoteAssets).toHaveBeenCalledWith([expect.anything()]);
    });

    it("uses a pre-built NetworkAccountTarget directly without reconstructing it", async () => {
      const { resource, wasm } = makeResource();
      const preBuilt = Object.create(wasm.NetworkAccountTarget.prototype);
      preBuilt.targetId = vi.fn(() => "preBuiltTargetId");
      preBuilt.toAttachment = vi.fn(() => "preBuiltAttachment");

      await resource.createNetworkNote({
        account: "0xsender",
        target: preBuilt,
        script: "s",
      });

      // Only the initial call from makeResource's implicit setup counts —
      // assert it was not invoked again to build a new target for this call.
      expect(wasm.NetworkAccountTarget).not.toHaveBeenCalled();
      expect(wasm.NoteTag.withAccountTarget).toHaveBeenCalledWith(
        "preBuiltTargetId"
      );
      expect(wasm.Note.withAttachments).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        ["preBuiltAttachment"]
      );
    });

    it("waits for confirmation when waitForConfirmation=true", async () => {
      const committedStatus = {
        isCommitted: () => true,
        isDiscarded: () => false,
      };
      const tx = { transactionStatus: () => committedStatus };
      const { resource, inner } = makeResource({
        getTransactions: vi.fn().mockResolvedValue([tx]),
      });
      const result = await resource.createNetworkNote({
        account: "0xsender",
        target: "0xtarget",
        script: "s",
        waitForConfirmation: true,
        timeout: 5000,
      });
      expect(inner.syncChain).toHaveBeenCalled();
      expect(result.txId).toBeDefined();
    });
  });

  describe("mint", () => {
    it("builds mint request and submits", async () => {
      const { resource, inner } = makeResource();
      const result = await resource.mint({
        account: "0xfaucet",
        to: "0xrecipient",
        type: "public",
        amount: 500,
      });
      expect(inner.newMintTransactionRequest).toHaveBeenCalled();
      expect(inner.executeTransaction).toHaveBeenCalled();
      expect(result.txId).toBeDefined();
    });
  });

  describe("bridge", () => {
    it("builds a B2AGG request and submits", async () => {
      const { resource, inner, wasm } = makeResource();
      const result = await resource.bridge({
        account: "0xsender",
        bridgeAccount: "0xbridge",
        token: "0xfaucet",
        amount: 100,
        destinationNetwork: 1,
        destinationAddress: "0x000000000000000000000000000000000000dEaD",
      });

      expect(wasm.EthAddress.fromHex).toHaveBeenCalledWith(
        "0x000000000000000000000000000000000000dEaD"
      );
      // Pin the argument order — a sender/bridge/faucet swap is the highest-risk
      // bug for this builder, so assert each position by its resolved id.
      expect(inner.newB2AggTransactionRequest).toHaveBeenCalledWith(
        expect.objectContaining({ hex: "0xsender" }),
        expect.objectContaining({ hex: "0xbridge" }),
        expect.objectContaining({ hex: "0xfaucet" }),
        100n, // amount normalized to bigint
        1, // destination network
        expect.objectContaining({
          hex: "0x000000000000000000000000000000000000dEaD",
        })
      );
      expect(inner.executeTransaction).toHaveBeenCalled();
      expect(result.txId).toBeDefined();
    });

    it("waits for confirmation when waitForConfirmation=true", async () => {
      const committedStatus = {
        isCommitted: () => true,
        isDiscarded: () => false,
      };
      const tx = { transactionStatus: () => committedStatus };
      const { resource, inner } = makeResource({
        getTransactions: vi.fn().mockResolvedValue([tx]),
      });
      const result = await resource.bridge({
        account: "0xsender",
        bridgeAccount: "0xbridge",
        token: "0xfaucet",
        amount: 100,
        destinationNetwork: 1,
        destinationAddress: "0x000000000000000000000000000000000000dEaD",
        waitForConfirmation: true,
        timeout: 5000,
      });
      expect(inner.syncChain).toHaveBeenCalled();
      expect(result.txId).toBeDefined();
    });
  });

  describe("number amounts", () => {
    const calls = {
      send: (resource, amount) =>
        resource.send({ account: "0xa", to: "0xb", token: "0xf", amount }),
      "send with returnNote": (resource, amount) =>
        resource.send({
          account: "0xa",
          to: "0xb",
          token: "0xf",
          amount,
          returnNote: true,
        }),
      mint: (resource, amount) =>
        resource.mint({ account: "0xf", to: "0xb", amount }),
      bridge: (resource, amount) =>
        resource.bridge({
          account: "0xa",
          bridgeAccount: "0xbridge",
          token: "0xf",
          amount,
          destinationNetwork: 1,
          destinationAddress: "0x000000000000000000000000000000000000dEaD",
        }),
    };

    describe.each(Object.keys(calls))("%s", (method) => {
      it.each([
        ["above 2^53 - 1", Number.MAX_SAFE_INTEGER + 2],
        ["fractional", 1.5],
        ["NaN", NaN],
      ])(
        "rejects a number that is %s before any WASM call",
        async (_l, amount) => {
          const { resource, wasm } = makeResource();
          await expect(calls[method](resource, amount)).rejects.toThrow(
            /amount must be a safe integer/
          );
          expect(wasm.AccountId.fromHex).not.toHaveBeenCalled();
          expect(wasm.FungibleAsset).not.toHaveBeenCalled();
        }
      );

      it("forwards a bigint above 2^53 - 1 exactly", async () => {
        const { resource, inner, wasm } = makeResource();
        await calls[method](resource, 9007199254740993n);
        const forwarded = {
          send: () => inner.newSendTransactionRequest.mock.calls[0][4],
          "send with returnNote": () => wasm.FungibleAsset.mock.calls[0][1],
          mint: () => inner.newMintTransactionRequest.mock.calls[0][3],
          bridge: () => inner.newB2AggTransactionRequest.mock.calls[0][3],
        }[method]();
        expect(forwarded).toBe(9007199254740993n);
      });
    });
  });

  describe("number amounts on swap, pswap and network notes", () => {
    const pswapNote = { note: "0xpswapNote", account: "0xaccHex" };
    const calls = {
      "swap offer": (r, amount) =>
        r.swap({
          account: "0xaccHex",
          offer: { token: "0xo", amount },
          request: { token: "0xw", amount: 5n },
          type: "public",
        }),
      "swap request": (r, amount) =>
        r.swap({
          account: "0xaccHex",
          offer: { token: "0xo", amount: 5n },
          request: { token: "0xw", amount },
          type: "public",
        }),
      "pswapCreate offer": (r, amount) =>
        r.pswapCreate({
          account: "0xaccHex",
          offer: { token: "0xo", amount },
          request: { token: "0xw", amount: 5n },
          type: "public",
        }),
      "pswapCreate request": (r, amount) =>
        r.pswapCreate({
          account: "0xaccHex",
          offer: { token: "0xo", amount: 5n },
          request: { token: "0xw", amount },
          type: "public",
        }),
      "pswapConsume fillAmount": (r, amount) =>
        r.pswapConsume({ ...pswapNote, fillAmount: amount }),
      "pswapConsume noteFillAmount": (r, amount) =>
        r.pswapConsume({
          ...pswapNote,
          fillAmount: 1n,
          noteFillAmount: amount,
        }),
      "createNetworkNote asset": (r, amount) =>
        r.createNetworkNote({
          account: "0xsender",
          target: "0xtarget",
          script: "myScript",
          assets: { token: "0xf", amount },
        }),
    };

    describe.each(Object.keys(calls))("%s", (name) => {
      it.each([
        ["above 2^53 - 1", Number.MAX_SAFE_INTEGER + 2],
        ["fractional", 1.5],
      ])("rejects a number that is %s", async (_l, amount) => {
        const { resource, inner, wasm } = makeResource();
        await expect(calls[name](resource, amount)).rejects.toThrow(
          /amount must be a safe integer/
        );
        expect(inner.newSwapTransactionRequest).not.toHaveBeenCalled();
        expect(inner.newPswapCreateTransactionRequest).not.toHaveBeenCalled();
        expect(inner.newPswapConsumeTransactionRequest).not.toHaveBeenCalled();
        expect(wasm.FungibleAsset).not.toHaveBeenCalled();
      });

      it("forwards a bigint above 2^53 - 1 exactly", async () => {
        const { resource, inner, wasm } = makeResource();
        await calls[name](resource, 9007199254740993n);
        const forwarded = {
          "swap offer": () => inner.newSwapTransactionRequest.mock.calls[0][2],
          "swap request": () =>
            inner.newSwapTransactionRequest.mock.calls[0][4],
          "pswapCreate offer": () =>
            inner.newPswapCreateTransactionRequest.mock.calls[0][2],
          "pswapCreate request": () =>
            inner.newPswapCreateTransactionRequest.mock.calls[0][4],
          "pswapConsume fillAmount": () =>
            inner.newPswapConsumeTransactionRequest.mock.calls[0][2],
          "pswapConsume noteFillAmount": () =>
            inner.newPswapConsumeTransactionRequest.mock.calls[0][3],
          "createNetworkNote asset": () => wasm.FungibleAsset.mock.calls[0][1],
        }[name]();
        expect(forwarded).toBe(9007199254740993n);
      });
    });
  });

  describe("withdrawUsdcx", () => {
    const RECIPIENT =
      "0x1112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f30";

    it.each([0, 6, 4294967295])(
      "builds and submits an xReserve burn request for destination domain %s",
      async (destinationDomain) => {
        const { resource, inner } = makeResource();
        const result = await resource.withdrawUsdcx({
          account: "0xsender",
          token: "0xfaucet",
          amount: 250,
          destinationDomain,
          destinationRecipient: RECIPIENT,
        });

        // Pin the argument order: a sender/faucet swap burns from the wrong side.
        expect(inner.newXReserveBurnTransactionRequest).toHaveBeenCalledWith(
          expect.objectContaining({ hex: "0xsender" }),
          expect.objectContaining({ hex: "0xfaucet" }),
          250n,
          destinationDomain,
          Uint8Array.from(
            RECIPIENT.slice(2)
              .match(/../g)
              .map((byte) => parseInt(byte, 16))
          )
        );
        expect(inner.executeTransaction).toHaveBeenCalled();
        expect(result.txId).toBeDefined();
      }
    );

    it.each([
      ["missing", undefined],
      ["null", null],
      ["a string", "6"],
      ["a bigint", 6n],
      ["NaN", NaN],
      ["infinite", Infinity],
      ["fractional", 1.5],
      ["negative", -1],
      ["above u32", 4294967296],
    ])("rejects a destinationDomain that is %s", async (_label, domain) => {
      const { resource, inner, wasm } = makeResource();
      inner.newXReserveBurnTransactionRequest.mockRejectedValue(
        new Error("Withdrawal request builder reached")
      );
      await expect(
        resource.withdrawUsdcx({
          account: "0xsender",
          token: "0xfaucet",
          amount: 250,
          destinationDomain: domain,
          destinationRecipient: RECIPIENT,
        })
      ).rejects.toThrow(
        /destinationDomain must be an integer from 0 to 4294967295/
      );
      expect(wasm.AccountId.fromHex).not.toHaveBeenCalled();
      expect(inner.newXReserveBurnTransactionRequest).not.toHaveBeenCalled();
    });

    it.each([
      ["missing 0x prefix", RECIPIENT.slice(2)],
      ["31 bytes", RECIPIENT.slice(0, -2)],
      ["non-hex digit", RECIPIENT.slice(0, -1) + "g"],
    ])("rejects a destinationRecipient with %s", async (_label, recipient) => {
      const { resource, inner } = makeResource();
      await expect(
        resource.withdrawUsdcx({
          account: "0xsender",
          token: "0xfaucet",
          amount: 250,
          destinationDomain: 6,
          destinationRecipient: recipient,
        })
      ).rejects.toThrow(/destinationRecipient/);
      expect(inner.newXReserveBurnTransactionRequest).not.toHaveBeenCalled();
    });

    it.each([
      ["above 2^53 - 1", Number.MAX_SAFE_INTEGER + 2],
      ["fractional", 1.5],
      ["NaN", NaN],
    ])(
      "rejects a number amount that is %s before any WASM call",
      async (_label, amount) => {
        const { resource, inner, wasm } = makeResource();
        await expect(
          resource.withdrawUsdcx({
            account: "0xsender",
            token: "0xfaucet",
            amount,
            destinationDomain: 6,
            destinationRecipient: RECIPIENT,
          })
        ).rejects.toThrow(/amount/);
        expect(wasm.AccountId.fromHex).not.toHaveBeenCalled();
        expect(inner.newXReserveBurnTransactionRequest).not.toHaveBeenCalled();
      }
    );

    it("forwards a bigint amount above 2^53 - 1 exactly", async () => {
      const { resource, inner } = makeResource();
      await resource.withdrawUsdcx({
        account: "0xsender",
        token: "0xfaucet",
        amount: 9007199254740993n,
        destinationDomain: 6,
        destinationRecipient: RECIPIENT,
      });
      expect(inner.newXReserveBurnTransactionRequest.mock.calls[0][2]).toBe(
        9007199254740993n
      );
    });

    it("documents a destinationRecipient the validator accepts", () => {
      const skill = readFileSync(
        new URL("../../../skills/web-client-usage/SKILL.md", import.meta.url),
        "utf8"
      );
      const documented = skill.match(
        /withdrawUsdcx\(\{[^}]*?destinationRecipient: ([^,\n]+),/s
      )?.[1];
      expect(documented).toBeDefined();
      expect(documented).toMatch(/^"0x[0-9a-fA-F]{64}"$/);
    });
  });

  describe("claimAggLayerDeposit", () => {
    const claimOpts = (overrides = {}) => ({
      account: "0xsender",
      bridgeAccount: "0xbridge",
      proof: "proofData",
      leaf: "leafData",
      scale: 10,
      ...overrides,
    });

    it("submits the CLAIM note as the sender with the bridge declared", async () => {
      const { resource, inner, wasm } = makeResource();
      const result = await resource.claimAggLayerDeposit(claimOpts());

      // Pin the argument order: a bridge/sender swap targets the wrong account.
      expect(wasm.Note.createClaimNote).toHaveBeenCalledWith(
        "proofData",
        "leafData",
        10,
        expect.objectContaining({ hex: "0xbridge" }),
        expect.objectContaining({ hex: "0xsender" })
      );
      const [executing] = inner.feeAwareTransactionRequestBuilder.mock.calls[0];
      expect(executing.hex).toBe("0xsender");
      const [outputs] = lastBuilder.withOwnOutputNotes.mock.calls[0];
      expect(outputs._items).toEqual(["claimNote"]);
      const [declared] = lastBuilder.withForeignAccounts.mock.calls[0];
      expect(declared.pushed).toHaveLength(1);
      expect(wasm.ForeignAccount.public.mock.calls[0][0].hex).toBe("0xbridge");
      expect(inner.executeTransaction.mock.calls[0][0].hex).toBe("0xsender");
      // The built request, not the builder, is what gets submitted.
      expect(inner.executeTransaction.mock.calls[0][1]).toBe("txRequest");
      expect(result.note).toBe("claimNote");
      expect(result.txId).toBeDefined();
      expect(result.result).toBeDefined();
    });

    it("waits for confirmation when waitForConfirmation=true", async () => {
      const { resource } = makeResource();
      let confirmed = false;
      const waitFor = vi.spyOn(resource, "waitFor").mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => {
              confirmed = true;
              resolve();
            }, 0)
          )
      );
      const result = await resource.claimAggLayerDeposit(
        claimOpts({ waitForConfirmation: true, timeout: 5000 })
      );
      expect(waitFor).toHaveBeenCalledWith(result.txId.toHex(), {
        timeout: 5000,
      });
      // A call that does not await the confirmation resolves first.
      expect(confirmed).toBe(true);
    });

    it.each([
      ["fractional", 1.5],
      ["negative", -1],
      ["above 18", 19],
      ["NaN", NaN],
      ["a string", "10"],
    ])(
      "rejects a scale that is %s before any WASM call",
      async (_label, scale) => {
        const { resource, wasm } = makeResource();
        await expect(
          resource.claimAggLayerDeposit(claimOpts({ scale }))
        ).rejects.toThrow(/scale must be an integer from 0 to 18/);
        expect(wasm.AccountId.fromHex).not.toHaveBeenCalled();
        expect(wasm.Note.createClaimNote).not.toHaveBeenCalled();
      }
    );
  });

  describe("consume", () => {
    it("builds consume request for note IDs and submits", async () => {
      const { resource, inner } = makeResource();
      const result = await resource.consume({
        account: "0xaccHex",
        notes: ["0xnote1", "0xnote2"],
      });
      expect(inner.newConsumeTransactionRequest).toHaveBeenCalled();
      expect(inner.executeTransaction).toHaveBeenCalled();
      expect(result.txId).toBeDefined();
    });

    it("handles single note instead of array", async () => {
      const { resource, inner } = makeResource();
      await resource.consume({
        account: "0xaccHex",
        notes: "0xnote1",
      });
      expect(inner.newConsumeTransactionRequest).toHaveBeenCalled();
    });

    it("uses NoteAndArgs builder path when direct Note objects passed", async () => {
      const { resource, wasm, inner } = makeResource();
      const directNote = {
        id: vi.fn().mockReturnValue({ toString: () => "noteid" }),
        assets: vi.fn(),
        // no toNote method — that's the key distinguisher
      };
      await resource.consume({
        account: "0xaccHex",
        notes: [directNote],
      });
      expect(wasm.NoteAndArgs).toHaveBeenCalledWith(directNote, null);
      expect(inner.feeAwareTransactionRequestBuilder).toHaveBeenCalledWith(
        expect.objectContaining({ hex: "0xaccHex" })
      );
    });

    it("unwraps InputNoteRecord via toNote() in standard path", async () => {
      const noteRecord = { toNote: vi.fn().mockReturnValue("note") };
      const { resource, inner } = makeResource();
      await resource.consume({
        account: "0xaccHex",
        notes: [noteRecord],
      });
      expect(noteRecord.toNote).toHaveBeenCalledOnce();
      expect(inner.newConsumeTransactionRequest).toHaveBeenCalled();
    });

    it("fetches note by string in standard path", async () => {
      const { resource, inner } = makeResource();
      await resource.consume({
        account: "0xaccHex",
        notes: ["0xnoteHex"],
      });
      expect(inner.getInputNote).toHaveBeenCalledWith("0xnoteHex");
    });

    it("throws when note not found by string in standard path", async () => {
      const { resource, inner } = makeResource({
        getInputNote: vi.fn().mockResolvedValue(null),
      });
      await expect(
        resource.consume({
          account: "0xaccHex",
          notes: ["0xmissing"],
        })
      ).rejects.toThrow("Note not found: 0xmissing");
    });

    it("resolves NoteId object with constructor.fromHex in standard path", async () => {
      const { resource, inner } = makeResource();
      const noteIdObj = {
        toString: vi.fn().mockReturnValue("0xnoteIdHex"),
        constructor: { fromHex: vi.fn() },
      };
      await resource.consume({
        account: "0xaccHex",
        notes: [noteIdObj],
      });
      expect(inner.getInputNote).toHaveBeenCalledWith("0xnoteIdHex");
    });

    it("passes through unknown object as-is in standard path", async () => {
      // If input is not a string, not a toNote(), not a NoteId with fromHex
      // then #resolveNoteInput returns it as-is (treated as raw Note).
      const unknownNote = { someData: true };
      const { resource, inner } = makeResource();
      // Standard path uses it directly (falls through to return input)
      // But it goes to newConsumeTransactionRequest, which is mocked
      await resource.consume({
        account: "0xaccHex",
        notes: [unknownNote],
      });
      expect(inner.newConsumeTransactionRequest).toHaveBeenCalledWith(
        [unknownNote],
        expect.objectContaining({ hex: "0xaccHex" })
      );
    });

    it("names the consuming account so the request can gate fee conversion info", async () => {
      const { resource, inner } = makeResource();
      await resource.consume({ account: "0xaccHex", notes: ["0xnoteHex"] });
      const [, requestAccountId] =
        inner.newConsumeTransactionRequest.mock.calls[0];
      const [executeAccountId] = inner.executeTransaction.mock.calls[0];
      expect(requestAccountId.toString()).toBe("0xaccHex");
      expect(requestAccountId.toString()).toBe(executeAccountId.toString());
    });
  });

  describe("consumeAll", () => {
    // The account these tests consume for; entries are matched against it.
    const ACC = "0xaccHex";

    // A ConsumableNoteRecord: consumable now, or block-locked when a height is
    // given (the screener's `ConsumableAfter`).
    const consumableNote = (note, afterBlock = null, root = P2ID_ROOT) => ({
      inputNoteRecord: vi.fn().mockReturnValue(noteRecord(note, root)),
      noteConsumability: vi.fn().mockReturnValue([
        {
          accountId: () => ({ toString: () => ACC }),
          consumptionStatus: () => ({
            isConsumableNow: () => afterBlock == null,
            consumableAfterBlock: () => afterBlock,
          }),
        },
      ]),
    });

    // A never-consumable status reports no unlock block either, so only the
    // status reader keeps it out of the request.
    const neverConsumableNote = (note) => ({
      inputNoteRecord: vi.fn().mockReturnValue(noteRecord(note)),
      noteConsumability: vi.fn().mockReturnValue([
        {
          accountId: () => ({ toString: () => ACC }),
          consumptionStatus: () => ({
            isConsumableNow: () => false,
            consumableAfterBlock: () => null,
          }),
        },
      ]),
    });

    it("returns empty result when no consumable notes", async () => {
      const { resource, inner } = makeResource({
        getConsumableNotes: vi.fn().mockResolvedValue([]),
      });
      const result = await resource.consumeAll({ account: "0xaccHex" });
      expect(result).toEqual({ txId: null, consumed: 0, remaining: 0 });
    });

    it.each([
      ["hex", "0xaccHex", 1],
      ["bech32", "mBech32Account", 0],
      ["Account or AccountHeader", undefined, 0],
    ])(
      "moves the AccountId resolved from %s into getConsumableNotes",
      async (_, ref, hexParses) => {
        const resolved = new FakeAccountId(ACC);
        const fromHex = vi.fn((hex) => new FakeAccountId(hex));
        if (hexParses === 1) fromHex.mockReturnValueOnce(resolved);
        const { resource, inner } = makeResource(
          { getConsumableNotes: consumeAccountId([]) },
          {},
          {
            AccountId: {
              fromHex,
              fromBech32: vi.fn().mockReturnValue(resolved),
            },
          }
        );

        await resource.consumeAll({ account: ref ?? { id: () => resolved } });

        expect(fromHex).toHaveBeenCalledTimes(hexParses);
        expect(inner.getConsumableNotes.mock.calls[0][0]).toBe(resolved);
        expect(resolved.freed).toBe(true);
        expect(inner.newConsumeTransactionRequest).not.toHaveBeenCalled();
      }
    );

    it("returns empty result when consumable is null", async () => {
      const { resource } = makeResource({
        getConsumableNotes: vi.fn().mockResolvedValue(null),
      });
      const result = await resource.consumeAll({ account: "0xaccHex" });
      expect(result).toEqual({ txId: null, consumed: 0, remaining: 0 });
    });

    it("consumes all notes and returns count", async () => {
      const note1 = consumableNote("n1");
      const note2 = consumableNote("n2");
      const { resource, inner } = makeResource({
        getConsumableNotes: vi.fn().mockResolvedValue([note1, note2]),
      });
      const result = await resource.consumeAll({ account: "0xaccHex" });
      expect(inner.newConsumeTransactionRequest).toHaveBeenCalledWith(
        ["n1", "n2"],
        expect.objectContaining({ hex: "0xaccHex" })
      );
      expect(result.consumed).toBe(2);
      expect(result.remaining).toBe(0);
      expect(result.txId).toBeDefined();
    });

    it("leaves the caller's AccountId usable across calls", async () => {
      const { resource, inner } = makeResource(
        { getConsumableNotes: consumeAccountId([]) },
        {},
        {
          AccountId: {
            fromHex: vi.fn((hex) => new FakeAccountId(hex)),
            fromBech32: vi.fn(),
          },
        }
      );
      const mine = new FakeAccountId("0xaccHex");
      await resource.consumeAll({ account: mine });
      await resource.consumeAll({ account: mine });
      expect(mine.freed).toBe(false);
      expect(inner.getConsumableNotes).toHaveBeenCalledTimes(2);
    });

    it("replaces the account id getConsumableNotes consumed, once", async () => {
      // getConsumableNotes takes AccountId by value, so the WASM wrapper it was
      // given is freed by that call. Handing the same instance to the request
      // constructor or to submit would be a use-after-free. Both of those take
      // `&AccountId` though, which borrows, so a single replacement serves both
      // — allocating a second wrapper would be waste, not safety.
      const note = consumableNote("n1");
      const fromHex = vi.fn((hex) => new FakeAccountId(hex));
      const { resource, inner } = makeResource(
        { getConsumableNotes: consumeAccountId([note]) },
        {},
        { AccountId: { fromHex } }
      );
      await resource.consumeAll({ account: "0xaccHex" });
      const [consumedAccountId] = inner.getConsumableNotes.mock.calls[0];
      const [, requestAccountId] =
        inner.newConsumeTransactionRequest.mock.calls[0];
      const [executeAccountId] = inner.executeTransaction.mock.calls[0];
      expect(fromHex).toHaveBeenCalledTimes(2);
      expect(consumedAccountId).toBe(fromHex.mock.results[0].value);
      expect(consumedAccountId.freed).toBe(true);
      expect(requestAccountId).not.toBe(consumedAccountId);
      expect(executeAccountId).toBe(requestAccountId);
      expect(requestAccountId.toString()).toBe("0xaccHex");
    });

    it("skips block-locked notes, in the request and in the counts", async () => {
      // A block-locked note cannot be consumed yet and would fail the whole
      // transaction; notes.listAvailable hides it, so consumeAll must too.
      const { resource, inner } = makeResource({
        getConsumableNotes: vi
          .fn()
          .mockResolvedValue([
            consumableNote("now"),
            consumableNote("locked", 12345),
          ]),
      });
      const result = await resource.consumeAll({ account: "0xaccHex" });
      expect(inner.newConsumeTransactionRequest).toHaveBeenCalledWith(
        ["now"],
        expect.objectContaining({ hex: "0xaccHex" })
      );
      expect(result.consumed).toBe(1);
      expect(result.remaining).toBe(0);
    });

    it("returns an empty result when every consumable note is block-locked", async () => {
      const { resource, inner } = makeResource({
        getConsumableNotes: vi
          .fn()
          .mockResolvedValue([consumableNote("locked", 999)]),
      });
      const result = await resource.consumeAll({ account: "0xaccHex" });
      expect(result).toEqual({ txId: null, consumed: 0, remaining: 0 });
      expect(inner.newConsumeTransactionRequest).not.toHaveBeenCalled();
    });

    it("skips a never-consumable note, which reports no unlock block either", async () => {
      const { resource, inner } = makeResource({
        getConsumableNotes: vi
          .fn()
          .mockResolvedValue([
            consumableNote("now"),
            neverConsumableNote("never"),
          ]),
      });
      const result = await resource.consumeAll({ account: "0xaccHex" });
      expect(inner.newConsumeTransactionRequest).toHaveBeenCalledWith(
        ["now"],
        expect.objectContaining({ hex: "0xaccHex" })
      );
      expect(result.consumed).toBe(1);
    });

    it("consumes only P2ID and P2IDE payments, never another trader's PSWAP order", async () => {
      // The screener lists a public PSWAP order for any account holding the
      // asset it requests. Consuming it fills the order from this vault at the
      // creator's price, so consumeAll must leave it for an explicit consume.
      const { resource, inner } = makeResource({
        getConsumableNotes: vi
          .fn()
          .mockResolvedValue([
            consumableNote("p2id", null, P2ID_ROOT),
            consumableNote("pswapOrder", null, PSWAP_ROOT),
            consumableNote("p2ide", null, P2IDE_ROOT),
          ]),
      });
      const result = await resource.consumeAll({ account: ACC });
      expect(inner.newConsumeTransactionRequest).toHaveBeenCalledWith(
        ["p2id", "p2ide"],
        expect.objectContaining({ hex: ACC })
      );
      expect(result.consumed).toBe(2);
      expect(result.remaining).toBe(0);
    });

    it("submits nothing when the only consumable note is not a payment", async () => {
      const { resource, inner } = makeResource({
        getConsumableNotes: vi
          .fn()
          .mockResolvedValue([consumableNote("pswapOrder", null, PSWAP_ROOT)]),
      });
      const result = await resource.consumeAll({ account: ACC });
      expect(result).toEqual({ txId: null, consumed: 0, remaining: 0 });
      expect(inner.newConsumeTransactionRequest).not.toHaveBeenCalled();
      expect(inner.executeTransaction).not.toHaveBeenCalled();
    });

    it("reads the queried account's entry, not another account's", async () => {
      const mixed = {
        inputNoteRecord: vi.fn().mockReturnValue(noteRecord("mixed")),
        noteConsumability: vi.fn().mockReturnValue([
          {
            accountId: () => ({ toString: () => ACC }),
            consumptionStatus: () => ({
              isConsumableNow: () => false,
              consumableAfterBlock: () => 12345,
            }),
          },
          {
            accountId: () => ({ toString: () => "0xother" }),
            consumptionStatus: () => ({
              isConsumableNow: () => true,
              consumableAfterBlock: () => null,
            }),
          },
        ]),
      };
      const { resource, inner } = makeResource({
        getConsumableNotes: vi.fn().mockResolvedValue([mixed]),
      });
      const result = await resource.consumeAll({ account: ACC });
      expect(result).toEqual({ txId: null, consumed: 0, remaining: 0 });
      expect(inner.newConsumeTransactionRequest).not.toHaveBeenCalled();
    });

    it("respects maxNotes option", async () => {
      const notes = Array.from({ length: 5 }, (_, i) =>
        consumableNote(`n${i}`)
      );
      const { resource } = makeResource({
        getConsumableNotes: vi.fn().mockResolvedValue(notes),
      });
      const result = await resource.consumeAll({
        account: "0xaccHex",
        maxNotes: 3,
      });
      expect(result.consumed).toBe(3);
      expect(result.remaining).toBe(2);
    });

    it("returns early when maxNotes=0 reduces toConsume to empty", async () => {
      const notes = [consumableNote("n1")];
      const { resource } = makeResource({
        getConsumableNotes: vi.fn().mockResolvedValue(notes),
      });
      const result = await resource.consumeAll({
        account: "0xaccHex",
        maxNotes: 0,
      });
      expect(result).toEqual({ txId: null, consumed: 0, remaining: 1 });
    });
  });

  describe("swap", () => {
    it("builds swap request and submits", async () => {
      const { resource, inner } = makeResource();
      const result = await resource.swap({
        account: "0xaccHex",
        offer: { token: "0xofferedToken", amount: 10 },
        request: { token: "0xwantedToken", amount: 5 },
        type: "public",
      });
      expect(inner.newSwapTransactionRequest).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        BigInt(10),
        expect.anything(),
        BigInt(5),
        "Public",
        "Public" // paybackNoteType defaults to type
      );
      expect(result.txId).toBeDefined();
    });

    it("uses paybackType when provided", async () => {
      const { resource, inner } = makeResource();
      await resource.swap({
        account: "0xaccHex",
        offer: { token: "0xofferedToken", amount: 10 },
        request: { token: "0xwantedToken", amount: 5 },
        type: "public",
        paybackType: "private",
      });
      expect(inner.newSwapTransactionRequest).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        BigInt(10),
        expect.anything(),
        BigInt(5),
        "Public",
        "Private"
      );
    });
  });

  describe("pswapCreate", () => {
    it("builds pswap create request and submits", async () => {
      const { resource, inner } = makeResource();
      const result = await resource.pswapCreate({
        account: "0xaccHex",
        offer: { token: "0xofferedToken", amount: 100 },
        request: { token: "0xwantedToken", amount: 25 },
        type: "public",
      });
      expect(inner.newPswapCreateTransactionRequest).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        BigInt(100),
        expect.anything(),
        BigInt(25),
        "Public",
        "Public" // paybackNoteType defaults to type
      );
      expect(result.txId).toBeDefined();
    });

    it("uses paybackType when provided", async () => {
      const { resource, inner } = makeResource();
      await resource.pswapCreate({
        account: "0xaccHex",
        offer: { token: "0xofferedToken", amount: 100 },
        request: { token: "0xwantedToken", amount: 25 },
        type: "public",
        paybackType: "private",
      });
      expect(inner.newPswapCreateTransactionRequest).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        BigInt(100),
        expect.anything(),
        BigInt(25),
        "Public",
        "Private"
      );
    });

    it("waits for confirmation when waitForConfirmation=true", async () => {
      const { resource, inner } = makeResource();
      const waitSpy = vi
        .spyOn(resource, "waitFor")
        .mockResolvedValue(undefined);
      await resource.pswapCreate({
        account: "0xaccHex",
        offer: { token: "0xofferedToken", amount: 100 },
        request: { token: "0xwantedToken", amount: 25 },
        type: "public",
        waitForConfirmation: true,
      });
      expect(waitSpy).toHaveBeenCalled();
      expect(inner.newPswapCreateTransactionRequest).toHaveBeenCalled();
    });
  });

  describe("pswapConsume", () => {
    it("builds pswap consume request and defaults noteFillAmount to 0", async () => {
      const { resource, inner } = makeResource();
      const result = await resource.pswapConsume({
        account: "0xaccHex",
        note: "0xpswapNote",
        fillAmount: 10,
      });
      // String note input is resolved via getInputNote(...).toNote().
      expect(inner.getInputNote).toHaveBeenCalledWith("0xpswapNote");
      expect(inner.newPswapConsumeTransactionRequest).toHaveBeenCalledWith(
        "noteFromRecord",
        expect.anything(),
        BigInt(10),
        BigInt(0)
      );
      expect(result.txId).toBeDefined();
    });

    it("forwards an explicit noteFillAmount", async () => {
      const { resource, inner } = makeResource();
      await resource.pswapConsume({
        account: "0xaccHex",
        note: "0xpswapNote",
        fillAmount: 10,
        noteFillAmount: 4n,
      });
      expect(inner.newPswapConsumeTransactionRequest).toHaveBeenCalledWith(
        "noteFromRecord",
        expect.anything(),
        BigInt(10),
        BigInt(4)
      );
    });
  });

  describe("pswapCancel", () => {
    it("builds pswap cancel request and submits", async () => {
      const { resource, inner } = makeResource();
      const result = await resource.pswapCancel({
        account: "0xaccHex",
        note: "0xpswapNote",
      });
      expect(inner.getInputNote).toHaveBeenCalledWith("0xpswapNote");
      expect(inner.newPswapCancelTransactionRequest).toHaveBeenCalledWith(
        "noteFromRecord",
        expect.anything() // creator account id
      );
      expect(result.txId).toBeDefined();
    });
  });

  describe("preview", () => {
    it("builds send request for preview", async () => {
      const { resource, inner } = makeResource();
      await resource.preview({
        operation: "send",
        account: "0xacc",
        to: "0xrec",
        token: "0xfau",
        type: "public",
        amount: 1,
      });
      expect(inner.newSendTransactionRequest).toHaveBeenCalled();
      expect(inner.executeForSummary).toHaveBeenCalled();
    });

    it("builds mint request for preview", async () => {
      const { resource, inner } = makeResource();
      await resource.preview({
        operation: "mint",
        account: "0xacc",
        to: "0xrec",
        type: "public",
        amount: 1,
      });
      expect(inner.newMintTransactionRequest).toHaveBeenCalled();
      expect(inner.executeForSummary).toHaveBeenCalled();
    });

    it("builds bridge request for preview", async () => {
      const { resource, inner } = makeResource();
      await resource.preview({
        operation: "bridge",
        account: "0xsender",
        bridgeAccount: "0xbridge",
        token: "0xfaucet",
        amount: 100,
        destinationNetwork: 1,
        destinationAddress: "0x000000000000000000000000000000000000dEaD",
      });
      expect(inner.newB2AggTransactionRequest).toHaveBeenCalled();
      expect(inner.executeForSummary).toHaveBeenCalled();
    });

    it("builds consume request for preview", async () => {
      const { resource, inner } = makeResource();
      await resource.preview({
        operation: "consume",
        account: "0xacc",
        notes: ["0xnote1"],
      });
      expect(inner.newConsumeTransactionRequest).toHaveBeenCalled();
      expect(inner.executeForSummary).toHaveBeenCalled();
    });

    it("builds swap request for preview", async () => {
      const { resource, inner } = makeResource();
      await resource.preview({
        operation: "swap",
        account: "0xacc",
        offer: { token: "0xoffered", amount: 1 },
        request: { token: "0xwanted", amount: 1 },
        type: "public",
      });
      expect(inner.newSwapTransactionRequest).toHaveBeenCalled();
      expect(inner.executeForSummary).toHaveBeenCalled();
    });

    it("builds pswap create request for preview", async () => {
      const { resource, inner } = makeResource();
      await resource.preview({
        operation: "pswapCreate",
        account: "0xacc",
        offer: { token: "0xoffered", amount: 100 },
        request: { token: "0xwanted", amount: 25 },
        type: "public",
      });
      expect(inner.newPswapCreateTransactionRequest).toHaveBeenCalled();
      expect(inner.executeForSummary).toHaveBeenCalled();
    });

    it("builds pswap consume request for preview", async () => {
      const { resource, inner } = makeResource();
      await resource.preview({
        operation: "pswapConsume",
        account: "0xacc",
        note: "0xpswapNote",
        fillAmount: 10,
      });
      expect(inner.newPswapConsumeTransactionRequest).toHaveBeenCalled();
      expect(inner.executeForSummary).toHaveBeenCalled();
    });

    it("builds pswap cancel request for preview", async () => {
      const { resource, inner } = makeResource();
      await resource.preview({
        operation: "pswapCancel",
        account: "0xacc",
        note: "0xpswapNote",
      });
      expect(inner.newPswapCancelTransactionRequest).toHaveBeenCalled();
      expect(inner.executeForSummary).toHaveBeenCalled();
    });

    it("handles custom operation", async () => {
      const { resource, inner } = makeResource();
      const customRequest = { type: "custom" };
      await resource.preview({
        operation: "custom",
        account: "0xacc",
        request: customRequest,
      });
      expect(inner.executeForSummary).toHaveBeenCalledWith(
        expect.anything(),
        customRequest
      );
    });

    it("throws on unknown operation", async () => {
      const { resource } = makeResource();
      await expect(resource.preview({ operation: "unknown" })).rejects.toThrow(
        "Unknown preview operation: unknown"
      );
    });

    it("derives the summary at the anchor when one is supplied", async () => {
      const { resource, inner } = makeResource();
      const customRequest = { type: "custom" };
      const summary = await resource.preview({
        operation: "custom",
        account: "0xacc",
        request: customRequest,
        anchor: "anchorObj",
      });
      expect(inner.executeForSummaryAt).toHaveBeenCalledWith(
        expect.anything(),
        customRequest,
        "anchorObj"
      );
      expect(inner.executeForSummary).not.toHaveBeenCalled();
      expect(summary).toBe("anchoredSummary");
    });

    it("rejects an anchor on an operation that builds its own request", async () => {
      const { resource, inner } = makeResource();
      await expect(
        resource.preview({ operation: "send", anchor: "anchorObj" })
      ).rejects.toThrow(/does not accept an anchor for operation "send"/);
      expect(inner.executeForSummaryAt).not.toHaveBeenCalled();
      expect(inner.executeForSummary).not.toHaveBeenCalled();
    });

    it("rejects an anchor on every operation that builds its own request", async () => {
      // Guards against drift: the anchor rule keys off a hardcoded set, so a
      // new built-in operation that is not added to it would silently accept an
      // anchor captured for some other request.
      const source = readFileSync(
        new URL("../../resources/transactions.js", import.meta.url),
        "utf8"
      );
      // Read the switch out of the parsed method rather than a slice of text:
      // a case label is a string literal, so it can hold characters no
      // identifier regex would match, and formatting must not affect the set.
      const cases = previewCaseLabels(source);
      expect(cases.length).toBeGreaterThan(1);
      // Exact equality, not a subset: a case added at any indentation must
      // either be in the set or fail here.
      expect(new Set(cases.filter((c) => c !== "custom"))).toEqual(
        PREVIEW_BUILT_IN_OPERATIONS
      );
      for (const operation of cases.filter((c) => c !== "custom")) {
        const { resource } = makeResource();
        await expect(
          resource.preview({ operation, anchor: "anchorObj" })
        ).rejects.toThrow(/does not accept an anchor/);
      }
    });

    it.each([null, undefined, false, 0])(
      "captureAnchor rejects a %s request rather than passing it to wasm",
      async (request) => {
        const { resource, inner } = makeResource();
        await expect(resource.captureAnchor(request)).rejects.toThrow(
          /captureAnchor requires a request/
        );
        expect(inner.chainAnchorForRequest).not.toHaveBeenCalled();
      }
    );

    it("reports an unknown operation rather than the anchor rule", async () => {
      const { resource } = makeResource();
      await expect(
        resource.preview({ operation: "nope", anchor: "anchorObj" })
      ).rejects.toThrow(/Unknown preview operation: nope/);
    });

    it("rejects a null anchor instead of silently previewing at the tip", async () => {
      const { resource, inner } = makeResource();
      await expect(
        resource.preview({
          operation: "custom",
          account: "0xacc",
          request: "req",
          anchor: null,
        })
      ).rejects.toThrow(/await captureAnchor/);
      expect(inner.executeForSummary).not.toHaveBeenCalled();
    });
  });

  describe("chain anchor", () => {
    it("captureAnchor delegates to the client and returns the anchor", async () => {
      const { resource, inner, client } = makeResource();
      const request = { type: "custom" };
      const anchor = await resource.captureAnchor(request);
      expect(client.assertNotTerminated).toHaveBeenCalled();
      expect(inner.chainAnchorForRequest).toHaveBeenCalledWith(request);
      expect(anchor).toBe("anchor");
    });

    it("executeRequest pins execution to the anchor when given one", async () => {
      const { resource, inner } = makeResource();
      const request = { type: "custom" };
      const executed = await resource.executeRequest("0xaccHex", request, {
        anchor: "anchorObj",
      });
      expect(inner.executeTransactionAt).toHaveBeenCalledWith(
        expect.objectContaining({ hex: "0xaccHex" }),
        request,
        "anchorObj"
      );
      expect(inner.executeTransaction).not.toHaveBeenCalled();
      expect(executed.result).toBe(inner._txResult);
    });

    it("executeRequest without an anchor keeps the sync-height path", async () => {
      const { resource, inner } = makeResource();
      await resource.executeRequest("0xaccHex", {}, {});
      expect(inner.executeTransaction).toHaveBeenCalled();
      expect(inner.executeTransactionAt).not.toHaveBeenCalled();
    });

    it.each([
      ["null", null],
      ["false", false],
      ["an empty string", ""],
      // The two values that make JSON.stringify misbehave in the error path:
      // it throws on a BigInt and renders NaN as "null".
      ["a zero bigint", 0n],
      ["NaN", NaN],
    ])(
      "rejects %s as an anchor rather than executing at the tip",
      async (_label, anchor) => {
        const { resource, inner } = makeResource();
        await expect(
          resource.executeRequest("0xaccHex", {}, { anchor })
        ).rejects.toThrow(/await captureAnchor/);
        await expect(
          resource.submit("0xaccHex", {}, { anchor })
        ).rejects.toThrow(/await captureAnchor/);
        expect(inner.executeTransaction).not.toHaveBeenCalled();
        expect(inner.executeTransactionAt).not.toHaveBeenCalled();
      }
    );

    // These build their own request, so an anchor cannot apply. Ignoring it
    // would execute at the tip while the caller believed it was pinned.
    const OPTS_METHODS = [
      "send",
      "createNetworkNote",
      "mint",
      "bridge",
      "withdrawUsdcx",
      "claimAggLayerDeposit",
      "consume",
      "consumeAll",
      "swap",
      "pswapCreate",
      "pswapConsume",
      "pswapCancel",
      "execute",
      "batch",
    ];

    it.each(OPTS_METHODS)(
      "%s rejects an anchor instead of ignoring it",
      async (name) => {
        const { resource, inner } = makeResource();
        await expect(
          resource[name]({ account: "0xaccHex", anchor: { blockNum: () => 1 } })
        ).rejects.toThrow(/does not accept an anchor/);
        expect(inner.executeTransaction).not.toHaveBeenCalled();
        expect(inner.executeTransactionAt).not.toHaveBeenCalled();
      }
    );

    it("submitBatch rejects an anchor instead of ignoring it", async () => {
      const { resource, inner } = makeResource();
      await expect(
        resource.submitBatch([], { anchor: { blockNum: () => 1 } })
      ).rejects.toThrow(/does not accept an anchor/);
      expect(inner.executeTransaction).not.toHaveBeenCalled();
    });

    // Derive the guarded set from source so a new request-building method
    // cannot be added without either a guard or a deliberate exemption here.
    it("guards every request-building method", () => {
      const source = readFileSync(
        new URL("../../resources/transactions.js", import.meta.url),
        "utf8"
      );
      const EXEMPT = new Set([
        // Take an anchor legitimately.
        "preview",
        "submit",
        "executeRequest",
        "submitBatch",
        // Never execute a transaction against a reference block, so there is
        // no tip for an ignored anchor to silently fall back to: executeProgram
        // runs a program, submitProven submits an already-proven result,
        // retryProvenBatch resends a proven batch without executing, and
        // list and waitFor do not execute anything. None takes an options bag
        // an anchor could hide in, except waitFor, whose opts is a timeout.
        "executeProgram",
        "submitProven",
        "retryProvenBatch",
        "list",
        "waitFor",
        // Record or discard a transaction that another party executes.
        "insertPending",
        "discardPending",
        // Receives the request directly and has no options bag.
        "captureAnchor",
      ]);
      const { declared, guarded } = analyzeResource(source);

      // A method is invisible to this walk only if it declares no parameters,
      // and such a method cannot receive an anchor to ignore.
      expect(declared.length).toBeGreaterThan(15);
      expect(declared).toEqual(expect.arrayContaining(OPTS_METHODS));

      const unguarded = declared.filter(
        (m) => !guarded.has(m) && !EXEMPT.has(m)
      );
      expect(unguarded).toEqual([]);
      // submitBatch is guarded too, but takes its options third, so it is
      // exercised by its own test rather than the shared it.each above.
      expect(guarded).toEqual(new Set([...OPTS_METHODS, "submitBatch"]));
    });

    it("treats an explicitly undefined anchor as omitted", async () => {
      const { resource, inner } = makeResource();
      await resource.executeRequest("0xaccHex", {}, { anchor: undefined });
      expect(inner.executeTransaction).toHaveBeenCalled();
      expect(inner.executeTransactionAt).not.toHaveBeenCalled();
    });

    it("submit pins execution to the anchor and still proves and applies", async () => {
      const { resource, inner } = makeResource();
      const request = { type: "custom" };
      const { txId } = await resource.submit("0xaccHex", request, {
        anchor: "anchorObj",
      });
      expect(inner.executeTransactionAt).toHaveBeenCalledWith(
        expect.objectContaining({ hex: "0xaccHex" }),
        request,
        "anchorObj"
      );
      expect(inner.executeTransaction).not.toHaveBeenCalled();
      expect(inner.proveTransaction).toHaveBeenCalled();
      expect(inner.submitProvenTransaction).toHaveBeenCalled();
      expect(inner.applyTransaction).toHaveBeenCalled();
      expect(txId).toBeDefined();
    });
  });

  describe("execute", () => {
    it("builds request with custom script and submits", async () => {
      const { resource, inner } = makeResource();
      const result = await resource.execute({
        account: "0xaccHex",
        script: "txScript",
      });
      // The builder comes from the client, not from `new TransactionRequestBuilder()`,
      // so that it already carries the chain's fee conversion info.
      expect(inner.feeAwareTransactionRequestBuilder).toHaveBeenCalledWith(
        expect.objectContaining({ hex: "0xaccHex" })
      );
      const builder =
        await inner.feeAwareTransactionRequestBuilder.mock.results[0].value;
      expect(builder.withCustomScript).toHaveBeenCalledWith("txScript");
      expect(inner.executeTransaction).toHaveBeenCalled();
      expect(result.txId).toBeDefined();
    });

    it("attaches foreign accounts from wrapper objects", async () => {
      const { resource, wasm } = makeResource();
      await resource.execute({
        account: "0xaccHex",
        script: "script",
        foreignAccounts: [{ id: "0xforeignId", storage: "storageReqs" }],
      });
      expect(wasm.ForeignAccount.public).toHaveBeenCalled();
      expect(wasm.ForeignAccountArray).toHaveBeenCalled();
    });

    it("attaches foreign accounts from WASM Account objects (has .id() method)", async () => {
      const { resource, wasm } = makeResource();
      const wasmAccount = {
        id: vi.fn().mockReturnValue({ toString: () => "0xwasmId" }),
      };
      await resource.execute({
        account: "0xaccHex",
        script: "script",
        foreignAccounts: [wasmAccount],
      });
      expect(wasmAccount.id).toHaveBeenCalled();
      expect(wasm.ForeignAccount.public).toHaveBeenCalled();
    });
  });

  describe("executeProgram", () => {
    it("calls inner.executeProgram with resolved accountId", async () => {
      const { resource, inner, wasm } = makeResource();
      const result = await resource.executeProgram({
        account: "0xaccHex",
        script: "program",
      });
      expect(inner.executeProgram).toHaveBeenCalledWith(
        expect.anything(),
        "program",
        expect.anything(), // AdviceInputs instance (new wasm.AdviceInputs())
        expect.anything() // ForeignAccountArray instance (new wasm.ForeignAccountArray())
      );
      expect(result).toBe("programResult");
    });

    it("handles foreign accounts in executeProgram", async () => {
      const { resource, inner, wasm } = makeResource();
      const wasmAccount = {
        id: vi.fn().mockReturnValue({ toString: () => "0xid" }),
      };
      await resource.executeProgram({
        account: "0xaccHex",
        script: "program",
        foreignAccounts: [wasmAccount],
      });
      expect(wasm.ForeignAccount.public).toHaveBeenCalled();
    });
  });

  describe("submit", () => {
    it("resolves account and delegates to #submitOrSubmitWithProver", async () => {
      const { resource, inner } = makeResource();
      const request = { type: "request" };
      const result = await resource.submit("0xaccHex", request);
      expect(inner.executeTransaction).toHaveBeenCalledWith(
        expect.anything(),
        request
      );
      expect(result.txId).toBeDefined();
    });

    it("handles undefined opts (no prover)", async () => {
      const { resource } = makeResource();
      const request = { type: "request" };
      // opts is undefined — tests opts?.prover branch
      const result = await resource.submit("0xaccHex", request, undefined);
      expect(result.txId).toBeDefined();
    });
  });

  describe("executeProgram — wrapper without storage", () => {
    it("creates AccountStorageRequirements when wrapper has no storage", async () => {
      const { resource, wasm } = makeResource();
      // A wrapper object with id property (not a function) but no storage
      const wrapper = { id: "0xforeignHex" }; // isWrapper=true, fa.storage=undefined
      await resource.executeProgram({
        account: "0xaccHex",
        script: "program",
        foreignAccounts: [wrapper],
      });
      expect(wasm.AccountStorageRequirements).toHaveBeenCalled();
    });

    it("uses fa.storage when wrapper has a storage property", async () => {
      const { resource, wasm } = makeResource();
      // A wrapper object with both id and storage
      const wrapper = { id: "0xforeignHex", storage: "customStorageReqs" };
      await resource.executeProgram({
        account: "0xaccHex",
        script: "program",
        foreignAccounts: [wrapper],
      });
      expect(wasm.ForeignAccount.public).toHaveBeenCalledWith(
        expect.anything(),
        "customStorageReqs"
      );
    });
  });

  describe("submit — with prover", () => {
    it("uses provided prover in opts", async () => {
      const prover = new FakeProver("remote|https://custom.example");
      const { resource, inner } = makeResource();
      const request = { type: "request" };
      await resource.submit("0xaccHex", request, { prover });
      expect(inner.proveTransaction.mock.calls[0][1].source).toBe(prover);
    });

    it("leaves the provided prover usable for the next submit", async () => {
      const prover = new FakeProver("remote|https://custom.example");
      const { resource, inner } = makeResource({
        proveTransaction: consumingProveTransaction(),
      });
      const request = { type: "request" };
      await resource.submit("0xaccHex", request, { prover });
      await resource.submit("0xaccHex", request, { prover });
      expect(inner.proveTransaction).toHaveBeenCalledTimes(2);
      expect(prover.freed).toBe(false);
    });
  });

  describe("manual lifecycle — executeRequest → prove → submit → apply", () => {
    it("executeRequest returns a handle exposing result + id; nothing else runs", async () => {
      const { resource, inner } = makeResource();
      const request = { type: "request" };
      const executed = await resource.executeRequest("0xaccHex", request);
      expect(inner.executeTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ hex: "0xaccHex" }),
        request
      );
      expect(executed.result).toBe(inner._txResult);
      expect(executed.id).toBe(inner._txResult.id());
      // execute-only: nothing downstream runs
      expect(inner.proveTransaction).not.toHaveBeenCalled();
      expect(inner.submitProvenTransaction).not.toHaveBeenCalled();
      expect(inner.applyTransaction).not.toHaveBeenCalled();
    });

    it("prove without a prover calls proveTransaction with the result only", async () => {
      const { resource, inner } = makeResource();
      const executed = await resource.executeRequest("0xaccHex", {});
      const proven = await executed.prove();
      expect(inner.proveTransaction).toHaveBeenCalledWith(inner._txResult);
      expect(proven.proof).toBe("provenTx");
      expect(proven.result).toBe(inner._txResult);
    });

    it("prove uses the per-call prover over client.defaultProver", async () => {
      const defaultProver = new FakeProver("local");
      const callProver = new FakeProver("remote|https://custom.example");
      const { resource, inner } = makeResource({}, { defaultProver });
      const executed = await resource.executeRequest("0xaccHex", {});
      await executed.prove({ prover: callProver });
      expect(inner.proveTransaction).toHaveBeenCalledWith(
        inner._txResult,
        expect.objectContaining({ source: callProver })
      );
    });

    it("prove can use the same per-call prover again", async () => {
      const callProver = new FakeProver("remote|https://custom.example");
      const { resource, inner } = makeResource({
        proveTransaction: consumingProveTransaction(),
      });
      const first = await resource.executeRequest("0xaccHex", {});
      await first.prove({ prover: callProver });
      const second = await resource.executeRequest("0xaccHex", {});
      await expect(second.prove({ prover: callProver })).resolves.toBeDefined();
      expect(inner.proveTransaction).toHaveBeenCalledTimes(2);
      expect(inner.proveTransaction.mock.calls[1][1].source).toBe(callProver);
      expect(callProver.freed).toBe(false);
    });

    it("prove frees the per-call copy when proving rejects before consuming it", async () => {
      const callProver = new FakeProver("remote|https://custom.example");
      const { resource, inner } = makeResource({
        proveTransaction: vi.fn().mockRejectedValue(new Error("prover down")),
      });
      const executed = await resource.executeRequest("0xaccHex", {});
      await expect(executed.prove({ prover: callProver })).rejects.toThrow(
        "prover down"
      );
      const copy = inner.proveTransaction.mock.calls[0][1];
      expect(copy.source).toBe(callProver);
      expect(copy.freed).toBe(true);
      expect(callProver.freed).toBe(false);
    });

    it("prove falls back to client.defaultProver when set", async () => {
      const defaultProver = new FakeProver("local");
      const { resource, inner } = makeResource({}, { defaultProver });
      const executed = await resource.executeRequest("0xaccHex", {});
      await executed.prove();
      expect(inner.proveTransaction).toHaveBeenCalledWith(
        inner._txResult,
        expect.objectContaining({ descriptor: "local" })
      );
    });

    it("prove can use the default prover again after it was consumed once", async () => {
      const defaultProver = new FakeProver("local");
      const { resource, inner } = makeResource(
        { proveTransaction: consumingProveTransaction() },
        { defaultProver }
      );
      const first = await resource.executeRequest("0xaccHex", {});
      await first.prove();
      const second = await resource.executeRequest("0xaccHex", {});
      await expect(second.prove()).resolves.toBeDefined();
      expect(inner.proveTransaction).toHaveBeenCalledTimes(2);
      expect(inner.proveTransaction.mock.calls[1][1].descriptor).toBe("local");
    });

    it("prove copies defaultProver when passed explicitly as opts.prover", async () => {
      const defaultProver = new FakeProver("local");
      const { resource, inner } = makeResource(
        { proveTransaction: consumingProveTransaction() },
        { defaultProver }
      );
      const first = await resource.executeRequest("0xaccHex", {});
      await first.prove({ prover: defaultProver });
      expect(defaultProver.freed).toBe(false);
      const second = await resource.executeRequest("0xaccHex", {});
      await expect(second.prove()).resolves.toBeDefined();
      expect(inner.proveTransaction).toHaveBeenCalledTimes(2);
      expect(defaultProver.freed).toBe(false);
    });

    it("submit forwards proof + result and exposes the block height", async () => {
      const { resource, inner } = makeResource({
        submitProvenTransaction: vi.fn().mockResolvedValue(123),
      });
      const executed = await resource.executeRequest("0xaccHex", {});
      const proven = await executed.prove();
      const submitted = await proven.submit();
      expect(inner.submitProvenTransaction).toHaveBeenCalledWith(
        "provenTx",
        inner._txResult
      );
      expect(submitted.blockNumber).toBe(123);
      expect(submitted.result).toBe(inner._txResult);
    });

    it("apply forwards result + blockNumber and returns the store update", async () => {
      const { resource, inner } = makeResource({
        submitProvenTransaction: vi.fn().mockResolvedValue(123),
        applyTransaction: vi.fn().mockResolvedValue("storeUpdate"),
      });
      const executed = await resource.executeRequest("0xaccHex", {});
      const submitted = await (await executed.prove()).submit();
      const update = await submitted.apply();
      expect(inner.applyTransaction).toHaveBeenCalledWith(inner._txResult, 123);
      expect(update).toBe("storeUpdate");
    });

    it("apply after a successful submit rejects with ApplyTransactionAfterSubmitFailed", async () => {
      const storeError = new Error("IndexedDB quota exceeded");
      const { resource, inner } = makeResource({
        submitProvenTransaction: vi.fn().mockResolvedValue(123),
        applyTransaction: vi.fn().mockRejectedValue(storeError),
      });
      const executed = await resource.executeRequest("0xaccHex", {});
      const submitted = await (await executed.prove()).submit();

      const caught = await submitted.apply().then(
        () => {
          throw new Error("expected apply to reject");
        },
        (error) => error
      );

      expect(caught.code).toBe("ApplyTransactionAfterSubmitFailed");
      expect(caught.cause).toBe(storeError);
      expect(caught.transactionId).toBe("txHex");
      expect(caught.submissionHeight).toBe(123);
      expect(caught.message).toContain(
        "accepted into the node's mempool at block 123"
      );
      expect(inner.applyTransaction).toHaveBeenCalledWith(inner._txResult, 123);
    });

    it("waitForConfirmation delegates to resource.waitFor with the tx hex", async () => {
      const { resource } = makeResource();
      const waitSpy = vi
        .spyOn(resource, "waitFor")
        .mockResolvedValue(undefined);
      const submitted = await (
        await (await resource.executeRequest("0xaccHex", {})).prove()
      ).submit();
      await submitted.waitForConfirmation({ timeout: 1000 });
      expect(waitSpy).toHaveBeenCalledWith("txHex", { timeout: 1000 });
    });

    it("submitProven escape hatch submits an externally-produced proof", async () => {
      const { resource, inner } = makeResource({
        submitProvenTransaction: vi.fn().mockResolvedValue(55),
        applyTransaction: vi.fn().mockResolvedValue("storeUpdate"),
      });
      const submitted = await resource.submitProven(
        "externalProof",
        inner._txResult
      );
      expect(inner.submitProvenTransaction).toHaveBeenCalledWith(
        "externalProof",
        inner._txResult
      );
      expect(submitted.blockNumber).toBe(55);
      const update = await submitted.apply();
      expect(inner.applyTransaction).toHaveBeenCalledWith(inner._txResult, 55);
      expect(update).toBe("storeUpdate");
    });

    it("retryProvenBatch resends a submission without calling submitNewTransactionBatch", async () => {
      const submission = {
        transactionCount: () => 2,
        transactionIds: () => [
          { toHex: () => "0xaaa" },
          { toHex: () => "0xbbb" },
        ],
      };
      const { resource, inner } = makeResource({
        retryProvenBatch: vi.fn().mockResolvedValue(88),
        submitNewTransactionBatch: vi.fn(),
        proveTransaction: vi.fn(),
      });
      const result = await resource.retryProvenBatch(submission);
      expect(result).toEqual({ blockNumber: 88 });
      expect(inner.retryProvenBatch).toHaveBeenCalledTimes(1);
      expect(inner.retryProvenBatch).toHaveBeenCalledWith(submission);
      expect(inner.submitNewTransactionBatch).not.toHaveBeenCalled();
      expect(inner.proveTransaction).not.toHaveBeenCalled();
    });

    it("retryProvenBatch accepts a worker submissionId handle", async () => {
      const { resource, inner } = makeResource({
        retryProvenBatch: vi.fn().mockResolvedValue(91),
      });
      await resource.retryProvenBatch({ submissionId: "7" });
      expect(inner.retryProvenBatch).toHaveBeenCalledWith({
        submissionId: "7",
      });
    });

    it("the staged chain drives the same pipeline submit() runs, one liveness check per stage", async () => {
      const { resource, inner, client } = makeResource({
        submitProvenTransaction: vi.fn().mockResolvedValue(77),
        applyTransaction: vi.fn().mockResolvedValue("storeUpdate"),
      });
      const request = { type: "request" };
      const executed = await resource.executeRequest("0xaccHex", request);
      const proven = await executed.prove();
      const submitted = await proven.submit();
      const update = await submitted.apply();
      expect(submitted.blockNumber).toBe(77);
      expect(update).toBe("storeUpdate");
      // Each of the four stages asserts client liveness independently.
      expect(client.assertNotTerminated).toHaveBeenCalledTimes(4);
    });
  });

  describe("list", () => {
    it("uses filter.all() when no query", async () => {
      const { resource, inner, wasm } = makeResource();
      inner.getTransactions.mockResolvedValue(["tx1"]);
      const result = await resource.list();
      expect(wasm.TransactionFilter.all).toHaveBeenCalled();
      expect(result).toEqual(["tx1"]);
    });

    it("uses filter.uncommitted() for status='uncommitted'", async () => {
      const { resource, wasm } = makeResource();
      await resource.list({ status: "uncommitted" });
      expect(wasm.TransactionFilter.uncommitted).toHaveBeenCalled();
    });

    it("uses filter.ids() for query.ids", async () => {
      const { resource, wasm } = makeResource();
      await resource.list({ ids: ["0xid1", "0xid2"] });
      expect(wasm.TransactionId.fromHex).toHaveBeenCalledTimes(2);
      expect(wasm.TransactionFilter.ids).toHaveBeenCalled();
    });

    it("queries by account, status and limit", async () => {
      const { resource, inner, wasm } = makeResource();
      inner.getTransactions.mockResolvedValue(["tx1"]);
      const result = await resource.list({
        account: "0xaccHex",
        status: "committed",
        limit: 20,
      });
      expect(wasm.TransactionFilter.query).toHaveBeenCalledWith(
        "0xaccHex",
        "committed",
        20
      );
      expect(inner.getTransactions).toHaveBeenCalledWith("filterQuery");
      expect(result).toEqual(["tx1"]);
    });

    it("leaves an omitted criterion to match every transaction", async () => {
      const { resource, wasm } = makeResource();
      await resource.list({ limit: 3 });
      expect(wasm.TransactionFilter.query).toHaveBeenCalledWith(
        undefined,
        undefined,
        3
      );
    });

    it("reads status 'uncommitted' with a limit as pending", async () => {
      const { resource, wasm } = makeResource();
      await resource.list({ status: "uncommitted", limit: 1 });
      expect(wasm.TransactionFilter.query).toHaveBeenCalledWith(
        undefined,
        "pending",
        1
      );
      expect(wasm.TransactionFilter.uncommitted).not.toHaveBeenCalled();
    });

    it("rejects a query that mixes ids with account, status or limit", async () => {
      const { resource, wasm } = makeResource();
      await expect(resource.list({ ids: ["0xid1"], limit: 1 })).rejects.toThrow(
        /ids cannot be combined/
      );
      expect(wasm.TransactionFilter.query).not.toHaveBeenCalled();
    });

    it.each([0, -1, 1.5, "3", null, 2 ** 32])(
      "rejects limit %j",
      async (limit) => {
        const { resource } = makeResource();
        await expect(resource.list({ limit })).rejects.toThrow(
          "Transaction query limit must be a positive integer"
        );
      }
    );

    it.each([
      { limit: 1 },
      { account: "0xaccHex" },
      { status: "committed" },
      { status: "pending" },
      { status: "discarded" },
    ])("rejects expiredBefore next to %j", async (bounded) => {
      const { resource, wasm } = makeResource();
      await expect(
        resource.list({ ...bounded, expiredBefore: 100 })
      ).rejects.toThrow(/expiredBefore.*removed/);
      expect(wasm.TransactionFilter.query).not.toHaveBeenCalled();
    });

    it("keeps status uncommitted ahead of expiredBefore with a limit", async () => {
      const { resource, wasm } = makeResource();
      await resource.list({
        status: "uncommitted",
        limit: 1,
        expiredBefore: 100,
      });
      expect(wasm.TransactionFilter.query).toHaveBeenCalledWith(
        undefined,
        "pending",
        1
      );
    });

    it("rejects an unknown status next to a bounding criterion", async () => {
      const { resource } = makeResource();
      await expect(
        resource.list({ status: "bogus", limit: 1 })
      ).rejects.toThrow("Unknown transaction status: bogus");
    });

    it("falls back to filter.all() for unknown query shape", async () => {
      const { resource, wasm } = makeResource();
      await resource.list({ unknown: "field" });
      expect(wasm.TransactionFilter.all).toHaveBeenCalled();
    });

    it("rejects the removed expiredBefore query instead of falling back", async () => {
      const { resource, wasm } = makeResource();
      await expect(resource.list({ expiredBefore: 1000 })).rejects.toThrow(
        /expiredBefore/
      );
      expect(wasm.TransactionFilter.all).not.toHaveBeenCalled();
    });

    it("still honours status when expiredBefore rides along", async () => {
      // `status` and `ids` outranked `expiredBefore` before the removal too, so such a query
      // never applied the expiry filter and its behaviour must not change now.
      const { resource, wasm } = makeResource();
      await resource.list({ status: "uncommitted", expiredBefore: 1000 });
      expect(wasm.TransactionFilter.uncommitted).toHaveBeenCalled();
    });

    it("treats an undefined expiredBefore as no filter, as it always did", async () => {
      const { resource, wasm } = makeResource();
      await resource.list({ expiredBefore: undefined });
      expect(wasm.TransactionFilter.all).toHaveBeenCalled();
    });
  });

  describe("insertPending", () => {
    it("records the summary through the client and returns its ID", async () => {
      const txId = { toHex: () => "0xtxHex" };
      const { resource, inner } = makeResource({
        insertPendingTransaction: vi.fn().mockResolvedValue(txId),
      });
      const summary = { serialize: vi.fn() };

      await expect(resource.insertPending(summary)).resolves.toBe(txId);
      expect(inner.insertPendingTransaction).toHaveBeenCalledWith(summary);
    });
  });

  describe("discardPending", () => {
    it("discards the transaction with a hex ID", async () => {
      const { resource, inner, wasm } = makeResource({
        discardPendingTransaction: vi.fn().mockResolvedValue(true),
      });

      await expect(resource.discardPending("0xtxHex")).resolves.toBe(true);
      expect(wasm.TransactionId.fromHex).toHaveBeenCalledWith("0xtxHex");
      expect(inner.discardPendingTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ hex: "0xtxHex" })
      );
    });

    it("accepts a TransactionId and reports an unknown transaction", async () => {
      const { resource } = makeResource({
        discardPendingTransaction: vi.fn().mockResolvedValue(false),
      });
      const txId = { toHex: vi.fn().mockReturnValue("0xtxHex") };

      await expect(resource.discardPending(txId)).resolves.toBe(false);
      expect(txId.toHex).toHaveBeenCalled();
    });
  });

  describe("waitFor", () => {
    it("uses default 60s timeout when opts.timeout is not provided", async () => {
      const committedStatus = {
        isCommitted: vi.fn().mockReturnValue(true),
        isDiscarded: vi.fn().mockReturnValue(false),
      };
      const tx = {
        transactionStatus: vi.fn().mockReturnValue(committedStatus),
      };
      const { resource } = makeResource({
        getTransactions: vi.fn().mockResolvedValue([tx]),
      });
      // No timeout specified — uses opts?.timeout ?? 60_000 (60 seconds default)
      // But since tx commits on first poll, it returns before timeout fires
      await resource.waitFor("0xtxHex", { interval: 0 });
    });

    it("uses default 5s interval when opts.interval is not provided", async () => {
      const committedStatus = {
        isCommitted: vi.fn().mockReturnValue(true),
        isDiscarded: vi.fn().mockReturnValue(false),
      };
      const tx = {
        transactionStatus: vi.fn().mockReturnValue(committedStatus),
      };
      const { resource } = makeResource({
        getTransactions: vi.fn().mockResolvedValue([tx]),
      });
      // Test that it uses 5_000 default interval (but commits immediately so no wait)
      await resource.waitFor("0xtxHex", { timeout: 5000 });
    });

    it("resolves immediately when tx is committed on first poll", async () => {
      const committedStatus = {
        isCommitted: vi.fn().mockReturnValue(true),
        isDiscarded: vi.fn().mockReturnValue(false),
      };
      const tx = {
        transactionStatus: vi.fn().mockReturnValue(committedStatus),
      };
      const { resource, inner } = makeResource({
        getTransactions: vi.fn().mockResolvedValue([tx]),
      });
      const onProgress = vi.fn();
      await resource.waitFor("0xtxHex", {
        timeout: 5000,
        interval: 10,
        onProgress,
      });
      expect(onProgress).toHaveBeenCalledWith("committed");
    });

    it("throws when tx is discarded", async () => {
      const discardedStatus = {
        isCommitted: vi.fn().mockReturnValue(false),
        isDiscarded: vi.fn().mockReturnValue(true),
      };
      const tx = {
        transactionStatus: vi.fn().mockReturnValue(discardedStatus),
      };
      const { resource } = makeResource({
        getTransactions: vi.fn().mockResolvedValue([tx]),
      });
      await expect(
        resource.waitFor("0xtxHex", { timeout: 5000, interval: 10 })
      ).rejects.toThrow("Transaction rejected");
    });

    it("calls onProgress with 'pending' when no txs returned", async () => {
      const { resource, inner } = makeResource({
        getTransactions: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValue([
            {
              transactionStatus: () => ({
                isCommitted: () => true,
                isDiscarded: () => false,
              }),
            },
          ]),
      });
      const onProgress = vi.fn();
      await resource.waitFor("0xtxHex", {
        timeout: 5000,
        interval: 0,
        onProgress,
      });
      expect(onProgress).toHaveBeenCalledWith("pending");
      expect(onProgress).toHaveBeenCalledWith("committed");
    });

    it("calls onProgress with 'submitted' when tx lacks committed status", async () => {
      let pollCount = 0;
      const { resource } = makeResource({
        getTransactions: vi.fn().mockImplementation(() => {
          pollCount++;
          if (pollCount === 1) {
            return Promise.resolve([
              {
                transactionStatus: () => ({
                  isCommitted: () => false,
                  isDiscarded: () => false,
                }),
              },
            ]);
          }
          return Promise.resolve([
            {
              transactionStatus: () => ({
                isCommitted: () => true,
                isDiscarded: () => false,
              }),
            },
          ]);
        }),
      });
      const onProgress = vi.fn();
      await resource.waitFor("0xtxHex", {
        timeout: 5000,
        interval: 0,
        onProgress,
      });
      expect(onProgress).toHaveBeenCalledWith("submitted");
    });

    it("throws timeout when transaction takes too long", async () => {
      const { resource } = makeResource({
        getTransactions: vi.fn().mockResolvedValue([]),
        syncChain: vi.fn().mockResolvedValue(undefined),
      });
      await expect(
        resource.waitFor("0xtxHex", { timeout: 1, interval: 0 })
      ).rejects.toThrow("Transaction confirmation timed out");
    }, 5000);

    it("clamps the final idle sleep to the remaining timeout instead of overshooting by a full interval", async () => {
      const { resource } = makeResource({
        getTransactions: vi.fn().mockResolvedValue([]),
        syncChain: vi.fn().mockResolvedValue(undefined),
      });
      const start = Date.now();
      await expect(
        resource.waitFor("0xtxHex", { timeout: 50, interval: 5000 })
      ).rejects.toThrow("Transaction confirmation timed out after 50ms");
      // Before the fix, the unconditional `await sleep(interval)` overshot the
      // 50ms deadline by up to ~5000ms (a full interval). The idle sleep must
      // now be bounded by the remaining timeout budget instead.
      expect(Date.now() - start).toBeLessThan(1000);
    }, 10000);

    it("does not shrink the sleep when timeout is disabled (timeout: 0)", async () => {
      let pollCount = 0;
      const { resource } = makeResource({
        getTransactions: vi.fn().mockImplementation(() => {
          pollCount++;
          if (pollCount < 2) return Promise.resolve([]);
          return Promise.resolve([
            {
              transactionStatus: () => ({
                isCommitted: () => true,
                isDiscarded: () => false,
              }),
            },
          ]);
        }),
        syncChain: vi.fn().mockResolvedValue(undefined),
      });
      // With no timeout, the sleep between polls must still be the full
      // interval — only a finite timeout bounds it.
      await resource.waitFor("0xtxHex", { timeout: 0, interval: 20 });
      expect(pollCount).toBe(2);
    });

    it("waits the full interval between polls when timeout is 0", async () => {
      let pollCount = 0;
      const { resource } = makeResource({
        getTransactions: vi.fn().mockImplementation(() => {
          pollCount++;
          if (pollCount < 2) return Promise.resolve([]);
          return Promise.resolve([
            {
              transactionStatus: () => ({
                isCommitted: () => true,
                isDiscarded: () => false,
              }),
            },
          ]);
        }),
        syncChain: vi.fn().mockResolvedValue(undefined),
      });
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      let delays;
      try {
        await resource.waitFor("0xtxHex", { timeout: 0, interval: 60 });
        delays = setTimeoutSpy.mock.calls.map((call) => call[1]);
      } finally {
        setTimeoutSpy.mockRestore();
      }
      expect(pollCount).toBe(2);
      expect(delays).toContain(60);
    });

    it("handles transactionStatus returning undefined (no status method)", async () => {
      let count = 0;
      const { resource } = makeResource({
        getTransactions: vi.fn().mockImplementation(() => {
          count++;
          if (count < 2)
            return Promise.resolve([{ transactionStatus: undefined }]);
          return Promise.resolve([
            {
              transactionStatus: () => ({
                isCommitted: () => true,
                isDiscarded: () => false,
              }),
            },
          ]);
        }),
      });
      await resource.waitFor("0xtxHex", { timeout: 5000, interval: 0 });
    });

    it("resolves TransactionId objects via .toHex()", async () => {
      const committedStatus = {
        isCommitted: () => true,
        isDiscarded: () => false,
      };
      const { resource } = makeResource({
        getTransactions: vi
          .fn()
          .mockResolvedValue([{ transactionStatus: () => committedStatus }]),
      });
      const txIdObj = { toHex: vi.fn().mockReturnValue("0xtxHex") };
      await resource.waitFor(txIdObj, { timeout: 5000, interval: 0 });
      expect(txIdObj.toHex).toHaveBeenCalled();
    });

    it("continues polling when syncChain throws", async () => {
      const committedStatus = {
        isCommitted: () => true,
        isDiscarded: () => false,
      };
      let syncCount = 0;
      const { resource } = makeResource({
        syncChain: vi.fn().mockImplementation(() => {
          if (syncCount++ === 0) throw new Error("sync fail");
          return Promise.resolve();
        }),
        getTransactions: vi
          .fn()
          .mockResolvedValue([{ transactionStatus: () => committedStatus }]),
      });
      await resource.waitFor("0xtxHex", { timeout: 5000, interval: 0 });
    });

    it("polls with no timeout when timeout=0", async () => {
      let pollCount = 0;
      const { resource } = makeResource({
        getTransactions: vi.fn().mockImplementation(() => {
          pollCount++;
          if (pollCount >= 2) {
            return Promise.resolve([
              {
                transactionStatus: () => ({
                  isCommitted: () => true,
                  isDiscarded: () => false,
                }),
              },
            ]);
          }
          return Promise.resolve([]);
        }),
      });
      await resource.waitFor("0xtxHex", { timeout: 0, interval: 0 });
      expect(pollCount).toBeGreaterThanOrEqual(2);
    });
  });

  // ── Gap-fill: uncovered branches ───────────────────────────────────────────

  describe("send — returnNote + waitForConfirmation branch", () => {
    it("calls waitFor after returnNote send when waitForConfirmation=true", async () => {
      const committedStatus = {
        isCommitted: () => true,
        isDiscarded: () => false,
      };
      const tx = { transactionStatus: () => committedStatus };
      const { resource, inner } = makeResource({
        getTransactions: vi.fn().mockResolvedValue([tx]),
      });
      const result = await resource.send({
        account: "0xsender",
        to: "0xrecipient",
        token: "0xfaucet",
        type: "public",
        amount: 50,
        returnNote: true,
        waitForConfirmation: true,
        timeout: 5000,
      });
      expect(inner.syncChain).toHaveBeenCalled();
      expect(result.note).toBe("p2idNote");
    });
  });

  describe("mint — waitForConfirmation branch", () => {
    it("waits for confirmation after mint when waitForConfirmation=true", async () => {
      const committedStatus = {
        isCommitted: () => true,
        isDiscarded: () => false,
      };
      const tx = { transactionStatus: () => committedStatus };
      const { resource, inner } = makeResource({
        getTransactions: vi.fn().mockResolvedValue([tx]),
      });
      const result = await resource.mint({
        account: "0xfaucet",
        to: "0xrecipient",
        type: "public",
        amount: 500,
        waitForConfirmation: true,
        timeout: 5000,
      });
      expect(inner.syncChain).toHaveBeenCalled();
      expect(result.txId).toBeDefined();
    });
  });

  describe("consume — waitForConfirmation branch", () => {
    it("waits for confirmation after consume when waitForConfirmation=true", async () => {
      const committedStatus = {
        isCommitted: () => true,
        isDiscarded: () => false,
      };
      const tx = { transactionStatus: () => committedStatus };
      const { resource, inner } = makeResource({
        getTransactions: vi.fn().mockResolvedValue([tx]),
      });
      const result = await resource.consume({
        account: "0xaccHex",
        notes: ["0xnote1"],
        waitForConfirmation: true,
        timeout: 5000,
      });
      expect(inner.syncChain).toHaveBeenCalled();
      expect(result.txId).toBeDefined();
    });
  });

  describe("consumeAll — waitForConfirmation branch", () => {
    it("waits for confirmation after consumeAll when waitForConfirmation=true", async () => {
      const committedStatus = {
        isCommitted: () => true,
        isDiscarded: () => false,
      };
      const tx = { transactionStatus: () => committedStatus };
      const note1 = {
        inputNoteRecord: vi.fn().mockReturnValue(noteRecord("n1")),
        noteConsumability: vi.fn().mockReturnValue([
          {
            accountId: () => ({ toString: () => "0xaccHex" }),
            consumptionStatus: () => ({
              isConsumableNow: () => true,
              consumableAfterBlock: () => null,
            }),
          },
        ]),
      };
      const { resource, inner } = makeResource({
        getConsumableNotes: vi.fn().mockResolvedValue([note1]),
        getTransactions: vi.fn().mockResolvedValue([tx]),
      });
      const result = await resource.consumeAll({
        account: "0xaccHex",
        waitForConfirmation: true,
        timeout: 5000,
      });
      expect(inner.syncChain).toHaveBeenCalled();
      expect(result.consumed).toBe(1);
    });
  });

  describe("swap — waitForConfirmation branch", () => {
    it("waits for confirmation after swap when waitForConfirmation=true", async () => {
      const committedStatus = {
        isCommitted: () => true,
        isDiscarded: () => false,
      };
      const tx = { transactionStatus: () => committedStatus };
      const { resource, inner } = makeResource({
        getTransactions: vi.fn().mockResolvedValue([tx]),
      });
      await resource.swap({
        account: "0xaccHex",
        offer: { token: "0xofferedToken", amount: 10 },
        request: { token: "0xwantedToken", amount: 5 },
        type: "public",
        waitForConfirmation: true,
        timeout: 5000,
      });
      expect(inner.syncChain).toHaveBeenCalled();
    });
  });

  describe("execute — waitForConfirmation branch", () => {
    it("calls waitFor after execute when waitForConfirmation=true", async () => {
      const committedStatus = {
        isCommitted: () => true,
        isDiscarded: () => false,
      };
      const tx = { transactionStatus: () => committedStatus };
      const { resource, inner } = makeResource({
        getTransactions: vi.fn().mockResolvedValue([tx]),
      });
      const result = await resource.execute({
        account: "0xaccHex",
        script: "script",
        waitForConfirmation: true,
        timeout: 5000,
      });
      expect(inner.syncChain).toHaveBeenCalled();
      expect(result.txId).toBeDefined();
    });
  });

  describe("consume — mixed note types in direct-note path", () => {
    it("resolves non-direct note via #resolveNoteInput when mixed with direct notes", async () => {
      const { resource, inner } = makeResource();
      // A direct note (has id() and assets(), no toNote())
      const directNote = {
        id: vi.fn().mockReturnValue({ toString: () => "id1" }),
        assets: vi.fn(),
      };
      // An InputNoteRecord (has toNote())
      const record = { toNote: vi.fn().mockReturnValue("noteFromRecord") };
      await resource.consume({
        account: "0xaccHex",
        notes: [directNote, record],
      });
      // Should take the NoteAndArgs builder path since at least one is direct
      expect(record.toNote).toHaveBeenCalledOnce();
    });

    it("resolves NoteId in direct-note path via #resolveNoteInput string branch", async () => {
      const { resource, inner } = makeResource();
      const directNote = {
        id: vi.fn().mockReturnValue({ toString: () => "direct" }),
        assets: vi.fn(),
      };
      // A string note ID — should be resolved via #resolveNoteInput
      await resource.consume({
        account: "0xaccHex",
        notes: [directNote, "0xnoteIdString"],
      });
      expect(inner.getInputNote).toHaveBeenCalledWith("0xnoteIdString");
    });

    it("throws when NoteId string not found in direct-note path", async () => {
      const { resource } = makeResource({
        getInputNote: vi.fn().mockResolvedValue(null),
      });
      const directNote = {
        id: vi.fn().mockReturnValue({ toString: () => "direct" }),
        assets: vi.fn(),
      };
      await expect(
        resource.consume({
          account: "0xaccHex",
          notes: [directNote, "0xmissingNote"],
        })
      ).rejects.toThrow("Note not found: 0xmissingNote");
    });

    it("throws in #resolveNoteInput when NoteId object not found in store", async () => {
      const { resource } = makeResource({
        getInputNote: vi.fn().mockResolvedValue(null),
      });
      // A NoteId with constructor.fromHex — should look up in store and throw if missing
      const noteId = {
        toString: vi.fn().mockReturnValue("0xnoteHexFromId"),
        constructor: { fromHex: vi.fn() },
      };
      await expect(
        resource.consume({
          account: "0xaccHex",
          notes: [noteId],
        })
      ).rejects.toThrow("Note not found: 0xnoteHexFromId");
    });
  });

  describe("batch + submitBatch", () => {
    // Helper: a fake TransactionRequest. submitBatch no longer serializes;
    // the BatchItem constructor takes the TransactionRequest by reference.
    function fakeRequest(label = "req") {
      return { _label: label };
    }

    it("dispatches send / mint / consume / swap / execute / custom kinds and submits", async () => {
      // Override the fee-aware builder so `build()` returns a serializable fake
      // request (the `execute` kind path goes through build() rather than a
      // `new*Request` inner method).
      const { resource, inner } = makeResource({
        newSendTransactionRequest: vi
          .fn()
          .mockResolvedValue(fakeRequest("send")),
        newMintTransactionRequest: vi
          .fn()
          .mockResolvedValue(fakeRequest("mint")),
        newConsumeTransactionRequest: vi
          .fn()
          .mockResolvedValue(fakeRequest("consume")),
        newSwapTransactionRequest: vi
          .fn()
          .mockResolvedValue(fakeRequest("swap")),
        submitNewTransactionBatch: vi.fn().mockResolvedValue(42),
        feeAwareTransactionRequestBuilder: vi
          .fn()
          .mockImplementation(async () => {
            const b = makeTxRequestBuilder();
            b.build = vi.fn().mockReturnValue(fakeRequest("built"));
            return b;
          }),
      });
      const customReq = fakeRequest("custom");

      const result = await resource.batch({
        operations: [
          {
            kind: "send",
            account: "0xsender",
            to: "0xto",
            token: "0xtok",
            amount: 1,
            type: "public",
          },
          {
            kind: "mint",
            account: "0xsender",
            to: "0xto",
            amount: 2,
            type: "public",
          },
          { kind: "consume", account: "0xsender", notes: ["0xnoteId"] },
          {
            kind: "swap",
            account: "0xsender",
            offer: { token: "0xt1", amount: 5 },
            request: { token: "0xt2", amount: 7 },
            type: "public",
          },
          { kind: "execute", account: "0xsender", script: "scriptHandle" },
          { kind: "custom", account: "0xsender", request: customReq },
        ],
      });

      expect(inner.submitNewTransactionBatch).toHaveBeenCalledTimes(1);
      const [itemsArg] = inner.submitNewTransactionBatch.mock.calls[0];
      expect(itemsArg).toHaveLength(6);
      expect(
        itemsArg.every((item) => item.accountId.toString() === "0xsender")
      ).toBe(true);
      expect(result).toEqual({ blockNumber: 42 });
      // The custom request flows through unchanged — no serialize() round-trip
      // since BatchItem carries the TransactionRequest directly.
      expect(itemsArg[5].request).toBe(customReq);
      // The `execute` operation is the one kind that assembles its own request,
      // so it must come from the executing account's fee-aware builder; a bare
      // builder aborts with ERR_FEE_CONVERSION_INFO_MISSING on a fee-charging
      // chain. The other five kinds delegate to `new*TransactionRequest`, which
      // attach conversion info themselves.
      expect(inner.feeAwareTransactionRequestBuilder).toHaveBeenCalledTimes(1);
      expect(
        inner.feeAwareTransactionRequestBuilder.mock.calls[0][0].toString()
      ).toBe("0xsender");
    });

    it("supports operations targeting multiple distinct accounts", async () => {
      const { resource, inner } = makeResource({
        newSendTransactionRequest: vi
          .fn()
          .mockResolvedValue(fakeRequest("send")),
        newConsumeTransactionRequest: vi
          .fn()
          .mockResolvedValue(fakeRequest("consume")),
        submitNewTransactionBatch: vi.fn().mockResolvedValue(99),
      });

      const result = await resource.batch({
        operations: [
          {
            kind: "send",
            account: "0xalice",
            to: "0xbob",
            token: "0xtok",
            amount: 10,
            type: "public",
          },
          { kind: "consume", account: "0xbob", notes: ["0xnoteId"] },
        ],
      });

      expect(inner.submitNewTransactionBatch).toHaveBeenCalledTimes(1);
      const [itemsArg] = inner.submitNewTransactionBatch.mock.calls[0];
      expect(itemsArg.map((item) => item.accountId.toString())).toEqual([
        "0xalice",
        "0xbob",
      ]);
      expect(result).toEqual({ blockNumber: 99 });
    });

    it("execute kind threads foreignAccounts through ForeignAccountArray", async () => {
      const { resource, wasm, inner } = makeResource({
        submitNewTransactionBatch: vi.fn().mockResolvedValue(7),
        feeAwareTransactionRequestBuilder: vi
          .fn()
          .mockImplementation(async () => {
            const b = makeTxRequestBuilder();
            b.build = vi.fn().mockReturnValue(fakeRequest("execBuilt"));
            return b;
          }),
      });

      await resource.batch({
        operations: [
          {
            kind: "execute",
            account: "0xsender",
            script: "scriptHandle",
            foreignAccounts: ["0xforeign1", { id: "0xforeign2" }],
          },
        ],
      });

      expect(wasm.ForeignAccount.public).toHaveBeenCalledTimes(2);
      expect(wasm.ForeignAccountArray).toHaveBeenCalled();
      // Foreign accounts do not change which account executes, so the
      // fee-aware builder is still the operation account's.
      expect(
        inner.feeAwareTransactionRequestBuilder.mock.calls[0][0].toString()
      ).toBe("0xsender");
    });

    it("throws when an operation is missing account", async () => {
      const { resource } = makeResource();
      await expect(
        resource.batch({
          operations: [{ kind: "send" }],
        })
      ).rejects.toThrow(/missing.*account/);
    });

    it("throws when operations is empty or not an array", async () => {
      const { resource } = makeResource();
      await expect(resource.batch({ operations: [] })).rejects.toThrow(
        /non-empty array/
      );
      await expect(resource.batch({ operations: undefined })).rejects.toThrow(
        /non-empty array/
      );
    });

    it("throws on unknown operation kind", async () => {
      const { resource } = makeResource();
      await expect(
        resource.batch({
          operations: [{ kind: "bogus", account: "0xsender" }],
        })
      ).rejects.toThrow(/unknown kind/);
    });

    it("throws when custom kind is missing the pre-built request", async () => {
      const { resource } = makeResource();
      await expect(
        resource.batch({
          operations: [{ kind: "custom", account: "0xsender" }],
        })
      ).rejects.toThrow(/missing.*request/);
    });

    it("submitBatch rejects an empty items array", async () => {
      const { resource } = makeResource();
      await expect(resource.submitBatch([])).rejects.toThrow(/non-empty array/);
    });

    it("submitBatch throws when an item is missing account or request", async () => {
      const { resource } = makeResource();
      const r = fakeRequest();
      await expect(resource.submitBatch([{ request: r }])).rejects.toThrow(
        /missing.*account/
      );
      await expect(
        resource.submitBatch([{ account: "0xsender" }])
      ).rejects.toThrow(/missing.*request/);
    });

    // A store double for the confirmation wait. `records` maps a transaction id
    // to its status; each row's `accountId().toString()` is its executing
    // account, `0xsender` unless `accounts` says otherwise. `getTransactions`
    // answers the all, uncommitted, and ids filters. The poll still uses ids.
    // `_submitNewTransactionBatchForWait` snapshots with `all`, runs
    // `submitNewTransactionBatch`, then snapshots again.
    function makeBatchStore({
      pending = [],
      discarded = [],
      batch = ["0xb1", "0xb2"],
    } = {}) {
      const records = new Map([
        ...pending.map((id) => [id, "pending"]),
        ...discarded.map((id) => [id, "discarded"]),
      ]);
      const accounts = new Map();
      // A row is a snapshot: status and account are read when it is built, so a
      // snapshot taken before the submit still shows the old status after it.
      const record = (id) => {
        const status = records.get(id);
        const account = accounts.get(id) ?? "0xsender";
        return {
          id: () => ({ toHex: () => id }),
          accountId: () => ({ toString: () => account }),
          transactionStatus: () => ({
            isCommitted: () => status === "committed",
            isDiscarded: () => status === "discarded",
          }),
        };
      };
      const getTransactions = vi.fn(async (filter) => {
        if (filter === "filterAll") return [...records.keys()].map(record);
        if (filter === "filterUncommitted") {
          return [...records]
            .filter(([, status]) => status === "pending")
            .map(([id]) => record(id));
        }
        return filter.ids.filter((id) => records.has(id)).map(record);
      });
      const submitNewTransactionBatch = vi.fn(async () => {
        for (const id of batch) records.set(id, "pending");
        return 100;
      });
      const wasmOverrides = {
        TransactionFilter: {
          all: vi.fn().mockReturnValue("filterAll"),
          uncommitted: vi.fn().mockReturnValue("filterUncommitted"),
          ids: vi.fn((txIds) => ({ ids: txIds.map((id) => id.toHex()) })),
        },
      };
      const _submitNewTransactionBatchForWait = vi.fn(async () => {
        const before = await getTransactions(
          wasmOverrides.TransactionFilter.all()
        );
        const blockNumber = await submitNewTransactionBatch();
        const after = await getTransactions(
          wasmOverrides.TransactionFilter.all()
        );
        return { blockNumber, before, after };
      });
      return {
        records,
        accounts,
        getTransactions,
        submitNewTransactionBatch,
        _submitNewTransactionBatchForWait,
        wasmOverrides,
      };
    }

    const batchItems = () => [
      { account: "0xsender", request: fakeRequest("a") },
      { account: "0xsender", request: fakeRequest("b") },
    ];

    it("submitBatch without waitForConfirmation does not query or sync", async () => {
      const store = makeBatchStore();
      const { resource, inner } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
        },
        {},
        store.wasmOverrides
      );

      const result = await resource.submitBatch(batchItems());

      expect(result).toEqual({ blockNumber: 100 });
      expect(inner.getTransactions).not.toHaveBeenCalled();
      expect(inner.syncChain).not.toHaveBeenCalled();
    });

    it("submitBatch waitForConfirmation resolves only once the batch's transactions are committed", async () => {
      const store = makeBatchStore();
      // The batch lands on the third sync. The local height is not consulted:
      // the client is already at the returned block number from the start.
      let syncs = 0;
      const syncChain = vi.fn(async () => {
        syncs += 1;
        if (syncs === 3) {
          store.records.set("0xb1", "committed");
          store.records.set("0xb2", "committed");
        }
      });
      const getSyncHeight = vi.fn().mockResolvedValue(100);
      const { resource, inner } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
          syncChain,
          getSyncHeight,
        },
        {},
        store.wasmOverrides
      );

      const result = await resource.submitBatch(batchItems(), {
        waitForConfirmation: true,
        timeout: 60_000,
        interval: 0, // poll immediately, no wall-clock wait in tests
      });

      expect(result).toEqual({ blockNumber: 100 });
      expect(syncChain).toHaveBeenCalledTimes(3);
      expect(getSyncHeight).not.toHaveBeenCalled();
      expect(inner.syncState).not.toHaveBeenCalled();
    });

    it("submitBatch waitForConfirmation waits for the batch, not for transactions already pending", async () => {
      // 0xold was pending before the batch and never commits.
      const store = makeBatchStore({ pending: ["0xold"] });
      const syncChain = vi.fn(async () => {
        store.records.set("0xb1", "committed");
        store.records.set("0xb2", "committed");
      });
      const { resource, wasm } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
          syncChain,
        },
        {},
        store.wasmOverrides
      );

      await resource.submitBatch(batchItems(), {
        waitForConfirmation: true,
        interval: 0,
      });

      expect(store.records.get("0xold")).toBe("pending");
      const polled = wasm.TransactionFilter.ids.mock.results.map(
        (r) => r.value.ids
      );
      expect(polled).toEqual([["0xb1", "0xb2"]]);
    });

    it("submitBatch waitForConfirmation keeps waiting while only part of the batch is committed", async () => {
      const store = makeBatchStore();
      let syncs = 0;
      const syncChain = vi.fn(async () => {
        syncs += 1;
        if (syncs === 1) store.records.set("0xb1", "committed");
        if (syncs === 2) store.records.set("0xb2", "committed");
      });
      const { resource } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
          syncChain,
        },
        {},
        store.wasmOverrides
      );

      await resource.submitBatch(batchItems(), {
        waitForConfirmation: true,
        interval: 0,
      });

      expect(syncChain).toHaveBeenCalledTimes(2);
    });

    it("submitBatch waitForConfirmation rejects when the node discards a transaction", async () => {
      const store = makeBatchStore();
      const syncChain = vi.fn(async () => {
        store.records.set("0xb2", "discarded");
      });
      const { resource } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
          syncChain,
        },
        {},
        store.wasmOverrides
      );

      await expect(
        resource.submitBatch(batchItems(), {
          waitForConfirmation: true,
          interval: 0,
        })
      ).rejects.toThrow("Batch transaction rejected: 0xb2");
    });

    it("submitBatch waitForConfirmation rejects a batch transaction discarded before the post-submit read", async () => {
      const store = makeBatchStore();
      const recordBatch =
        store.submitNewTransactionBatch.getMockImplementation();
      store.submitNewTransactionBatch.mockImplementation(async () => {
        const blockNumber = await recordBatch();
        // A sync that ran while the batch was being applied settled this one.
        store.records.set("0xb2", "discarded");
        return blockNumber;
      });
      const syncChain = vi.fn(async () => {
        store.records.set("0xb1", "committed");
      });
      const { resource } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
          syncChain,
        },
        {},
        store.wasmOverrides
      );

      await expect(
        resource.submitBatch(batchItems(), {
          waitForConfirmation: true,
          interval: 0,
        })
      ).rejects.toThrow("Batch transaction rejected: 0xb2");
    });

    it("submitBatch waitForConfirmation ignores a concurrent transaction on another account", async () => {
      const store = makeBatchStore();
      const recordBatch =
        store.submitNewTransactionBatch.getMockImplementation();
      store.submitNewTransactionBatch.mockImplementation(async () => {
        const blockNumber = await recordBatch();
        store.records.set("0xother", "pending");
        store.accounts.set("0xother", "0xstranger");
        return blockNumber;
      });
      const syncChain = vi.fn(async () => {
        store.records.set("0xb1", "committed");
        store.records.set("0xb2", "committed");
        store.records.set("0xother", "discarded");
      });
      const { resource } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
          syncChain,
        },
        {},
        store.wasmOverrides
      );

      await expect(
        resource.submitBatch(batchItems(), {
          waitForConfirmation: true,
          interval: 0,
        })
      ).resolves.toEqual({ blockNumber: 100 });
      const polled = store.wasmOverrides.TransactionFilter.ids.mock.calls.map(
        ([ids]) => ids.map((id) => id.toHex())
      );
      expect(polled).toEqual([["0xb1", "0xb2"]]);
    });

    it("submitBatch waitForConfirmation waits for a batch that reuses discarded transaction ids", async () => {
      const store = makeBatchStore({ discarded: ["0xb1", "0xb2"] });
      const syncChain = vi.fn(async () => {
        store.records.set("0xb1", "committed");
        store.records.set("0xb2", "committed");
      });
      const { resource } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
          syncChain,
        },
        {},
        store.wasmOverrides
      );

      await expect(
        resource.submitBatch(batchItems(), {
          waitForConfirmation: true,
          interval: 0,
        })
      ).resolves.toEqual({ blockNumber: 100 });
      const polled = store.wasmOverrides.TransactionFilter.ids.mock.calls.map(
        ([ids]) => ids.map((id) => id.toHex())
      );
      expect(polled).toEqual([["0xb1", "0xb2"]]);
    });

    it("submitBatch waitForConfirmation does not wait for a discarded transaction the batch did not resubmit", async () => {
      const store = makeBatchStore({ discarded: ["0xold", "0xb1"] });
      const syncChain = vi.fn(async () => {
        store.records.set("0xb1", "committed");
        store.records.set("0xb2", "committed");
      });
      const { resource } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
          syncChain,
        },
        {},
        store.wasmOverrides
      );

      await expect(
        resource.submitBatch(batchItems(), {
          waitForConfirmation: true,
          interval: 0,
        })
      ).resolves.toEqual({ blockNumber: 100 });
      const polled = store.wasmOverrides.TransactionFilter.ids.mock.calls.map(
        ([ids]) => ids.map((id) => id.toHex())
      );
      expect(polled).toEqual([["0xb1", "0xb2"]]);
    });

    it("submitBatch waitForConfirmation rejects when the submission records no transaction", async () => {
      const store = makeBatchStore({ batch: [] });
      const { resource } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
        },
        {},
        store.wasmOverrides
      );

      await expect(
        resource.submitBatch(batchItems(), {
          waitForConfirmation: true,
          interval: 0,
        })
      ).rejects.toThrow("Batch confirmation found no transactions to wait for");
      expect(store.wasmOverrides.TransactionFilter.ids).not.toHaveBeenCalled();
    });

    it("submitBatch waitForConfirmation waits when the chain-slot helper is absent", async () => {
      const store = makeBatchStore({
        pending: ["0xold"],
        discarded: ["0xb1", "0xstuck"],
      });
      const syncChain = vi.fn(async () => {
        store.records.set("0xb1", "committed");
        store.records.set("0xb2", "committed");
      });
      const { resource, inner } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          getTransactions: store.getTransactions,
          syncChain,
        },
        {},
        store.wasmOverrides
      );
      expect(inner._submitNewTransactionBatchForWait).toBeUndefined();

      await expect(
        resource.submitBatch(batchItems(), {
          waitForConfirmation: true,
          timeout: 1000,
          interval: 0,
        })
      ).resolves.toEqual({ blockNumber: 100 });
      const polled = store.wasmOverrides.TransactionFilter.ids.mock.calls.map(
        ([ids]) => ids.map((id) => id.toHex())
      );
      expect(polled).toEqual([["0xb1", "0xb2"]]);
      expect(store.wasmOverrides.TransactionFilter.all).toHaveBeenCalledTimes(
        2
      );
      expect(store.getTransactions.mock.calls[0][0]).toBe("filterAll");
      expect(store.getTransactions.mock.calls[1][0]).toBe("filterAll");
      const [firstRead, secondRead] =
        store.getTransactions.mock.invocationCallOrder;
      const [submit] = store.submitNewTransactionBatch.mock.invocationCallOrder;
      expect(submit).toBeGreaterThan(firstRead);
      expect(submit).toBeLessThan(secondRead);
    });

    it("submitBatch waitForConfirmation swallows a rejected sync attempt", async () => {
      const store = makeBatchStore();
      const syncChain = vi.fn();
      syncChain.mockRejectedValueOnce(new Error("transient"));
      syncChain.mockImplementation(async () => {
        store.records.set("0xb1", "committed");
        store.records.set("0xb2", "committed");
      });
      const { resource } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
          syncChain,
        },
        {},
        store.wasmOverrides
      );

      await resource.submitBatch(batchItems(), {
        waitForConfirmation: true,
        interval: 0,
      });

      expect(syncChain).toHaveBeenCalledTimes(2);
    });

    it("submitBatch waitForConfirmation throws on timeout", async () => {
      const store = makeBatchStore();
      const { resource } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
        },
        {},
        store.wasmOverrides
      );

      await expect(
        resource.submitBatch(batchItems(), {
          waitForConfirmation: true,
          timeout: 1, // 1ms, the batch never commits
          interval: 0,
        })
      ).rejects.toThrow(/timed out/);
    });

    it("submitBatch waitForConfirmation gives up at the timeout, not an interval later", async () => {
      const store = makeBatchStore();
      const { resource } = makeResource(
        {
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
        },
        {},
        store.wasmOverrides
      );

      const start = Date.now();
      await expect(
        resource.submitBatch(batchItems(), {
          waitForConfirmation: true,
          timeout: 50,
          interval: 5000,
        })
      ).rejects.toThrow(
        "Batch confirmation timed out after 50ms (waiting for 2 transaction(s))"
      );
      expect(Date.now() - start).toBeLessThan(1000);
    }, 10000);

    it("batch forwards waitForConfirmation to submitBatch", async () => {
      const store = makeBatchStore({ batch: ["0xb1"] });
      const syncChain = vi.fn(async () => {
        store.records.set("0xb1", "committed");
      });
      const { resource } = makeResource(
        {
          newSendTransactionRequest: vi
            .fn()
            .mockResolvedValue(fakeRequest("send")),
          submitNewTransactionBatch: store.submitNewTransactionBatch,
          _submitNewTransactionBatchForWait:
            store._submitNewTransactionBatchForWait,
          getTransactions: store.getTransactions,
          syncChain,
        },
        {},
        store.wasmOverrides
      );

      const result = await resource.batch({
        operations: [
          {
            kind: "send",
            account: "0xsender",
            to: "0xreceiver",
            token: "0xtoken",
            amount: 1,
          },
        ],
        waitForConfirmation: true,
        interval: 0,
      });

      expect(result).toEqual({ blockNumber: 100 });
      expect(syncChain).toHaveBeenCalledTimes(1);
    });
  });
});
