import { expect, test } from "@playwright/test";
import { getNodeSdk } from "./node-adapter";
import { getRpcUrl } from "./playwright.global.setup";

test("getBlockByNumber returns the genesis signed block without an unrequested proof", async () => {
  const sdk = getNodeSdk();
  const rpc = new sdk.RpcClient(new sdk.Endpoint(getRpcUrl()));
  const result = await rpc.getBlockByNumber(0);
  expect(result).toBeInstanceOf(sdk.BlockWithProof);
  expect(result.header().blockNum()).toBe(0);
  expect(result.header().commitment().toHex()).toBe(
    (await rpc.getBlockHeaderByNumber(0)).commitment().toHex()
  );
  expect(result.blockBytes()).toBeInstanceOf(Uint8Array);
  expect(result.blockBytes().length).toBeGreaterThan(0);
  expect(result.proofBytes()).toBeUndefined();
});

test("syncChainMmr returns the delta and matching header from the configured node", async () => {
  const sdk = getNodeSdk();
  const rpc = new sdk.RpcClient(new sdk.Endpoint(getRpcUrl()));
  const result = await rpc.syncChainMmr(0);
  expect(result).toBeInstanceOf(sdk.ChainMmrInfo);
  expect(result.blockFrom()).toBe(0);
  expect(result.blockTo()).toBeGreaterThanOrEqual(result.blockFrom());
  expect(result.blockHeader().blockNum()).toBe(result.blockTo());
  expect(result.forest()).toBe(result.blockTo());
  expect(Array.isArray(result.delta())).toBe(true);
  expect(result.protocolConfig()).toBeInstanceOf(sdk.ProtocolConfig);
  expect(result.signaturesBytes()).toBeInstanceOf(Uint8Array);
});
