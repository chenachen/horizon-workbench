use super::{text, Error, Repo, Result};
use serde_json::{json, Value};

struct Target {
    remote: String,
    source: String,
    tracking: String,
    oid: String,
}

// Read only the two refs. The working tree and index may be changing while
// a background check runs. Neither is a precondition for fetching objects.
fn target(repo: &Repo, local: &str, upstream: &str) -> Result<Target> {
    let tracking = format!("refs/remotes/{upstream}");
    let output = repo.string(&[
        "for-each-ref",
        "--format=%(refname)%00%(HEAD)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(symref)%00%(objectname)",
        local, &tracking,
    ])?;
    let mut mapping = None;
    let mut tip = None;
    for line in output.lines() {
        let fields = line.split('\0').collect::<Vec<_>>();
        match fields.as_slice() {
            [name, "*", dest, remote, source, "", _] if *name == local && *dest == tracking => {
                mapping = Some((*remote, *source));
            }
            [name, _, _, _, _, "", oid] if *name == tracking => tip = Some(*oid),
            _ => {}
        }
    }
    let Some(((remote, source), oid)) = mapping.zip(tip) else {
        return Err(Error::new("STALE_VERSION", "当前分支或上游已变化"));
    };
    let branch = source.strip_prefix("refs/heads/").unwrap_or_default();
    if remote.is_empty()
        || remote == "."
        || remote.starts_with('-')
        || branch.is_empty()
        || format!("{remote}/{branch}") != upstream
    {
        return Err(Error::new(
            "GIT_TARGET_REQUIRED",
            "上游不是可自动获取的远端分支",
        ));
    }
    Ok(Target {
        remote: remote.into(),
        source: source.into(),
        tracking,
        oid: oid.into(),
    })
}

pub(super) fn fetch(repo: &Repo, params: &Value) -> Result<Value> {
    repo.check_root()?;
    let local = format!("refs/heads/{}", text(params, "sourceRef")?);
    let upstream = text(params, "upstream")?;
    let before = target(repo, &local, &upstream)?;
    let remotes = repo.string(&["remote"])?;
    let mut matching = remotes.lines().filter(|r| {
        upstream
            .strip_prefix(r)
            .is_some_and(|suffix| suffix.starts_with('/'))
    });
    if matching.next() != Some(before.remote.as_str()) || matching.next().is_some() {
        return Err(Error::new("GIT_TARGET_REQUIRED", "请手动确认上游远端"));
    }

    // Ignore additional configured refspecs, tags, submodules and FETCH_HEAD.
    // Only this remote-tracking ref can change, even for a forced update.
    repo.run(&[
        "-c",
        "credential.interactive=false",
        "fetch",
        "--quiet",
        "--no-write-fetch-head",
        "--no-auto-maintenance",
        "--no-write-commit-graph",
        "--no-tags",
        "--no-prune",
        "--no-recurse-submodules",
        "--refmap=",
        &before.remote,
        &format!("+{}:{}", before.source, before.tracking),
    ])?;
    let after = target(repo, &local, &upstream)?;
    if before.remote != after.remote || before.source != after.source {
        return Err(Error::new("STALE_VERSION", "上游映射已变化"));
    }
    Ok(json!({"changed": before.oid != after.oid}))
}
