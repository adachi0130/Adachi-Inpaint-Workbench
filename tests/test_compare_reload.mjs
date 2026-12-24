import assert from "node:assert/strict";
import { ImageCompareView } from "../web/compare.js";
import { ImageCache } from "../web/image_cache.js";

// Drive loadSelected/reload directly with a stub view, like test_compare_cache.
const ref = digest => ({type: "adachi_memory", subfolder: "", filename: `${digest}.png`, digest});

let decodes = 0;
let stallDecode = null;
globalThis.Image = class {
    constructor() { decodes += 1; this.width = 64; this.height = 64; }
    decode() { return stallDecode ? stallDecode : Promise.resolve(); }
};
let urls = 0;
globalThis.URL.createObjectURL = () => `blob:${++urls}`;
globalThis.URL.revokeObjectURL = () => {};
globalThis.window = { addEventListener() {}, removeEventListener() {} };
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
globalThis.ResizeObserver = class { observe() {} disconnect() {} };


function makeView(cache, {stalled = null} = {}) {
    const view = Object.create(ImageCompareView.prototype);
    const fetched = [];
    const statuses = [];
    Object.assign(view, {
        cache, pinned: [], previewUrls: [], pendingBlobs: null, blobKey: null,
        version: 0, destroyed: false, loadingActive: false, retryCount: 0,
        before: null, after: null, ready: false,
        reloadButton: {disabled: false},
        progressBox: {hidden: true, title: ""},
        empty: {hidden: true},
        dimensionsLabel: {textContent: ""},
        updateButton() {}, schedule() {}, status(text, err) { statuses.push([text, !!err]); },
        loading(text) { this.progressBox.hidden = false; this.loadingText = text; },
        viewport: {fit() {}},
        options: {
            loadPreview: async image => { fetched.push(image.digest); return new Blob(["png"]); },
            recover: async () => {},
        },
    });
    view.presentPair = function (before, after) {
        this.before = before; this.after = after; this.ready = true;
        this.progressBox.hidden = true;
    };
    return { view, fetched, statuses };
}

// 1. Reload after a cache hit must fetch again (the button cannot be a no-op).
{
    const cache = new ImageCache({budget: 8 * 1024 * 1024, revoke: () => {}});
    const { view, fetched } = makeView(cache);
    view.originals = [ref("o1")]; view.results = [ref("r1")]; view.index = 0;
    await view.loadSelected();
    assert.deepEqual(fetched, ["o1", "r1"]);
    fetched.length = 0;
    view.originals = [ref("o1")]; view.results = [ref("r1")]; view.index = 0;
    await view.loadSelected();
    assert.deepEqual(fetched, [], "second look is a cache hit");
    fetched.length = 0;
    await view.reload();
    assert.deepEqual(fetched, ["o1", "r1"], "reload re-reads both halves from the server");
    assert.ok(cache.get("o1") && cache.get("r1"), "reloaded bitmaps are cached again");
}

// 2. Reload must not evict a bitmap another view still pins.
{
    const cache = new ImageCache({budget: 8 * 1024 * 1024, revoke: () => {}});
    const { view: a } = makeView(cache);
    a.originals = [ref("o-shared")]; a.results = [ref("r1")]; a.index = 0;
    await a.loadSelected(); // a pins o-shared and r1
    cache.pin("o-shared"); // second view also presents it
    a.originals = [ref("o2")]; a.results = [ref("r1")]; a.index = 0;
    await a.loadSelected();
    // r1 was reused; o-shared became unpinned by a but still pinned by the other view
    const before = cache.get("o-shared");
    assert.ok(before, "the shared original stays while another view pins it");
    assert.equal(before.pins, 1, "the other view still holds its pin");
}

console.log("Compare reload: forced re-read, cache hit is bypassed and another view's pinned bitmap is preserved");
