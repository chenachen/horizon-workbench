use super::{digest, id, native_decode, native_encode, HostError};
use serde::{Deserialize, Deserializer, Serialize};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::Arc,
};

type ById = HashMap<Arc<str>, (Arc<str>, Arc<str>)>;
type ByProject = HashMap<Arc<str>, HashMap<Arc<str>, Arc<str>>>;

/// Only the forward map is persisted, in the original fileId -> [project, path]
/// format. Both directions live under the registry lock and share their strings.
#[derive(Clone, Default, Serialize)]
#[serde(transparent)]
pub struct FilePaths {
    by_id: ById,
    #[serde(skip)]
    by_project: ByProject,
}

impl<'de> Deserialize<'de> for FilePaths {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut by_id = ById::deserialize(deserializer)?;
        let mut by_project = ByProject::new();
        for (file_id, (project, path)) in &mut by_id {
            let entry = by_project.entry(project.clone());
            *project = entry.key().clone();
            let index = entry.or_default();
            if let Some(previous) = index.get(path) {
                // Old registries can contain both the deleted destination and
                // the renamed file. Prefer the moved ID, then break ties stably.
                let original = digest(format!("{project}\0{path}"));
                if previous.as_ref() != original && (file_id.as_ref() == original || previous < file_id) {
                    continue;
                }
                index.remove(path);
            }
            index.insert(path.clone(), file_id.clone());
        }
        by_id.retain(|id, (project, path)| by_project[project].get(path) == Some(id));
        Ok(Self { by_id, by_project })
    }
}

impl FilePaths {
    pub fn get(&self, file_id: &str) -> Option<(&str, &str)> {
        self.by_id
            .get(file_id)
            .map(|(owner, path)| (owner.as_ref(), path.as_ref()))
    }

    pub fn contains_key(&self, file_id: &str) -> bool {
        self.by_id.contains_key(file_id)
    }

    pub fn id_for(&self, project: &str, encoded: &str) -> Option<&str> {
        self.by_project
            .get(project)?
            .get(encoded)
            .map(AsRef::as_ref)
    }

    /// A rename keeps the old ID. Recreating its former path must not take it back.
    pub(super) fn register(&mut self, project: &str, encoded: String) -> (Arc<str>, bool) {
        if let Some(paths) = self.by_project.get(project) {
            if let Some(existing) = paths.get(encoded.as_str()) {
                return (existing.clone(), false);
            }
        }
        let stable = digest(format!("{project}\0{encoded}"));
        let file_id: Arc<str> = if self.contains_key(&stable) {
            id()
        } else {
            stable
        }
        .into();
        let path: Arc<str> = encoded.into();
        let owner = self
            .by_project
            .get_key_value(project)
            .map(|(key, _)| key.clone())
            .unwrap_or_else(|| Arc::from(project));
        self.by_project
            .entry(owner.clone())
            .or_default()
            .insert(path.clone(), file_id.clone());
        self.by_id.insert(file_id.clone(), (owner, path));
        (file_id, true)
    }

    pub(crate) fn relocate(
        &mut self,
        project: &str,
        from: &Path,
        to: &Path,
    ) -> Result<Vec<Arc<str>>, HostError> {
        let Some(index) = self.by_project.get_mut(project) else {
            return Ok(Vec::new());
        };
        let mut displaced = Vec::new();
        for (file_id, (owner, path)) in &mut self.by_id {
            if owner.as_ref() != project {
                continue;
            }
            let original = native_decode(path)?;
            let Ok(relative) = original.strip_prefix(from) else {
                continue;
            };
            let target = if relative.as_os_str().is_empty() {
                to.to_owned()
            } else {
                to.join(relative)
            };
            index.remove(path);
            *path = native_encode(&target).into();
            if let Some(old_id) = index.remove(path) {
                displaced.push(old_id);
            }
            index.insert(path.clone(), file_id.clone());
        }
        for old_id in &displaced {
            self.by_id.remove(old_id);
        }
        Ok(displaced)
    }

    // Disconnected files retain their IDs. Only remove identities retired by
    // a rename or by deduplication when loading an older registry.
    pub(super) fn prune_session(&self, session: &mut serde_json::Value) {
        let known = |id: &serde_json::Value| id.as_str().is_some_and(|id| self.contains_key(id));
        if let Some(tabs) = session["tabs"].as_array_mut() {
            tabs.retain(|tab| known(&tab["fileId"]));
        }
        if let Some(expanded) = session["expandedEntryIds"].as_array_mut() {
            expanded.retain(known);
        }
        if session["activeFileId"].is_string() && !known(&session["activeFileId"]) {
            session["activeFileId"] = serde_json::Value::Null;
        }
    }

    pub(super) fn remove_project(&mut self, project: &str, grants: &mut HashSet<String>) {
        self.by_project.remove(project);
        self.by_id.retain(|file_id, (owner, _)| {
            if owner.as_ref() != project {
                return true;
            }
            grants.remove(file_id.as_ref());
            false
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn assert_shared(paths: &FilePaths) {
        for (id, (owner, path)) in &paths.by_id {
            let (project, index) = paths.by_project.get_key_value(owner).unwrap();
            let (key, value) = index.get_key_value(path).unwrap();
            assert!(Arc::ptr_eq(owner, project));
            assert!(Arc::ptr_eq(path, key));
            assert!(Arc::ptr_eq(id, value));
        }
    }

    #[test]
    fn legacy_format_roundtrips_and_both_indexes_share_allocations() {
        let old = json!({
            "alpha": ["project", "YQ=="],
            "beta": ["project", "Yg=="],
            "other": ["second", "YQ=="]
        });
        let mut paths: FilePaths = serde_json::from_value(old.clone()).unwrap();
        assert_eq!(serde_json::to_value(&paths).unwrap(), old);
        assert_eq!(paths.id_for("project", "YQ=="), Some("alpha"));
        assert_eq!(paths.id_for("second", "YQ=="), Some("other"));
        let (id, inserted) = paths.register("project", "Yg==".into());
        assert!(!inserted);
        assert_eq!(id.as_ref(), "beta");
        paths.register("project", "Yw==".into());
        paths.register("third", "Yw==".into());
        assert_shared(&paths);
        let mut grants = HashSet::from(["alpha".to_owned(), "other".to_owned()]);
        paths.remove_project("project", &mut grants);
        assert_eq!(grants, HashSet::from(["other".to_owned()]));
        assert_eq!(paths.id_for("project", "YQ=="), None);
        assert_eq!(paths.get("beta"), None);
        assert_eq!(paths.get("other"), Some(("second", "YQ==")));
        assert_shared(&paths);
    }

    #[test]
    fn rename_into_deleted_path_keeps_moved_id_after_restart() {
        let mut paths = FilePaths::default();
        let (from, to) = (Path::new("new.txt"), Path::new("removed.txt"));
        let (deleted, _) = paths.register("p", native_encode(to));
        let (moved, _) = paths.register("p", native_encode(from));
        paths.relocate("p", from, to).unwrap();
        let restored: FilePaths = serde_json::from_value(serde_json::to_value(&paths).unwrap()).unwrap();
        for index in [&paths, &restored] {
            assert_eq!(index.id_for("p", &native_encode(to)), Some(moved.as_ref()));
            assert!(!index.contains_key(&deleted));
            assert_shared(index);
        }
    }

    #[test]
    fn moved_paths_keep_ids_across_restart_and_reuse_of_old_names() {
        let mut paths = FilePaths::default();
        let from = Path::new("project");
        let to = Path::new("renamed");
        let before = native_encode(&from.join("目录").join("file.txt"));
        let after = native_encode(&to.join("目录").join("file.txt"));
        let (dir, _) = paths.register("p", native_encode(from));
        let (file, _) = paths.register("p", before.clone());
        let (other, _) = paths.register("q", before.clone());
        paths.relocate("p", from, to).unwrap();
        assert_eq!(paths.id_for("p", &before), None);
        assert_eq!(paths.id_for("p", &native_encode(to)), Some(dir.as_ref()));
        assert_eq!(paths.id_for("q", &before), Some(other.as_ref()));
        let (fresh, inserted) = paths.register("p", before.clone());
        assert!(inserted);
        assert_ne!(fresh, file);
        assert_shared(&paths);
        let saved = serde_json::to_vec(&paths).unwrap();
        let mut loaded: FilePaths = serde_json::from_slice(&saved).unwrap();
        assert_eq!(loaded.register("p", after), (file, false));
        assert_eq!(loaded.register("p", before), (fresh, false));
        assert_shared(&loaded);
    }
}
