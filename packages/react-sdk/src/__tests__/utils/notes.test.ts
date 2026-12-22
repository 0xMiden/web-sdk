import { describe, it, expect, vi } from "vitest";
import { NoteArray } from "@miden-sdk/miden-sdk";
import { copyNote, getNoteSummary, formatNoteSummary } from "../../utils/notes";
import type { NoteSummary } from "../../types";

const makeAsset = (faucetHex: string, amount: bigint) => ({
  faucetId: vi.fn(() => ({ toString: () => faucetHex })),
  amount: vi.fn(() => amount),
});

const makeInputNoteRecord = (opts: {
  id?: string;
  assets?: Array<{ faucetHex: string; amount: bigint }>;
  senderHex?: string;
  detailsThrows?: boolean;
}) => {
  const { id = "0xnote1", assets = [], senderHex, detailsThrows } = opts;
  return {
    id: vi.fn(() => ({ toString: () => id })),
    details: vi.fn(() => {
      if (detailsThrows) throw new Error("details unavailable");
      return {
        assets: () => ({
          fungibleAssets: () =>
            assets.map((a) => makeAsset(a.faucetHex, a.amount)),
        }),
      };
    }),
    metadata: senderHex
      ? vi.fn(() => ({ sender: () => ({ toString: () => senderHex }) }))
      : undefined,
  };
};

describe("getNoteSummary", () => {
  it("returns null when reading id() throws", () => {
    const note = {
      id: () => {
        throw new Error("boom");
      },
    } as never;
    expect(getNoteSummary(note)).toBeNull();
  });

  it("unwraps a ConsumableNoteRecord via inputNoteRecord()", () => {
    const inner = makeInputNoteRecord({ id: "0xinner", assets: [] });
    const consumable = {
      inputNoteRecord: vi.fn(() => inner),
    } as never;
    const summary = getNoteSummary(consumable);
    expect(summary?.id).toBe("0xinner");
  });

  it("returns id with empty assets list when no fungible assets", () => {
    const note = makeInputNoteRecord({ id: "0xnote_empty", assets: [] });
    const summary = getNoteSummary(note as never);
    expect(summary).toEqual({
      id: "0xnote_empty",
      assets: [],
      sender: undefined,
    });
  });

  it("populates assets from details().assets().fungibleAssets()", () => {
    const note = makeInputNoteRecord({
      id: "0xnote_with_assets",
      assets: [{ faucetHex: "0xfaucet1", amount: 100n }],
    });
    const summary = getNoteSummary(note as never);
    expect(summary?.assets).toHaveLength(1);
    expect(summary?.assets[0]).toMatchObject({
      assetId: "0xfaucet1",
      amount: 100n,
    });
  });

  it("annotates assets with metadata when getAssetMetadata returns a match", () => {
    const note = makeInputNoteRecord({
      id: "0xnote_meta",
      assets: [{ faucetHex: "0xfaucet1", amount: 100n }],
    });
    const lookup = vi.fn((id: string) =>
      id === "0xfaucet1"
        ? { assetId: "0xfaucet1", symbol: "TKN", decimals: 6 }
        : undefined
    );
    const summary = getNoteSummary(note as never, lookup);
    expect(summary?.assets[0]).toMatchObject({
      symbol: "TKN",
      decimals: 6,
    });
  });

  it("leaves assets empty when details() throws", () => {
    const note = makeInputNoteRecord({
      id: "0xnote_no_details",
      detailsThrows: true,
    });
    const summary = getNoteSummary(note as never);
    expect(summary?.id).toBe("0xnote_no_details");
    expect(summary?.assets).toEqual([]);
  });

  it("extracts sender from metadata().sender()", () => {
    const note = makeInputNoteRecord({
      id: "0xnote_with_sender",
      senderHex: "0xsender_hex",
    });
    const summary = getNoteSummary(note as never);
    expect(summary?.sender).toBeDefined();
    expect(typeof summary?.sender).toBe("string");
  });

  it("leaves sender undefined when metadata() is missing", () => {
    const note = makeInputNoteRecord({ id: "0xnote_no_meta" });
    const summary = getNoteSummary(note as never);
    expect(summary?.sender).toBeUndefined();
  });
});

describe("formatNoteSummary", () => {
  const baseSummary: NoteSummary = {
    id: "0xnote",
    assets: [],
    sender: undefined,
  };

  it("returns just the id when there are no assets", () => {
    expect(formatNoteSummary(baseSummary)).toBe("0xnote");
  });

  it("uses the default formatter for a single asset (with symbol)", () => {
    const summary: NoteSummary = {
      id: "0xnote",
      assets: [
        { assetId: "0xfaucet", amount: 100n, symbol: "TKN", decimals: 0 },
      ],
      sender: undefined,
    };
    expect(formatNoteSummary(summary)).toBe("100 TKN");
  });

  it("falls back to assetId when symbol is missing", () => {
    const summary: NoteSummary = {
      id: "0xnote",
      assets: [{ assetId: "0xfaucet_only", amount: 100n }],
      sender: undefined,
    };
    expect(formatNoteSummary(summary)).toBe("100 0xfaucet_only");
  });

  it("joins multiple assets with ' + '", () => {
    const summary: NoteSummary = {
      id: "0xnote",
      assets: [
        { assetId: "0xfaucet1", amount: 1n, symbol: "A", decimals: 0 },
        { assetId: "0xfaucet2", amount: 2n, symbol: "B", decimals: 0 },
      ],
      sender: undefined,
    };
    expect(formatNoteSummary(summary)).toBe("1 A + 2 B");
  });

  it("appends sender when present", () => {
    const summary: NoteSummary = {
      id: "0xnote",
      assets: [{ assetId: "0xfaucet", amount: 1n, symbol: "A", decimals: 0 }],
      sender: "mid:abc",
    };
    expect(formatNoteSummary(summary)).toBe("1 A from mid:abc");
  });

  it("uses a custom formatter when provided", () => {
    const summary: NoteSummary = {
      id: "0xnote",
      assets: [{ assetId: "0xfaucet", amount: 5n }],
      sender: undefined,
    };
    const out = formatNoteSummary(summary, (a) => `<${a.amount}>`);
    expect(out).toBe("<5>");
  });
});

describe("NoteArray mock fidelity", () => {
  class ClassNote {
    _live = true;
    hex: string;
    constructor(hex: string) {
      this.hex = hex;
    }
    id() {
      if (!this._live) throw new Error("null pointer passed to rust");
      return { toString: () => this.hex };
    }
  }

  it("throws RangeError for non-integer, negative, and out-of-bounds get()", () => {
    const empty = new NoteArray();
    expect(() => empty.get(0)).toThrow(RangeError);
    expect(() => empty.get(0)).toThrow(
      "out of bounds access -- tried to access at index: 0 with length 0"
    );

    const one = new NoteArray([new ClassNote("0xone") as never]);
    expect(() => one.get(1)).toThrow(RangeError);
    expect(() => one.get(-1)).toThrow(RangeError);
    expect(() => one.get(0.5)).toThrow(RangeError);
    expect(() => one.get(Number.NaN)).toThrow(RangeError);
  });

  it("rejects dead handles in constructor without freeing earlier elements", () => {
    const liveNote = new ClassNote("0xlive");
    const deadNote = new ClassNote("0xdead");
    deadNote._live = false;

    expect(() => new NoteArray([deadNote as never])).toThrow(
      "null pointer passed to rust"
    );
    expect(() => new NoteArray([liveNote as never, deadNote as never])).toThrow(
      "null pointer passed to rust"
    );
    expect(liveNote._live).toBe(true);
  });

  it("rejects dead handles in push() and copyNote()", () => {
    const deadNote = new ClassNote("0xdead");
    deadNote._live = false;
    const arr = new NoteArray();

    expect(() => arr.push(deadNote as never)).toThrow(
      "null pointer passed to rust"
    );
    expect(() => copyNote(deadNote as never)).toThrow(
      "null pointer passed to rust"
    );
  });

  it("copies the input array in constructor and preserves prototypes on get()", () => {
    const note = new ClassNote("0xclass");
    const input = [note as never];
    const arr = new NoteArray(input);
    expect(note._live).toBe(false);

    input.pop();
    const cloned = arr.get(0) as unknown as ClassNote;
    expect(cloned).not.toBe(note);
    expect(cloned).toBeInstanceOf(ClassNote);
    expect(cloned._live).toBe(true);
    expect(cloned.id().toString()).toBe("0xclass");
  });

  it("frees temporary NoteArray in copyNote on both throw and success and rejects use after free", () => {
    const freeSpy = vi.spyOn(NoteArray.prototype, "free");
    try {
      const deadNote = new ClassNote("0xdead");
      deadNote._live = false;

      expect(() => copyNote(deadNote as never)).toThrow(
        "null pointer passed to rust"
      );
      expect(freeSpy).toHaveBeenCalledTimes(1);

      const liveNote = new ClassNote("0xlive");
      const copied = copyNote(liveNote as never) as unknown as ClassNote;
      expect(copied).not.toBe(liveNote);
      expect(copied).toBeInstanceOf(ClassNote);
      expect(copied._live).toBe(true);
      expect(liveNote._live).toBe(true);
      expect(freeSpy).toHaveBeenCalledTimes(2);

      const arr = new NoteArray();
      arr.free();
      expect(() => arr.push(new ClassNote("0xlive") as never)).toThrow(
        "null pointer passed to rust"
      );
      expect(() => arr.get(0)).toThrow("null pointer passed to rust");
    } finally {
      freeSpy.mockRestore();
    }
  });

  it("rejects duplicate handles in constructor without freeing the handle", () => {
    const note = new ClassNote("0xdup");
    expect(() => new NoteArray([note as never, note as never])).toThrow(
      "null pointer passed to rust"
    );
    expect(note._live).toBe(true);
  });

  /* eslint-disable camelcase */
  it("rejects handles with __wbg_ptr === 0", () => {
    const zeroPtr = { _live: true, __wbg_ptr: 0 };
    expect(() => new NoteArray([zeroPtr as never])).toThrow(
      "null pointer passed to rust"
    );
    const arr = new NoteArray();
    expect(() => arr.push(zeroPtr as never)).toThrow(
      "null pointer passed to rust"
    );
    expect(() => copyNote(zeroPtr as never)).toThrow(
      "null pointer passed to rust"
    );
  });

  it("does not alias an own free spy onto cloned handles", () => {
    const makeHandle = () => {
      const free = vi.fn(function (this: {
        _live: boolean;
        __wbg_ptr: number;
      }) {
        this._live = false;
        this.__wbg_ptr = 0;
      });
      return { _live: true, __wbg_ptr: 1, free };
    };

    const borrowed = makeHandle();
    const pushed = new NoteArray();
    pushed.push(borrowed as never);
    const borrowedClone = pushed.get(0) as unknown as typeof borrowed;
    expect(borrowedClone.free).not.toBe(borrowed.free);
    borrowedClone.free();
    expect(borrowedClone._live).toBe(false);
    expect(borrowedClone.__wbg_ptr).toBe(0);
    expect(borrowed.free).not.toHaveBeenCalled();
    expect(borrowed._live).toBe(true);
    expect(borrowed.__wbg_ptr).toBe(1);

    const moved = makeHandle();
    const constructed = new NoteArray([moved as never]);
    const movedClone = constructed.get(0) as unknown as typeof moved;
    expect(movedClone.free).not.toBe(moved.free);
    movedClone.free();
    expect(movedClone._live).toBe(false);
    expect(movedClone.__wbg_ptr).toBe(0);
    expect(moved.free).not.toHaveBeenCalled();
    expect(moved._live).toBe(false);
    expect(moved.__wbg_ptr).toBe(1);
  });
  /* eslint-enable camelcase */
});
