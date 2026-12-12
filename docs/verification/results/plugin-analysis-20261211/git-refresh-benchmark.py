"""Compare release sidecars on the same temporary repository, including subprocess startup.
Usage: python3 git-refresh-benchmark.py BEFORE_BIN AFTER_BIN OUT.json
Build the two binaries from the revisions to compare with
cargo build --locked --release --manifest-path apps/git-service/Cargo.toml.
"""
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import statistics
import subprocess
import sys
import tempfile
import time

before, after, out = (Path(arg).resolve() for arg in sys.argv[1:])
git = shutil.which("git")
cases = {
    "branches": ([("git_status", {}), ("git_branches", {})], [("git_status", {"includeBranches": True})]),
    "history": ([("git_history", {})], [("git_history", {})]),
}
result = {"scene": "One tracked, committed text file, one 64 MiB untracked file. Warm cache; each scenario warmed once per binary. Nine paired samples with alternating run order. Total sidecar subprocess wall time, no desktop host/WebView. Untimed git Trace2 command count per scene.",
          "platform": platform.platform(), "git": subprocess.check_output([git, "--version"], text=True).strip(),
          "binary_sha256": [hashlib.sha256(path.read_bytes()).hexdigest() for path in (before, after)], "cases": {}}

with tempfile.TemporaryDirectory(prefix="horizon-git-refresh-") as tmp:
    tmp = Path(tmp)
    repo = tmp / "repo"
    repo.mkdir()
    def run_git(*args):
        subprocess.run([git, "-c", "user.name=Perf", "-c", "user.email=perf@example.invalid", "-c", "commit.gpgsign=false", *args],
                       cwd=repo, check=True, capture_output=True)
    run_git("init", "-q")
    (repo / "base.txt").write_text("base\n")
    run_git("add", "base.txt")
    run_git("commit", "-qm", "initial")
    (repo / "untracked.bin").write_bytes(b"A" * (64 * 1024 * 1024))
    def sample(binary, calls, tracing=False):
        env = os.environ.copy()
        if tracing:
            (tmp / "trace.jsonl").unlink(missing_ok=True)
            env["GIT_TRACE2_EVENT"] = str(tmp / "trace.jsonl")
        elapsed = 0.0
        data = []
        for method, params in calls:
            payload = json.dumps({"method": method, "root": str(repo), "cacheDir": str(tmp / "cache"),
                                  "gitPath": git, "params": params})
            start = time.perf_counter_ns()
            response = subprocess.run([binary], input=payload, capture_output=True, text=True, check=True, env=env)
            elapsed += (time.perf_counter_ns() - start) / 1e6
            obj = json.loads(response.stdout)
            assert obj["type"] == "result", obj
            data.append(obj["data"])
        trace = []
        if tracing:
            trace = [row["name"] for line in (tmp / "trace.jsonl").read_text().splitlines()
                     if (row := json.loads(line)).get("event") == "cmd_name"]
        return round(elapsed, 3), trace, data
    for case, workloads in cases.items():
        samples = [[], []]
        traces = []
        warm = []
        for binary, calls in zip((before, after), workloads):
            _, trace, data = sample(binary, calls, True)
            traces.append(trace)
            warm.append(data)
        if case == "branches":
            # Git may refresh index stat fields once. Both lists must describe our one branch.
            assert warm[0][1]["items"] == warm[1][0]["branches"]["items"]
            assert warm[1][0]["repoToken"] == warm[1][0]["branches"]["repoToken"]
        else:
            assert warm[0] == warm[1]
        for rep in range(9):
            for i in ([0, 1] if rep % 2 == 0 else [1, 0]):
                dt, _, _ = sample((before, after)[i], workloads[i])
                samples[i].append(dt)
        result["cases"][case] = {
            tag: {"samples_ms": samples[i], "median_ms": statistics.median(samples[i]), "git_commands": traces[i], "requests": workloads[i]}
            for i, tag in enumerate(("before", "after"))
        }
out.write_text(json.dumps(result, indent=2) + "\n")
print(json.dumps({case: {tag: data["median_ms"] for tag, data in v.items()} for case, v in result["cases"].items()}))
