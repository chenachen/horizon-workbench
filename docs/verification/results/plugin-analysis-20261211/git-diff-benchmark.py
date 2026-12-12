"""Compare two release sidecars on the original 4 MiB full-context fixture.

Usage: python3 git-diff-benchmark.py OLD_SIDECAR NEW_SIDECAR OUTPUT.json
"""
import hashlib
import importlib.util
import json
from pathlib import Path
import platform
import statistics
import sys
import tempfile

spec = importlib.util.spec_from_file_location("git_fixture", Path(__file__).with_name("repro-git.py"))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


def run(repo, path, case):
    repo.cache = repo.base / ("cache-" + case)
    fixture.BIN = path
    first, result = repo.side("git_diff", {"base": "indexToWorktree", "path": "a.txt", "fullContext": True})
    patch_hash = hashlib.sha256(result["patch"].encode())
    cursor, diff_id = result["nextCursor"], result["diffId"]
    page_ms = []
    body = len(result["patch"].encode())
    first_length = body
    while cursor is not None:
        ms, page = repo.side("git_diff_page", {"diffId": diff_id, "cursor": cursor})
        chunk = page["patch"].encode()
        patch_hash.update(chunk)
        body += len(chunk)
        cursor = page["nextCursor"]
        page_ms.append(ms)
    assert body == int(result["byteLength"])
    if case == "before":
        header_bytes = None
        cache_size = (repo.cache / f"diff-{diff_id}.json").stat().st_size
        logical_bytes = cache_size * len(page_ms)
    else:
        cache = repo.cache / f"diff-{diff_id}.patch"
        cache_size = cache.stat().st_size
        with cache.open("rb") as f:
            header_bytes = len(f.readline())
        logical_bytes = header_bytes * len(page_ms) + body - first_length
    return {
        "first_ms": round(first,3), "continuation_ms": [round(t,3) for t in page_ms],
        "all_ms": round(first + sum(page_ms),3), "continuations": len(page_ms),
        "patch_bytes": body, "first_patch_bytes": first_length, "cache_bytes": cache_size,
        "header_bytes": header_bytes, "continuation_bytes_consumed": logical_bytes, "patch_sha256": patch_hash.hexdigest(),
    }


def main():
    paths = {k: Path(arg).resolve() for k, arg in zip(("before","after"), sys.argv[1:3])}
    samples = {case: [] for case in paths}
    with tempfile.TemporaryDirectory(prefix="horizon-diff-compare-") as directory:
        repo = fixture.Fixture(directory)
        lines = [(f"line {i:06d} ".ljust(63, "x") + "\n").encode() for i in range(65536)]
        target = repo.root / "a.txt"
        target.write_bytes(b"".join(lines))
        repo.git("add","a.txt")
        repo.git("commit","-qm","base")
        lines[len(lines)//2] = b"changed".ljust(63,b"y") + b"\n"
        target.write_bytes(b"".join(lines))
        for n in range(6):
            for case in (["before","after"] if n % 2 == 0 else ["after","before"]):
                sample = run(repo, paths[case], case)
                if n: samples[case].append(sample)
    assert len({s["patch_sha256"] for group in samples.values() for s in group}) == 1
    medians = {k: {x: statistics.median(s[x] for s in v) for x in ("first_ms","all_ms","continuations","continuation_bytes_consumed")} for k,v in samples.items()}
    result = {"fixture": "65536 lines, 4 MiB ASCII; one changed line, full context. One warm-up per binary, five measured pairs, alternating order. Elapsed subprocess time only.",
              "accounting": "Continuation bytes consumed by the cache decoder and page reader. Excludes read-ahead, OS cache and IPC. Before reads the whole JSON every time. After reads its metadata/index and one body range.",
              "system": platform.platform(), "release_sha256": {k:hashlib.sha256(v.read_bytes()).hexdigest() for k,v in paths.items()},
              "medians":medians, "samples":samples}
    Path(sys.argv[3]).write_text(json.dumps(result,indent=2)+"\n")
    print(json.dumps(medians,indent=2))


if __name__ == "__main__":
    main()
