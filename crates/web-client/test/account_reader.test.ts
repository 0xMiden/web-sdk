// @ts-nocheck
import { test, expect } from "./test-setup";

test.describe("AccountReader tests", () => {
  test("creates account reader and reads account data correctly", async ({
    run,
  }) => {
    const result = await run(async ({ client, sdk }) => {
      const account = await client.newWallet(
        sdk.AccountStorageMode.private(),
        sdk.AuthScheme.AuthRpoFalcon512
      );

      const reader = await client.accountReader(account.id());

      const nonce = await reader.nonce();
      const commitment = await reader.commitment();
      const isNew = (await reader.status()).isNew();
      const codeCommitment = await reader.codeCommitment();

      return {
        accountId: account.id().toString(),
        readerId: reader.accountId().toString(),
        accountNonce: account.nonce().toString(),
        readerNonce: nonce.toString(),
        accountCommitment: account.to_commitment().toHex(),
        readerCommitment: commitment.toHex(),
        accountCodeCommitment: account.code().commitment().toHex(),
        readerCodeCommitment: codeCommitment.toHex(),
        isNew,
      };
    });
    expect(result.accountId).toEqual(result.readerId);
    expect(result.accountNonce).toEqual(result.readerNonce);
    expect(result.accountCommitment).toEqual(result.readerCommitment);
    expect(result.accountCodeCommitment).toEqual(result.readerCodeCommitment);
    expect(result.isNew).toBe(true);
  });

  test("reads only the named storage map through AccountReader", async ({
    run,
  }, testInfo) => {
    test.skip(testInfo.project.name === "nodejs", "Requires IndexedDB");

    const result = await run(async ({ client, sdk }) => {
      const target = "test::reader::target";
      const decoy = "test::reader::decoy";
      const makeMap = (size) => {
        const map = new sdk.StorageMap();
        for (let i = 1; i <= size; i++) {
          map.insert(
            new sdk.Word(sdk.u64Array([i, 0, 0, 0])),
            new sdk.Word(sdk.u64Array([i + 1, 0, 0, 0]))
          );
        }
        return map;
      };
      const builder = await client.createCodeBuilder();
      const code = builder.compileAccountComponentCodeWithPath(
        "external_contract::reader",
        `use miden::protocol::active_account
         use miden::core::word
         use miden::core::sys
         const MAP_SLOT = word("${target}")
         @account_procedure
         pub proc get_value
           push.MAP_SLOT[0..2] exec.active_account::get_map_item
           exec.sys::truncate_stack
         end`
      );
      const component = sdk.AccountComponent.compile(code, [
        sdk.StorageSlot.map(target, makeMap(1)),
        sdk.StorageSlot.map(decoy, makeMap(2)),
      ]).withSupportsAllTypes();
      const seed = new Uint8Array(32).fill(0x32);
      const key = sdk.AuthSecretKey.rpoFalconWithRNG(seed);
      const { account } = new sdk.AccountBuilder(seed)
        .withAuthComponent(
          sdk.AccountComponent.createAuthComponentFromSecretKey(key)
        )
        .withComponent(component)
        .storageMode(sdk.AccountStorageMode.public())
        .build();
      await client.addAccountSecretKeyToWebStore(account.id(), key);
      await client.newAccount(account, false);
      const expectedRoot = account.storage().getMapEntries(target)[0].root;
      const reader = await client.accountReader(account.id());
      const reads = [];
      const restore = [];
      try {
        for (const prototype of [
          IDBIndex.prototype,
          IDBObjectStore.prototype,
        ]) {
          for (const method of ["getAll", "openCursor"]) {
            const original = prototype[method];
            prototype[method] = function (query, ...args) {
              const request = original.call(this, query, ...args);
              if (
                (this.objectStore ?? this).name === "latestStorageMapEntries"
              ) {
                const range = query?.query ?? query;
                const read = {
                  index: this.objectStore ? this.name : null,
                  lower: range?.lower,
                  upper: range?.upper,
                  rows: 0,
                };
                reads.push(read);
                request.addEventListener("success", () => {
                  const result = request.result;
                  read.rows += Array.isArray(result)
                    ? result.length
                    : Number(Boolean(result));
                });
              }
              return request;
            };
            restore.push(() => (prototype[method] = original));
          }
        }
        const root = (await reader.getStorageItem(target)).toHex();
        return {
          root,
          expectedRoot,
          range: [account.id().toString(), target],
          reads,
        };
      } finally {
        for (const reset of restore) reset();
        reader.free();
      }
    });

    expect(result.root).toBe(result.expectedRoot);
    expect(
      result.reads,
      "storage map read uses only the named slot range"
    ).toEqual([
      {
        index: "[accountId+slotName]",
        lower: result.range,
        upper: result.range,
        rows: 1,
      },
    ]);
  });
});
