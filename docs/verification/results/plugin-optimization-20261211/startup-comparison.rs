mod startup {
    use horizon_host::{
        extensions::{extension_gate, initialize},
        HostState,
    };
    use std::{
        collections::BTreeMap,
        env, fs,
        hint::black_box,
        path::{Path, PathBuf},
        time::{Instant, SystemTime},
    };
    fn sample(n: usize, mut f: impl FnMut()) -> Vec<f64> {
        let mut x = Vec::new();
        for _ in 0..n {
            let b = Instant::now();
            f();
            x.push(b.elapsed().as_secs_f64() * 1000.0);
        }
        x.sort_by(f64::total_cmp);
        x
    }
    fn report(n: &str, v: &[f64]) {
        println!(
            "{} n={} median={:.3} p95={:.3} ms",
            n,
            v.len(),
            (v[(v.len() - 1) / 2] + v[v.len() / 2]) / 2.0,
            v[(95 * v.len()).div_ceil(100) - 1]
        )
    }
    fn collect_files(dir: &Path, files: &mut BTreeMap<PathBuf, (SystemTime, Vec<u8>)>) {
        for item in fs::read_dir(dir).unwrap() {
            let path = item.unwrap().path();
            if path.is_dir() {
                collect_files(&path, files);
            } else {
                files.insert(
                    path.clone(),
                    (
                        fs::metadata(&path).unwrap().modified().unwrap(),
                        fs::read(path).unwrap(),
                    ),
                );
            }
        }
    }
    fn language_files(dir: &Path) -> BTreeMap<PathBuf, (SystemTime, Vec<u8>)> {
        let mut files = BTreeMap::new();
        for item in fs::read_dir(dir.join("extensions/packages")).unwrap() {
            let item = item.unwrap();
            if item
                .file_name()
                .to_string_lossy()
                .starts_with("horizon.language.")
            {
                collect_files(&item.path(), &mut files);
            }
        }
        files
    }
    pub fn main() {
        let dir = PathBuf::from(env::args().nth(1).unwrap());
        let state = HostState::new(dir.clone()).unwrap();
        let t = Instant::now();
        initialize(&state).unwrap();
        println!(
            "initial isolated empty registry init {:.3} ms",
            t.elapsed().as_secs_f64() * 1000.0
        );
        let reg = dir.join("extensions/registry.json");
        println!("registry bytes {}", fs::metadata(&reg).unwrap().len());
        let before = language_files(&dir);
        initialize(&state).unwrap();
        let after = language_files(&dir);
        let rewrites = after
            .iter()
            .filter(|(path, (mtime, data))| {
                before
                    .get(*path)
                    .is_some_and(|(old_time, old_data)| old_time != mtime && old_data == data)
            })
            .collect::<Vec<_>>();
        println!(
            "unchanged language files rewritten {} of {}, {} bytes",
            rewrites.len(),
            before.len(),
            rewrites
                .iter()
                .map(|(_, (_, data))| data.len())
                .sum::<usize>()
        );
        let warm = sample(15, || initialize(&state).unwrap());
        report("warm initialize", &warm);
        let gate = sample(100, || {
            extension_gate(&state, "horizon.files", None).unwrap()
        });
        report("warm single files gate", &gate);
        let gates = sample(50, || {
            for id in [
                "horizon.files",
                "horizon.editor",
                "horizon.search",
                "horizon.git",
                "horizon.terminal",
                "horizon.launch",
                "horizon.agent",
            ] {
                black_box(extension_gate(&state, id, None).is_ok());
            }
        });
        report("warm seven bootstrap gates", &gates);
    }
}
mod bootstrap {
    use horizon_host::{extensions::initialize, projects::dispatch, Call, HostState};
    use std::{env, hint::black_box, path::PathBuf, sync::Arc, time::Instant};
    pub fn main() {
        let state = Arc::new(HostState::new(PathBuf::from(env::args().nth(1).unwrap())).unwrap());
        initialize(&state).unwrap();
        let mut call = Call {
            protocol_version: 1,
            request_id: "bootstrap-probe".into(),
            method: "app_bootstrap".into(),
            scope: Default::default(),
            params: Default::default(),
            idempotency_key: None,
        };
        call.scope["kind"] = "app".into();
        call.params["protocolVersion"] = 1.into();
        let request = || {
            let value = dispatch(state.clone(), call.clone()).unwrap();
            assert_eq!(value["availableServices"].as_array().unwrap().len(), 11);
            black_box(value);
        };
        for _ in 0..5 {
            request();
        }
        let mut times = Vec::new();
        for _ in 0..100 {
            let b = Instant::now();
            request();
            times.push(b.elapsed().as_secs_f64() * 1000.0);
        }
        times.sort_by(f64::total_cmp);
        println!(
            "bootstrap n=100 median={:.3} p95={:.3} ms",
            (times[49] + times[50]) / 2.0,
            times[94]
        );
    }
}
fn main() {
    if std::env::args().nth(2).as_deref() == Some("bootstrap") {
        bootstrap::main()
    } else {
        startup::main()
    }
}
