import { describe, expect, it } from "vitest";
import { MemoryImage } from "./memoryImage";
import { encodeRleHex, hexWidthFor, maskFor, parseRleHex } from "./rleHex";

/** Deterministic LCG so the fuzz cases are reproducible. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function randomWord(rand: () => number, bits: number): number {
  return bits >= 32 ? (rand() * 2 ** 32) >>> 0 : Math.floor(rand() * 2 ** bits) & maskFor(bits);
}

/**
 * The typed image is the dialog's new representation; the array codec is the
 * reference. These cases pin the equivalence, including explicit zeros and
 * unset holes (which encode as zero but still read as empty in the grid).
 */
describe("MemoryImage", () => {
  it("keeps the low 32 bits of a 9–16 digit word", () => {
    const image = MemoryImage.parse("ffffffffffffffff", 4, 32);
    expect(image.words[0]).toBe(0xffffffff);
    expect(image.defined[0]).toBe(1);
  });

  it("matches parseRleHex/encodeRleHex on dense images", () => {
    const rand = rng(1);
    for (const bits of [1, 4, 8, 16, 32]) {
      const width = hexWidthFor(bits);
      for (let n = 0; n < 24; n++) {
        const depth = Math.max(1, n + Math.floor(rand() * 20));
        const words = Array.from({ length: n }, () => randomWord(rand, bits));
        const text = encodeRleHex(words, width);
        const image = MemoryImage.parse(text, depth, bits);

        for (let i = 0; i < depth; i++) {
          expect(image.wordAt(i)).toBe(i < n ? words[i] : undefined);
        }
        expect(image.definedCount).toBe(n);
        expect(image.encode(width)).toBe(n === 0 ? null : encodeRleHex(words, width));
      }
    }
  });

  it("keeps an explicit zero distinct from an unset word", () => {
    const image = MemoryImage.parse("00", 4, 8);
    expect(image.wordAt(0)).toBe(0);
    expect(image.wordAt(1)).toBeUndefined();
    expect(image.definedCount).toBe(1);
    expect(image.encode(2)).toBe("00");

    image.set(0, undefined);
    expect(image.wordAt(0)).toBeUndefined();
    expect(image.definedCount).toBe(0);
    expect(image.encode(2)).toBeNull();
  });

  it("encodes sparse edits the way the old dialog did", () => {
    const image = MemoryImage.empty(8, 8);
    image.set(3, 0x2a);
    image.set(5, 0x7f);
    expect(image.definedCount).toBe(2);
    expect(image.encode(2)).toBe(encodeRleHex([0, 0, 0, 0x2a, 0, 0x7f], 2));

    // Clearing the highest word shrinks the encoded range back.
    image.set(5, undefined);
    expect(image.definedCount).toBe(1);
    expect(image.encode(2)).toBe(encodeRleHex([0, 0, 0, 0x2a], 2));
  });

  it("matches the old array codec for random sparse edits", () => {
    const rand = rng(2);
    for (let iter = 0; iter < 200; iter++) {
      const depth = 1 + Math.floor(rand() * 120);
      const bits = 1 + Math.floor(rand() * 32);
      const width = hexWidthFor(bits);
      const image = MemoryImage.empty(depth, bits);
      const expected: number[] = [];
      const unique = new Set<number>();

      const count = Math.floor(rand() * 20);
      for (let k = 0; k < count; k++) {
        const addr = Math.floor(rand() * depth);
        const value = randomWord(rand, bits);
        image.set(addr, value);
        expected[addr] = value;
        unique.add(addr);
      }

      const max = unique.size === 0 ? -1 : Math.max(...unique);
      const dense = Array.from({ length: max + 1 }, (_, i) => expected[i] ?? 0);
      expect(image.definedCount).toBe(unique.size);
      expect(image.encode(width)).toBe(max < 0 ? null : encodeRleHex(dense, width));
      for (let addr = 0; addr < depth; addr++) {
        expect(image.wordAt(addr)).toBe(unique.has(addr) ? expected[addr] : undefined);
      }
    }
  });

  it("pastes runs, clips at the end, and never partially writes a bad image", () => {
    const image = MemoryImage.empty(4, 32);
    const first = image.paste("0a 0b 2-ff", 2);
    expect(first).toEqual({ total: 4, take: 2, error: null });
    expect(image.encode(8)).toBe(encodeRleHex([0, 0, 0x0a, 0x0b], 8));

    const before = image.encode(8);
    const bad = image.paste("zz", 0);
    expect(bad.error).toMatch(/bad token/);
    expect(image.encode(8)).toBe(before);

    const tooLong = image.paste("5-01", 0);
    expect(tooLong.error).toMatch(/exceeds 4 words/);
    expect(image.encode(8)).toBe(before);

    // A paste at the first address past the end writes nothing; it must not
    // silently overwrite the last word.
    const past = image.paste("ff", 4);
    expect(past).toEqual({ total: 1, take: 0, error: null });
    expect(image.encode(8)).toBe(before);
  });

  it("clear() empties the image", () => {
    const image = MemoryImage.parse("1-0001 2", 4, 8);
    expect(image.definedCount).toBe(2);
    image.clear();
    expect(image.definedCount).toBe(0);
    expect(image.wordAt(0)).toBeUndefined();
    expect(image.encode(2)).toBeNull();
  });

  it("caps the allocation at the engine's maximum depth", () => {
    const image = MemoryImage.empty(1 << 30, 8);
    expect(image.depth).toBe(1 << 20);
    expect(image.words).toHaveLength(1 << 20);
  });

  it("reports the same parse errors as the array codec", () => {
    for (const bad of ["0-0f", "3-0f-2", "zz", "5-00"]) {
      let reference: string | null = null;
      try {
        parseRleHex(bad, 4);
      } catch (err) {
        reference = err instanceof Error ? err.message : String(err);
      }
      let actual: string | null = null;
      try {
        MemoryImage.parse(bad, 4, 8);
      } catch (err) {
        actual = err instanceof Error ? err.message : String(err);
      }
      expect(actual).toBe(reference);
    }
  });
});
