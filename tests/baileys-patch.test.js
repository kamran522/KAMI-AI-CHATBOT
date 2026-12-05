"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { patchSource } = require("../scripts/patch-baileys");

test("offline=0 is live, actual offline flags remain history, and patch is idempotent", () => {
  const original = "((node) => [!!node.attrs.offline, node.attrs.offline ? 'append' : 'notify'])";
  const patched = patchSource(original);
  assert.equal(patchSource(patched), patched);
  const classify = vm.runInThisContext(patched);
  assert.deepEqual(classify({ attrs: { offline: "0" } }), [false, "notify"]);
  assert.deepEqual(classify({ attrs: {} }), [false, "notify"]);
  assert.deepEqual(classify({ attrs: { offline: "1" } }), [true, "append"]);
  assert.deepEqual(classify({ attrs: { offline: "2" } }), [true, "append"]);
});

test("unexpected dependency source layout fails instead of guessing", () => {
  assert.throws(() => patchSource("unrecognized code"), /Unexpected Baileys source layout/);
});
