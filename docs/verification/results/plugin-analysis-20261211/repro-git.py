"""Run from the Horizon checkout on macOS arm64: python3 docs/verification/results/plugin-analysis-20261211/repro-git.py [reads|diff|all]."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import statistics
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[4]
OUT = ROOT / ".work" / "plugin-analysis-rerun"
BIN = ROOT / "apps/desktop/src-tauri/binaries/horizon-git-aarch64-apple-darwin"
GIT = "/usr/bin/git"


class Fixture:
    def __init__(self, directory):
        self.base = Path(directory)
        self.root = self.base / "repo"
        self.root.mkdir()
        self.cache = self.base / "cache"
        self.git("init", "-q")

    def git(self, *args):
        subprocess.run([GIT, "-c", "commit.gpgsign=false", "-c", "user.name=Perf", "-c", "user.email=perf@example.test", *args],
                       cwd=self.root, check=True, capture_output=True)

    def side(self, method, params=None, trace=False):
        request = {"method": method, "root": str(self.root), "cacheDir": str(self.cache),
                   "params": params or {}, "gitPath": GIT}
        env = os.environ.copy()
        if trace:
            env["GIT_TRACE2_EVENT"] = str(self.base / "trace.json")
        start = time.perf_counter_ns()
        child = subprocess.run([BIN], input=json.dumps(request), text=True, capture_output=True,
                               check=True, env=env)
        elapsed = (time.perf_counter_ns() - start) / 1e6
        response = json.loads(child.stdout)
        assert response["type"] == "result", response
        return elapsed, response["data"]


def save(name, result):
    path = OUT / name
    path.write_text(json.dumps(result, indent=2) + "\n")
    print(path)


def reads(binary_hash):
    with tempfile.TemporaryDirectory(prefix="horizon-git-perf-") as d:
        repo = Fixture(d)
        (repo.root / "base").write_text("base")
        repo.git("add", "base")
        repo.git("commit", "-qm", "base")
        methods = ["git_status", "git_branches", "git_history"]
        scenes = {}
        for scene in ("clean", "one_untracked_64MiB"):
            if scene != "clean":
                (repo.root / "payload.bin").write_bytes(b"A" * (64 * 1024 * 1024))
            for m in methods:
                repo.side(m)
            samples = {m: [] for m in methods}
            for i in range(9):
                for m in methods[i % 3:] + methods[:i % 3]:
                    ms, _ = repo.side(m)
                    samples[m].append(round(ms, 3))
            scenes[scene] = {m: {"samples_ms": vals, "median_ms": statistics.median(vals)} for m, vals in samples.items()}
        trace = {}
        for m in methods:
            path = repo.base / "trace.json"
            path.unlink(missing_ok=True)
            repo.side(m, trace=True)
            trace[m] = [j.get("name") for line in path.read_text().splitlines() if (j := json.loads(line)).get("event") == "cmd_name"]
        save("git-read.json", {"notes": "Existing bundled binary. macOS warm-cache subprocess wall time, excluding fixture setup. Separate temporary single-commit repo, 1 tracked base file. Single untracked 64 MiB, index unchanged. 1 warm-up + 9 per scene per method, rotated order. No WebView/IPC. Trace2 separately untimed.",
                               "machine": platform.platform(), "binary_sha256": binary_hash,
                               "git_version": subprocess.check_output([GIT, "--version"], text=True).strip(), "samples": scenes, "trace": trace})


def diff(binary_hash):
    with tempfile.TemporaryDirectory(prefix="horizon-diff-perf-") as d:
        repo = Fixture(d)
        n = 65536
        lines = [(f"line {i:06d} ".ljust(63, "x") + "\n").encode() for i in range(n)]
        path = repo.root / "a.txt"
        path.write_bytes(b"".join(lines))
        repo.git("add", "a.txt")
        repo.git("commit", "-qm", "base")
        lines[n // 2] = b"changed".ljust(63, b"y") + b"\n"
        path.write_bytes(b"".join(lines))
        del lines
        samples = []
        for _ in range(6):
            first, result = repo.side("git_diff", {"base": "indexToWorktree", "path": "a.txt", "fullContext": True})
            length = int(result["byteLength"])
            cursor, diff_id = result["nextCursor"], result["diffId"]
            cache_path = repo.cache / f"diff-{diff_id}.patch"
            if not cache_path.exists():
                cache_path = repo.cache / f"diff-{diff_id}.json"
            cache_size = cache_path.stat().st_size
            pages, seen = [], len(result["patch"])
            while cursor:
                ms, page = repo.side("git_diff_page", {"diffId": diff_id, "cursor": cursor})
                cursor = page["nextCursor"]
                pages.append(round(ms, 3))
                seen += len(page["patch"])
            assert seen == length
            samples.append({"first": round(first, 3), "pages": pages, "all": round(first + sum(pages), 3),
                            "cache_bytes": cache_size, "patch_bytes": length})
        save("git-diff.json", {"notes": "4 MiB ASCII tracked file of 65536 lines x 64 B, 1 line replaced, fullContext=true as in DiffViewer. 1 warmup +5 passes. Each request launches the bundled macOS sidecar; no WebView/host. Durations are subprocess wall, per-page times exclude caller JSON parsing.",
                               "binary_sha256": binary_hash, "sample1_warmup": True, "samples": samples})


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("case", choices=["all", "reads", "diff"], nargs="?", default="all")
    selection = args.parse_args().case
    OUT.mkdir(parents=True, exist_ok=True)
    identity = hashlib.sha256(BIN.read_bytes()).hexdigest()
    if selection in ("all", "reads"):
        reads(identity)
    if selection in ("all", "diff"):
        diff(identity)
