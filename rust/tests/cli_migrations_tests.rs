use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Output},
};

use anyhow::Result;
use serde_json::{json, Value};
use tempfile::{tempdir, TempDir};

const RENAME: &str = "(((task: key value)) ((job: key value)))";
const BACKFILL: &str = "(() ((backfill: value key)))";
const REMOVE: &str = "(((job: key value)) ())";
const RESTORE: &str = "(() ((job: key value)))";

struct Store {
    dir: TempDir,
    db: PathBuf,
}

impl Store {
    fn seed() -> Result<Self> {
        let dir = tempdir()?;
        let db = dir.path().join("state.links");
        let input = dir.path().join("bootstrap.lino");
        fs::write(
            &input,
            "(key: key key)\n(value: value value)\n(task: key value)\n",
        )?;
        let store = Self { dir, db };
        store.ok(&["--transactions", "--in", input.to_str().unwrap()]);
        Ok(store)
    }

    fn manifest(&self, entries: Value) -> Result<()> {
        fs::write(
            self.dir.path().join("state.links.migrations.json"),
            serde_json::to_vec(&entries)?,
        )?;
        Ok(())
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_clink"))
            .arg("--db")
            .arg(&self.db)
            .args(args)
            .output()
            .unwrap()
    }

    fn ok(&self, args: &[&str]) -> String {
        let result = self.run(args);
        assert!(
            result.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout).unwrap()
    }

    fn fails(&self, args: &[&str], pattern: &str) {
        let result = self.run(args);
        let error = String::from_utf8_lossy(&result.stderr);
        assert_eq!(result.status.code(), Some(1), "{args:?}: {error}");
        assert!(error.contains(pattern), "{args:?}: {error}");
    }

    fn directory(&self) -> &Path {
        self.dir.path()
    }
}

#[test]
fn migrations_survive_retention_and_reverse_in_order_without_losing_later_writes() -> Result<()> {
    let store = Store::seed()?;
    let rename = json!({"id": "rename", "up": RENAME});
    store.manifest(json!([rename, {"id": "backfill", "up": BACKFILL}]))?;

    assert!(store
        .ok(&["--migrate", "list"])
        .starts_with("pending\trename\t"));
    assert!(store.ok(&["--migrate", "plan"]).contains("up\tbackfill\t"));
    store.fails(&["--after"], "Migration required");
    store.ok(&["--migrate", "up", "--migration-target", "rename"]);
    let all = store.ok(&["--migration-mode", "auto-up", "--after"]);
    assert!(all.contains("(job: key value)") && all.contains("(backfill: value key)"));
    assert!(store.ok(&["--migrate", "up"]).is_empty());

    let log = store.directory().join("state.transitions.log");
    OpenOptions::new()
        .append(true)
        .open(&log)?
        .write_all("__transactions:sequence:20\n".repeat(300).as_bytes())?;
    store.ok(&["--retention", "sized:1", "(() ((later: job job)))"]);
    assert!(fs::read_to_string(log)?.contains("__transactions:migrations:checkpoint:"));
    store.manifest(json!([rename]))?;
    let older = store.ok(&["--migration-mode", "auto-down", "--after"]);
    assert!(older.contains("(later: job job)") && !older.contains("(backfill:"));
    store.ok(&["--migrate", "down"]);
    assert!(store
        .ok(&["--migration-target", "base", "--after"])
        .contains("(later: task task)"));
    store.manifest(json!([{"id": "rename", "up": format!("{RENAME} ")}]))?;
    store.fails(&["--migrate", "list"], "immutable");
    Ok(())
}

#[test]
fn migration_range_and_conflicting_inverse_rollback_atomically() -> Result<()> {
    let store = Store::seed()?;
    let rename = json!({"id": "rename", "up": RENAME});
    store.manifest(json!([rename, {"id": "remove", "up": REMOVE}]))?;
    store.fails(&["--migrate", "up"], "explicit down query");
    assert!(store
        .ok(&["--migrate", "list"])
        .starts_with("pending\trename\t"));
    assert!(store
        .ok(&["--migration-target", "base", "--after"])
        .contains("(task: key value)"));

    store.manifest(json!([rename, {"id": "remove", "up": REMOVE, "down": RESTORE}]))?;
    store.ok(&["--migrate", "up"]);
    store.manifest(json!([rename]))?;
    assert!(store
        .ok(&["--migration-mode", "auto-down", "--after"])
        .contains("(job: key value)"));
    store.ok(&["(((job: key value)) ((changed: key value)))"]);
    store.fails(&["--migrate", "down"], "Rollback conflict");
    assert!(store.ok(&["--after"]).contains("(changed: key value)"));
    assert!(store
        .ok(&["--migrate", "list"])
        .starts_with("applied\trename\t"));
    Ok(())
}
