//! Exercise the recommended composition with real file locks and flushes.
#![cfg(not(target_arch = "wasm32"))]

use link_cli::engine::recovery::repair_journal_file;
use link_cli::engine::replication::{ReplicatedLog, Synchronization};
use link_cli::engine::{Constraint, Engine, EngineOptions};
use link_cli::{FileTransitionLog, LinksStorage};
use std::fs;
use std::sync::Barrier;

#[test]
fn concurrent_forks_replicate_and_recover_an_acknowledged_revision() {
    let dir = tempfile::tempdir().unwrap();
    let primary = dir.path().join("primary");
    let replica = dir.path().join("replica");
    let options = EngineOptions {
        require_durable_flush: true,
        constraints: vec![Constraint::UniqueNames, Constraint::References],
        ..EngineOptions::default()
    };
    let open = || {
        let log = ReplicatedLog::new(
            FileTransitionLog::open_exclusive(&primary).unwrap(),
            vec![FileTransitionLog::open_exclusive(&replica).unwrap()],
            Synchronization::Synchronous {
                acknowledgements: 2,
            },
        )
        .unwrap();
        Engine::<u32, _>::open(log, options.clone())
    };
    let db = open().unwrap();
    assert!(FileTransitionLog::open_exclusive(&primary).is_err());
    let mut seed = db.begin().unwrap();
    for index in 1..=4 {
        seed.ensure_link_created(index).unwrap();
    }
    seed.commit().unwrap();
    drop(seed);

    // Every edit has the same merge base, independent of scheduling.
    let ready = Barrier::new(4);
    std::thread::scope(|scope| {
        for index in 1..=4 {
            let ready = &ready;
            let db = &db;
            scope.spawn(move || {
                db.fork_and_merge(|tx| {
                    ready.wait();
                    tx.set_name(index, Some(format!("writer-{index}")))?;
                    Ok(())
                })
                .unwrap();
            });
        }
    });
    assert_eq!(db.snapshot().unwrap().revision, 5);
    drop(db);
    let complete = fs::read(&replica).unwrap();
    assert_eq!(fs::read(&primary).unwrap(), complete);
    // Simulate restoring an older primary. Refuse writes until the histories
    // have been checked, preserving the original as repair evidence.
    let last = complete[..complete.len() - 1]
        .iter()
        .rposition(|b| *b == b'\n')
        .unwrap()
        + 1;
    fs::write(&primary, &complete[..last]).unwrap();
    assert!(open()
        .err()
        .unwrap()
        .to_string()
        .contains("repair the primary"));
    let repair = repair_journal_file::<u32>(&primary, &[&replica], &options).unwrap();
    assert_eq!((repair.recovery.source, repair.recovery.revision), (1, 5));
    assert_eq!(
        fs::read(repair.preserved.unwrap()).unwrap(),
        &complete[..last]
    );
    let reopened = open().unwrap();
    let snapshot = reopened.snapshot().unwrap();
    for index in 1..=4 {
        assert_eq!(
            snapshot.get(index).unwrap().name,
            Some(format!("writer-{index}"))
        );
    }
}
