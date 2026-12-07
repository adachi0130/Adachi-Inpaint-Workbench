"""Bounded in-memory comparison PNGs. No preview is written to disk."""

from collections import OrderedDict
import hashlib
import secrets
import threading

DEFAULT_MEMORY_MIB = 512


def _limit():
    return DEFAULT_MEMORY_MIB * 1024 * 1024


class PreviewStore:
    def __init__(self, limit=None, max_batches=512):
        self.limit = _limit() if limit is None else limit
        self.max_batches = max(1, int(max_batches))
        self.nonce = secrets.token_hex(12)
        self.epoch = 0
        self.size = 0
        self.groups = OrderedDict()
        self.keys = {}
        self.latest = {}
        self.lock = threading.RLock()

    def fingerprint(self):
        with self.lock:
            return f"{self.nonce}:{self.epoch}"

    def put_batch(self, images, owner):
        """Atomically retain a whole comparison batch, or explicitly reject it."""
        if not images or any(not image for image in images):
            raise ValueError("The comparison batch must contain nonempty images.")
        total = sum(len(image) for image in images)
        if total > self.limit:
            raise ValueError(f"The comparison batch exceeds the {self.limit // (1024 * 1024)} MiB in-memory preview limit. Reduce the batch size.")
        digest = hashlib.sha256()
        for image in images:
            digest.update(len(image).to_bytes(8, "big")); digest.update(image)
        signature = digest.digest()
        owner = str(owner)
        with self.lock:
            before = self.epoch
            last = self.latest.get(owner)
            # Cache fingerprinting happens before execution. If eviction of an
            # unrelated or older batch caused a rerun but pixels are unchanged,
            # keep the existing descriptors and let the fingerprint stabilise.
            if last and last[1] != before and last[0] in self.groups:
                group = self.groups[last[0]]
                if group["signature"] == signature:
                    self.groups.move_to_end(last[0])
                    self.latest[owner] = (last[0], before)
                    return list(group["descriptors"])
            while self.groups and (self.size + total > self.limit or len(self.groups) >= self.max_batches):
                group_id, group = self.groups.popitem(last=False)
                self.size -= group["size"]
                for key in group["keys"]:
                    self.keys.pop(key, None)
                if self.latest.get(group["owner"], (None,))[0] == group_id:
                    self.latest.pop(group["owner"], None)
                self.epoch += 1
            group_id = secrets.token_urlsafe(24)
            keys = [secrets.token_urlsafe(24) for _ in images]
            # Each descriptor carries the content digest of its own PNG bytes.
            # Descriptors get a fresh filename on every batch, so the browser
            # cannot recognise a repeated image by name; the digest lets it
            # reuse a downloaded blob and its decoded bitmap across rounds.
            descriptors = [
                {"type": "adachi_memory", "subfolder": "", "filename": key + ".png",
                 "digest": hashlib.sha256(image).hexdigest()[:32]}
                for key, image in zip(keys, images)
            ]
            self.groups[group_id] = {"owner": owner, "size": total, "keys": keys, "signature": signature, "descriptors": descriptors}
            for key, image in zip(keys, images):
                self.keys[key] = (group_id, image)
            self.size += total
            self.latest[owner] = (group_id, before)
            return list(descriptors)

    def get(self, key):
        with self.lock:
            found = self.keys.get(key)
            if not found:
                return None
            self.groups.move_to_end(found[0])
            return found[1]

    def materialize(self, key, directory, name):
        """Write one retained preview into an input subdirectory.

        The bytes are already the finished PNG, so adopting a result no longer
        needs the browser to download it, re-upload it and read it back. Only a
        server-generated filename is used; the caller never supplies a path.
        """
        data = self.get(key)
        if data is None:
            return None
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / name
        temporary = target.with_suffix(target.suffix + ".part")
        temporary.write_bytes(data)
        temporary.replace(target)
        return target


PREVIEWS = PreviewStore()
