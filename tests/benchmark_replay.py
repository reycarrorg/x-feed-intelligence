"""Measure synthetic imports, analysis persistence and repeat analysis in fresh processes.

Run python3 tests/benchmark_replay.py from the repository root. Outputs one
JSON record per case. RSS is the process high-water mark including fixture
creation, not a sampled delta or a hardware-independent acceptance threshold.
"""
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from xfi.analysis import aggregate_authors
from xfi.canonical import canonical_bytes, digest
from xfi.store import Store
from xfi.validation import load_and_validate_envelope

SIZES = (293, 500, 1500, 10000)
MAX_BYTES = 15 * 1024 * 1024


def synthetic_batch(size):
    fixture = ROOT / "fixtures/synthetic/v1/dom-session.json"
    batch = json.loads(fixture.read_text(encoding="utf-8"))
    batch["schema_version"] = "2.0.0"
    batch["session"].update(
        schema_version="2.0.0", source="live_dom", origin="https://x.com",
        collection_mode="manual_scroll",
        limits={"max_candidates": 10000, "max_duration_seconds": 28800, "max_packet_bytes": MAX_BYTES},
    )
    sample = batch["observations"][0]
    batch["observations"] = [
        dict(sample, observation_id=f"obs-{i}", appearance_index=i, platform_post_id=f"syn-{i}",
             canonical_permalink=f"https://x.com/example_alpha/status/syn-{i}",
             preview_grade="B", preview_reasons=["Synthetic"],
             provenance=[dict(sample["provenance"][0], modality="live_dom", provenance_id=f"prov-{i}")],
             authors=[dict(sample["authors"][0], local_author_id=f"author-{i // 3}",
                           platform_author_id=f"synthetic-author-{i // 3}")])
        for i in range(size)
    ]
    batch["collection_events"] = []
    batch["content_digest"] = digest(batch)
    return canonical_bytes(batch)


def peak_rss_kib():
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        class MemoryCounters(ctypes.Structure):
            _fields_ = [
                ("cb", wintypes.DWORD),
                ("PageFaultCount", wintypes.DWORD),
                ("PeakWorkingSetSize", ctypes.c_size_t),
                ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t),
                ("PeakPagefileUsage", ctypes.c_size_t),
            ]

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.GetCurrentProcess.restype = wintypes.HANDLE
        kernel.K32GetProcessMemoryInfo.argtypes = [
            wintypes.HANDLE, ctypes.POINTER(MemoryCounters), wintypes.DWORD,
        ]
        kernel.K32GetProcessMemoryInfo.restype = wintypes.BOOL
        counters = MemoryCounters()
        counters.cb = ctypes.sizeof(counters)
        if not kernel.K32GetProcessMemoryInfo(
            kernel.GetCurrentProcess(), ctypes.byref(counters), counters.cb,
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        return counters.PeakWorkingSetSize // 1024
    if sys.platform not in ("linux", "darwin"):
        return None
    import resource
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return peak // 1024 if sys.platform == "darwin" else peak


def measure(size):
    raw = synthetic_batch(size)
    if len(raw) > MAX_BYTES:
        raise ValueError("Synthetic packet exceeds the input limit")
    with tempfile.TemporaryDirectory() as directory, Store(Path(directory) / "test.sqlite") as store:
        start = time.perf_counter()
        batch = load_and_validate_envelope(raw, ROOT / "schemas/v2")
        validated = time.perf_counter()
        first = store.import_envelope(batch)
        imported = time.perf_counter()
        posts, records, written = store.analyze_session(first.session_id)
        recommendations = aggregate_authors(posts, records)
        analyzed = time.perf_counter()
        before = store.connection.total_changes
        replay = store.import_envelope(batch)
        finished = time.perf_counter()
        changes = store.connection.total_changes - before
        post_count = len(posts)
        del posts, records
        posts, records, replay_written = store.analyze_session(first.session_id)
        if aggregate_authors(posts, records) != recommendations:
            raise AssertionError("Replay changed recommendations")
        replay_analyzed = time.perf_counter()
        if written != size or replay_written or store.connection.total_changes != before:
            raise AssertionError("Unexpected analysis writes")
        if first.idempotent or not replay.idempotent or changes:
            raise AssertionError("Replay modified the database or was not recognized")
        if not first.canonical_count == replay.canonical_count == post_count == len(posts) == size:
            raise AssertionError("Unexpected canonical count")
        if not recommendations or any(row["performed"] is not False for row in recommendations):
            raise AssertionError("Expected review-only recommendations")
        return {
            "observations": size, "bytes": len(raw), "fingerprint": batch["content_digest"],
            "validation_ms": round((validated - start) * 1000, 1),
            "first_import_ms": round((imported - validated) * 1000, 1),
            "analysis_ms": round((analyzed - imported) * 1000, 1),
            "replay_ms": round((finished - analyzed) * 1000, 1),
            "analysis_rows_written": written, "replay_analysis_rows_written": replay_written,
            "replay_analysis_ms": round((replay_analyzed - finished) * 1000, 1),
            "replay_sqlite_changes": changes, "peak_rss_kib": peak_rss_kib(),
        }


if __name__ == "__main__":
    if len(sys.argv) == 1:
        for count in SIZES:
            subprocess.run([sys.executable, str(Path(__file__).resolve()), str(count)], check=True)
    elif len(sys.argv) == 2 and sys.argv[1] in {str(n) for n in SIZES}:
        print(json.dumps(measure(int(sys.argv[1])), sort_keys=True))
    else:
        raise SystemExit("Expected no arguments or one size from " + str(SIZES))
