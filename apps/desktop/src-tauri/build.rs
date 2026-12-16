use std::{env, fs, path::Path};

fn collect_language_files(package: &Path, directory: &Path, entries: &mut Vec<String>) {
    let mut paths: Vec<_> = fs::read_dir(directory)
        .expect("read builtin language directory")
        .map(|entry| entry.expect("read builtin language entry").path())
        .collect();
    paths.sort();
    for path in paths {
        if path.is_dir() {
            collect_language_files(package, &path, entries);
        } else {
            let id = package.file_name().unwrap().to_str().unwrap();
            let relative = path
                .strip_prefix(package)
                .unwrap()
                .to_str()
                .unwrap()
                .replace('\\', "/");
            entries.push(format!(
                "({id:?}, {relative:?}, include_bytes!({path:?})),",
                path = path.to_str().unwrap(),
            ));
        }
    }
}

fn main() {
    let builtins = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../packages/plugins/builtins");
    println!("cargo:rerun-if-changed={}", builtins.display());
    let mut packages: Vec<_> = fs::read_dir(&builtins)
        .expect("read builtin packages")
        .map(|entry| entry.expect("read builtin package").path())
        .filter(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("horizon.language.")
                || path.file_name().unwrap().to_string_lossy().starts_with("horizon.semantic.")
        })
        .collect();
    packages.sort();
    let mut entries = Vec::new();
    for package in packages {
        collect_language_files(&package, &package, &mut entries);
    }
    let generated = format!(
        "const BUILTIN_LANGUAGE_FILES: &[(&str, &str, &[u8])] = &[\n{}\n];\n",
        entries.join("\n"),
    );
    fs::write(
        Path::new(&env::var("OUT_DIR").unwrap()).join("builtin_languages.rs"),
        generated,
    )
    .expect("write builtin language resources");
    let windows_msvc = std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");
    if windows_msvc {
        // Link the same Common Controls manifest into the app and Rust test
        // harnesses. Tauri's default resource embedding only covers the app.
        tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(
            tauri_build::WindowsAttributes::new_without_app_manifest(),
        ))
        .expect("failed to run tauri-build");
        let manifest = std::path::PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap())
            .join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
    } else {
        tauri_build::build();
    }
}
