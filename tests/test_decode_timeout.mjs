import assert from "node:assert/strict";
import { ImageCompareView } from "../web/compare.js";
import { ImageCache } from "../web/image_cache.js";
import { decodePreview } from "../web/preview_images.js";

// A decode that never settles must not leave the comparison stuck on
// "Decoding comparison images…": the per-attempt watchdog aborts it and retries.
const ref = digest => ({type: "adachi_memory", subfolder: "", filename: `${digest}.png`, digest});

let decodeCalls = 0;
let hangUntil = 1; // decode hangs for the first N calls, then succeeds.
globalThis.Image = class {
    constructor() { this.width = 64; this.height = 64; }
    decode() {
        decodeCalls += 1;
        if (decodeCalls <= hangUntil) return new Promise(() => {});
        return Promise.resolve();
    }
};
globalThis.URL.createObjectURL = () => "blob:x";
globalThis.URL.revokeObjectURL = () => {};
globalThis.window = { addEventListener() {}, removeEventListener() {} };
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};
globalThis.ResizeObserver = class { observe() {} disconnect() {} };

// 1. decodePreview itself times out rather than hanging on a stalled decoder.
{
    const blob = new Blob(["png"]);
    await assert.rejects(
        decodePreview(blob, new AbortController().signal, {timeoutMs: 20}),
        /timed out/,
        "a stalled image decode rejects after the decode timeout",
    );
}

// 2. The view watchdog retries a stalled attempt and still succeeds once the
//    decoder recovers (single attempt hangs; next attempt resolves).
{
    const cache = new ImageCache({budget: 8 * 1024 * 1024, revoke: () => {}});
    const view = Object.create(ImageCompareView.prototype);
    const progress = [];
    Object.assign(view, {
        cache, pinned: [], previewUrls: [], pendingBlobs: null, blobKey: null,
        version: 0, destroyed: false, loadingActive: false, retryCount: 0,
        before: null, after: null, ready: false, attemptTimeoutMs: 60,
        reloadButton: {disabled: false},
        progressBox: {hidden: true, title: ""},
        empty: {hidden: true},
        dimensionsLabel: {textContent: ""},
        updateButton() {}, schedule() {}, status() {},
        loading(text) { this.progressBox.hidden = false; progress.push(text); },
        viewport: {fit() {}},
        options: {loadPreview: async () => new Blob(["png"])},
    });
    view.presentPair = function (before, after) {
        this.before = before; this.after = after; this.ready = true;
        this.progressBox.hidden = true;
    };
    decodeCalls = 0; hangUntil = 1;
    view.originals = [ref("o-watch")]; view.results = [ref("r-watch")]; view.index = 0;
    // Retry backoff is 1s for attempt 2; keep test bounded by racing a guard.
    const started = Date.now();
    await Promise.race([
        view.loadSelected(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("watchdog did not recover")), 4000)),
    ]);
    assert.ok(Date.now() - started < 4000, "a stalled decode does not hang the load");
    assert.equal(view.ready, true, "the retry after the stalled attempt presents the pair");
    assert.ok(decodeCalls >= 2, "the stalled attempt was abandoned and retried");
    assert.ok(progress.some(t => /Retrying comparison images/.test(t)), "the retry is visible in the progress box");
}

console.log("Decode timeout: stalled decoder aborts, retries and recovers instead of hanging");
