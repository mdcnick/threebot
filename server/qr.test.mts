import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeQr, reedSolomon, renderQrHalfBlocks, terminalQr } from "./qr.mts";

// The encoder's output was checked against a reference decoder (zxing-cpp) for every mask, both
// error-correction levels and versions 1–10, including symbols with damaged modules that only the
// error correction can recover. These tests pin the parts a regression would most likely break.

test("Reed–Solomon matches the standard's worked example (HELLO WORLD, 1-M)", () => {
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(reedSolomon(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test("the smallest version that fits is used", () => {
  const sizes = (text: string, ecc: "L" | "M" = "L") => encodeQr(text, { ecc }).length;
  assert.equal(sizes("HELLO"), 21); // version 1
  assert.equal(sizes("x".repeat(17)), 21); // 17 bytes is version 1-L's limit
  assert.equal(sizes("x".repeat(18)), 25);
  assert.equal(sizes("https://quiet-river-sunny-meadow.trycloudflare.com"), 29); // 50 bytes: version 3 (holds 53)
  assert.equal(sizes("x".repeat(271)), 57); // version 10-L's limit
  assert.throws(() => encodeQr("x".repeat(272)), /Too long/);
  assert.equal(sizes("x".repeat(14), "M"), 21);
  assert.equal(sizes("x".repeat(15), "M"), 25);
});

test("finder, timing and dark-module patterns sit where scanners look for them", () => {
  const m = encodeQr("https://example.trycloudflare.com");
  const n = m.length;
  const finder = ["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"];
  const block = (x0: number, y0: number) => finder.map((_, y) => m[y0 + y].slice(x0, x0 + 7).map((d) => (d ? "1" : "0")).join(""));
  assert.deepEqual(block(0, 0), finder);
  assert.deepEqual(block(n - 7, 0), finder);
  assert.deepEqual(block(0, n - 7), finder);
  for (let i = 8; i < n - 8; i += 1) {
    assert.equal(m[6][i], i % 2 === 0, `timing row at ${i}`);
    assert.equal(m[i][6], i % 2 === 0, `timing column at ${i}`);
  }
  assert.equal(m[n - 8][8], true, "dark module");
});

test("both copies of the format information agree and carry a valid BCH code", () => {
  for (const mask of [0, 3, 7]) {
    const m = encodeQr("threebot", { mask, ecc: "M" });
    const n = m.length;
    const bit = (b: boolean, i: number) => (b ? 1 << i : 0);
    let first = 0, second = 0;
    for (let i = 0; i <= 5; i += 1) first |= bit(m[i][8], i);
    first |= bit(m[7][8], 6) | bit(m[8][8], 7) | bit(m[8][7], 8);
    for (let i = 9; i < 15; i += 1) first |= bit(m[8][14 - i], i);
    for (let i = 0; i < 8; i += 1) second |= bit(m[8][n - 1 - i], i);
    for (let i = 8; i < 15; i += 1) second |= bit(m[n - 15 + i][8], i);
    assert.equal(first, second);
    const raw = first ^ 0x5412;
    assert.equal(raw >>> 10, (0 << 3) | mask, "level M (00) and the mask");
    let rem = raw >>> 10;
    for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    assert.equal(raw & 0x3ff, rem & 0x3ff);
  }
});

test("rendering uses two module rows per line, a quiet zone and an explicit white background", () => {
  const m = encodeQr("HELLO");
  const plain = renderQrHalfBlocks(m, { color: false, quiet: 2 }).split("\n");
  assert.equal(plain.length, Math.ceil((21 + 4) / 2));
  assert.ok(plain.every((line) => [...line].length === 25));
  // The quiet zone is light, drawn as full blocks for a light-on-dark terminal.
  assert.equal(plain[0], "█".repeat(25));
  const colored = terminalQr("HELLO").split("\n");
  assert.ok(colored.every((line) => line.startsWith("\x1b[30;107m") && line.endsWith("\x1b[0m")));
  assert.throws(() => encodeQr("x", { mask: 8 }), /mask/);
});
