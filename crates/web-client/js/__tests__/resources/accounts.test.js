import { describe, it, expect, vi, beforeEach } from "vitest";
import { AccountsResource } from "../../resources/accounts.js";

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

function makeWasm(overrides = {}) {
  const fakeBuilderInstance = {
    accountType: vi.fn().mockReturnThis(),
    storageMode: vi.fn().mockReturnThis(),
    withAuthComponent: vi.fn().mockReturnThis(),
    withNoAuthComponent: vi.fn().mockReturnThis(),
    withComponent: vi.fn().mockReturnThis(),
    build: vi.fn().mockReturnValue({ account: { id: () => "builtAccountId" } }),
  };
  return {
    AccountId: {
      fromHex: vi.fn((hex) => ({ hex, toString: () => hex })),
      fromBech32: vi.fn((b) => ({ bech32: b, toString: () => b })),
    },
    AccountStorageMode: {
      public: vi.fn().mockReturnValue("public"),
      private: vi.fn().mockReturnValue("private"),
    },
    AuthScheme: {
      AuthEcdsaK256Keccak: 1,
      AuthRpoFalcon512: 2,
    },
    AccountComponent: {
      createAuthComponentFromSecretKey: vi.fn().mockReturnValue("authComp"),
    },
    AccountBuilder: vi.fn().mockReturnValue(fakeBuilderInstance),
    Address: {
      fromBech32: vi.fn((b) => ({ bech32: b })),
      fromAccountId: vi.fn((id, _) => ({ accountId: id })),
    },
    ...overrides,
  };
}

function makeInner(overrides = {}) {
  return {
    newFaucet: vi.fn().mockResolvedValue("newFaucetResult"),
    newWallet: vi.fn().mockResolvedValue("newWalletResult"),
    newAccount: vi.fn().mockResolvedValue(undefined),
    newAccountWithSecretKey: vi.fn().mockResolvedValue(undefined),
    getAccount: vi.fn().mockResolvedValue("accountResult"),
    getAccounts: vi.fn().mockResolvedValue(["acc1", "acc2"]),
    importAccountById: vi.fn().mockResolvedValue(undefined),
    importAccountFile: vi.fn().mockResolvedValue(undefined),
    importWatchedAccountById: vi.fn().mockResolvedValue(undefined),
    trackAccountWitness: vi.fn().mockResolvedValue(true),
    untrackAccountWitness: vi.fn().mockResolvedValue(true),
    trackedAccountWitnesses: vi.fn().mockResolvedValue([]),
    importPublicAccountFromSeed: vi.fn().mockResolvedValue("seedImportResult"),
    exportAccountFile: vi.fn().mockResolvedValue("exportedFile"),
    insertAccountAddress: vi.fn().mockResolvedValue(undefined),
    removeAccountAddress: vi.fn().mockResolvedValue(undefined),
    accountReader: vi.fn().mockReturnValue({
      getBalance: vi.fn().mockResolvedValue(BigInt(100)),
      free: vi.fn(),
    }),
    keystore: {
      getCommitments: vi.fn().mockResolvedValue(["key1"]),
    },
    ...overrides,
  };
}

function makeClient() {
  return { assertNotTerminated: vi.fn() };
}

// Stand-ins for compiled AccountComponents: accounts.create reads each one's
// procedures to require at least one non-auth procedure across them.
function callableComponent(name = "comp1") {
  return { name, getProcedures: () => [{ isAuth: false }] };
}
function storageOnlyComponent(name = "storageOnly") {
  return { name, getProcedures: () => [] };
}
function authOnlyComponent(name = "authOnly") {
  return { name, getProcedures: () => [{ isAuth: true }] };
}
describe("AccountsResource", () => {
  let inner;
  let client;
  let wasm;
  let getWasm;

  beforeEach(() => {
    inner = makeInner();
    client = makeClient();
    wasm = makeWasm();
    getWasm = vi.fn().mockResolvedValue(wasm);
  });

  function makeResource() {
    return new AccountsResource(inner, getWasm, client);
  }

  describe("create — faucet", () => {
    it("creates fungible faucet when type=0", async () => {
      const resource = makeResource();
      const result = await resource.create({
        type: 0,
        storage: "public",
        auth: "falcon",
        name: "US Dollar",
        symbol: "USD",
        decimals: 2,
        maxSupply: 1000000,
      });
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(inner.newFaucet).toHaveBeenCalledWith(
        "public",
        false, // not NonFungibleFaucet for type=0
        "US Dollar",
        "USD",
        2,
        BigInt(1000000),
        2 // falcon auth scheme
      );
      expect(result).toBe("newFaucetResult");
    });

    it.each([
      ["above 2^53 - 1", Number.MAX_SAFE_INTEGER + 2],
      ["fractional", 1.5],
    ])("rejects a maxSupply number that is %s", async (_l, maxSupply) => {
      const resource = makeResource();
      await expect(
        resource.create({
          type: 0,
          storage: "public",
          auth: "falcon",
          symbol: "USD",
          decimals: 2,
          maxSupply,
        })
      ).rejects.toThrow(/amount must be a safe integer/);
      expect(inner.newFaucet).not.toHaveBeenCalled();
    });

    it("forwards a bigint maxSupply above 2^53 - 1 exactly", async () => {
      const resource = makeResource();
      await resource.create({
        type: 0,
        storage: "public",
        auth: "falcon",
        symbol: "USD",
        decimals: 2,
        maxSupply: 9007199254740993n,
      });
      expect(inner.newFaucet.mock.calls[0][5]).toBe(9007199254740993n);
    });

    it("falls back to symbol when name is omitted", async () => {
      const resource = makeResource();
      await resource.create({
        type: "FungibleFaucet",
        storage: "public",
        auth: "falcon",
        symbol: "FOO",
        decimals: 0,
        maxSupply: 500,
      });
      expect(inner.newFaucet).toHaveBeenCalledWith(
        "public",
        false,
        "FOO", // name defaults to symbol
        "FOO",
        0,
        BigInt(500),
        2
      );
    });

    it("creates non-fungible faucet when type=1", async () => {
      const resource = makeResource();
      await resource.create({
        type: 1,
        storage: "public",
        auth: "falcon",
        name: "Collectible",
        symbol: "NFT",
        decimals: 0,
        maxSupply: 1,
      });
      expect(inner.newFaucet).toHaveBeenCalledWith(
        "public",
        true, // NonFungibleFaucet
        "Collectible",
        "NFT",
        0,
        BigInt(1),
        2
      );
    });

    it("creates non-fungible faucet when type='NonFungibleFaucet'", async () => {
      const resource = makeResource();
      await resource.create({
        type: "NonFungibleFaucet",
        storage: "public",
        auth: "falcon",
        name: "Collectible",
        symbol: "NFT",
        decimals: 0,
        maxSupply: 1,
      });
      expect(inner.newFaucet).toHaveBeenCalledWith(
        "public",
        true,
        "Collectible",
        "NFT",
        0,
        BigInt(1),
        2
      );
    });

    it("defaults storage to 'public' when not specified for faucet", async () => {
      const resource = makeResource();
      await resource.create({
        type: 0,
        auth: "falcon",
        name: "Test Token",
        symbol: "TST",
        decimals: 0,
        maxSupply: 1,
        // no storage specified — should default to "public"
      });
      expect(wasm.AccountStorageMode.public).toHaveBeenCalled();
    });

    it("uses ecdsa auth scheme when auth='ecdsa'", async () => {
      const resource = makeResource();
      await resource.create({
        type: 0,
        storage: "public",
        auth: "ecdsa",
        name: "Test Token",
        symbol: "TST",
        decimals: 0,
        maxSupply: 1,
      });
      expect(inner.newFaucet).toHaveBeenCalledWith(
        "public",
        false,
        "Test Token",
        "TST",
        0,
        BigInt(1),
        1 // ecdsa
      );
    });
  });

  describe("create — wallet", () => {
    it("creates a wallet by default (no type)", async () => {
      const resource = makeResource();
      const result = await resource.create({});
      expect(inner.newWallet).toHaveBeenCalledWith("private", 2, undefined);
      expect(result).toBe("newWalletResult");
    });

    it("hashes string seed and passes it to newWallet", async () => {
      const resource = makeResource();
      await resource.create({ seed: "my seed" });
      const callArgs = inner.newWallet.mock.calls[0];
      // 3rd arg should be a Uint8Array (hashed seed)
      expect(callArgs[2]).toBeInstanceOf(Uint8Array);
      expect(callArgs[2]).toHaveLength(32);
    });

    it("passes through Uint8Array seed unchanged", async () => {
      const seed = new Uint8Array(32).fill(5);
      const resource = makeResource();
      await resource.create({ seed });
      expect(inner.newWallet.mock.calls[0][2]).toBe(seed);
    });

    it("uses public storage when specified", async () => {
      const resource = makeResource();
      await resource.create({ storage: "public" });
      expect(wasm.AccountStorageMode.public).toHaveBeenCalled();
      expect(inner.newWallet).toHaveBeenCalledWith("public", 2, undefined);
    });
  });

  describe("create — contract", () => {
    it("throws when seed is missing", async () => {
      const resource = makeResource();
      await expect(
        resource.create({
          type: "ImmutableContract",
          auth: "authKey",
          components: [],
        })
      ).rejects.toThrow("Contract creation requires a 'seed'");
    });

    it("throws when auth is missing", async () => {
      const resource = makeResource();
      await expect(
        resource.create({
          type: "ImmutableContract",
          seed: new Uint8Array(32),
          components: [],
        })
      ).rejects.toThrow("Contract creation requires an 'auth'");
    });

    it("creates a NoAuth contract with auth: 'none'", async () => {
      const comp1 = callableComponent();
      const resource = makeResource();
      const seed = new Uint8Array(32).fill(3);
      const result = await resource.create({
        seed,
        auth: "none",
        components: [comp1],
      });
      const builderInstance = wasm.AccountBuilder.mock.results[0].value;
      expect(wasm.AccountBuilder).toHaveBeenCalledWith(seed);
      expect(builderInstance.withNoAuthComponent).toHaveBeenCalledTimes(1);
      expect(builderInstance.withAuthComponent).not.toHaveBeenCalled();
      expect(
        wasm.AccountComponent.createAuthComponentFromSecretKey
      ).not.toHaveBeenCalled();
      expect(builderInstance.withComponent).toHaveBeenCalledWith(comp1);
      expect(inner.newAccount).toHaveBeenCalledWith(
        expect.objectContaining({ id: expect.any(Function) }),
        false
      );
      expect(inner.newAccountWithSecretKey).not.toHaveBeenCalled();
      expect(result).toEqual({ id: expect.any(Function) });
    });

    it("still requires a non-auth procedure for a NoAuth contract", async () => {
      const resource = makeResource();
      await expect(
        resource.create({
          seed: new Uint8Array(32),
          auth: "none",
          components: [],
        })
      ).rejects.toThrow("at least one non-auth procedure");
      expect(inner.newAccount).not.toHaveBeenCalled();
    });

    it("creates immutable contract", async () => {
      const comp1 = callableComponent();
      const resource = makeResource();
      const seed = new Uint8Array(32).fill(1);
      const result = await resource.create({
        type: "ImmutableContract",
        seed,
        auth: "authKey",
        components: [comp1],
      });
      expect(
        wasm.AccountComponent.createAuthComponentFromSecretKey
      ).toHaveBeenCalledWith("authKey");
      expect(wasm.AccountBuilder).toHaveBeenCalledWith(seed);
      const builderInstance = wasm.AccountBuilder.mock.results[0].value;
      // 0.15 has no code-mutability flag: visibility comes from storageMode and
      // the builder's accountType() is never invoked for contracts.
      expect(builderInstance.storageMode).toHaveBeenCalledWith("public");
      expect(builderInstance.accountType).not.toHaveBeenCalled();
      expect(inner.newAccountWithSecretKey).toHaveBeenCalled();
      expect(result).toEqual({ id: expect.any(Function) });
    });

    it("creates contract when type='MutableContract'", async () => {
      const comp1 = callableComponent();
      const resource = makeResource();
      const seed = new Uint8Array(32).fill(2);
      await resource.create({
        type: "MutableContract",
        seed,
        auth: "authKey",
        components: [comp1],
      });
      const builderInstance = wasm.AccountBuilder.mock.results[0].value;
      expect(builderInstance.storageMode).toHaveBeenCalledWith("public");
      expect(builderInstance.accountType).not.toHaveBeenCalled();
      expect(inner.newAccountWithSecretKey).toHaveBeenCalled();
    });

    it("creates contract when opts.components is present (no type)", async () => {
      const comp1 = callableComponent();
      const resource = makeResource();
      await resource.create({
        seed: new Uint8Array(32),
        auth: "authKey",
        components: [comp1],
      });
      const builderInstance = wasm.AccountBuilder.mock.results[0].value;
      expect(builderInstance.withComponent).toHaveBeenCalledWith(comp1);
    });

    it("rejects empty components array (auth-only contracts not allowed)", async () => {
      const resource = makeResource();
      await expect(
        resource.create({
          type: "ImmutableContract",
          seed: new Uint8Array(32),
          auth: "authKey",
          components: [],
        })
      ).rejects.toThrow(
        /Contract accounts require at least one non-auth procedure/
      );
    });

    it("rejects components none of which has a non-auth procedure", async () => {
      const resource = makeResource();
      const attempt = resource.create({
        type: "ImmutableContract",
        seed: new Uint8Array(32),
        auth: "authKey",
        components: [storageOnlyComponent()],
      });
      await expect(attempt).rejects.toThrow(
        /Contract accounts require at least one non-auth procedure/
      );
      await expect(attempt).rejects.not.toThrow(/pass at least one entry/);
      expect(inner.newAccountWithSecretKey).not.toHaveBeenCalled();
    });

    it("rejects components that export only auth procedures", async () => {
      const resource = makeResource();
      await expect(
        resource.create({
          type: "ImmutableContract",
          seed: new Uint8Array(32),
          auth: "authKey",
          components: [authOnlyComponent()],
        })
      ).rejects.toThrow(
        /Contract accounts require at least one non-auth procedure/
      );
      expect(inner.newAccountWithSecretKey).not.toHaveBeenCalled();
    });

    it("creates a contract with a storage-only component beside a callable one", async () => {
      const resource = makeResource();
      const storage = storageOnlyComponent();
      const callable = callableComponent();
      await resource.create({
        type: "ImmutableContract",
        seed: new Uint8Array(32),
        auth: "authKey",
        components: [storage, callable],
      });
      const builderInstance = wasm.AccountBuilder.mock.results[0].value;
      expect(builderInstance.withComponent).toHaveBeenCalledWith(storage);
      expect(builderInstance.withComponent).toHaveBeenCalledWith(callable);
      expect(inner.newAccountWithSecretKey).toHaveBeenCalled();
    });

    it("rejects when components is missing entirely", async () => {
      const resource = makeResource();
      await expect(
        resource.create({
          type: "ImmutableContract",
          seed: new Uint8Array(32),
          auth: "authKey",
          // no components
        })
      ).rejects.toThrow(
        /Contract accounts require at least one non-auth procedure/
      );
    });
  });

  describe("insert", () => {
    it("calls assertNotTerminated and newAccount", async () => {
      const account = { id: () => "accId" };
      const resource = makeResource();
      await resource.insert({ account, overwrite: true });
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(inner.newAccount).toHaveBeenCalledWith(account, true);
    });

    it("defaults overwrite to false", async () => {
      const account = { id: () => "accId" };
      const resource = makeResource();
      await resource.insert({ account });
      expect(inner.newAccount).toHaveBeenCalledWith(account, false);
    });
  });

  describe("get", () => {
    it("resolves hex account ref and returns account", async () => {
      inner.getAccount.mockResolvedValue("accountObj");
      const resource = makeResource();
      const result = await resource.get("0xaccHex");
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(wasm.AccountId.fromHex).toHaveBeenCalledWith("0xaccHex");
      expect(result).toBe("accountObj");
    });

    it("returns null when account not found", async () => {
      inner.getAccount.mockResolvedValue(undefined);
      const resource = makeResource();
      const result = await resource.get("0xmissing");
      expect(result).toBeNull();
    });

    it("resolves Account object with .id() method", async () => {
      const accountObj = { id: vi.fn().mockReturnValue("resolvedId") };
      inner.getAccount.mockResolvedValue("found");
      const resource = makeResource();
      await resource.get(accountObj);
      expect(accountObj.id).toHaveBeenCalledOnce();
    });
  });

  describe("list", () => {
    it("calls assertNotTerminated and returns all accounts", async () => {
      const resource = makeResource();
      const result = await resource.list();
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(inner.getAccounts).toHaveBeenCalledOnce();
      expect(result).toEqual(["acc1", "acc2"]);
    });
  });

  describe("getDetails", () => {
    it("returns account details with keys, vault, storage, code", async () => {
      const fakeAccount = {
        vault: vi.fn().mockReturnValue("vault"),
        storage: vi.fn().mockReturnValue("storage"),
        code: vi.fn().mockReturnValue("code"),
      };
      inner.getAccount.mockResolvedValue(fakeAccount);
      inner.keystore.getCommitments.mockResolvedValue(["key1"]);
      const resource = makeResource();
      const result = await resource.getDetails("0xaccHex");
      expect(result).toEqual({
        account: fakeAccount,
        vault: "vault",
        storage: "storage",
        code: "code",
        keys: ["key1"],
      });
    });

    it("returns null for code when account.code() returns null", async () => {
      const fakeAccount = {
        vault: vi.fn().mockReturnValue("vault"),
        storage: vi.fn().mockReturnValue("storage"),
        code: vi.fn().mockReturnValue(null),
      };
      inner.getAccount.mockResolvedValue(fakeAccount);
      const resource = makeResource();
      const result = await resource.getDetails("0xaccHex");
      expect(result.code).toBeNull();
    });

    it("throws when account not found", async () => {
      inner.getAccount.mockResolvedValue(undefined);
      const resource = makeResource();
      await expect(resource.getDetails("0xmissing")).rejects.toThrow(
        "Account not found"
      );
    });
  });

  describe("getBalance", () => {
    it("resolves both account and faucet refs and calls accountReader", async () => {
      const reader = { getBalance: vi.fn().mockResolvedValue(BigInt(50)) };
      inner.accountReader.mockReturnValue(reader);
      const resource = makeResource();
      const result = await resource.getBalance("0xaccHex", "0xfaucetHex");
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(reader.getBalance).toHaveBeenCalled();
      expect(result).toBe(BigInt(50));
    });

    it("frees the reader once it has read the balance", async () => {
      const resource = makeResource();
      const result = await resource.getBalance("0xaccHex", "0xfaucetHex");
      const reader = inner.accountReader.mock.results[0].value;
      expect(result).toBe(BigInt(100));
      expect(reader.free).toHaveBeenCalledOnce();
    });

    it("frees the reader once and keeps the error when reading fails", async () => {
      const failure = new Error("read failed");
      const reader = {
        getBalance: vi.fn().mockRejectedValue(failure),
        free: vi.fn(),
      };
      inner.accountReader.mockReturnValue(reader);
      const resource = makeResource();
      await expect(resource.getBalance("0xaccHex", "0xfaucetHex")).rejects.toBe(
        failure
      );
      expect(reader.free).toHaveBeenCalledOnce();
    });

    it("still resolves to the balance with a reader that has no free", async () => {
      inner.accountReader.mockReturnValue({
        getBalance: vi.fn().mockResolvedValue(BigInt(7)),
      });
      const resource = makeResource();
      await expect(
        resource.getBalance("0xaccHex", "0xfaucetHex")
      ).resolves.toBe(BigInt(7));
    });
  });

  describe("getOrImport", () => {
    it("returns account from get() if found", async () => {
      inner.getAccount.mockResolvedValue("existing");
      const resource = makeResource();
      const result = await resource.getOrImport("0xaccHex");
      expect(result).toBe("existing");
    });

    it("falls back to import() when get() returns null", async () => {
      inner.getAccount
        .mockResolvedValueOnce(undefined) // get() call
        .mockResolvedValueOnce("imported"); // import() -> get() call
      inner.importAccountById.mockResolvedValue(undefined);
      const resource = makeResource();
      const result = await resource.getOrImport("0xaccHex");
      expect(inner.importAccountById).toHaveBeenCalledOnce();
      expect(result).toBe("imported");
    });
  });

  describe("import", () => {
    it("imports by string ref (non-hex = bech32)", async () => {
      inner.getAccount.mockResolvedValue("found");
      const resource = makeResource();
      const result = await resource.import("mBech32Account");
      expect(wasm.AccountId.fromBech32).toHaveBeenCalledWith("mBech32Account");
      expect(inner.importAccountById).toHaveBeenCalledOnce();
      expect(result).toBe("found");
    });

    it("imports by hex string", async () => {
      inner.getAccount.mockResolvedValue("found");
      const resource = makeResource();
      await resource.import("0xaccHex");
      expect(wasm.AccountId.fromHex).toHaveBeenCalledWith("0xaccHex");
      expect(inner.importAccountById).toHaveBeenCalledOnce();
    });

    it("imports by Account object (has .id() method)", async () => {
      const accountObj = {
        id: vi.fn().mockReturnValue({ hex: "0xid", toString: () => "0xid" }),
      };
      inner.getAccount.mockResolvedValue("found");
      const resource = makeResource();
      await resource.import(accountObj);
      expect(accountObj.id).toHaveBeenCalledOnce();
      expect(inner.importAccountById).toHaveBeenCalledOnce();
    });

    it("imports AccountFile via importAccountFile when input.file provided", async () => {
      const accountId = { toString: () => "0xaccId" };
      const file = {
        accountId: vi.fn().mockReturnValue(accountId),
      };
      inner.getAccount.mockResolvedValue("imported");
      const resource = makeResource();
      const result = await resource.import({ file });
      expect(inner.importAccountFile).toHaveBeenCalledWith(file);
      expect(inner.getAccount).toHaveBeenCalledWith(accountId);
      expect(result).toBe("imported");
    });

    it("throws when AccountFile has no accountId method", async () => {
      const file = {}; // no accountId()
      const resource = makeResource();
      await expect(resource.import({ file })).rejects.toThrow(
        "Could not determine account ID"
      );
    });

    it("imports public account from seed", async () => {
      inner.importPublicAccountFromSeed.mockResolvedValue("seedImport");
      const seed = new Uint8Array(32);
      const resource = makeResource();
      const result = await resource.import({ seed });
      expect(inner.importPublicAccountFromSeed).toHaveBeenCalledWith(
        seed,
        2 // falcon
      );
      expect(result).toBe("seedImport");
    });

    it("fallback: imports plain object as AccountRef", async () => {
      // A plain AccountId-like object (no .id() method, no .file, no .seed)
      const plainId = { toString: () => "0xplain" };
      inner.getAccount.mockResolvedValue("found");
      const resource = makeResource();
      // Need to give it something that resolveAccountRef will handle as AccountId pass-through
      await resource.import(plainId);
      expect(inner.importAccountById).toHaveBeenCalledOnce();
    });
  });

  describe("importWatched", () => {
    it("imports watch-only by ref and returns the stored account", async () => {
      inner.getAccount.mockResolvedValue("watched");
      const resource = makeResource();
      const result = await resource.importWatched("0xaccHex");
      expect(wasm.AccountId.fromHex).toHaveBeenCalledWith("0xaccHex");
      expect(inner.importWatchedAccountById).toHaveBeenCalledOnce();
      expect(inner.importAccountById).not.toHaveBeenCalled();
      expect(result).toBe("watched");
    });
  });

  describe("account witness tracking", () => {
    it("trackWitness forwards the resolved id and returns the flag", async () => {
      inner.trackAccountWitness.mockResolvedValue(false);
      const resource = makeResource();
      await expect(resource.trackWitness("0xaccHex")).resolves.toBe(false);
      expect(inner.trackAccountWitness).toHaveBeenCalledOnce();
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
    });

    it("untrackWitness forwards the resolved id and returns the flag", async () => {
      const resource = makeResource();
      await expect(resource.untrackWitness("0xaccHex")).resolves.toBe(true);
      expect(inner.untrackAccountWitness).toHaveBeenCalledOnce();
    });

    it("trackedWitnesses returns the stored ids as an array", async () => {
      inner.trackedAccountWitnesses.mockResolvedValue(["a", "b"]);
      const resource = makeResource();
      await expect(resource.trackedWitnesses()).resolves.toEqual(["a", "b"]);
    });
  });

  describe("getStorageMapWitness", () => {
    it("reads the witness through a reader and frees it", async () => {
      const reader = {
        getStorageMapWitness: vi.fn().mockResolvedValue("witness"),
        free: vi.fn(),
      };
      inner.accountReader.mockReturnValue(reader);
      const resource = makeResource();
      const result = await resource.getStorageMapWitness(
        "0xaccHex",
        "slot::name",
        "key"
      );
      expect(reader.getStorageMapWitness).toHaveBeenCalledWith(
        "slot::name",
        "key"
      );
      expect(reader.free).toHaveBeenCalledOnce();
      expect(result).toBe("witness");
    });

    it("frees the reader when the read rejects", async () => {
      const failure = new Error("no slot");
      const reader = {
        getStorageMapWitness: vi.fn().mockRejectedValue(failure),
        free: vi.fn(),
      };
      inner.accountReader.mockReturnValue(reader);
      const resource = makeResource();
      await expect(
        resource.getStorageMapWitness("0xaccHex", "s", "k")
      ).rejects.toBe(failure);
      expect(reader.free).toHaveBeenCalledOnce();
    });
  });

  describe("export", () => {
    it("resolves account ref and exports file", async () => {
      inner.exportAccountFile.mockResolvedValue("file");
      const resource = makeResource();
      const result = await resource.export("0xaccHex");
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(inner.exportAccountFile).toHaveBeenCalled();
      expect(result).toBe("file");
    });

    it.each([
      ["hex", "0xaccHex", 1],
      ["bech32", "mBech32Account", 0],
      ["Account or AccountHeader", undefined, 0],
    ])(
      "moves the AccountId resolved from %s into exportAccountFile",
      async (_, ref, hexParses) => {
        const resolved = new FakeAccountId("0xaccHex");
        wasm.AccountId.fromHex.mockImplementation(
          (hex) => new FakeAccountId(hex)
        );
        if (hexParses === 1)
          wasm.AccountId.fromHex.mockReturnValueOnce(resolved);
        wasm.AccountId.fromBech32.mockReturnValue(resolved);
        inner.exportAccountFile = consumeAccountId("file");

        await makeResource().export(ref ?? { id: () => resolved });

        expect(wasm.AccountId.fromHex).toHaveBeenCalledTimes(hexParses);
        expect(inner.exportAccountFile.mock.calls[0][0]).toBe(resolved);
        expect(resolved.freed).toBe(true);
      }
    );

    it("leaves the caller's AccountId usable across calls", async () => {
      // exportAccountFile takes the AccountId by value and frees it.
      inner.exportAccountFile = consumeAccountId("file");
      wasm.AccountId.fromHex = vi.fn((hex) => new FakeAccountId(hex));
      const resource = makeResource();
      const mine = new FakeAccountId("0xaccHex");
      await resource.export(mine);
      await resource.export(mine);
      expect(mine.freed).toBe(false);
      expect(inner.exportAccountFile).toHaveBeenCalledTimes(2);
    });
  });

  describe("addAddress", () => {
    it("resolves account and address, then inserts", async () => {
      const resource = makeResource();
      await resource.addAddress("0xaccHex", "mBech32Addr");
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(wasm.Address.fromBech32).toHaveBeenCalledWith("mBech32Addr");
      expect(inner.insertAccountAddress).toHaveBeenCalled();
    });
  });

  describe("removeAddress", () => {
    it("resolves account and address, then removes", async () => {
      const resource = makeResource();
      await resource.removeAddress("0xaccHex", "mBech32Addr");
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(wasm.Address.fromBech32).toHaveBeenCalledWith("mBech32Addr");
      expect(inner.removeAccountAddress).toHaveBeenCalled();
    });
  });

  describe("isInvitationCodeValid", () => {
    it.each([true, false])("returns the node's %s answer", async (answer) => {
      inner.isInvitationCodeValid = vi.fn().mockResolvedValue(answer);
      expect(await makeResource().isInvitationCodeValid("code")).toBe(answer);
      expect(inner.isInvitationCodeValid).toHaveBeenCalledExactlyOnceWith(
        "code"
      );
      expect(getWasm).not.toHaveBeenCalled();
    });

    it.each(["", undefined, null, 1, {}])(
      "rejects invalid input %s before contacting the node",
      async (code) => {
        inner.isInvitationCodeValid = vi.fn();
        await expect(
          makeResource().isInvitationCodeValid(code)
        ).rejects.toThrow("requires a non-empty 'invitationCode' string");
        expect(inner.isInvitationCodeValid).not.toHaveBeenCalled();
      }
    );

    it("propagates an RPC failure", async () => {
      const failure = new Error("RPC unavailable");
      inner.isInvitationCodeValid = vi.fn().mockRejectedValue(failure);
      await expect(makeResource().isInvitationCodeValid("code")).rejects.toBe(
        failure
      );
    });

    it("rejects a terminated client before contacting the node", async () => {
      client.assertNotTerminated.mockImplementation(() => {
        throw new Error("Client terminated");
      });
      inner.isInvitationCodeValid = vi.fn();
      await expect(
        makeResource().isInvitationCodeValid("code")
      ).rejects.toThrow("Client terminated");
      expect(inner.isInvitationCodeValid).not.toHaveBeenCalled();
    });
  });
});

describe("AccountsResource.create selector validation", () => {
  const faucetFields = { symbol: "TOK", decimals: 8, maxSupply: 1000n };
  // A complete contract request (seed and auth), so a masked selector would
  // reach the builder rather than fail a contract precondition.
  const contract = {
    components: [callableComponent("component")],
    seed: new Uint8Array(32),
    auth: "secretKey",
  };

  function setup() {
    const inner = makeInner();
    const wasm = makeWasm();
    const resource = new AccountsResource(
      inner,
      vi.fn().mockResolvedValue(wasm),
      makeClient()
    );
    return { inner, wasm, resource };
  }

  it.each([
    [
      "an undefined type with faucet fields",
      { type: undefined, ...faucetFields },
    ],
    ["faucet fields without a type", { ...faucetFields }],
    ["a name without a type", { name: "Token" }],
    ["an unknown type", { type: "Foo" }],
    ["a null type", { type: null }],
    ["an unknown type with components", { type: "Foo", ...contract }],
    ["components with faucet fields", { ...contract, symbol: "TOK" }],
    [
      "a contract type with faucet fields",
      { type: "MutableContract", ...contract, maxSupply: 1000n },
    ],
    [
      "a faucet type with components",
      {
        type: "FungibleFaucet",
        ...faucetFields,
        components: contract.components,
      },
    ],
    ["legacy 0 without faucet fields", { type: 0 }],
    [
      "a faucet type without symbol",
      { type: "FungibleFaucet", decimals: 8, maxSupply: 1000n },
    ],
    [
      "a faucet type without decimals",
      { type: "FungibleFaucet", symbol: "TOK", maxSupply: 1000n },
    ],
    [
      "a faucet type without maxSupply",
      { type: "FungibleFaucet", symbol: "TOK", decimals: 8 },
    ],
  ])("rejects %s before creating any account", async (_label, opts) => {
    const { inner, wasm, resource } = setup();

    await expect(resource.create(opts)).rejects.toThrow(
      expect.objectContaining({
        name: "TypeError",
        message: expect.stringMatching(/FaucetType/),
      })
    );
    expect(inner.newWallet).not.toHaveBeenCalled();
    expect(inner.newFaucet).not.toHaveBeenCalled();
    expect(wasm.AccountBuilder).not.toHaveBeenCalled();
  });

  it("rejects an object type whose string conversion throws", async () => {
    const { inner, resource } = setup();
    const type = {
      toString() {
        throw new Error("no string form");
      },
    };

    await expect(resource.create({ type })).rejects.toThrow(/FaucetType/);
    expect(inner.newWallet).not.toHaveBeenCalled();
  });

  it("treats a malformed components value as a contract request, not a wallet", async () => {
    const { inner, resource } = setup();

    await expect(
      resource.create({ ...contract, components: null })
    ).rejects.toThrow(/non-auth procedure/);
    expect(inner.newWallet).not.toHaveBeenCalled();
  });

  it.each([
    ["FaucetType.FungibleFaucet", "FungibleFaucet"],
    ["legacy 0", 0],
  ])("still creates a faucet for %s", async (_label, type) => {
    const { inner, resource } = setup();

    await resource.create({ type, ...faucetFields });

    expect(inner.newFaucet).toHaveBeenCalledOnce();
    // 0 is also AccountType.Private: a visibility value passed as `type` is
    // read as the legacy fungible-faucet selector, as the docs state.
    expect(inner.newFaucet.mock.calls[0][1]).toBe(false);
  });

  it("still creates a wallet when no type and no faucet fields are given", async () => {
    const { inner, resource } = setup();

    await resource.create({ storage: "public" });

    expect(inner.newWallet).toHaveBeenCalledOnce();
  });
});
