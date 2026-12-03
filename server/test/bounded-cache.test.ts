import assert from "node:assert/strict";
import test from "node:test";

import { BoundedCache } from "../src/boundedCache.js";

test("the bounded cache evicts the least recently read entry first", () => {
  const cache = new BoundedCache<string, string>({ maxEntries: 2 });
  cache.set("a", "one");
  cache.set("b", "two");
  assert.equal(cache.get("a"), "one");
  cache.set("c", "three");
  assert.deepEqual(cache.keys(), ["a", "c"]);
  assert.equal(cache.get("b"), undefined);
});

test("a byte budget evicts deterministic oldest entries and keeps the newest", () => {
  const cache = new BoundedCache<string, string>({
    maxEntries: 8,
    maxBytes: 10,
    sizeOf: (value) => Buffer.byteLength(value, "utf8"),
  });
  cache.set("a", "12345");
  cache.set("b", "67890");
  assert.equal(cache.byteSize, 10);
  cache.set("c", "abcde");
  assert.deepEqual(cache.keys(), ["b", "c"]);
  assert.equal(cache.byteSize, 10);

  cache.set("huge", "x".repeat(50));
  assert.deepEqual(cache.keys(), ["huge"]);
  assert.ok(cache.byteSize > 10, "one oversized value stays addressable");
});

test("delete, clear and repeated set keep the byte count consistent", () => {
  const cache = new BoundedCache<string, string>({
    maxEntries: 4,
    maxBytes: 100,
    sizeOf: (value) => Buffer.byteLength(value, "utf8"),
  });
  cache.set("a", "12345");
  cache.set("a", "123");
  assert.equal(cache.byteSize, 3);
  cache.delete("a");
  assert.equal(cache.byteSize, 0);
  cache.set("b", "1234");
  cache.clear();
  assert.equal(cache.size, 0);
  assert.equal(cache.byteSize, 0);
});
