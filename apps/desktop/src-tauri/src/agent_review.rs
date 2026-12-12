//! Task review reads are scoped to the last file list and the SHA-256 shown there.
use super::{
    checked_review, confined, copy_file, disk_hash, err, field, get_review, hash, id, memory,
    review_files, Call, HostError, HostState, Result,
};
use serde_json::{json, Value};
use std::{collections::HashMap, fs, path::Path};

#[derive(Clone)]
pub(super) struct Entry {
    relative: String,
    baseline: Option<String>,
    after: Option<String>,
}

pub(super) fn stale_copy() -> HostError {
    err(
        "STALE_VERSION",
        "任务副本已变化，请刷新审查并重新确认修改。",
    )
}

pub(super) async fn get(state: &HostState, call: &Call) -> Result<Value> {
    let review = get_review(call)?;
    let files = review_files(state, &review).await?;
    // Only keep changed paths and digests. A page read shouldn't clone the
    // baseline, run git ls-files or hash unrelated files.
    let mut index = HashMap::with_capacity(files.len());
    for item in &files {
        index.insert(
            field(&item["file"], "fileId")?.to_owned(),
            Entry {
                relative: field(item, "relativePath")?.to_owned(),
                baseline: item["baselineHash"].as_str().map(str::to_owned),
                after: item["afterHash"].as_str().map(str::to_owned),
            },
        );
    }
    {
        let mut mem = memory().lock().unwrap();
        let stored = mem
            .store
            .reviews
            .get_mut(&review.review_id)
            .filter(|r| !r.discarded)
            .ok_or_else(stale_copy)?;
        stored.read_index = index;
    }
    Ok(
        json!({"reviewId":review.review_id,"origin":"taskCopy","files":files,
        "baseline":"当前磁盘及显式选择的未保存快照","taskCopyPath":review.copy}),
    )
}

pub(super) fn read(call: &Call) -> Result<Value> {
    let params = &call.params;
    let (root, relative, expected) = {
        let mem = memory().lock().unwrap();
        let review = checked_review(&mem.store, call)?;
        let entry = review
            .read_index
            .get(field(params, "fileId")?)
            .ok_or_else(|| err("NOT_FOUND", "文件不在审查清单中，请刷新审查。"))?;
        let (root, digest) = match field(params, "side")? {
            "baseline" => (&review.baseline_dir, &entry.baseline),
            "after" => (&review.copy, &entry.after),
            _ => return Err(err("INVALID_ARGUMENT", "无效审查侧")),
        };
        let expected = digest
            .as_ref()
            .ok_or_else(|| err("NOT_FOUND", "此侧没有文件"))?;
        (root.clone(), entry.relative.clone(), expected.clone())
    };
    let bytes = fs::read(confined(&root, &relative)?).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            stale_copy()
        } else {
            error.into()
        }
    })?;
    if hash(&bytes) != expected {
        return Err(stale_copy());
    }
    if bytes.contains(&0) {
        return Ok(json!({"binary":true,"contentHash":expected,"nextCursor":null}));
    }
    let text = String::from_utf8(bytes).map_err(|_| err("BINARY_FILE", "文件不是 UTF-8"))?;
    let invalid_cursor = || err("INVALID_ARGUMENT", "无效分页游标");
    let offset = match params.get("cursor") {
        None | Some(Value::Null) => 0,
        Some(value) => value
            .as_str()
            .and_then(|s| s.parse::<usize>().ok())
            .ok_or_else(invalid_cursor)?,
    };
    if !text.is_char_boundary(offset) {
        return Err(invalid_cursor());
    }
    let limit = params["limitBytes"]
        .as_u64()
        .unwrap_or(256 * 1024)
        .min(1024 * 1024) as usize;
    let mut end = (offset + limit).min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    if end == offset && end < text.len() {
        return Err(err("INVALID_ARGUMENT", "分页大小不足以容纳一个字符"));
    }
    Ok(
        json!({"text":&text[offset..end],"binary":false,"contentHash":expected,
        "nextCursor":if end<text.len(){Some(end.to_string())}else{None}}),
    )
}

// An omitted digest must never authorize a deletion (explicit null).
pub(super) fn expected_after<'a>(target: &Value, item: &'a Value) -> Result<Option<&'a str>> {
    if target.get("expectedAfterHash") != Some(&item["afterHash"]) {
        return Err(stale_copy());
    }
    Ok(item["afterHash"].as_str())
}

pub(super) fn write_disk(
    original: &Path,
    after: &Path,
    original_hash: Option<&str>,
    expected_after: Option<&str>,
) -> Result<()> {
    let check_original = || {
        if disk_hash(original)?.as_deref() != original_hash {
            return Err(err("FILE_CHANGED", "写入前原文件已变化"));
        }
        Ok(())
    };
    if let Some(digest) = expected_after {
        if let Some(parent) = original.parent() {
            fs::create_dir_all(parent)?;
        }
        let tmp = original.with_file_name(format!(".horizon-{}", id()));
        let result = (|| {
            copy_file(after, &tmp)?;
            // Verify the staged bytes, not just the earlier directory scan.
            if disk_hash(&tmp)?.as_deref() != Some(digest) {
                return Err(stale_copy());
            }
            check_original()?;
            fs::rename(&tmp, original)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        result
    } else {
        if after.try_exists()? {
            return Err(stale_copy());
        }
        check_original()?;
        if original_hash.is_some() {
            fs::remove_file(original)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::{apply_review, git, Baseline, Review};
    use super::*;

    #[test]
    fn rechecks_staged_bytes_and_requires_explicit_deletion() {
        let root = tempfile::tempdir().unwrap();
        let original = root.path().join("source");
        let copy = root.path().join("copy");
        fs::write(&original, "source").unwrap();
        fs::write(&copy, "unreviewed").unwrap();
        let before = hash("source");
        let approved = hash("reviewed");
        assert_eq!(
            write_disk(&original, &copy, Some(&before), Some(&approved))
                .unwrap_err()
                .code,
            "STALE_VERSION"
        );
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 2);
        assert_eq!(
            write_disk(&original, &copy, Some(&before), None)
                .unwrap_err()
                .code,
            "STALE_VERSION"
        );
        assert_eq!(fs::read_to_string(&original).unwrap(), "source");
        let deleted = json!({"afterHash":null});
        assert!(expected_after(&json!({}), &deleted).is_err());
        assert!(expected_after(&json!({"expectedAfterHash":approved}), &deleted).is_err());
        assert_eq!(
            expected_after(&json!({"expectedAfterHash":null}), &deleted).unwrap(),
            None
        );
        fs::remove_file(&copy).unwrap();
        write_disk(&original, &copy, Some(&before), None).unwrap();
        assert!(!original.exists());
    }

    #[tokio::test]
    async fn pages_use_review_index_and_stale_apply_preserves_original() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("source");
        let copy = tmp.path().join("copy");
        let baseline_dir = tmp.path().join("base");
        for path in [&root, &copy, &baseline_dir] {
            fs::create_dir(path).unwrap();
        }
        git(&copy, &["init", "-q"]).await.unwrap();
        let rel = "file.txt";
        let original = root.join(rel);
        let after = copy.join(rel);
        fs::write(&original, "original").unwrap();
        fs::write(baseline_dir.join(rel), "original").unwrap();
        fs::write(&after, "a🙂new").unwrap();

        let state = HostState::new(tmp.path().join("data")).unwrap();
        let project = state
            .register_project(root, None, Some("Review fixture"))
            .unwrap();
        let project_id = field(&project["project"], "id").unwrap();
        let file = state.file_ref(project_id, &original).unwrap();
        let file_id = field(&file, "fileId").unwrap();
        let revision = crate::files::disk_revision(&original).unwrap();
        let baseline = Baseline {
            relative: rel.into(),
            original_hash: Some(hash("original")),
            baseline_hash: Some(hash("original")),
            disk_revision: revision.clone(),
            editor_revision: None,
            document_id: None,
            buffer_selected: false,
            file_id: file_id.into(),
        };
        let rid = id();
        let review = Review {
            review_id: rid.clone(),
            session_id: id(),
            project_id: project_id.into(),
            copy: copy.clone(),
            baseline_dir,
            baseline: [(rel.to_owned(), baseline)].into_iter().collect(),
            discarded: false,
            completed: false,
            applied: Default::default(),
            read_index: Default::default(),
        };
        memory()
            .lock()
            .unwrap()
            .store
            .reviews
            .insert(rid.clone(), review.clone());
        let request = |method: &str, params: Value| Call {
            protocol_version: 1,
            request_id: id(),
            method: method.into(),
            scope: json!({"kind":"project","projectId":project_id,"projectEpoch":1}),
            params,
            idempotency_key: Some(id()),
        };
        let list = request("review_get", json!({"reviewId":rid}));
        let manifest = get(&state, &list).await.unwrap();
        let entry = &manifest["files"][0];
        assert_eq!(entry["afterHash"], hash("a🙂new"));
        let git_dir = copy.join(".git");
        let hidden = tmp.path().join("repo-metadata");
        fs::rename(&git_dir, &hidden).unwrap();
        // A second git ls-files here would fail.
        let mut page = request(
            "review_file_read",
            json!({"reviewId":rid,"fileId":file_id,"side":"after","limitBytes":4}),
        );
        let first = read(&page).unwrap();
        assert_eq!(first["text"], "a");
        assert_eq!(first["nextCursor"], "1");
        page.params["cursor"] = first["nextCursor"].clone();
        assert_eq!(read(&page).unwrap()["text"], "🙂");
        page.params["cursor"] = json!("2");
        assert_eq!(read(&page).unwrap_err().code, "INVALID_ARGUMENT");
        page.params["cursor"] = Value::Null;
        page.params["side"] = json!("baseline");
        assert_eq!(read(&page).unwrap()["text"], "orig");
        page.params["side"] = json!("after");
        page.scope["projectId"] = json!("wrong-project");
        assert_eq!(read(&page).unwrap_err().code, "STALE_SCOPE");
        page.scope["projectId"] = json!(project_id);
        fs::rename(&hidden, &git_dir).unwrap();
        fs::write(&after, "newer").unwrap();
        assert_eq!(read(&page).unwrap_err().code, "STALE_VERSION");
        let mut apply = request(
            "review_apply",
            json!({"reviewId":rid,"targets":[{"fileId":file_id,"expectedDiskRevision":revision,"expectedAfterHash":entry["afterHash"]}]}),
        );
        let result = apply_review(&state, &apply, &review).await.unwrap();
        assert_eq!(result["results"][0]["error"]["code"], "STALE_VERSION");
        assert_eq!(fs::read_to_string(&original).unwrap(), "original");
        let fresh = get(&state, &list).await.unwrap();
        apply.params["targets"][0]["expectedAfterHash"] = fresh["files"][0]["afterHash"].clone();
        let result = apply_review(&state, &apply, &review).await.unwrap();
        assert_eq!(result["results"][0]["state"], "applied");
        assert_eq!(fs::read_to_string(&original).unwrap(), "newer");
        memory().lock().unwrap().store.reviews.remove(&rid);
    }
}
