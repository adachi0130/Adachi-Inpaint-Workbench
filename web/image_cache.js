// Bounded cache of comparison images keyed by the server's content digest.
// Two descriptors carrying the same digest are the same pixels, so a repeated
// image reuses its downloaded blob and decoded bitmap instead of being fetched
// and decoded again. The picker hands out one fresh key per generation, which
// is why the digest — not the filename — is the cache identity.
export const DEFAULT_IMAGE_CACHE_BUDGET = 96 * 1024 * 1024;

export class ImageCache {
    constructor({budget = DEFAULT_IMAGE_CACHE_BUDGET, maxEntries = 12, revoke = url => URL.revokeObjectURL?.(url)} = {}) {
        this.budget = Math.max(1, Number(budget) || DEFAULT_IMAGE_CACHE_BUDGET);
        this.maxEntries = Math.max(1, Number(maxEntries) || 12);
        this.revoke = revoke;
        this.entries = new Map();
        this.bytes = 0;
    }

    get(digest) {
        const entry = digest ? this.entries.get(digest) : null;
        if (!entry) return null;
        // Refresh LRU order.
        this.entries.delete(digest);
        this.entries.set(digest, entry);
        return entry;
    }

    // Takes ownership of the object URL. Returns null when the entry is too
    // large to retain; the caller then keeps ownership of the URL.
    set(digest, {blob, image, url}) {
        if (!digest || !image) return null;
        const width = image.naturalWidth || image.width || 0;
        const height = image.naturalHeight || image.height || 0;
        const size = (blob?.size || 0) + width * height * 4;
        if (!width || !height || size > this.budget) return null;
        const existing = this.entries.get(digest);
        // Never replace a bitmap another view is currently presenting.
        if (existing?.pins) return existing;
        if (existing) this._drop(digest, existing.url !== url);
        const entry = {blob: blob || null, image, url, size, pins: 0};
        this.entries.set(digest, entry);
        this.bytes += size;
        this._evict();
        return this.entries.get(digest) || null;
    }

    // Drop an entry that no view is presenting so a manual reload fetches
    // fresh bytes instead of reusing a suspicious cached decode. Entries
    // another view still holds stay; returns whether the entry was dropped.
    invalidate(digest) {
        const entry = digest ? this.entries.get(digest) : null;
        if (!entry || entry.pins) return false;
        this._drop(digest);
        return true;
    }

    pin(digest) {
        const entry = digest ? this.entries.get(digest) : null;
        if (entry) entry.pins += 1;
    }

    unpin(digest) {
        const entry = digest ? this.entries.get(digest) : null;
        if (entry) entry.pins = Math.max(0, entry.pins - 1);
    }

    _drop(digest, release = true) {
        const entry = this.entries.get(digest);
        if (!entry) return;
        this.entries.delete(digest);
        this.bytes -= entry.size;
        if (release && !entry.pins) this.revoke(entry.url);
    }

    _evict() {
        while (this.entries.size > this.maxEntries || this.bytes > this.budget) {
            let victim = null;
            for (const [digest, entry] of this.entries) {
                if (!entry.pins) { victim = digest; break; }
            }
            if (victim === null) return;
            this._drop(victim);
        }
    }
}

// One cache shared by every comparison view: the same original appears in the
// node and in the standalone workbench and should decode once.
export const IMAGE_CACHE = new ImageCache();
