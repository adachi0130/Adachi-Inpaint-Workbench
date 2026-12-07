import assert from "node:assert/strict";
import { ImageCache, DEFAULT_IMAGE_CACHE_BUDGET } from "../web/image_cache.js";
import { loadPreviewPair } from "../web/preview_images.js";

// A tiny stand-in for a decoded bitmap: only the natural size matters here.
const bitmap = (width = 100, height = 100) => ({naturalWidth: width, naturalHeight: height, width, height});

const revoked = [];
const cache = new ImageCache({budget: 1024 * 1024, revoke: url => revoked.push(url)});

// 1. A stored entry is returned for its digest and moves to the LRU tail.
const first = cache.set("digest-a", {blob: {size: 1000}, image: bitmap(), url: "blob:a"});
assert.equal(first.image.width, 100);
assert.equal(cache.get("digest-a"), first, "same digest returns the same decoded bitmap");
assert.equal(cache.get("missing"), null, "unknown digests miss");

// 2. An entry too large for the budget is refused, so the caller keeps its URL.
const refused = cache.set("huge", {blob: {size: 2048 * 1024}, image: bitmap(512, 512), url: "blob:huge"});
assert.equal(refused, null, "oversized entries are not retained");
assert.ok(!revoked.includes("blob:huge"), "the cache never revokes a URL it refused");

// 3. A pinned entry is not replaced or evicted while a view presents it.
cache.pin("digest-a");
cache.set("digest-a", {blob: {size: 1000}, image: bitmap(), url: "blob:a2"});
assert.equal(cache.get("digest-a").url, "blob:a", "a pinned bitmap is not swapped underneath its view");
cache.unpin("digest-a");
const replaced = cache.set("digest-a", {blob: {size: 1000}, image: bitmap(120, 120), url: "blob:a2"});
assert.equal(replaced.image.width, 120, "after unpinning the newer bitmap is adopted");
assert.ok(revoked.includes("blob:a"), "the replaced bitmap's URL is released");

// 4. LRU eviction walks oldest-first and releases those object URLs.
const small = new ImageCache({budget: 10 * 100 * 100 * 4, maxEntries: 2, revoke: url => revoked.push(url)});
small.set("one", {blob: {size: 1}, image: bitmap(), url: "blob:1"});
small.set("two", {blob: {size: 1}, image: bitmap(), url: "blob:2"});
small.get("one"); // one becomes most recently used
small.set("three", {blob: {size: 1}, image: bitmap(), url: "blob:3"});
assert.equal(small.get("two"), null, "the least recently used entry is evicted");
assert.ok(small.get("one") && small.get("three"), "recently used entries survive");
assert.ok(revoked.includes("blob:2"), "an evicted entry releases its URL");

// 5. Replacing the whole view does not leak: entries are keyed by content, not
//    by generation filename, so the same original survives a new round.
const round = new ImageCache({budget: DEFAULT_IMAGE_CACHE_BUDGET, revoke: url => revoked.push(url)});
round.set("original-digest", {blob: {size: 10}, image: bitmap(), url: "blob:o"});
round.set("result-digest-1", {blob: {size: 10}, image: bitmap(), url: "blob:r1"});
assert.ok(round.get("original-digest"), "the original stays available for the next round");
round.set("result-digest-2", {blob: {size: 10}, image: bitmap(), url: "blob:r2"});
assert.ok(round.get("original-digest") && round.get("result-digest-1"), "previously decoded results remain cached");

// 6. A half already decoded is borrowed by loadPreviewPair: no fetch, no decode.
let reads = 0, decodes = 0, released = [];
const borrowed = await loadPreviewPair(["a", "b"], {
    cached: [null, null],
    resolved: [{image: bitmap(), url: "blob:shared"}, null],
    signal: new AbortController().signal,
    loadPreview: async () => { reads += 1; return {size: 4}; },
    decode: async () => { decodes += 1; return {image: bitmap(), url: "blob:new"}; },
    revoke: url => released.push(url),
});
assert.equal(reads, 1, "only the missing half is fetched");
assert.equal(decodes, 1, "only the missing half is decoded");
assert.equal(borrowed[0].borrowed, true, "the cached half is borrowed, not owned");
assert.equal(borrowed[1].borrowed, undefined, "the freshly decoded half is owned");
assert.deepEqual(released, [], "nothing is released on success");

// 7. On failure a borrowed URL is never revoked by the failing pair.
let failedReads = 0;
await assert.rejects(loadPreviewPair(["a", "b"], {
    cached: [null, null],
    resolved: [{image: bitmap(), url: "blob:shared"}, null],
    signal: new AbortController().signal,
    loadPreview: async () => { failedReads += 1; throw Object.assign(Error("gone"), {status: 410}); },
    decode: async () => ({image: bitmap(), url: "blob:own"}),
    revoke: url => released.push(url),
}), /gone/);
assert.equal(failedReads, 1, "a failing half aborts the other read");
assert.deepEqual(released, [], "a failed pair never revokes a URL it merely borrowed");

console.log("Image cache: content-keyed reuse, pinned entries, LRU eviction, borrowed halves and failure cleanup pass");
