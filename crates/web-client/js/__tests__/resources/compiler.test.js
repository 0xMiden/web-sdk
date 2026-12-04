import { describe, it, expect, vi, beforeEach } from "vitest";
import { CompilerResource } from "../../resources/compiler.js";

function makeBuilder() {
  return {
    compileAccountComponentCode: vi.fn(),
    compileAccountComponentCodeWithPath: vi.fn(),
    compileTxScript: vi.fn(),
    compileNoteScript: vi.fn(),
    buildLibrary: vi.fn(),
    linkModule: vi.fn(),
    linkStaticLibrary: vi.fn(),
    linkDynamicLibrary: vi.fn(),
    linkStaticAccountComponentCode: vi.fn(),
    linkDynamicAccountComponentCode: vi.fn(),
  };
}

function makeAccountComponent() {
  return {
    withSupportsAllTypes: vi.fn().mockReturnThis(),
    componentCode: vi.fn(),
    getProcedures: vi.fn().mockReturnValue([{ digest: "0x1", isAuth: false }]),
  };
}

// A pre-built library is recognised by shape (it carries neither `namespace`
// nor `code`), not by class identity, so a library built in another realm - a
// worker, a second SDK copy - still links. This stand-in is deliberately a
// class the resource has no way to know about.
class ForeignLibrary {}

function makeWasm(builder, component) {
  return {
    AccountComponent: {
      compile: vi.fn().mockReturnValue(component),
      fromPackage: vi.fn().mockReturnValue(component),
    },
    Package: { deserialize: vi.fn().mockReturnValue({ deserialized: true }) },
    // Mirrors the browser array: `push` borrows and stores a clone, `get`
    // returns a fresh clone, so nothing read back is the caller's object.
    StorageSlotArray: class StorageSlotArray {
      constructor() {
        this.items = [];
      }
      push(item) {
        this.items.push({ copyOf: item });
      }
      get(i) {
        return { ...this.items[i] };
      }
      length() {
        return this.items.length;
      }
      free() {
        this.items = [];
      }
    },
    TransactionScript: { fromPackage: vi.fn().mockReturnValue("txFromPkg") },
    NoteScript: { fromPackage: vi.fn().mockReturnValue("noteFromPkg") },
    createCodeBuilder: vi.fn().mockReturnValue(builder),
  };
}

function makeClient() {
  return { assertNotTerminated: vi.fn() };
}

describe("CompilerResource", () => {
  let builder;
  let component;
  let wasm;
  let inner;
  let client;
  let getWasm;

  beforeEach(() => {
    component = makeAccountComponent();
    builder = makeBuilder();
    wasm = makeWasm(builder, component);
    // inner.createCodeBuilder is what the resource actually calls
    inner = { createCodeBuilder: vi.fn().mockReturnValue(builder) };
    client = makeClient();
    getWasm = vi.fn().mockResolvedValue(wasm);
  });

  describe("component", () => {
    it("compiles and returns component with supports-all-types by default", async () => {
      builder.compileAccountComponentCode.mockReturnValue("compiled");
      const resource = new CompilerResource(inner, getWasm, client);
      const result = await resource.component({ code: "some code", slots: [] });
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(inner.createCodeBuilder).toHaveBeenCalledOnce();
      expect(builder.compileAccountComponentCode).toHaveBeenCalledWith(
        "some code"
      );
      expect(wasm.AccountComponent.compile).toHaveBeenCalledWith(
        "compiled",
        []
      );
      expect(component.withSupportsAllTypes).toHaveBeenCalledOnce();
      expect(result).toBe(component);
    });

    it("returns component without withSupportsAllTypes when supportAllTypes=false", async () => {
      builder.compileAccountComponentCode.mockReturnValue("compiled");
      const rawComponent = {
        withSupportsAllTypes: vi.fn(),
        getProcedures: vi.fn().mockReturnValue([{}]),
      };
      wasm.AccountComponent.compile.mockReturnValue(rawComponent);
      const resource = new CompilerResource(inner, getWasm, client);
      const result = await resource.component({
        code: "code",
        slots: [],
        supportAllTypes: false,
      });
      expect(rawComponent.withSupportsAllTypes).not.toHaveBeenCalled();
      expect(result).toBe(rawComponent);
    });

    it("compiles under an explicit component namespace", async () => {
      builder.compileAccountComponentCodeWithPath.mockReturnValue("compiled");
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.component({
        code: "code",
        namespace: "external_contract::counter_contract",
      });
      expect(builder.compileAccountComponentCodeWithPath).toHaveBeenCalledWith(
        "external_contract::counter_contract",
        "code"
      );
      expect(builder.compileAccountComponentCode).not.toHaveBeenCalled();
    });

    it("defaults slots to empty array when not provided", async () => {
      builder.compileAccountComponentCode.mockReturnValue("compiled");
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.component({ code: "code" });
      expect(wasm.AccountComponent.compile).toHaveBeenCalledWith(
        "compiled",
        []
      );
    });

    it("passes copies of the slots to AccountComponent.compile", async () => {
      builder.compileAccountComponentCode.mockReturnValue("compiled");
      const slots = ["slot1", "slot2"];
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.component({ code: "code", slots });
      expect(wasm.AccountComponent.compile).toHaveBeenCalledWith("compiled", [
        { copyOf: "slot1" },
        { copyOf: "slot2" },
      ]);
    });

    // The binding takes its slots by value and frees them in the browser, so
    // handing it the caller's objects broke a second call with the same slots.
    it("source compile frees the staging StorageSlotArray after extracting clones", async () => {
      builder.compileAccountComponentCode.mockReturnValue("compiled");
      const get = vi.spyOn(wasm.StorageSlotArray.prototype, "get");
      const free = vi.spyOn(wasm.StorageSlotArray.prototype, "free");
      const slot = { slot: 1 };
      const slots = [slot];
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.component({ code: "code", slots });
      await resource.component({ code: "code", slots });
      expect(wasm.AccountComponent.compile).toHaveBeenCalledTimes(2);
      for (const [, passed] of wasm.AccountComponent.compile.mock.calls) {
        expect(passed).not.toBe(slots);
        expect(passed).toHaveLength(1);
        expect(passed[0]).not.toBe(slot);
        expect(passed[0]).toEqual({ copyOf: slot });
      }
      expect(free).toHaveBeenCalledTimes(2);
      expect(free.mock.contexts[0]).toBe(get.mock.contexts[0]);
      expect(free.mock.contexts[1]).toBe(get.mock.contexts[1]);
    });

    it("source compile frees the staging StorageSlotArray when slot extraction throws", async () => {
      const error = new Error("slot read failed");
      vi.spyOn(wasm.StorageSlotArray.prototype, "get").mockImplementation(
        () => {
          throw error;
        }
      );
      const free = vi.spyOn(wasm.StorageSlotArray.prototype, "free");
      const resource = new CompilerResource(inner, getWasm, client);

      await expect(
        resource.component({ code: "code", slots: [{ slot: 1 }] })
      ).rejects.toBe(error);
      expect(wasm.AccountComponent.compile).not.toHaveBeenCalled();
      expect(free).toHaveBeenCalledOnce();
    });

    it("passes the slots through when the module has no StorageSlotArray", async () => {
      builder.compileAccountComponentCode.mockReturnValue("compiled");
      delete wasm.StorageSlotArray;
      const slots = ["slot1"];
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.component({ code: "code", slots });
      await resource.component({ package: { isPackage: true }, slots });
      expect(wasm.AccountComponent.compile.mock.calls[0][1]).toBe(slots);
      expect(wasm.AccountComponent.fromPackage.mock.calls[0][1]).toBe(slots);
    });

    it("warns, without throwing, when the compiled component has no procedures", async () => {
      builder.compileAccountComponentCode.mockReturnValue("compiled");
      component.getProcedures.mockReturnValue([]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const resource = new CompilerResource(inner, getWasm, client);

      const result = await resource.component({ code: "code", slots: [] });

      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0][0]).toContain("no procedures");
      expect(warn.mock.calls[0][0]).toContain("@account_procedure");
      expect(result).toBe(component);
      warn.mockRestore();
    });

    it("does not warn when the compiled component has procedures", async () => {
      builder.compileAccountComponentCode.mockReturnValue("compiled");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const resource = new CompilerResource(inner, getWasm, client);

      await resource.component({ code: "code", slots: [] });

      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("works without a client (client=null)", async () => {
      builder.compileAccountComponentCode.mockReturnValue("compiled");
      const resource = new CompilerResource(inner, getWasm);
      // Should not throw even without client
      await resource.component({ code: "code" });
    });

    it("static-links dependency modules via linkModule before compiling", async () => {
      builder.compileAccountComponentCode.mockReturnValue("compiled");
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.component({
        code: "component code",
        slots: [],
        libraries: [
          { namespace: "oz::auth::guardian", code: "guardian masm" },
          { namespace: "oz::auth::multisig", code: "multisig masm" },
        ],
      });
      // Modules are linked as source (linkModule), not via buildLibrary, so the
      // compiled component is identical to building it off a raw code builder.
      expect(builder.linkModule).toHaveBeenNthCalledWith(
        1,
        "oz::auth::guardian",
        "guardian masm"
      );
      expect(builder.linkModule).toHaveBeenNthCalledWith(
        2,
        "oz::auth::multisig",
        "multisig masm"
      );
      expect(builder.buildLibrary).not.toHaveBeenCalled();
      expect(builder.compileAccountComponentCode).toHaveBeenCalledWith(
        "component code"
      );
    });

    it("links libraries before compiling under an explicit namespace", async () => {
      builder.compileAccountComponentCodeWithPath.mockReturnValue("compiled");
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.component({
        code: "component code",
        namespace: "oz::auth::component",
        libraries: [{ namespace: "oz::auth::guardian", code: "guardian masm" }],
      });
      expect(builder.linkModule).toHaveBeenCalledWith(
        "oz::auth::guardian",
        "guardian masm"
      );
      expect(builder.compileAccountComponentCodeWithPath).toHaveBeenCalledWith(
        "oz::auth::component",
        "component code"
      );
      expect(builder.linkModule.mock.invocationCallOrder[0]).toBeLessThan(
        builder.compileAccountComponentCodeWithPath.mock.invocationCallOrder[0]
      );
      expect(builder.compileAccountComponentCode).not.toHaveBeenCalled();
    });

    it("compiles with no libraries without calling linkModule", async () => {
      builder.compileAccountComponentCode.mockReturnValue("compiled");
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.component({ code: "code", libraries: [] });
      expect(builder.linkModule).not.toHaveBeenCalled();
      expect(builder.compileAccountComponentCode).toHaveBeenCalledWith("code");
    });

    it("throws a descriptive error for a malformed library entry", async () => {
      const resource = new CompilerResource(inner, getWasm, client);
      await expect(
        resource.component({
          code: "code",
          libraries: [{ namespace: "oz::auth", code: "masm" }, { code: "x" }],
        })
      ).rejects.toThrow(/libraries\[1\]/);
      // Must fail before producing a component, not link a bad entry.
      expect(builder.compileAccountComponentCode).not.toHaveBeenCalled();
    });

    it("propagates linkModule errors (e.g. duplicate namespace)", async () => {
      builder.linkModule.mockImplementation(() => {
        throw new Error("DuplicateModule");
      });
      const resource = new CompilerResource(inner, getWasm, client);
      await expect(
        resource.component({
          code: "code",
          libraries: [{ namespace: "oz::auth", code: "masm" }],
        })
      ).rejects.toThrow(/DuplicateModule/);
      expect(builder.compileAccountComponentCode).not.toHaveBeenCalled();
    });
  });

  describe("txScript", () => {
    it("rejects a library entry missing `code`, naming its index", async () => {
      // Same validator as compile.component: a malformed entry must not reach
      // the binding, where it fails with a raw type error instead.
      const resource = new CompilerResource(inner, getWasm, client);
      await expect(
        resource.txScript({
          code: "script",
          libraries: [
            { namespace: "oz::auth", code: "masm" },
            { namespace: "x" },
          ],
        })
      ).rejects.toThrow(/compile\.txScript: libraries\[1\]/);
      expect(builder.compileTxScript).not.toHaveBeenCalled();
    });

    it("compiles and returns txScript result", async () => {
      builder.compileTxScript.mockReturnValue("txScriptResult");
      const resource = new CompilerResource(inner, getWasm, client);
      const result = await resource.txScript({ code: "tx code" });
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(inner.createCodeBuilder).toHaveBeenCalledOnce();
      expect(builder.compileTxScript).toHaveBeenCalledWith("tx code");
      expect(result).toBe("txScriptResult");
    });

    it("links dynamic libraries inline when provided as namespace/code objects", async () => {
      builder.compileTxScript.mockReturnValue("txResult");
      const builtLib = { name: "lib" };
      builder.buildLibrary.mockReturnValue(builtLib);
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.txScript({
        code: "code",
        libraries: [{ namespace: "myns", code: "lib code" }],
      });
      expect(builder.buildLibrary).toHaveBeenCalledWith("myns", "lib code");
      expect(builder.linkDynamicLibrary).toHaveBeenCalledWith(builtLib);
    });

    it("links static library when linking='static'", async () => {
      builder.compileTxScript.mockReturnValue("txResult");
      const builtLib = { name: "lib" };
      builder.buildLibrary.mockReturnValue(builtLib);
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.txScript({
        code: "code",
        libraries: [{ namespace: "myns", code: "lib code", linking: "static" }],
      });
      expect(builder.linkStaticLibrary).toHaveBeenCalledWith(builtLib);
      expect(builder.linkDynamicLibrary).not.toHaveBeenCalled();
    });

    it("links a pre-built Library dynamically, whatever realm its class came from", async () => {
      // Recognised by shape, not by class identity: a Library forwarded from
      // another realm (a worker, a second SDK copy) must still link.
      builder.compileTxScript.mockReturnValue("txResult");
      const prebuiltLib = new ForeignLibrary();
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.txScript({ code: "code", libraries: [prebuiltLib] });
      expect(builder.buildLibrary).not.toHaveBeenCalled();
      expect(builder.linkDynamicLibrary).toHaveBeenCalledWith(prebuiltLib);
    });

    it("rejects an entry missing `namespace` instead of treating it as a Library", async () => {
      // A typo'd or omitted namespace used to fall through to
      // linkDynamicLibrary and fail inside the binding, with no index.
      const resource = new CompilerResource(inner, getWasm, client);
      await expect(
        resource.txScript({ code: "script", libraries: [{ code: "masm" }] })
      ).rejects.toThrow(/compile\.txScript: libraries\[0\]/);
      expect(builder.linkDynamicLibrary).not.toHaveBeenCalled();
      expect(builder.compileTxScript).not.toHaveBeenCalled();
    });

    it("rejects a non-object entry", async () => {
      const resource = new CompilerResource(inner, getWasm, client);
      await expect(
        resource.txScript({ code: "script", libraries: ["oops"] })
      ).rejects.toThrow(/compile\.txScript: libraries\[0\]/);
    });

    it("rejects a non-string namespace", async () => {
      const resource = new CompilerResource(inner, getWasm, client);
      await expect(
        resource.txScript({
          code: "script",
          libraries: [{ namespace: 42, code: "masm" }],
        })
      ).rejects.toThrow(/compile\.txScript: libraries\[0\]/);
      expect(builder.linkDynamicLibrary).not.toHaveBeenCalled();
    });

    it("links the exact account component code dynamically", async () => {
      builder.compileTxScript.mockReturnValue("txResult");
      const componentCode = { kind: "account-component-code" };
      component.componentCode.mockReturnValue(componentCode);
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.txScript({
        code: "code",
        libraries: [{ component }],
      });
      expect(component.componentCode).toHaveBeenCalledOnce();
      expect(builder.linkDynamicAccountComponentCode).toHaveBeenCalledWith(
        componentCode
      );
      expect(builder.buildLibrary).not.toHaveBeenCalled();
    });

    it("links the exact account component code statically", async () => {
      builder.compileTxScript.mockReturnValue("txResult");
      const componentCode = { kind: "account-component-code" };
      component.componentCode.mockReturnValue(componentCode);
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.txScript({
        code: "code",
        libraries: [{ component, linking: "static" }],
      });
      expect(builder.linkStaticAccountComponentCode).toHaveBeenCalledWith(
        componentCode
      );
      expect(builder.linkDynamicAccountComponentCode).not.toHaveBeenCalled();
    });

    it("handles empty libraries array", async () => {
      builder.compileTxScript.mockReturnValue("txResult");
      const resource = new CompilerResource(inner, getWasm, client);
      const result = await resource.txScript({ code: "code", libraries: [] });
      expect(result).toBe("txResult");
    });

    it("defaults libraries to empty array", async () => {
      builder.compileTxScript.mockReturnValue("txResult");
      const resource = new CompilerResource(inner, getWasm, client);
      const result = await resource.txScript({ code: "code" });
      expect(result).toBe("txResult");
      expect(builder.linkDynamicLibrary).not.toHaveBeenCalled();
    });

    it("works without a client", async () => {
      builder.compileTxScript.mockReturnValue("txResult");
      const resource = new CompilerResource(inner, getWasm);
      await resource.txScript({ code: "code" });
    });
  });

  describe("noteScript", () => {
    it("rejects a malformed library entry with the noteScript caller name", async () => {
      const resource = new CompilerResource(inner, getWasm, client);
      await expect(
        resource.noteScript({ code: "note", libraries: [{ code: "masm" }] })
      ).rejects.toThrow(/compile\.noteScript: libraries\[0\]/);
    });

    it("compiles and returns noteScript result", async () => {
      builder.compileNoteScript.mockReturnValue("noteScriptResult");
      const resource = new CompilerResource(inner, getWasm, client);
      const result = await resource.noteScript({ code: "note code" });
      expect(client.assertNotTerminated).toHaveBeenCalledOnce();
      expect(builder.compileNoteScript).toHaveBeenCalledWith("note code");
      expect(result).toBe("noteScriptResult");
    });

    it("links libraries for noteScript", async () => {
      builder.compileNoteScript.mockReturnValue("noteResult");
      const builtLib = { name: "lib" };
      builder.buildLibrary.mockReturnValue(builtLib);
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.noteScript({
        code: "code",
        libraries: [{ namespace: "ns", code: "lib code" }],
      });
      expect(builder.buildLibrary).toHaveBeenCalledWith("ns", "lib code");
      expect(builder.linkDynamicLibrary).toHaveBeenCalledWith(builtLib);
    });

    it("works without a client", async () => {
      builder.compileNoteScript.mockReturnValue("noteResult");
      const resource = new CompilerResource(inner, getWasm);
      await resource.noteScript({ code: "code" });
    });
  });

  describe("package input", () => {
    const pkg = { isPackage: true };

    it("component builds from a Package without compiling source", async () => {
      const resource = new CompilerResource(inner, getWasm, client);
      const slots = [{ slot: 1 }];
      const result = await resource.component({ package: pkg, slots });
      expect(wasm.AccountComponent.fromPackage).toHaveBeenCalledOnce();
      const [passedPkg, passedSlots] =
        wasm.AccountComponent.fromPackage.mock.calls[0];
      expect(passedPkg).toBe(pkg);
      expect(passedSlots.items).toEqual([{ copyOf: slots[0] }]);
      expect(passedSlots.items[0]).not.toBe(slots[0]);
      expect(wasm.AccountComponent.compile).not.toHaveBeenCalled();
      expect(inner.createCodeBuilder).not.toHaveBeenCalled();
      expect(component.withSupportsAllTypes).toHaveBeenCalledOnce();
      expect(result).toBe(component);
    });

    it("component deserializes Uint8Array bytes", async () => {
      const resource = new CompilerResource(inner, getWasm, client);
      const bytes = new Uint8Array([1, 2, 3]);
      await resource.component({ package: bytes });
      expect(wasm.Package.deserialize).toHaveBeenCalledWith(bytes);
      expect(wasm.AccountComponent.fromPackage.mock.calls[0][0]).toEqual({
        deserialized: true,
      });
    });

    it("component honours supportAllTypes=false for a package", async () => {
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.component({ package: pkg, supportAllTypes: false });
      expect(component.withSupportsAllTypes).not.toHaveBeenCalled();
    });

    it("component keeps the no-procedures warning for a package", async () => {
      component.getProcedures.mockReturnValue([]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const resource = new CompilerResource(inner, getWasm, client);
      await resource.component({ package: pkg });
      expect(warn).toHaveBeenCalledOnce();
      warn.mockRestore();
    });

    it("component rejects code with package, neither, and source-only options", async () => {
      const resource = new CompilerResource(inner, getWasm, client);
      await expect(
        resource.component({ code: "c", package: pkg })
      ).rejects.toThrow(/either `code` or `package`/);
      await expect(resource.component({})).rejects.toThrow(
        /either `code` or `package`/
      );
      await expect(
        resource.component({ package: pkg, namespace: "a::b" })
      ).rejects.toThrow(/`namespace` and `libraries`/);
      await expect(
        resource.component({
          package: pkg,
          libraries: [{ namespace: "n", code: "c" }],
        })
      ).rejects.toThrow(/`namespace` and `libraries`/);
    });

    it("txScript builds from a Package", async () => {
      const resource = new CompilerResource(inner, getWasm, client);
      expect(await resource.txScript({ package: pkg })).toBe("txFromPkg");
      expect(wasm.TransactionScript.fromPackage).toHaveBeenCalledWith(pkg);
      expect(inner.createCodeBuilder).not.toHaveBeenCalled();
      await resource.txScript({ package: new Uint8Array([9]) });
      expect(wasm.Package.deserialize).toHaveBeenCalledOnce();
    });

    it("noteScript builds from a Package", async () => {
      const resource = new CompilerResource(inner, getWasm, client);
      expect(await resource.noteScript({ package: pkg })).toBe("noteFromPkg");
      expect(wasm.NoteScript.fromPackage).toHaveBeenCalledWith(pkg);
      expect(inner.createCodeBuilder).not.toHaveBeenCalled();
    });

    it("scripts reject code with package, neither, and libraries", async () => {
      const resource = new CompilerResource(inner, getWasm, client);
      for (const fn of ["txScript", "noteScript"]) {
        await expect(resource[fn]({ code: "c", package: pkg })).rejects.toThrow(
          /either `code` or `package`/
        );
        await expect(resource[fn]({})).rejects.toThrow(
          /either `code` or `package`/
        );
        await expect(
          resource[fn]({
            package: pkg,
            libraries: [{ namespace: "n", code: "c" }],
          })
        ).rejects.toThrow(/`libraries`/);
      }
    });
  });
});
