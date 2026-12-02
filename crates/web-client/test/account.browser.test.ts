// Browser-only tests preserved from `next`.
import test, { getFeeFaucetId } from "./playwright.global.setup";
import { expect } from "@playwright/test";
import {
  StorageMode,
  createNewWallet,
  createNewFaucet,
  fundAccountFromFaucet,
} from "./webClientTestUtils";

test.describe("getAccountProof vault commitment (browser-only)", () => {
  test("returns vault details based on known_vault_commitment parameter", async ({
    page,
  }) => {
    let walletId = process.env.TEST_MIDEN_GENESIS_FUNDING_ACCOUNT_ID;
    let faucetId = getFeeFaucetId();
    const useGenesis = walletId !== undefined && faucetId !== undefined;
    // The vault RPC only needs a public funded account. Read the CI fixture at genesis.
    const blockNum = useGenesis ? 0 : undefined;
    const expectedAmount = useGenesis ? 100_000_000_000 : 1000;
    if (!useGenesis) {
      const wallet = await createNewWallet(page, {
        storageMode: StorageMode.PUBLIC,
        authSchemeId: 2,
      });
      const faucet = await createNewFaucet(page, StorageMode.PUBLIC);
      walletId = wallet.id;
      faucetId = faucet.id;
      await fundAccountFromFaucet(page, walletId, faucetId);
    }

    const proofResults = await page.evaluate(
      async ({ walletId, faucetId, blockNum }) => {
        const endpoint = new window.Endpoint(window.rpcUrl);
        const rpcClient = new window.RpcClient(endpoint);
        const accountId = window.AccountId.fromHex(walletId!);

        const emptyWord = new window.Word(new BigUint64Array([0n, 0n, 0n, 0n]));

        // Query 1: EMPTY_WORD — always fetches vault data (commitment never matches)
        const proof1 = await rpcClient.getAccountProof(
          accountId,
          undefined,
          blockNum,
          emptyWord
        );
        const vaultCommitment = proof1.accountHeader()!.vaultCommitment();

        const vaultAssets = proof1.vaultFungibleAssets() ?? [];
        const matchingAsset = vaultAssets.find(
          (asset) => asset.faucetId().toString() === faucetId
        );

        // Query 2: actual vault commitment — matches node state, should skip vault data
        // Note: passing vaultCommitment consumes the Word (wasm ownership transfer)
        const proof2 = await rpcClient.getAccountProof(
          accountId,
          undefined,
          blockNum,
          vaultCommitment
        );

        // Query 3: undefined — vault data not requested
        const proof3 = await rpcClient.getAccountProof(
          accountId,
          undefined,
          blockNum
        );

        return {
          numVaultAssetsQuery1: vaultAssets.length,
          vaultAssetFaucetId: matchingAsset?.faucetId().toString() ?? null,
          vaultAssetAmount:
            matchingAsset != null ? Number(matchingAsset.amount()) : null,
          numVaultAssetsQuery2: proof2.vaultFungibleAssets()?.length ?? null,
          numVaultAssetsQuery3: proof3.vaultFungibleAssets()?.length ?? null,
        };
      },
      { walletId, faucetId, blockNum }
    );

    // EMPTY_WORD: always fetches vault data with correct content (fee asset may also be present)
    expect(proofResults.numVaultAssetsQuery1).toBeGreaterThanOrEqual(1);
    expect(proofResults.vaultAssetFaucetId).toBe(faucetId);
    expect(proofResults.vaultAssetAmount).toBe(expectedAmount);
    // Actual vault commitment — matches, node skips vault data
    expect(proofResults.numVaultAssetsQuery2).toBe(0);
    // undefined — vault data not requested
    expect(proofResults.numVaultAssetsQuery3).toBe(0);
  });
});
