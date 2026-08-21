import assert from "node:assert/strict";
import test from "node:test";
import { keyboardFromHex } from "../src/keyboard.mjs";

test("builds a 6 by 8 rich keyboard", () => {
  const keyboard = keyboardFromHex("000000000001");
  assert.equal(keyboard.length, 6);
  assert.ok(keyboard.every((row) => row.length === 8));
  assert.equal(keyboard[0][0].style, "primary");
  assert.equal(keyboard[0][1].style, undefined);
});
