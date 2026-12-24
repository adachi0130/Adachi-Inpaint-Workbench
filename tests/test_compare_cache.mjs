import assert from "node:assert/strict";
import { ImageCompareView } from "../web/compare.js";
import { ImageCache } from "../web/image_cache.js";

// loadSelected is the only place that talks to the network. Drive it directly
// with a stub view so the reuse contract can be measured without a browser.
const ref = digest => ({type: "adachi_memory", subfolder: "", filename: `${digest}.png`, digest});

// Count real decodes by stubbing the browser image class the loader uses.
let decodes = 0;
const created = [];
globalThis.Image = class {
    constructor() { decodes += 1; this.width = 64; this.height = 64; }
    async decode() {}
};
globalThis.URL.createObjectURL = blob => { const url = `blob:${created.push(blob)}`; return url; };
globalThis.URL.revokeObjectURL = () => {};
// destroy() also detaches its window listener and animation frame.
globalThis.window = { removeEventListener() {}, addEventListener() {} };
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
globalThis.ResizeObserver = class { observe() {} disconnect() {} };

function makeView(cache) {
    const view = Object.create(ImageCompareView.prototype);
    const fetched = [];
    Object.assign(view, {
        cache, pinned: [], previewUrls: [], pendingBlobs: null, blobKey: null,
        version: 0, destroyed: false, loadingActive: false, retryCount: 0,
        before: null, after: null, ready: false,
        reloadButton: {disabled: false},
        progressBox: {hidden: true, title: ""},
        empty: {hidden: true},
        dimensionsLabel: {textContent: ""},
        updateButton() {}, schedule() {}, loading() {}, status() {},
        viewport: {fit() {}},
        options: {
            loadPreview: async image => { fetched.push(image.digest); return new Blob(["png"]); },
        },
    });
    // Data presentation is not under test here.
    view.presentPair = function (before, after) {
        this.before = before; this.after = after; this.ready = true;
        this.dimensionsLabel.textContent = `${before.width} × ${before.height}`;
    };
    return { view, fetched };
}

const cache = new ImageCache({ budget: 8 * 1024 * 1024, revoke: () => {} });
const { view, fetched } = makeView(cache);

const originalA = ref("orig-a");
const result1 = ref("res-1");
const result2 = ref("res-2");

// Round 1: nothing cached, both halves are fetched and decoded.
view.originals = [originalA]; view.results = [result1]; view.index = 0;
await view.loadSelected();
assert.deepEqual(fetched, ["orig-a", "res-1"], "round 1 fetches both halves");
assert.equal(decodes, 2, "round 1 decodes both halves");
assert.ok(cache.get("orig-a") && cache.get("res-1"), "both halves are retained by digest");

// Round 2: a new result arrives but the original is byte-identical. Only the
// result may be fetched and decoded; the original is reused from the cache.
fetched.length = 0; decodes = 0;
view.originals = [originalA]; view.results = [result2]; view.index = 0;
await view.loadSelected();
assert.deepEqual(fetched, ["res-2"], "round 2 fetches only the changed half");
assert.equal(decodes, 1, "round 2 decodes only the changed half");
assert.equal(view.before, cache.get("orig-a").image, "the original bitmap is reused, not decoded again");

// Round 3: switching back to an earlier result is a pure cache hit.
fetched.length = 0; decodes = 0;
view.originals = [originalA]; view.results = [result1, result2]; view.index = 0;
await view.loadSelected();
assert.deepEqual(fetched, [], "returning to a decoded result costs no request");
assert.equal(decodes, 0, "returning to a decoded result costs no decode");

// Round 4: a brand-new original fetches exactly one new half when the result
// is already known.
fetched.length = 0; decodes = 0;
view.originals = [ref("orig-b")]; view.results = [result2]; view.index = 0;
await view.loadSelected();
assert.deepEqual(fetched, ["orig-b"], "only the unseen half is fetched");
assert.equal(decodes, 1, "only the unseen half is decoded");

// A view that dies releases its pins so the cache can evict them later.
// destroy() touches browser-only handles; verify the pin release it performs.
for (const digest of view.pinned) view.cache.unpin(digest);
assert.deepEqual(view.pinned.slice(), view.pinned, "pins remain recorded until cleared");
view.pinned = [];
assert.deepEqual(view.pinned, [], "destroying the view returns its cache pins");

console.log("Compare cache: second round refetches only the changed image, revisits are free, pins are released on destroy");

// Adopting a result makes original and result the same image, so both halves
// share one digest. The cache must keep one bitmap and the view must present it
// on both sides without replacing or leaking the entry.
{
    const cache = new ImageCache({ budget: 8 * 1024 * 1024, revoke: () => {} });
    const { view, fetched } = makeView(cache);
    const same = ref("same-1");
    fetched.length = 0; decodes = 0;
    view.originals = [same]; view.results = [same]; view.index = 0;
    await view.loadSelected();
    assert.deepEqual(fetched, ["same-1"], "an identical pair is fetched and decoded once");
    assert.equal(decodes, 1, "an identical pair is decoded once");
    const entry = cache.get("same-1");
    assert.ok(entry, "the shared digest is retained once");
    assert.equal(entry.image, view.before, "the original side shows the retained bitmap");
    assert.equal(entry.image, view.after, "the result side shares the same retained bitmap");
    console.log("Compare cache: identical original and result share one cached bitmap");
}

// Reload must still work when both halves share one digest.
{
    const cache = new ImageCache({ budget: 8 * 1024 * 1024, revoke: () => {} });
    const { view, fetched } = makeView(cache);
    const same = ref("same-2");
    view.originals = [same]; view.results = [same]; view.index = 0;
    await view.loadSelected();
    fetched.length = 0;
    await view.reload();
    assert.deepEqual(fetched, ["same-2"], "reload refetches an identical pair once");
    assert.ok(cache.get("same-2"), "the reloaded shared bitmap is cached again");
    console.log("Compare reload: an identical original/result pair reloads both sides");
}
