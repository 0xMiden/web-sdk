import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { _setWasm, buildNetworkNote } from "../standalone.js";

function makeWasm() {
  const target = {
    targetId: vi.fn(() => "targetIdObj"),
    toAttachment: vi.fn(() => "targetAttachment"),
  };
  return {
    AccountId: {
      fromHex: vi.fn((h) => ({ hex: h })),
      fromBech32: vi.fn((b) => ({ bech32: b })),
    },
    NoteType: { Public: "Public", Private: "Private" },
    NetworkAccountTarget: vi.fn().mockImplementation(() => target),
    NoteTag: { withAccountTarget: vi.fn(() => "networkTag") },
    NoteMetadata: vi.fn().mockImplementation(() => "metadata"),
    NoteStorage: vi.fn().mockImplementation(() => "storage"),
    FeltArray: vi.fn().mockImplementation((items) => ({ feltArray: items })),
    Felt: vi.fn().mockImplementation((value) => ({ felt: value })),
    NoteRecipient: { fromScript: vi.fn(() => "recipientFromScript") },
    NoteAttachment: vi.fn().mockImplementation((v) => ({ attachment: v })),
    NoteAssets: vi.fn().mockImplementation(() => "noteAssets"),
    FungibleAsset: vi.fn().mockImplementation(() => "fungibleAsset"),
    Note: { withAttachments: vi.fn(() => "networkNote") },
    __target: target,
  };
}

describe("buildNetworkNote", () => {
  let wasm;
  beforeEach(() => {
    wasm = makeWasm();
    _setWasm(wasm);
  });
  afterEach(() => {
    _setWasm(null);
  });

  it("throws when WASM is not initialized", () => {
    _setWasm(null);
    expect(() =>
      buildNetworkNote({ account: "0xs", target: "0xt", script: "s" })
    ).toThrow("WASM not initialized");
  });

  it("throws when neither recipient nor script is provided", () => {
    expect(() => buildNetworkNote({ account: "0xs", target: "0xt" })).toThrow(
      /recipient.*script/i
    );
  });

  it("throws when both recipient and script are provided", () => {
    expect(() =>
      buildNetworkNote({
        account: "0xs",
        target: "0xt",
        recipient: "customRecipient",
        script: "myScript",
      })
    ).toThrow(/recipient.*script.*not both/i);
  });

  it("builds a network note from a script (fresh recipient, Public, target tag)", () => {
    const hintCopy = { hint: "onBlockSlot copy" };
    const executionHint = { clone: vi.fn(() => hintCopy) };
    const note = buildNetworkNote({
      account: "0xs",
      target: "0xt",
      executionHint,
      script: "myScript",
      inputs: [1n],
    });
    expect(wasm.NetworkAccountTarget).toHaveBeenCalledWith(
      expect.anything(), // resolved account ref for "0xt"
      hintCopy
    );
    expect(wasm.NoteTag.withAccountTarget).toHaveBeenCalledWith("targetIdObj");
    expect(wasm.NoteMetadata).toHaveBeenCalledWith(
      expect.anything(),
      "Public",
      "networkTag"
    );
    expect(wasm.Felt).toHaveBeenCalledWith(1n);
    expect(wasm.FeltArray).toHaveBeenCalledWith([{ felt: 1n }]);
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
    expect(note).toBe("networkNote");
  });

  // The constructor takes the hint by value: given the caller's own hint, the
  // browser frees it, and the next note built with it silently gets `always`.
  it("passes a fresh copy of executionHint for each note, never the caller's hint", () => {
    const copies = [{ copy: 1 }, { copy: 2 }];
    const executionHint = {
      clone: vi.fn(() => copies[executionHint.clone.mock.calls.length - 1]),
    };

    buildNetworkNote({
      account: "0xs",
      target: "0xt",
      executionHint,
      script: "s",
    });
    buildNetworkNote({
      account: "0xs",
      target: "0xt",
      executionHint,
      script: "s",
    });

    expect(executionHint.clone).toHaveBeenCalledTimes(2);
    const passed = wasm.NetworkAccountTarget.mock.calls.map((call) => call[1]);
    expect(passed).toEqual(copies);
    expect(passed).not.toContain(executionHint);
  });

  it("passes no hint when executionHint is omitted", () => {
    buildNetworkNote({ account: "0xs", target: "0xt", script: "s" });
    expect(wasm.NetworkAccountTarget).toHaveBeenCalledWith(
      expect.anything(),
      undefined
    );
  });

  it("uses a pre-built recipient and appends an extra attachment", () => {
    buildNetworkNote({
      account: "0xs",
      target: "0xt",
      recipient: "customRecipient",
      attachment: [9n],
    });
    expect(wasm.Note.withAttachments).toHaveBeenCalledWith(
      expect.anything(), // NoteAssets instance
      expect.anything(), // NoteMetadata instance
      "customRecipient",
      ["targetAttachment", { attachment: [9n] }]
    );
  });

  it("defaults to empty assets when none provided", () => {
    buildNetworkNote({ account: "0xs", target: "0xt", script: "s" });
    expect(wasm.NoteAssets).toHaveBeenCalledWith(); // no args -> empty
  });

  it("threads provided assets into the note instead of an empty NoteAssets", () => {
    buildNetworkNote({
      account: "0xs",
      target: "0xt",
      script: "s",
      assets: { token: "0xtoken", amount: 5 },
    });
    expect(wasm.FungibleAsset).toHaveBeenCalledWith(
      expect.anything(), // resolved faucet AccountId
      BigInt(5)
    );
    expect(wasm.NoteAssets).toHaveBeenCalledWith([expect.anything()]); // one FungibleAsset, not empty
  });

  it("accepts an empty assets array as an asset-less note", () => {
    expect(() =>
      buildNetworkNote({
        account: "0xs",
        target: "0xt",
        script: "s",
        assets: [],
      })
    ).not.toThrow();
    expect(wasm.NoteAssets).toHaveBeenCalledWith([]);
    expect(wasm.Note.withAttachments.mock.calls[0][0]).toBe(
      wasm.NoteAssets.mock.instances[0]
    );
  });

  it("uses a pre-built NetworkAccountTarget directly without reconstructing it", () => {
    const preBuilt = Object.create(wasm.NetworkAccountTarget.prototype);
    preBuilt.targetId = vi.fn(() => "preBuiltTargetId");
    preBuilt.toAttachment = vi.fn(() => "preBuiltAttachment");

    buildNetworkNote({
      account: "0xs",
      target: preBuilt,
      script: "s",
    });

    expect(wasm.NetworkAccountTarget).not.toHaveBeenCalled();
    expect(wasm.NoteTag.withAccountTarget).toHaveBeenCalledWith(
      "preBuiltTargetId"
    );
    expect(wasm.Note.withAttachments).toHaveBeenCalledWith(
      expect.anything(), // NoteAssets instance
      expect.anything(), // NoteMetadata instance
      expect.anything(), // recipient
      ["preBuiltAttachment"]
    );
  });
});
