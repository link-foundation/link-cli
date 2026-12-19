//! Tail repair never suppresses a corrupt complete record.
use anyhow::Result;
use link_cli::{FileTransitionLog, TransitionLogStore};
#[test]
fn complete_invalid_utf8_is_reported_and_preserved() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("journal");
    let bytes = b"committed\n\xff\n";
    std::fs::write(&path, bytes)?;
    let mut log = FileTransitionLog::open(&path)?;
    assert!(log.read_log_entries().is_err());
    drop(log);
    assert_eq!(std::fs::read(&path)?, bytes);
    Ok(())
}

#[test]
fn interior_damage_and_overlapping_stores_are_preserved() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("db.links");
    let names = dir.path().join("db.names.links");
    for path in [&db, &names] {
        std::fs::write(path, b"(1 1 1)\n")?;
        let err = link_cli::open_transitions_journal(&db, Some(path), false).unwrap_err();
        assert!(err.to_string().contains("overlaps database"));
        assert_eq!(std::fs::read(path)?, b"(1 1 1)\n");
    }
    let path = dir.path().join("db.transitions.log");
    let damaged = b"before\n\0damaged\nafter\n";
    std::fs::write(&path, damaged)?;
    let mut log = FileTransitionLog::open(&path)?;
    assert!(log
        .read_log_entries()
        .unwrap_err()
        .to_string()
        .contains("interior NUL"));
    assert_eq!(std::fs::read(path)?, damaged);
    Ok(())
}
