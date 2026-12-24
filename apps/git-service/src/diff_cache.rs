//! The first line holds Git metadata and the offsets of the generated pages.
//! The remaining bytes are the original UTF-8 patch, ready for range reads.
use super::{digest, Error, Repo, Result, PAGE_BYTES};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
};

#[derive(Default, Clone, Copy, Serialize, Deserialize, Debug, PartialEq, Eq)]
struct Lines {
    old: usize,
    new: usize,
    hunk: bool,
}

impl Lines {
    fn advance(&mut self, line: &str) {
        if line.starts_with("@@ ") {
            let mut fields = line.split_whitespace().skip(1);
            let line_number = |part: Option<&str>, sign| {
                part.and_then(|p| p.strip_prefix(sign))
                    .and_then(|p| p.split(',').next()?.parse::<usize>().ok())
                    .unwrap_or(0)
            };
            self.old = line_number(fields.next(), '-');
            self.new = line_number(fields.next(), '+');
            self.hunk = true;
        } else if line.starts_with("diff --git ") {
            self.hunk = false;
        } else if self.hunk {
            self.old += usize::from(line.starts_with(['-', ' ']));
            self.new += usize::from(line.starts_with(['+', ' ']));
        }
    }
}

#[derive(Serialize, Deserialize)]
struct Page {
    offset: usize,
    lines: Lines,
    // When a single line crosses a page, its prefix is on an earlier page.
    // Preserve its effect on numbering once the remainder reaches a newline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    after_partial: Option<Lines>,
}

fn page_size(text: &str, remaining: usize) -> usize {
    let mut size = text.len().min(PAGE_BYTES);
    while !text.is_char_boundary(size) {
        size -= 1;
    }
    if size < remaining {
        if let Some(newline) = text[..size].rfind('\n').filter(|n| *n > PAGE_BYTES / 2) {
            return newline + 1;
        }
    }
    size
}

// Keep continuations small enough to interrupt a long lookup between batches.
const LOOKUP_PAGES: usize = 8;

fn index(patch: &str) -> (Vec<Page>, Option<usize>) {
    let mut lines = Lines::default();
    let mut first_change_page = None;
    let mut pages = vec![Page {
        offset: 0,
        lines,
        after_partial: None,
    }];
    let mut boundary = page_size(patch, patch.len());
    let mut offset = 0;
    for line in patch.split_inclusive('\n') {
        // The first byte is the change marker, even when its line spans pages.
        // Only count +/- inside hunks, not the ---/+++ file headers.
        if first_change_page.is_none() && lines.hunk && line.starts_with(['+', '-']) {
            first_change_page = Some(pages.len() - 1);
        }
        let end = offset + line.len();
        let mut after = lines;
        if line.ends_with('\n') {
            after.advance(line);
        }
        while boundary <= end && boundary < patch.len() {
            let mid = boundary < end;
            pages.push(Page {
                offset: boundary,
                lines: if mid { lines } else { after },
                after_partial: mid.then_some(after),
            });
            boundary += page_size(&patch[boundary..], patch.len() - boundary);
        }
        offset = end;
        lines = after;
    }
    (pages, first_change_page)
}

pub(super) fn store(
    repo: &Repo,
    metadata: &Value,
    patch: &str,
) -> Result<(String, String, Option<String>)> {
    let (pages, first_change_page) = index(patch);
    let end = pages.get(1).map_or(patch.len(), |p| p.offset);
    let header = serde_json::to_vec(&json!({
        "metadata": metadata, "pages": pages, "firstChangePage": first_change_page
    }))
    .map_err(io_error)?;
    let mut hash = Sha256::new();
    hash.update(&header);
    hash.update(b"\n");
    hash.update(patch.as_bytes());
    let id = format!("{:x}", hash.finalize());
    fs::create_dir_all(&repo.cache)?;
    let mut tmp = tempfile::NamedTempFile::new_in(&repo.cache)?;
    tmp.write_all(&header)?;
    tmp.write_all(b"\n")?;
    tmp.write_all(patch.as_bytes())?;
    tmp.persist(repo.cache.join(format!("diff-{id}.patch")))
        .map_err(|e| e.error)?;
    repo.prune_cache("diff", &id)?;
    Ok((
        id,
        patch[..end].to_owned(),
        (end < patch.len()).then(|| end.to_string()),
    ))
}

#[derive(Deserialize)]
struct Header {
    metadata: Value,
    pages: Vec<Page>,
    #[serde(rename = "firstChangePage")]
    first_change_page: Option<usize>,
}

fn io_error(error: serde_json::Error) -> Error {
    Error::new("IO_ERROR", error.to_string())
}
fn bad_cursor() -> Error {
    Error::new("INVALID_ARGUMENT", "无效分页偏移")
}

pub(super) fn load(
    repo: &Repo,
    id: &str,
    cursor: &str,
    through_first_change: bool,
) -> Result<Value> {
    let file = repo.open_cached(&format!("diff-{id}.patch"), id)?;
    let file_len = file.metadata()?.len();
    let mut reader = BufReader::new(file);
    let mut header = Vec::new();
    let body = reader.read_until(b'\n', &mut header)? as u64;
    let Header {
        metadata,
        pages,
        first_change_page,
    } = serde_json::from_slice(&header).map_err(io_error)?;
    if metadata["repoId"] != digest(repo.root.as_os_str().as_encoded_bytes()) {
        return Err(Error::new("PERMISSION_DENIED", "差异不属于当前项目"));
    }
    let start = cursor.parse::<usize>().map_err(|_| bad_cursor())?;
    let total = (file_len - body) as usize;
    if metadata["byteLength"]
        .as_str()
        .and_then(|v| v.parse::<usize>().ok())
        != Some(total)
    {
        return Err(Error::new("IO_ERROR", "差异缓存长度不符，请重新读取"));
    }
    let through =
        first_change_page.filter(|_| through_first_change && metadata["fullContext"] == true);
    let result = read_page(&mut reader, body, total, &pages, start, through)?;
    Ok(
        json!({"diffId":id,"repoToken":metadata["repoToken"],"patch":result.0,"nextCursor":result.1,
              "oldLine":result.2.old,"newLine":result.2.new,"startsMidLine":result.3}),
    )
}

// Only batch complete indexed pages. For an explicit intermediate byte offset,
// replay at most one preceding page to recover its old/new line numbers.
fn read_page(
    reader: &mut (impl Read + Seek),
    body: u64,
    total: usize,
    pages: &[Page],
    start: usize,
    through: Option<usize>,
) -> Result<(String, Option<String>, Lines, bool)> {
    if start > total {
        return Err(bad_cursor());
    }
    let i = pages
        .partition_point(|p| p.offset <= start)
        .checked_sub(1)
        .ok_or_else(bad_cursor)?;
    let page = &pages[i];
    let indexed = start == page.offset;
    let end = if indexed {
        let last = through.unwrap_or(i).clamp(i, i + LOOKUP_PAGES - 1);
        pages.get(last + 1).map_or(total, |p| p.offset)
    } else {
        (start + PAGE_BYTES).min(total)
    };
    reader.seek(SeekFrom::Start(body + page.offset as u64))?;
    let mut data = vec![0; end - page.offset];
    reader.read_exact(&mut data)?;
    let (prefix, bytes) = data.split_at(start - page.offset);
    let prefix = std::str::from_utf8(prefix).map_err(|_| bad_cursor())?;
    let mut lines = page.lines;
    let starts_mid_line = if indexed {
        page.after_partial.is_some()
    } else {
        !prefix.ends_with('\n')
    };
    let complete = match page.after_partial {
        Some(after) => {
            if let Some((_, tail)) = prefix.split_once('\n') {
                lines = after;
                tail
            } else {
                ""
            }
        }
        None => prefix,
    };
    for line in complete
        .split_inclusive('\n')
        .filter(|line| line.ends_with('\n'))
    {
        lines.advance(line);
    }
    let text = match std::str::from_utf8(bytes) {
        Ok(s) => s,
        Err(e) if end < total && e.error_len().is_none() => {
            std::str::from_utf8(&bytes[..e.valid_up_to()]).map_err(|_| bad_cursor())?
        }
        Err(_) => return Err(bad_cursor()),
    };
    let n = if indexed {
        text.len()
    } else {
        page_size(text, total - start)
    };
    Ok((
        text[..n].to_owned(),
        (start + n < total).then(|| (start + n).to_string()),
        lines,
        starts_mid_line,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::time::{Duration, SystemTime};

    #[test]
    fn diff_eviction_preserves_discard_plans_and_clone_markers() {
        let temp = tempfile::tempdir().unwrap();
        let repo = Repo {
            background: false,
            root: temp.path().into(),
            cache: temp.path().into(),
            git: "git".into(),
        };
        for name in ["plan-active.json", "clone-active.json"] {
            std::fs::write(repo.cache.join(name), "{}").unwrap();
        }
        for n in 0..25 {
            std::fs::write(repo.cache.join(format!("diff-{n}.patch")), "diff").unwrap();
        }
        repo.prune_cache("diff", "0").unwrap();
        for name in ["plan-active.json", "clone-active.json", "diff-0.patch"] {
            assert!(repo.cache.join(name).exists());
        }
        assert_eq!(std::fs::read_dir(&repo.cache).unwrap().count(), 22);
    }

    #[test]
    fn lookup_batches_only_through_the_first_change_and_resumes_at_the_same_cursor() {
        let temp = tempfile::tempdir().unwrap();
        let repo = Repo {
            background: false,
            root: temp.path().into(),
            cache: temp.path().join("cache"),
            git: "git".into(),
        };
        let context = " 一二三四五\r\n".repeat(90_000);
        let patch = format!(
            "--- a/f\n+++ b/f\n@@ -1,180001 +1,180001 @@\n{context}---old\n+++new\n{context}"
        );
        let meta = json!({"repoId":digest(repo.root.as_os_str().as_encoded_bytes()),
            "fullContext":true,"byteLength":patch.len().to_string()});
        let (id, first, next) = store(&repo, &meta, &patch).unwrap();
        let cursor = next.unwrap();
        let single = load(&repo, &id, &cursor, false).unwrap();
        let batch = load(&repo, &id, &cursor, true).unwrap();
        let text = batch["patch"].as_str().unwrap();
        assert!(text.starts_with(single["patch"].as_str().unwrap()));
        assert!(text.len() > PAGE_BYTES && text.len() <= LOOKUP_PAGES * PAGE_BYTES);
        assert_eq!(batch["oldLine"], single["oldLine"]);
        assert_eq!(batch["newLine"], single["newLine"]);
        assert!(!text.contains("---old"));
        let second = load(&repo, &id, batch["nextCursor"].as_str().unwrap(), true).unwrap();
        let prefix = first + text + second["patch"].as_str().unwrap();
        assert!(patch.starts_with(&prefix));
        assert!(prefix.contains("---old\n+++new"));
        let (pages, _) = index(&patch);
        let change = patch.find("---old").unwrap();
        let end = pages.iter().find(|p| p.offset > change).unwrap().offset;
        assert_eq!(prefix.len(), end);
        assert_eq!(second["nextCursor"], end.to_string());
        let tail = load(&repo, &id, &end.to_string(), false).unwrap();
        assert!(patch[end..].starts_with(tail["patch"].as_str().unwrap()));
        assert!(tail["patch"].as_str().unwrap().len() <= PAGE_BYTES);
    }

    #[test]
    fn lookup_uses_the_page_containing_the_marker_even_at_a_boundary() {
        let header = "--- a/f\n+++ b/f\n@@ -1 +1,2 @@\n";
        let first = format!("{header} {}\n", "x".repeat(PAGE_BYTES - header.len() - 2));
        let patch = format!("{first}+{}", "界".repeat(PAGE_BYTES));
        let (pages, change) = index(&patch);
        assert_eq!(change, Some(1));
        let (text, next, _, mid) = read_page(
            &mut Cursor::new(patch.as_bytes()),
            0,
            patch.len(),
            &pages,
            first.len(),
            change,
        )
        .unwrap();
        assert!(!mid && text.starts_with("+界"));
        assert_eq!(next, Some(pages[2].offset.to_string()));
        assert_eq!(index(&first).1, None);
        let old: Header = serde_json::from_value(json!({"metadata":{}, "pages":pages})).unwrap();
        assert_eq!(old.first_change_page, None);
    }

    #[test]
    fn indexed_pages_bound_reads_and_preserve_utf8_line_numbers() {
        struct Counted {
            source: Cursor<Vec<u8>>,
            bytes: usize,
        }
        impl Read for Counted {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let n = self.source.read(buf)?;
                self.bytes += n;
                Ok(n)
            }
        }
        impl Seek for Counted {
            fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
                self.source.seek(to)
            }
        }

        let long = "界".repeat(PAGE_BYTES);
        let patch = format!("diff --git a/f b/f\n@@ -8,3 +12,3 @@\n-old\n+{long}\n context\n@@ -90,1 +97,1 @@\n-a\n+b\n");
        let (pages, _) = index(&patch);
        let mut cursor = Counted {
            source: Cursor::new(patch.as_bytes().to_vec()),
            bytes: 0,
        };
        let mut output = String::new();
        for page in &pages {
            let (text, next, lines, mid) =
                read_page(&mut cursor, 0, patch.len(), &pages, page.offset, None).unwrap();
            if page.offset > 0 {
                assert_eq!((lines.old, lines.new, mid), (9, 12, true));
            }
            assert_eq!(
                next,
                (output.len() + text.len() < patch.len())
                    .then(|| (output.len() + text.len()).to_string())
            );
            assert!(text.len() <= PAGE_BYTES);
            output.push_str(&text);
        }
        assert_eq!(output, patch);
        assert_eq!(cursor.bytes, patch.len()); // Includes the first page.
        let start = patch.find(" context").unwrap();
        let (_, _, line, mid) =
            read_page(&mut cursor, 0, patch.len(), &pages, start, None).unwrap();
        assert_eq!((line.old, line.new, mid), (9, 13, false));
        let (_, _, line, mid) =
            read_page(&mut cursor, 0, patch.len(), &pages, patch.len(), None).unwrap();
        assert_eq!((line.old, line.new, mid), (91, 98, false));
        let invalid = patch.find('界').unwrap() + 1;
        assert_eq!(
            read_page(&mut cursor, 0, patch.len(), &pages, invalid, None)
                .unwrap_err()
                .code,
            "INVALID_ARGUMENT"
        );
        assert_eq!(
            read_page(&mut cursor, 0, patch.len(), &pages, patch.len() + 1, None)
                .unwrap_err()
                .code,
            "INVALID_ARGUMENT"
        );
    }

    #[test]
    fn compact_and_full_patches_remain_bound_to_project_and_expire() {
        let temp = tempfile::tempdir().unwrap();
        let mut repo = Repo {
            background: false,
            root: temp.path().into(),
            cache: temp.path().join("cache"),
            git: "git".into(),
        };
        let patch = "--- a/f\n+++ b/f\n@@ -1 +1 @@\n-一\n+二\n";
        for full in [true, false] {
            let meta = json!({"repoId":digest(repo.root.as_os_str().as_encoded_bytes()),"repoToken":"valid",
                "path":"f","base":"indexToWorktree","byteLength":patch.len().to_string(),"fullContext":full});
            let (id, first, next) = store(&repo, &meta, patch).unwrap();
            assert_eq!(first, patch);
            assert!(next.is_none());
            let path = repo.cache.join(format!("diff-{id}.patch"));
            let contents = fs::read(&path).unwrap();
            let newline = contents.iter().position(|&b| b == b'\n').unwrap();
            let header: Value = serde_json::from_slice(&contents[..newline]).unwrap();
            assert_eq!(header["metadata"], meta);
            assert_eq!(&contents[newline + 1..], patch.as_bytes());
            assert_eq!(load(&repo, &id, "0", false).unwrap()["patch"], patch);
            repo.root.push("other");
            assert_eq!(
                load(&repo, &id, "0", true).unwrap_err().code,
                "PERMISSION_DENIED"
            );
            repo.root.pop();
            let cached = fs::File::options().write(true).open(&path).unwrap();
            cached.set_len(contents.len() as u64 - 1).unwrap();
            assert_eq!(load(&repo, &id, "0", true).unwrap_err().code, "IO_ERROR");
            fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(SystemTime::now() - Duration::from_secs(610))
                .unwrap();
            assert_eq!(
                load(&repo, &id, "0", true).unwrap_err().code,
                "STALE_CURSOR"
            );
        }
    }
}
