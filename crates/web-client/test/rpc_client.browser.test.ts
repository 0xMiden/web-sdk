// @ts-nocheck
import { test, expect, type Route } from "@playwright/test";
import {
  frame,
  limits,
  nullifierPage,
  syncRequest,
  transactionAccounts,
  transactionIds,
  transactionPage,
  transactionRequest,
  transactionAccount,
  vaultPage,
  vaultRequest,
} from "./rpc-client-fixture";

// Exercise the published WASM binding and its real gRPC-web transport without
// creating a WebClient, opening a store, or requiring a running Miden node.
// The fixture implements the GetLimits, SyncNullifiers and SyncTransactions wire contracts from
// miden-node-proto's rpc.proto and primitives.proto.
const rpcUrl = "http://localhost:8080";
const rpcRoutes = `${rpcUrl}/miden.node.v1.NodeService/*`;

async function respond(route: Route, message: Buffer) {
  await route.fulfill({
    status: 200,
    contentType: "application/grpc-web+proto",
    body: Buffer.concat([
      frame(message),
      frame(Buffer.from("grpc-status: 0\r\n"), 0x80),
    ]),
  });
}

test.beforeEach(async ({ page }) => {
  await page.goto(rpcUrl);
});

test("getBlockByNumber sends the requested height and proof flag", async ({
  page,
}) => {
  const requests: Buffer[] = [];
  await page.route(
    rpcRoutes.replace("*", "GetBlockByNumber"),
    async (route) => {
      requests.push(route.request().postDataBuffer()!.subarray(5));
      await respond(route, Buffer.alloc(0));
    }
  );

  const errors = await page.evaluate(async () => {
    const sdk = await import("./index.js");
    await sdk.MidenClient.ready();
    const rpc = new sdk.RpcClient(new sdk.Endpoint(location.origin));
    return Promise.all(
      [undefined, true].map(async (includeProof) => {
        try {
          await rpc.getBlockByNumber(12, includeProof);
        } catch (cause) {
          return String(cause);
        }
      })
    );
  });

  for (const error of errors) {
    expect(error).toContain("GetBlockByNumberResponse.block");
  }
  expect(requests).toHaveLength(2);
  expect(requests).toEqual(
    expect.arrayContaining([
      Buffer.from([0x0d, 12, 0, 0, 0, 0x10, 0]),
      Buffer.from([0x0d, 12, 0, 0, 0, 0x10, 1]),
    ])
  );
});

test("syncChainMmr sends the current height and requests the proven tip", async ({
  page,
}) => {
  const requests: Buffer[] = [];
  await page.route(rpcRoutes.replace("*", "SyncChainMmr"), async (route) => {
    requests.push(route.request().postDataBuffer()!.subarray(5));
    await respond(route, Buffer.alloc(0));
  });

  const error = await page.evaluate(async () => {
    const sdk = await import("./index.js");
    await sdk.MidenClient.ready();
    const rpc = new sdk.RpcClient(new sdk.Endpoint(location.origin));
    try {
      await rpc.syncChainMmr(12, true);
    } catch (cause) {
      return String(cause);
    }
  });

  expect(error).toContain("block_range");
  expect(requests).toEqual([Buffer.from([0x0d, 12, 0, 0, 0, 0x10, 2])]);
});

test("syncAccountVault scans every page and returns the merged patch", async ({
  page,
}) => {
  const requests: ReturnType<typeof vaultRequest>[] = [];
  await page.route(
    rpcRoutes.replace("*", "SyncAccountVault"),
    async (route) => {
      const request = vaultRequest(route.request().postDataBuffer()!);
      requests.push(request);
      await respond(route, vaultPage(request.blockFrom === 10 ? 11 : 12));
    }
  );

  const account = transactionAccounts[0];
  const result = await page.evaluate(async (account) => {
    const sdk = await import("./index.js");
    await sdk.MidenClient.ready();
    const rpc = new sdk.RpcClient(new sdk.Endpoint(location.origin));
    const accountId = sdk.AccountId.fromHex(account);
    const info = await rpc.syncAccountVault(10, 12, accountId);
    const patch = info.vaultPatch();
    return {
      chainTip: info.chainTip(),
      blockNum: info.blockNum(),
      accountId: accountId.toString(),
      empty: patch.isEmpty(),
      isVaultPatch: patch instanceof sdk.AccountVaultPatch,
    };
  }, account);

  expect(result).toEqual({
    chainTip: 12,
    blockNum: 12,
    accountId: account,
    empty: true,
    isVaultPatch: true,
  });
  expect(requests).toEqual([
    { blockFrom: 10, blockTo: 12, accountId: transactionAccount(account) },
    { blockFrom: 12, blockTo: 12, accountId: transactionAccount(account) },
  ]);
});

test("getRpcLimits exposes the five limits from the node", async ({ page }) => {
  await page.route(rpcRoutes.replace("*", "GetLimits"), (route) =>
    respond(route, limits)
  );

  const actual = await page.evaluate(async () => {
    const sdk = await import("./index.js");
    await sdk.MidenClient.ready();
    const rpc = new sdk.RpcClient(new sdk.Endpoint(location.origin));
    const result = await rpc.getRpcLimits();
    return {
      noteIds: result.noteIdsLimit(),
      nullifiers: result.nullifiersLimit(),
      accountIds: result.accountIdsLimit(),
      noteTags: result.noteTagsLimit(),
      vaultAssets: result.vaultAssetsLimit(),
    };
  });

  expect(actual).toEqual({
    noteIds: 1,
    nullifiers: 1,
    accountIds: 1,
    noteTags: 1,
    vaultAssets: 1,
  });
});

test("syncTransactions exposes typed records through the WASM gRPC-web binding", async ({
  page,
}) => {
  await page.route(rpcRoutes, async (route) => {
    if (route.request().url().endsWith("/GetLimits")) {
      await respond(route, limits);
      return;
    }
    expect(route.request().url()).toMatch(/\/SyncTransactions$/);
    expect(transactionRequest(route.request().postDataBuffer()!)).toEqual({
      blockFrom: 12,
      blockTo: 12,
      accountIds: [transactionAccount(transactionAccounts[0])],
    });
    await respond(
      route,
      transactionPage(12, [
        {
          accountId: transactionAccounts[0],
          finalState: 1,
          blockNum: 12,
        },
      ])
    );
  });

  const result = await page.evaluate(async (accountId) => {
    const sdk = await import("./index.js");
    await sdk.MidenClient.ready();
    const rpc = new sdk.RpcClient(new sdk.Endpoint(location.origin));
    const records = await rpc.syncTransactions(12, 12, [
      sdk.AccountId.fromHex(accountId),
    ]);
    return records.map((record) => ({
      id: record.id().toHex(),
      accountId: record.accountId().toString(),
      blockNum: record.blockNum(),
      isRpcRecord: record instanceof sdk.RpcTransactionRecord,
    }));
  }, transactionAccounts[0]);
  expect(result).toEqual([
    {
      id: transactionIds[0],
      accountId: transactionAccounts[0],
      blockNum: 12,
      isRpcRecord: true,
    },
  ]);
});

for (const { name, accountId, blockNum, message } of [
  {
    name: "an unrequested account",
    accountId: transactionAccounts[1],
    blockNum: 12,
    message: `node returned transaction for account ${transactionAccounts[1]}`,
  },
  {
    name: "a block below the requested range",
    accountId: transactionAccounts[0],
    blockNum: 11,
    message:
      "node returned transaction at block 11 outside requested range 12..=12",
  },
  {
    name: "a block above the requested range",
    accountId: transactionAccounts[0],
    blockNum: 13,
    message:
      "node returned transaction at block 13 outside requested range 12..=12",
  },
]) {
  test(`syncTransactions rejects a node response for ${name}`, async ({
    page,
  }) => {
    await page.route(rpcRoutes, async (route) => {
      await respond(
        route,
        route.request().url().endsWith("/GetLimits")
          ? limits
          : transactionPage(12, [
              {
                accountId,
                finalState: 1,
                blockNum,
              },
            ])
      );
    });

    const error = await page.evaluate(async (accountId) => {
      const sdk = await import("./index.js");
      await sdk.MidenClient.ready();
      const rpc = new sdk.RpcClient(new sdk.Endpoint(location.origin));
      try {
        await rpc.syncTransactions(12, 12, [sdk.AccountId.fromHex(accountId)]);
      } catch (cause) {
        return String(cause);
      }
    }, transactionAccounts[0]);
    expect(error).toContain("failed to sync transactions");
    expect(error).toContain(message);
  });
}

test("syncNullifiers scans each unique prefix across every block page", async ({
  page,
}) => {
  const syncRequests: ReturnType<typeof syncRequest>[] = [];
  await page.route(rpcRoutes, async (route) => {
    if (route.request().url().endsWith("/GetLimits")) {
      await respond(route, limits);
      return;
    }
    expect(route.request().url()).toMatch(/\/SyncNullifiers$/);
    const request = syncRequest(route.request().postDataBuffer()!);
    syncRequests.push(request);
    expect(request.prefixLength).toBe(16);
    expect(request.prefixes).toHaveLength(1);
    expect([1, 2]).toContain(request.prefixes[0]);
    expect([10, 12]).toContain(request.blockFrom);
    expect(request.blockTo).toBe(12);
    await respond(
      route,
      nullifierPage(request.prefixes[0], request.blockFrom === 10 ? 11 : 12)
    );
  });

  const result = await page.evaluate(async () => {
    const sdk = await import("./index.js");
    await sdk.MidenClient.ready();
    const rpc = new sdk.RpcClient(new sdk.Endpoint(location.origin));
    const prefixes = new Uint16Array([2, 1, 2, 1]);
    const updates = await rpc.syncNullifiers(prefixes, 10, 12);
    return {
      prefixes: Array.from(prefixes),
      updates: updates.map((update) => ({
        blockNum: update.blockNum(),
        word: Array.from(update.nullifier().toU64s(), String),
      })),
    };
  });

  expect(result.prefixes).toEqual([2, 1, 2, 1]);
  expect(result.updates).toHaveLength(4);
  expect(result.updates).toEqual(
    expect.arrayContaining([
      { blockNum: 11, word: ["11", "0", "0", "281474976710656"] },
      { blockNum: 12, word: ["12", "0", "0", "281474976710656"] },
      { blockNum: 11, word: ["11", "0", "0", "562949953421312"] },
      { blockNum: 12, word: ["12", "0", "0", "562949953421312"] },
    ])
  );
  expect(syncRequests).toHaveLength(4);
});

test("syncNullifiers handles empty prefixes and rejects an inverted range before RPC", async ({
  page,
}) => {
  const requests: string[] = [];
  await page.route(rpcRoutes, async (route) => {
    requests.push(route.request().url());
    await route.abort();
  });

  const result = await page.evaluate(async () => {
    const sdk = await import("./index.js");
    await sdk.MidenClient.ready();
    const rpc = new sdk.RpcClient(new sdk.Endpoint(location.origin));
    const empty = await rpc.syncNullifiers(new Uint16Array(), 10, 12);
    let error;
    try {
      await rpc.syncNullifiers(new Uint16Array([1]), 12, 10);
    } catch (cause) {
      error = String(cause);
    }
    return { empty, error };
  });

  expect(result.empty).toEqual([]);
  expect(result.error).toMatch(/block.*from.*block.*to/i);
  expect(requests).toEqual([]);
});

test("syncNullifiers rejects a node response for an unrequested prefix", async ({
  page,
}) => {
  await page.route(rpcRoutes, async (route) => {
    await respond(
      route,
      route.request().url().endsWith("/GetLimits")
        ? limits
        : nullifierPage(2, 12)
    );
  });

  const error = await page.evaluate(async () => {
    const sdk = await import("./index.js");
    await sdk.MidenClient.ready();
    const rpc = new sdk.RpcClient(new sdk.Endpoint(location.origin));
    try {
      await rpc.syncNullifiers(new Uint16Array([1]), 12, 12);
    } catch (cause) {
      return String(cause);
    }
  });

  expect(error).toContain("failed to sync nullifiers");
  expect(error).toContain("prefix 2");
});

test("serialized submission artifacts reject malformed and incomplete protobuf payloads", async ({
  page,
}) => {
  const artifacts = [
    { name: "TransactionInputs", label: "transaction inputs" },
    { name: "ProposedBatch", label: "proposed batch" },
    { name: "ProvenBatch", label: "proven batch" },
  ];
  const results = await page.evaluate(async (artifacts) => {
    const sdk = await import("./index.js");
    await sdk.MidenClient.ready();
    return artifacts.flatMap(({ name, label }) =>
      [
        // An empty Protobuf message decodes, but lacks required domain data.
        { bytes: [], context: `invalid ${label}` },
        // A length-delimited field claims one byte, but contains none.
        { bytes: [0x0a, 0x01], context: `failed to decode ${label}` },
      ].map(({ bytes, context }) => {
        try {
          sdk[name].deserialize(new Uint8Array(bytes));
          return { name, context, error: null };
        } catch (cause) {
          return { name, context, error: String(cause) };
        }
      })
    );
  }, artifacts);

  for (const { name, context, error } of results) {
    expect(error, `${name}: ${context}`).toContain(context);
  }
});
