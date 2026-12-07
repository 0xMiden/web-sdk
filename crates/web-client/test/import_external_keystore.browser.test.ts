// @ts-nocheck
import { mockTest } from "./playwright.global.setup";
import { expect } from "@playwright/test";

function grpcVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    const byte = v & 0x7f;
    v >>>= 7;
    bytes.push(byte | (v ? 0x80 : 0));
  } while (v);
  return Buffer.from(bytes);
}

function grpcBytesField(field: number, value: Buffer): Buffer {
  return Buffer.concat([
    grpcVarint((field << 3) | 2),
    grpcVarint(value.length),
    value,
  ]);
}

function grpcVarintField(field: number, value: number): Buffer {
  return Buffer.concat([grpcVarint(field << 3), grpcVarint(value)]);
}

function grpcFixed32Field(field: number, value: number): Buffer {
  const bytes = Buffer.alloc(5);
  bytes[0] = (field << 3) | 5;
  bytes.writeUInt32LE(value >>> 0, 1);
  return bytes;
}

function grpcFrame(message: Buffer, flags = 0): Buffer {
  const header = Buffer.alloc(5);
  header[0] = flags;
  header.writeUInt32BE(message.length, 1);
  return Buffer.concat([header, message]);
}

function mockGenesisHeaderResponse(): Buffer {
  const zeroWord = grpcBytesField(1, Buffer.alloc(32));
  const secpGenPubKey = Buffer.from(
    "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    "hex"
  );
  const pubKeyMsg = grpcBytesField(1, secpGenPubKey);
  const validatorConfig = Buffer.concat([
    grpcBytesField(1, pubKeyMsg),
    grpcVarintField(2, 1),
  ]);
  const feeParameters = grpcFixed32Field(1, 0);
  const blockNum = grpcFixed32Field(1, 0);
  const header = Buffer.concat([
    grpcVarintField(1, 1), // BlockVersion::V1
    grpcFixed32Field(2, 0), // timestamp
    grpcBytesField(3, blockNum),
    grpcBytesField(4, zeroWord),
    grpcBytesField(5, zeroWord),
    grpcBytesField(6, zeroWord),
    grpcBytesField(7, zeroWord),
    grpcBytesField(8, zeroWord),
    grpcBytesField(9, zeroWord),
    grpcBytesField(10, validatorConfig),
    grpcBytesField(11, feeParameters),
    grpcBytesField(12, zeroWord),
  ]);
  return grpcBytesField(1, header);
}

mockTest.describe("external keystore with getKey only", () => {
  mockTest(
    "rejects missing-insertKey writes and preserves matching-key imports",
    async ({ page }) => {
      let accountDetailsCalls = 0;
      const genesisPayload = mockGenesisHeaderResponse();
      await page.route(
        "http://localhost:8080/miden.node.v1.NodeService/*",
        async (route) => {
          const url = route.request().url();
          if (url.endsWith("/GetBlockHeaderByNumber")) {
            await route.fulfill({
              status: 200,
              contentType: "application/grpc-web+proto",
              body: Buffer.concat([
                grpcFrame(genesisPayload),
                grpcFrame(Buffer.from("grpc-status: 0\r\n"), 0x80),
              ]),
            });
            return;
          }
          if (url.endsWith("/GetAccountDetails")) {
            accountDetailsCalls += 1;
          }
          await route.fulfill({
            status: 200,
            contentType: "application/grpc-web+proto",
            body: grpcFrame(
              Buffer.from("grpc-status: 5\r\ngrpc-message: mock not found\r\n"),
              0x80
            ),
          });
        }
      );

      const result = await page.evaluate(async () => {
        const w = window;
        const mock = await w.MockWasmWebClient.createClient();
        const fixtureWallet = await mock.newWallet(
          w.AccountStorageMode.private(),
          w.AuthScheme.AuthRpoFalcon512
        );
        const fixtureIdHex = fixtureWallet.id().toString();
        const accountFile = await mock.exportAccountFile(
          w.AccountId.fromHex(fixtureIdHex)
        );
        const accountFileBytes = Array.from(accountFile.serialize());
        const commitments = await mock.keystore.getCommitments(
          w.AccountId.fromHex(fixtureIdHex)
        );
        const commitment = commitments[0];
        const commitmentHex = commitment.toHex();
        const fixtureKey = await mock.keystore.get(
          w.Word.fromHex(commitmentHex)
        );
        const secretKeyBytes = Array.from(fixtureKey.serialize());
        mock.terminate();

        const countIndexedDbRows = (dbName: string) =>
          new Promise<{ auths: number; mappings: number }>(
            (resolve, reject) => {
              const req = indexedDB.open(dbName);
              req.onerror = () => reject(req.error);
              req.onsuccess = () => {
                const db = req.result;
                try {
                  const tx = db.transaction(
                    ["accountAuth", "accountKeyMapping"],
                    "readonly"
                  );
                  const authReq = tx.objectStore("accountAuth").count();
                  const mapReq = tx.objectStore("accountKeyMapping").count();
                  tx.oncomplete = () => {
                    db.close();
                    resolve({
                      auths: authReq.result,
                      mappings: mapReq.result,
                    });
                  };
                  tx.onerror = () => {
                    db.close();
                    reject(tx.error);
                  };
                } catch (err) {
                  db.close();
                  reject(err);
                }
              };
            }
          );

        const runCase = async (
          tag: string,
          getKeyReturnMatched: boolean,
          fn: (ctx: {
            client: any;
            getKeyCalls: () => number;
          }) => Promise<unknown>
        ) => {
          const storeName = `GetOnlyKeystore_${tag}_${Date.now()}_${Math.random()}`;
          let getCalls = 0;
          const external =
            await w.WasmWebClient.createClientWithExternalKeystore(
              "http://localhost:8080",
              undefined,
              undefined,
              storeName,
              async () => {
                getCalls += 1;
                return getKeyReturnMatched
                  ? new Uint8Array(secretKeyBytes)
                  : undefined;
              },
              undefined,
              async () => {
                throw new Error("sign unused");
              },
              undefined,
              false
            );
          let error: string | null = null;
          let value: unknown = null;
          try {
            value = await fn({
              client: external,
              getKeyCalls: () => getCalls,
            });
          } catch (err) {
            error = err instanceof Error ? err.message : String(err);
          }

          const trackedAccounts = (await external.getAccounts()).length;
          const externalMappings = (
            await external.keystore.getCommitments(
              w.AccountId.fromHex(fixtureIdHex)
            )
          ).length;
          external.terminate();

          const local = await w.WasmWebClient.createClient(
            "http://localhost:8080",
            undefined,
            undefined,
            storeName,
            undefined,
            false
          );
          let hasLocalSecret = false;
          try {
            hasLocalSecret = Boolean(
              await local.keystore.get(w.Word.fromHex(commitmentHex))
            );
          } catch {
            hasLocalSecret = false;
          }
          const localMappings = (
            await local.keystore.getCommitments(
              w.AccountId.fromHex(fixtureIdHex)
            )
          ).length;
          local.terminate();
          const counts = await countIndexedDbRows(storeName);
          return {
            error,
            value,
            getCalls,
            trackedAccounts,
            externalMappings,
            hasLocalSecret,
            localMappings,
            indexedDbAuths: counts.auths,
            indexedDbMappings: counts.mappings,
          };
        };

        const importMissing = await runCase(
          "importMissing",
          false,
          async ({ client }) => {
            return await client.importAccountFile(
              w.AccountFile.deserialize(new Uint8Array(accountFileBytes))
            );
          }
        );

        const seedMissing = await runCase(
          "seedMissing",
          false,
          async ({ client }) => {
            const seed = new Uint8Array(32);
            seed[0] = 42;
            return await client.importPublicAccountFromSeed(
              seed,
              w.AuthScheme.AuthRpoFalcon512
            );
          }
        );

        const directInsert = await runCase(
          "directInsert",
          false,
          async ({ client }) => {
            const key = w.AuthSecretKey.deserialize(
              new Uint8Array(secretKeyBytes)
            );
            await client.keystore.insert(
              w.AccountId.fromHex(fixtureIdHex),
              key
            );
            return "inserted";
          }
        );

        const importMatched = await runCase(
          "importMatched",
          true,
          async ({ client }) => {
            const msg = await client.importAccountFile(
              w.AccountFile.deserialize(new Uint8Array(accountFileBytes))
            );
            const accounts = await client.getAccounts();
            const exported = await client.exportAccountFile(
              w.AccountId.fromHex(fixtureIdHex)
            );
            return {
              msg,
              trackedId: accounts[0]?.id().toString() ?? null,
              exportedKeyCount: exported.authSecretKeyCount(),
            };
          }
        );

        return {
          fixtureId: fixtureIdHex,
          importMissing,
          seedMissing,
          directInsert,
          importMatched,
        };
      });

      expect(result.importMissing.error).toMatch(/insertKey/i);
      expect(result.importMissing.getCalls).toBe(1);
      expect(result.importMissing.trackedAccounts).toBe(0);
      expect(result.importMissing.externalMappings).toBe(0);
      expect(result.importMissing.hasLocalSecret).toBe(false);
      expect(result.importMissing.localMappings).toBe(0);
      expect(result.importMissing.indexedDbAuths).toBe(0);
      expect(result.importMissing.indexedDbMappings).toBe(0);

      expect(result.seedMissing.error).toMatch(/insertKey/i);
      expect(accountDetailsCalls).toBe(0);
      expect(result.seedMissing.trackedAccounts).toBe(0);
      expect(result.seedMissing.hasLocalSecret).toBe(false);
      expect(result.seedMissing.localMappings).toBe(0);
      expect(result.seedMissing.indexedDbAuths).toBe(0);
      expect(result.seedMissing.indexedDbMappings).toBe(0);

      expect(result.directInsert.error).toMatch(/insertKey/i);
      expect(result.directInsert.externalMappings).toBe(0);
      expect(result.directInsert.hasLocalSecret).toBe(false);
      expect(result.directInsert.localMappings).toBe(0);
      expect(result.directInsert.indexedDbAuths).toBe(0);
      expect(result.directInsert.indexedDbMappings).toBe(0);

      expect(result.importMatched.error).toBeNull();
      expect(result.importMatched.value).toEqual({
        msg: `Imported account with ID: ${result.fixtureId}`,
        trackedId: result.fixtureId,
        exportedKeyCount: 1,
      });
      expect(result.importMatched.getCalls).toBe(2);
      expect(result.importMatched.trackedAccounts).toBe(1);
      expect(result.importMatched.externalMappings).toBe(1);
      expect(result.importMatched.hasLocalSecret).toBe(false);
      expect(result.importMatched.localMappings).toBe(1);
      expect(result.importMatched.indexedDbAuths).toBe(0);
      expect(result.importMatched.indexedDbMappings).toBe(1);
    }
  );
});
