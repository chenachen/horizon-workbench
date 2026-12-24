use super::{run_locked, Call, HostState};
use serde_json::json;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};

const IDLE: Duration = Duration::from_secs(60);

#[derive(Default)]
pub(super) struct RepoAccess {
    pub gate: RwLock<()>,
    pub remote: tokio::sync::Mutex<()>,
    pending: Mutex<Option<Pending>>,
}

struct Pending {
    project: String,
    id: String,
    due: Instant,
}

impl RepoAccess {
    pub fn note_activity(&self) {
        if let Some(job) = self.pending.lock().unwrap().as_mut() {
            job.due = Instant::now() + IDLE;
        }
    }

    pub fn cancel_pending(&self, project: Option<&str>) {
        let mut pending = self.pending.lock().unwrap();
        if pending
            .as_ref()
            .is_some_and(|job| project.is_none_or(|p| p == job.project))
        {
            *pending = None;
        }
    }

    // Only the first fetch starts a timer. Later fetches extend its deadline.
    fn enqueue(&self, project: &str) -> Option<String> {
        let mut pending = self.pending.lock().unwrap();
        let due = Instant::now() + IDLE;
        if let Some(job) = pending.as_mut().filter(|job| job.project == project) {
            job.due = due;
            return None;
        }
        let id = uuid::Uuid::new_v4().to_string();
        *pending = Some(Pending {
            project: project.into(),
            id: id.clone(),
            due,
        });
        Some(id)
    }

    // Never queue ahead of an interactive request. Once started, allow status
    // and previews to run while serializing maintenance with all Git writes.
    fn try_idle(&self, id: &str) -> Option<Result<(RwLockReadGuard<'_, ()>, MutexGuard<'_, ()>), Duration>> {
        let mut pending = self.pending.lock().unwrap();
        let job = pending.as_ref().filter(|job| job.id == id)?;
        let wait = job.due.saturating_duration_since(Instant::now());
        if !wait.is_zero() {
            return Some(Err(wait));
        }
        let Ok(guard) = self.gate.try_write() else {
            return Some(Err(Duration::from_secs(5)));
        };
        let Ok(remote) = self.remote.try_lock() else {
            return Some(Err(Duration::from_secs(5)));
        };
        *pending = None;
        Some(Ok((RwLockWriteGuard::downgrade(guard), remote)))
    }

    pub fn schedule(self: &Arc<Self>, state: &Arc<HostState>, root: PathBuf, mut call: Call) {
        let Ok(project) = call.project_id().map(str::to_owned) else {
            return;
        };
        let Some(id) = self.enqueue(&project) else {
            return;
        };
        call.request_id = id;
        call.method = "git_maintenance".into();
        call.params = json!({});
        call.idempotency_key = None;
        let access = self.clone();
        let state = Arc::downgrade(state);
        tokio::spawn(async move {
            let _lease = loop {
                match access.try_idle(&call.request_id) {
                    None => return,
                    Some(Err(wait)) => tokio::time::sleep(wait).await,
                    Some(Ok(guard)) => break guard,
                }
            };
            let Some(state) = state.upgrade() else { return };
            if state.project_root(&project).as_deref().ok() != Some(root.as_path()) {
                return;
            }
            // Recheck extension policy and use the ordinary supervised sidecar.
            if let Err(error) =
                run_locked(&state, &call, &root, Some(project), json!({}), false).await
            {
                eprintln!("Git auto maintenance skipped ({})", error.code);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_maintenance_coalesces_yields_to_work_and_serializes_writes() {
        let access = RepoAccess::default();
        let id = access.enqueue("a").unwrap();
        assert!(access.enqueue("a").is_none());
        access.pending.lock().unwrap().as_mut().unwrap().due = Instant::now();
        access.note_activity();
        assert!(access.try_idle(&id).unwrap().is_err());
        access.pending.lock().unwrap().as_mut().unwrap().due = Instant::now();
        let foreground = access.gate.try_read().unwrap();
        assert!(access.try_idle(&id).unwrap().is_err());
        drop(foreground);
        let fetching = access.remote.try_lock().unwrap();
        assert!(access.try_idle(&id).unwrap().is_err());
        assert!(access.gate.try_write().is_ok());
        drop(fetching);
        let job = access.try_idle(&id).unwrap().unwrap();
        assert!(access.remote.try_lock().is_err());
        assert!(access.gate.try_read().is_ok());
        assert!(access.gate.try_write().is_err());
        drop(job);
        assert!(access.gate.try_write().is_ok());
        assert!(access.try_idle(&id).is_none());
    }

    #[tokio::test]
    #[ignore = "requires a built horizon-git sidecar and a full idle interval"]
    async fn supervised_fetch_returns_before_idle_repack() {
        use super::super::{dispatch_call, resource_snapshot};
        use std::{fs, path::Path, process::Command};

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        let remote = tmp.path().join("remote");
        let git = |cwd: &Path, args: &[&str]| {
            let out = Command::new("git")
                .current_dir(cwd)
                .args(args)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        for dir in [&remote, &root] {
            fs::create_dir(dir).unwrap();
            git(dir, &["init", "-q", "-b", "main"]);
        }
        let commit = || {
            git(
                &remote,
                &[
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                    "commit",
                    "--allow-empty",
                    "-m",
                    "test",
                ],
            )
        };
        commit();
        git(
            &root,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        );
        git(&root, &["config", "fetch.unpackLimit", "1"]);
        git(&root, &["fetch", "origin"]);
        git(&root, &["reset", "--hard", "origin/main"]);
        git(&root, &["branch", "--set-upstream-to=origin/main"]);
        git(&root, &["config", "gc.autoPackLimit", "1"]);
        git(&root, &["config", "maintenance.auto", "true"]);
        git(&root, &["config", "maintenance.gc.enabled", "true"]);
        commit();

        let state = Arc::new(HostState::new(tmp.path().join("data")).unwrap());
        crate::extensions::initialize(&state).unwrap();
        let id = state.register_project(root.clone(), None, None).unwrap()["project"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let call = |method: &str, params| {
            dispatch_call(
                state.clone(),
                Call {
                    protocol_version: 1,
                    request_id: uuid::Uuid::new_v4().to_string(),
                    method: method.into(),
                    scope: json!({"kind":"project","projectId":id}),
                    idempotency_key: None,
                    params,
                },
            )
        };
        assert_eq!(
            call("git_maintenance", json!({})).await.unwrap_err().code,
            "NOT_FOUND"
        );
        let before = call("git_status", json!({})).await.unwrap();
        let after = call(
            "git_mutate",
            json!({
                "operation":"fetch", "upstream":"origin/main", "sourceRef":"main",
                "expectedRepoToken":before["repoToken"], "repoId":before["repoId"],
            }),
        )
        .await
        .unwrap();
        assert_eq!(after["snapshot"]["upstream"]["behind"], 1);
        let access = super::super::lock_repo(&state.project_root(&id).unwrap().to_string_lossy());
        let due = || access.pending.lock().unwrap().as_ref().map(|job| job.due);
        let pending = due().unwrap();
        let args = json!({"repoId":before["repoId"], "sourceRef":"main", "upstream":"origin/main"});
        {
            let _busy = super::super::AUTO_FETCH.try_lock().unwrap();
            assert_eq!(call("git_auto_fetch", args.clone()).await.unwrap_err().code, "RESOURCE_BUSY");
        }
        assert_eq!(call("git_auto_fetch", args.clone()).await.unwrap()["changed"], false);
        assert_eq!(due(), Some(pending), "an unchanged ref should not schedule maintenance");
        commit();
        assert_eq!(call("git_auto_fetch", args).await.unwrap()["changed"], true);
        assert!(due().unwrap() > pending);
        assert_eq!(call("git_status", json!({})).await.unwrap()["upstream"]["behind"], 2);
        let packs = || {
            fs::read_dir(root.join(".git/objects/pack"))
                .unwrap()
                .filter_map(Result::ok)
                .filter(|f| f.path().extension().is_some_and(|x| x == "pack"))
                .count()
        };
        assert_eq!(packs(), 3);
        tokio::time::sleep(IDLE / 2).await;
        call("git_status", json!({})).await.unwrap();
        assert_eq!(packs(), 3);
        tokio::time::timeout(IDLE / 2 + Duration::from_secs(15), async {
            while packs() != 1 || !resource_snapshot(Some(&id)).is_empty() {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        })
        .await
        .expect("idle maintenance must finish and release the whole sidecar process tree");
    }

    #[test]
    fn stopped_jobs_cannot_claim_a_new_timer() {
        let access = RepoAccess::default();
        let old = access.enqueue("a").unwrap();
        access.cancel_pending(Some("b"));
        assert!(access.try_idle(&old).is_some());
        access.cancel_pending(Some("a"));
        let new = access.enqueue("a").unwrap();
        assert!(access.try_idle(&old).is_none());
        access.cancel_pending(None);
        assert!(access.try_idle(&new).is_none());
    }
}
