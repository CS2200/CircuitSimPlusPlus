/**
 * Typed-array working image for the memory contents editor and the canvas
 * preview. The document still stores `attrs.contents` as rle-hex; this is the
 * in-memory representation used while editing/rendering it.
 *
 * A maximum-depth memory is 2^20 words: 4 MB as `Uint32Array`, plus a 1 MB
 * `Uint8Array` marking which words are defined (so an explicit zero is not the
 * same as an unset word, which reads X). That is far cheaper than expanding the
 * image into a JS array and then a Map of 1M entries, and lookups are O(1).
 */

import { MAX_MEMORY_WORDS, maskFor } from "./rleHex";

/** Result of pasting an rle-hex/plain-word image at an address. */
export interface PasteResult {
  /** Words in the pasted image (bounded by the memory's depth). */
  total: number;
  /** Words actually written from the insertion point (clipped to depth). */
  take: number;
  /**
   * Parse error. When set, NOTHING was written. (A pasted image that is valid
   * but reaches past the end of the memory still writes the part that fits;
   * the caller reports that via `take < total`.)
   */
  error: string | null;
}

const RUN = /^(\d+)-([0-9a-fA-F]{1,16})$/;
const WORD = /^[0-9a-fA-F]{1,16}$/;

/** Parse a hex word as its low 32 bits. Up to 8 digits are exact in a JS
 * number; a wider token must be masked in BigInt first, because
 * `Number(BigInt("0xffffffffffffffff"))` rounds to exactly 2^64 and `>>> 0` then
 * loses the real low bits. */
function parseWord(text: string): number {
  return text.length <= 8 ? Number.parseInt(text, 16) : Number(BigInt(`0x${text}`) & 0xffffffffn);
}

/** Split an image into tokens, matching `parseRleHex`'s whitespace rules. */
function tokenize(text: string): string[] {
  const trimmed = text.trim();
  return trimmed === "" ? [] : trimmed.split(/\s+/);
}

/** Parse one token, bounding the expansion exactly like `parseRleHex` does. */
function parseToken(
  token: string,
  maxWords: number,
  used: number,
): { count: number; value: number } {
  const run = RUN.exec(token);
  if (run !== null) {
    const count = Number(run[1]);
    if (!Number.isFinite(count) || count < 1) {
      throw new Error(`rle-hex: bad run count in "${token}"`);
    }
    if (count > maxWords - used) {
      throw new Error(`rle-hex: image exceeds ${maxWords} words`);
    }
    return { count, value: parseWord(run[2]) };
  }
  if (!WORD.test(token)) throw new Error(`rle-hex: bad token "${token}"`);
  if (used + 1 > maxWords) throw new Error(`rle-hex: image exceeds ${maxWords} words`);
  return { count: 1, value: parseWord(token) };
}

export class MemoryImage {
  readonly depth: number;
  readonly words: Uint32Array;
  /** 1 = this address has a defined word (including an explicit zero). */
  readonly defined: Uint8Array;
  private readonly mask: number;
  private lastDefined = -1;
  private setCount = 0;

  private constructor(depth: number, bitsize: number) {
    // Match the engine's hard cap: a malformed file must not make the editor
    // allocate an address space larger than MAX_MEM_DEPTH.
    const requested = Number.isFinite(depth) ? Math.floor(depth) : 1;
    this.depth = Math.max(1, Math.min(MAX_MEMORY_WORDS, requested));
    const bits = Number.isFinite(bitsize) ? Math.floor(bitsize) : 1;
    this.mask = maskFor(Math.max(1, Math.min(32, bits)));
    this.words = new Uint32Array(this.depth);
    this.defined = new Uint8Array(this.depth);
  }

  /** An empty image (all words unset). */
  static empty(depth: number, bitsize: number): MemoryImage {
    return new MemoryImage(depth, bitsize);
  }

  /**
   * Parse an rle-hex image. Throws the same errors as `parseRleHex` when the
   * text is malformed or expands past `depth`; callers that render a malformed
   * document can catch and fall back to `empty`.
   */
  static parse(text: string | null, depth: number, bitsize: number): MemoryImage {
    const image = new MemoryImage(depth, bitsize);
    if (text === null || text.trim() === "") return image;
    const tokens = tokenize(text);
    let used = 0;
    for (const token of tokens) {
      const { count, value } = parseToken(token, image.depth, used);
      const word = (value & image.mask) >>> 0;
      image.words.fill(word, used, used + count);
      image.defined.fill(1, used, used + count);
      used += count;
    }
    image.setCount = used;
    image.lastDefined = used - 1;
    return image;
  }

  /** Number of defined words (explicit zeros included). */
  get definedCount(): number {
    return this.setCount;
  }

  /** The word at `addr`, or undefined when it was never set. */
  wordAt(addr: number): number | undefined {
    if (!Number.isInteger(addr) || addr < 0 || addr >= this.depth) return undefined;
    return this.defined[addr] === 1 ? this.words[addr] : undefined;
  }

  /** Set one word, or clear it with `undefined`. */
  set(addr: number, value: number | undefined): void {
    if (!Number.isInteger(addr) || addr < 0 || addr >= this.depth) return;
    if (value === undefined) {
      if (this.defined[addr] === 0) return;
      this.defined[addr] = 0;
      this.words[addr] = 0;
      this.setCount--;
      if (addr === this.lastDefined) this.recomputeLastDefined();
      return;
    }
    const word = (value & this.mask) >>> 0;
    if (this.defined[addr] === 0) {
      this.defined[addr] = 1;
      this.setCount++;
    }
    this.words[addr] = word;
    if (addr > this.lastDefined) this.lastDefined = addr;
  }

  /** Clear every word (`Clear all`). */
  clear(): void {
    this.words.fill(0);
    this.defined.fill(0);
    this.setCount = 0;
    this.lastDefined = -1;
  }

  /**
   * Paste words starting at `start`. The whole pasted image is validated
   * before anything is written; a valid image that runs past the end writes
   * the part that fits and reports `take < total`.
   */
  paste(text: string, start: number): PasteResult {
    const tokens = tokenize(text);
    if (tokens.length === 0) return { total: 0, take: 0, error: null };

    // Pass 1: validate the entire input so a malformed paste cannot leave a
    // partial write behind.
    let total = 0;
    try {
      for (const token of tokens) {
        const { count } = parseToken(token, this.depth, total);
        total += count;
      }
    } catch (err) {
      return { total: 0, take: 0, error: err instanceof Error ? err.message : String(err) };
    }

    // A paste at (or past) the end has no writable word: report `take: 0`
    // rather than silently overwriting the last word.
    const from = Math.max(0, Math.floor(start));
    if (from >= this.depth) return { total, take: 0, error: null };
    const limit = this.depth - from;
    const take = Math.min(total, limit);

    // Pass 2: write the clipped portion. `pos` is the offset within the pasted
    // image; addresses are `from + pos`.
    let pos = 0;
    for (const token of tokens) {
      const { count, value } = parseToken(token, this.depth, pos);
      const word = (value & this.mask) >>> 0;
      const writeFrom = Math.max(pos, 0);
      const writeTo = Math.min(pos + count, limit);
      if (writeTo > writeFrom) {
        const addrFrom = from + writeFrom;
        const addrTo = from + writeTo;
        let added = 0;
        for (let addr = addrFrom; addr < addrTo; addr++) {
          if (this.defined[addr] === 0) added++;
        }
        this.words.fill(word, addrFrom, addrTo);
        this.defined.fill(1, addrFrom, addrTo);
        this.setCount += added;
        if (addrTo - 1 > this.lastDefined) this.lastDefined = addrTo - 1;
      }
      pos += count;
    }
    return { total, take, error: null };
  }

  /**
   * Canonical rle-hex for the image, matching `encodeRleHex` over the dialog's
   * old representation: words 0..lastDefined, with unset holes encoded as zero.
   * Null when nothing is set (the `attrs.contents: null` case).
   */
  encode(hexWidth: number): string | null {
    if (this.lastDefined < 0) return null;
    const width = Math.max(1, Math.round(hexWidth));
    const hex = (word: number): string => (word >>> 0).toString(16).padStart(width, "0");
    const valueAt = (addr: number): number => (this.defined[addr] === 1 ? this.words[addr] : 0);
    const tokens: string[] = [];
    let i = 0;
    while (i <= this.lastDefined) {
      const value = valueAt(i);
      let run = 1;
      while (i + run <= this.lastDefined && valueAt(i + run) === value) run++;
      tokens.push(run >= 2 ? `${run}-${hex(value)}` : hex(value));
      i += run;
    }
    return tokens.join(" ");
  }

  private recomputeLastDefined(): void {
    let i = this.lastDefined;
    while (i >= 0 && this.defined[i] === 0) i--;
    this.lastDefined = i;
  }
}
