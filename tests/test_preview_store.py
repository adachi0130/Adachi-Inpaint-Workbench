import unittest
from preview_store import PreviewStore


def key(descriptor):
    return descriptor["filename"][:-4]


class PreviewStoreTests(unittest.TestCase):
    def test_tiny_batches_have_a_metadata_budget_and_empty_batches_are_atomic(self):
        store = PreviewStore(1024 * 1024, max_batches=2)
        first = store.put_batch([b"a"], "first")
        second = store.put_batch([b"b"], "second")
        store.get(key(first[0]))
        generation = store.fingerprint()
        with self.assertRaises(ValueError):
            store.put_batch([], "empty")
        with self.assertRaises(ValueError):
            store.put_batch([b""], "empty")
        self.assertEqual(store.fingerprint(), generation)
        store.put_batch([b"c"], "third")
        self.assertEqual(store.get(key(first[0])), b"a")
        self.assertIsNone(store.get(key(second[0])))
        self.assertEqual(len(store.groups), 2)
        self.assertEqual(store.size, 2)

    def test_whole_batch_lru_and_cache_generation(self):
        store = PreviewStore(10)
        first = store.put_batch([b"aaa", b"bbb"], "1")
        before = store.fingerprint()
        second = store.put_batch([b"ccc", b"ddd"], "2")
        self.assertNotEqual(store.fingerprint(), before)
        self.assertIsNone(store.get(key(first[0])))
        self.assertIsNone(store.get(key(first[1])))
        self.assertEqual(store.get(key(second[0])), b"ccc")
        self.assertEqual(store.get(key(second[1])), b"ddd")
        self.assertNotEqual(store.fingerprint(), PreviewStore(10).fingerprint())

    def test_eviction_rerun_reuses_current_batch_without_continuous_eviction(self):
        store = PreviewStore(10)
        store.put_batch([b"aaa", b"bbb"], "node")
        current = store.put_batch([b"ccc", b"ddd"], "node")
        after_eviction = store.fingerprint()
        reused = store.put_batch([b"ccc", b"ddd"], "node")
        self.assertEqual(reused, current)
        self.assertEqual(store.fingerprint(), after_eviction)
        # A true new execution with no intervening eviction has fresh identity.
        regenerated = store.put_batch([b"ccc", b"ddd"], "node")
        self.assertNotEqual(regenerated, current)
        self.assertNotEqual(store.fingerprint(), after_eviction)

    def test_oversized_batch_never_discards_prior_previews(self):
        store = PreviewStore(6)
        existing = store.put_batch([b"aa", b"bb"], "x")
        generation = store.fingerprint()
        with self.assertRaisesRegex(ValueError, "preview limit"):
            store.put_batch([b"aaa", b"bbbb"], "x")
        self.assertEqual(store.get(key(existing[0])), b"aa")
        self.assertEqual(store.get(key(existing[1])), b"bb")
        self.assertEqual(store.fingerprint(), generation)

    def test_alternating_inputs_invalidates_the_old_cached_descriptors(self):
        store = PreviewStore(6)
        first = store.put_batch([b"aaa", b"bbb"], "node")
        token = store.fingerprint()
        store.put_batch([b"ccc", b"ddd"], "node")
        self.assertNotEqual(token, store.fingerprint())
        self.assertIsNone(store.get(key(first[0])))
        restored = store.put_batch([b"aaa", b"bbb"], "node")
        self.assertEqual(store.get(key(restored[0])), b"aaa")

    def test_descriptors_carry_a_content_digest_that_survives_new_batches(self):
        import hashlib
        store = PreviewStore(1024 * 1024)
        first = store.put_batch([b"same-bytes", b"result-one"], "node")
        second = store.put_batch([b"same-bytes", b"result-two"], "node")
        # Filenames are minted per batch, so only the digest identifies content.
        self.assertNotEqual(first[0]["filename"], second[0]["filename"])
        self.assertEqual(first[0]["digest"], second[0]["digest"])
        self.assertNotEqual(first[1]["digest"], second[1]["digest"])
        self.assertEqual(first[0]["digest"], hashlib.sha256(b"same-bytes").hexdigest()[:32])

    def test_materialize_writes_bytes_only_for_retained_keys(self):
        import tempfile
        from pathlib import Path
        store = PreviewStore(1024 * 1024)
        descriptors = store.put_batch([b"png-bytes"], "node")
        key = descriptors[0]["filename"][:-4]
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / "adachi-inpaint"
            written = store.materialize(key, directory, "adopted-1.png")
            self.assertEqual(written.read_bytes(), b"png-bytes")
            self.assertEqual(written.name, "adopted-1.png")
            self.assertEqual(list(directory.iterdir()), [written], "no partial file is left behind")
        self.assertIsNone(store.materialize("missing-key", Path("."), "x.png"))

    def test_materialize_requires_a_retained_preview(self):
        store = PreviewStore(3)
        descriptors = store.put_batch([b"aaa"], "node")
        key = descriptors[0]["filename"][:-4]
        store.put_batch([b"bbb"], "node")  # 3 + 3 bytes exceeds the 3-byte limit
        self.assertIsNone(store.get(key), "the evicted preview is gone")
        self.assertIsNone(store.materialize(key, __import__("pathlib").Path("."), "x.png"))

    def test_oversized_message_names_the_actual_limit(self):
        # A caller-supplied limit must be reported, not the 512 MiB default.
        limit = 2 * 1024 * 1024
        store = PreviewStore(limit)
        with self.assertRaisesRegex(ValueError, r"2 MiB in-memory preview limit"):
            store.put_batch([b"x" * (limit + 1)], "node")


if __name__ == "__main__":
    unittest.main()
