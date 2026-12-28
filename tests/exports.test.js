import assert from "node:assert/strict";
import test from "node:test";
import {decodeBase64, textDataUrl} from "../formats.js";

test("text downloads preserve UTF-8 across base64 chunks and repair malformed Unicode", () => {
  const text = `${"€".repeat(11000)}\nPříliš žluťoučký kůň 😀\ud800`;
  const url = textDataUrl(text, "text/plain");
  assert.ok(url.startsWith("data:text/plain;charset=utf-8;base64,"));
  assert.equal(Buffer.from(url.split(",")[1], "base64").toString("utf8"), text.toWellFormed());
});

test("archive decoding preserves binary bytes and every padding length", () => {
  for (const length of [0, 32767, 32768, 32769]) {
    const bytes = Uint8Array.from({length}, (_, index) => index & 255);
    assert.deepEqual(decodeBase64(Buffer.from(bytes).toString("base64")), bytes);
  }
  assert.throws(() => decodeBase64("!invalid!"));
});
