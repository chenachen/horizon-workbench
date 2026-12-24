//! Quick Open and the agent share a bounded, ignore-aware list of project paths.
//! Only Quick Open can supplement it with local history and literal file names.
use crate::{
    protocol::{allowed, string},
    state::native_decode,
    Call, HostError, HostState,
};
use ignore::{WalkBuilder, WalkState};
use serde_json::{json, Value};
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, HashSet},
    fs,
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

const MAX_PATHS: usize = 100_000;
const MAX_BYTES: usize = 32 * 1024 * 1024;
const MAX_RECENT: usize = 100;

struct Entry {
    relative: PathBuf,
    key: String,
}

impl Entry {
    fn new(relative: PathBuf) -> Self {
        let key = relative.to_string_lossy().replace('\\', "/").to_lowercase();
        Self { relative, key }
    }
}

#[derive(Default)]
struct Snapshot {
    version: u64,
    files: Vec<Entry>,
    directories: HashSet<PathBuf>,
    bytes: usize,
    truncated: bool,
}

pub struct ProjectPaths {
    root: PathBuf,
    version: AtomicU64,
    current: Mutex<Option<Arc<Snapshot>>>,
    // Only builders wait on this lock. Readers keep using the previous snapshot.
    build: Mutex<()>,
}

impl ProjectPaths {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            version: AtomicU64::new(1),
            current: Mutex::new(None),
            build: Mutex::new(()),
        }
    }

    pub fn usage(&self) -> (usize, usize) {
        self.current
            .lock()
            .unwrap()
            .as_ref()
            .map_or((0, 0), |s| (s.files.len(), s.bytes))
    }

    fn stale(&self, snapshot: &Snapshot) -> bool {
        snapshot.version != self.version.load(Ordering::Acquire)
    }

    fn load(&self) -> Arc<Snapshot> {
        let _builder = self.build.lock().unwrap();
        if let Some(snapshot) = self
            .current
            .lock()
            .unwrap()
            .clone()
            .filter(|s| !self.stale(s))
        {
            return snapshot;
        }
        // Capture before walking: an event during this build must survive publication.
        let version = self.version.load(Ordering::Acquire);
        let result = Mutex::new(Snapshot {
            version,
            ..Snapshot::default()
        });
        let threads = std::thread::available_parallelism()
            .map_or(4, usize::from)
            .min(8);
        WalkBuilder::new(&self.root)
            .threads(threads)
            .hidden(false)
            .require_git(false)
            .follow_links(false)
            .filter_entry(|e| e.file_name() != ".git")
            .build_parallel()
            .run(|| {
                Box::new(|item| {
                    let Ok(item) = item else {
                        return WalkState::Continue;
                    };
                    let Some(kind) = item.file_type() else {
                        return WalkState::Continue;
                    };
                    if !kind.is_dir() && !kind.is_file() {
                        return WalkState::Continue;
                    }
                    let Ok(path) = item.path().strip_prefix(&self.root) else {
                        return WalkState::Continue;
                    };
                    let file = kind.is_file().then(|| Entry::new(path.to_owned()));
                    let bytes =
                        path.as_os_str().len() + file.as_ref().map_or(0, |entry| entry.key.len());
                    let mut out = result.lock().unwrap();
                    if out.files.len() >= MAX_PATHS || out.bytes + bytes > MAX_BYTES {
                        out.truncated = true;
                        return WalkState::Quit;
                    }
                    out.bytes += bytes;
                    if let Some(file) = file {
                        out.files.push(file);
                    } else {
                        out.directories.insert(path.to_owned());
                    }
                    WalkState::Continue
                })
            });
        let snapshot = Arc::new(result.into_inner().unwrap());
        *self.current.lock().unwrap() = Some(snapshot.clone());
        snapshot
    }

    fn affected(&self, path: &Path, structural: bool) -> bool {
        #[cfg(windows)]
        let (path, root) = (dunce::simplified(path), dunce::simplified(&self.root));
        #[cfg(not(windows))]
        let root = &self.root;
        let Ok(relative) = path.strip_prefix(root) else {
            return true;
        };
        if relative.ends_with(".git/info/exclude") {
            return true;
        }
        if relative.components().any(|part| part.as_os_str() == ".git") {
            return false;
        }
        if !structural && !is_ignore_file(relative) {
            return false;
        }
        // A child change below a pruned directory (e.g. node_modules) cannot
        // affect the listing. Creating/removing the directory itself still can.
        let current = self.current.lock().unwrap();
        current.as_ref().is_none_or(|s| {
            s.truncated
                || self.stale(s)
                || relative
                    .parent()
                    .is_none_or(|parent| s.directories.contains(parent))
        })
    }
}

fn is_ignore_file(path: &Path) -> bool {
    path.file_name()
        .is_some_and(|name| name == ".gitignore" || name == ".ignore")
}

pub fn invalidate(state: &HostState, project: &str, paths: &[PathBuf], structural: bool) {
    let cache = state
        .path_search_cache
        .lock()
        .unwrap()
        .get(project)
        .cloned();
    if let Some(index) = cache {
        if paths.is_empty() || paths.iter().any(|p| index.affected(p, structural)) {
            index.version.fetch_add(1, Ordering::Release);
        }
    }
}

fn trim(state: &HostState, project: &str) {
    let activity = state.last_activity.lock().unwrap();
    let mut cache = state.path_search_cache.lock().unwrap();
    while cache.len() > 4
        || cache.values().map(|index| index.usage().1).sum::<usize>() > 2 * MAX_BYTES
    {
        let oldest = cache
            .keys()
            .filter(|id| id.as_str() != project)
            .min_by_key(|id| activity.get(*id))
            .cloned();
        let Some(id) = oldest else { break };
        cache.remove(&id);
    }
}

fn index_for(state: &HostState, project: &str, root: PathBuf) -> Arc<ProjectPaths> {
    let mut cache = state.path_search_cache.lock().unwrap();
    if let Some(index) = cache.get(project).filter(|index| index.root == root) {
        return index.clone();
    }
    let index = Arc::new(ProjectPaths::new(root));
    cache.insert(project.to_owned(), index.clone());
    drop(cache);
    trim(state, project);
    index
}

// A literal query can name an ignored local file. Never feed a raw path to
// the file registry, follow a link outside the root, or accept a Windows ADS.
fn literal(root: &Path, query: &str) -> Option<PathBuf> {
    let path = Path::new(query);
    if query.is_empty()
        || query.contains([':', '\0'])
        || path.components().any(|c| {
            !matches!(c, Component::Normal(_) | Component::CurDir)
                || c.as_os_str().eq_ignore_ascii_case(".git")
        })
    {
        return None;
    }
    let mut absolute = root.to_owned();
    for part in path.components() {
        if part == Component::CurDir {
            continue;
        }
        absolute.push(part);
        if fs::symlink_metadata(&absolute).ok()?.is_symlink() {
            return None;
        }
    }
    let canonical = absolute.canonicalize().ok()?;
    let relative = canonical.strip_prefix(root).ok()?;
    canonical.is_file().then(|| relative.to_owned())
}

fn recent(state: &HostState, project: &str, root: &Path, ids: &Value) -> Vec<PathBuf> {
    let registry = state.registry.lock().unwrap();
    ids.as_array()
        .into_iter()
        .flatten()
        .take(MAX_RECENT)
        .filter_map(|id| {
            let (owner, encoded) = registry.paths.get(id.as_str()?)?;
            if owner != project {
                return None;
            }
            let path = native_decode(encoded).ok()?;
            let relative = path.strip_prefix(root).ok()?;
            if relative.components().any(|c| c.as_os_str() == ".git") {
                return None;
            }
            Some(relative.to_owned())
        })
        .collect()
}

type Hit<'a> = (Reverse<i64>, &'a Path);

fn rank_paths<'a>(
    files: &'a [Entry],
    extras: &'a [Entry],
    query: &str,
    limit: usize,
    cancelled: impl Fn() -> bool,
) -> Result<(Vec<Hit<'a>>, bool), HostError> {
    let mut best = BinaryHeap::with_capacity(limit);
    let mut truncated = false;
    let mut seen = HashSet::new();
    for (i, entry) in extras.iter().enumerate() {
        let Some(score) = fuzzy_score(&entry.key, query) else {
            continue;
        };
        if seen.insert(entry.relative.as_path()) {
            best.push((
                Reverse(score + (MAX_RECENT + 1 - i) as i64),
                entry.relative.as_path(),
            ));
            if best.len() > limit {
                best.pop();
                truncated = true;
            }
        }
    }
    if !query.is_empty() {
        for batch in files.chunks(256) {
            if cancelled() {
                return Err(HostError::new("CANCELLED", "路径查询已取消"));
            }
            for entry in batch {
                let Some(score) = fuzzy_score(&entry.key, query) else {
                    continue;
                };
                if !seen.is_empty() && seen.contains(entry.relative.as_path()) {
                    continue;
                }
                let candidate = (Reverse(score), entry.relative.as_path());
                if best.len() < limit {
                    best.push(candidate);
                } else {
                    truncated = true;
                    if let Some(mut worst) = best.peek_mut() {
                        if candidate < *worst {
                            *worst = candidate;
                        }
                    }
                }
            }
        }
    }
    if cancelled() {
        return Err(HostError::new("CANCELLED", "路径查询已取消"));
    }
    Ok((best.into_sorted_vec(), truncated))
}

fn fuzzy_score(path: &str, query: &str) -> Option<i64> {
    if query.is_empty() {
        return Some(0);
    }
    if path == query {
        return Some(40_000);
    }
    let name = path.rsplit('/').next().unwrap_or(path);
    if name == query {
        return Some(30_000 - path.len() as i64);
    }
    if let Some(position) = name.find(query) {
        return Some(20_000 - position as i64 - path.len() as i64);
    }
    if let Some(position) = path.find(query) {
        return Some(10_000 - position as i64 - path.len() as i64);
    }
    let mut chars = path.chars().enumerate();
    let mut first = None;
    let mut last = 0;
    for target in query.chars() {
        let (index, _) = chars.find(|(_, ch)| *ch == target)?;
        first.get_or_insert(index);
        last = index;
    }
    Some(5_000 - (last - first.unwrap_or(0)) as i64 - path.len() as i64)
}

pub(super) fn query(state: &Arc<HostState>, call: &Call) -> Result<Value, HostError> {
    let p = &call.params;
    allowed(
        p,
        &[
            "query",
            "generation",
            "limit",
            "quickOpen",
            "recentFileIds",
            "preview",
            "warmup",
        ],
    )?;
    let project = call.project_id()?;
    let raw = string(p, "query")?.replace('\\', "/");
    let quick = p["quickOpen"] == true;
    let warmup = p["warmup"] == true;
    let limit = p["limit"].as_u64().unwrap_or(100).clamp(1, 1000) as usize;
    let query = raw.trim_start_matches("./").to_lowercase();
    if !quick && !warmup && query.is_empty() {
        return Ok(json!({"items":[],"generation":p["generation"],"truncated":false}));
    }

    let index = index_for(state, project, state.project_root(project)?);
    // Also cover projects opened with their tree collapsed. With no watcher,
    // avoid silently serving a snapshot forever.
    let watched = crate::watch::ensure(state, project).is_ok();
    let current = index.current.lock().unwrap().clone();
    let stale = !watched || current.as_ref().is_none_or(|s| index.stale(s));
    let preview = quick && !warmup && p["preview"] == true && stale;
    let snapshot = if stale && !preview {
        if !watched {
            index.version.fetch_add(1, Ordering::Release);
        }
        let fresh = index.load();
        trim(state, project);
        Some(fresh)
    } else {
        current
    };
    if warmup {
        return Ok(json!({"items":[],"generation":p["generation"],"truncated":false}));
    }

    let root = &index.root;
    let mut extras = Vec::new();
    if quick {
        if let Some(path) = literal(root, &raw) {
            extras.push(Entry::new(path));
        }
        for path in recent(state, project, root, &p["recentFileIds"]) {
            let entry = Entry::new(path);
            if fuzzy_score(&entry.key, &query).is_some() && root.join(&entry.relative).is_file() {
                extras.push(entry);
            }
        }
    }
    let files = snapshot.as_ref().map_or(&[][..], |s| s.files.as_slice());
    let (candidates, truncated) = rank_paths(files, &extras, &query, limit, || {
        state.is_cancelled(&call.request_id)
    })?;
    // An in-flight scan can outlive relocation, cache eviction or project close.
    if !state
        .path_search_cache
        .lock()
        .unwrap()
        .get(project)
        .is_some_and(|live| Arc::ptr_eq(live, &index))
    {
        return Err(HostError::new("STALE_SCOPE", "项目索引已释放"));
    }
    let mut file_ref = state.file_ref_mapper(project);
    let mut items = Vec::with_capacity(candidates.len());
    for (Reverse(score), path) in candidates {
        let path = root.join(path);
        if preview && !path.is_file() {
            continue;
        }
        // Snapshot entries came from a non-following walk under the canonical
        // root. Avoid canonicalizing up to 100 parent paths per keypress.
        let file = if quick {
            state.register_file_ref(project, root, &path)
        } else {
            file_ref(&path)
        };
        match file {
            Ok(file) => items.push(json!({"file":file,"score":score})),
            Err(e) if e.code == "NOT_FOUND" || e.code == "PERMISSION_DENIED" => continue,
            Err(e) => return Err(e),
        }
    }
    // Quick Open references stay live in this host; session_update persists
    // the selected tab. Do not flush the full registry on every keystroke.
    if !quick {
        state.persist_paths()?;
    }
    let partial = !query.is_empty() && snapshot.is_some_and(|s| s.truncated);
    Ok(json!({
        "items": items, "generation": p["generation"], "truncated": truncated || partial,
        "indexTruncated": partial, "needsRefresh": preview
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_queries_share_a_build_and_refresh_replaces_the_snapshot() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("first"), "x").unwrap();
        let index = ProjectPaths::new(root.path().to_owned());
        let barrier = std::sync::Barrier::new(4);
        let snapshots = std::thread::scope(|s| {
            let readers: Vec<_> = (0..4)
                .map(|_| {
                    s.spawn(|| {
                        barrier.wait();
                        index.load()
                    })
                })
                .collect();
            readers
                .into_iter()
                .map(|reader| reader.join().unwrap())
                .collect::<Vec<_>>()
        });
        for snapshot in &snapshots {
            assert!(Arc::ptr_eq(&snapshots[0], snapshot));
        }
        fs::write(root.path().join("second"), "y").unwrap();
        index.version.fetch_add(1, Ordering::Release);
        assert!(index.stale(&snapshots[0]));
        let next = index.load();
        assert!(!index.stale(&next));
        assert_eq!(next.files.len(), 2);
        assert_eq!(snapshots[0].files.len(), 1);
    }

    #[test]
    fn literal_lookup_rejects_escapes_and_git_internals() {
        let parent = tempfile::tempdir().unwrap();
        let root = parent.path().join("repo");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git/config"), "x").unwrap();
        fs::write(parent.path().join("outside"), "x").unwrap();
        let root = root.canonicalize().unwrap();
        assert!(literal(&root, ".git/config").is_none());
        assert!(literal(&root, "../outside").is_none());
        assert!(literal(&root, parent.path().join("outside").to_str().unwrap()).is_none());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(parent.path(), root.join("link")).unwrap();
            assert!(literal(&root, "link/outside").is_none());
        }
    }

    #[test]
    fn ranked_page_agrees_with_full_sort_and_handles_ties() {
        let paths: Vec<_> = (0..513)
            .rev()
            .map(|i| Entry::new(format!("module-{i}/界面/Component{i}.tsx").into()))
            .collect();
        for query in ["c", "界面", "ct", "module-10", "none"] {
            let mut all: Vec<_> = paths
                .iter()
                .filter_map(|p| {
                    fuzzy_score(&p.key, query).map(|score| (Reverse(score), p.relative.as_path()))
                })
                .collect();
            all.sort();
            for limit in [1, 100, 513, 1000] {
                let (page, truncated) = rank_paths(&paths, &[], query, limit, || false).unwrap();
                assert_eq!(truncated, all.len() > limit);
                assert_eq!(page, &all[..limit.min(all.len())]);
            }
        }
        assert_eq!(
            rank_paths(&paths, &[], "a", 1, || true).unwrap_err().code,
            "CANCELLED"
        );
    }
}
