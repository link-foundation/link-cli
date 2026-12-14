//! Compound LiNo requests on the plain session wire path (issue #226).
#[path = "common/storage.rs"]
mod storage;

use anyhow::Result;
use link_cli::protocol::{error_message, query_document, LinksSessions};
use link_cli::{
    CommitMode, GenericTransactionsDecorator, LinkError, LogRetentionPolicy, NamedTypeLinks,
    NamedTypesDecorator, TransitionLogStore,
};

const QUERY: &str = "(() ((data: data data) (sync: sync sync)))";
const COMMIT: &str = "__transactions:commit:";

#[derive(Default)]
struct Log {
    entries: Vec<String>,
    flushed: usize,
    reject_transition: Option<usize>,
    reject_commit: bool,
}

impl TransitionLogStore for Log {
    fn append_log_entry(&mut self, entry: &str) -> Result<(), LinkError> {
        if entry.starts_with("__transactions:transition:") {
            if let Some(left) = &mut self.reject_transition {
                *left -= 1;
                if *left == 0 {
                    self.reject_transition = None;
                    return Err(LinkError::Transaction("later write rejected".into()));
                }
            }
        }
        if self.reject_commit && entry.starts_with(COMMIT) {
            return Err(LinkError::Transaction("commit rejected".into()));
        }
        self.entries.push(entry.to_owned());
        Ok(())
    }

    fn read_log_entries(&mut self) -> Result<Vec<String>, LinkError> {
        Ok(self.entries.clone())
    }

    fn flush_log(&mut self) -> Result<(), LinkError> {
        self.flushed = self.entries.len();
        Ok(())
    }
}

type Store = GenericTransactionsDecorator<u32, NamedTypesDecorator, Log>;

fn store() -> Result<(storage::NamedFiles, Store)> {
    let (files, links) = storage::named()?;
    Ok((
        files,
        Store::new(
            links,
            Log::default(),
            LogRetentionPolicy::Infinite,
            CommitMode::Sync,
            false,
        )?,
    ))
}

#[test]
fn wire_query_flushes_one_exact_journal_id_before_reply() -> Result<()> {
    let (_files, mut tx) = store()?;
    let mut sessions = LinksSessions::new(&mut tx);
    let id = sessions.open(None);
    let reply = sessions.request(id, &format!("(query: '{QUERY}')"));
    assert!(!reply.contains("error:"), "{reply}");
    let rows = sessions.store().journal();
    assert_eq!(rows.len(), 6);
    let owner = rows[0].transaction_id;
    assert!(rows.iter().all(|row| row.transaction_id == owner));
    let log = sessions.store().log_store();
    let commits: Vec<_> = log.entries[..log.flushed]
        .iter()
        .filter(|line| line.starts_with(COMMIT))
        .collect();
    assert_eq!(commits, [&format!("{COMMIT}{owner:032x}")]);
    let count = log.entries.len();
    assert!(sessions.request(id, "").contains("data"));
    assert!(sessions.request(id, "(get-name: x)").contains("error:"));
    assert_eq!(sessions.store().log_store().entries.len(), count);
    Ok(())
}

#[test]
fn later_rejection_restores_rows_and_names_and_allows_retry() -> Result<()> {
    let (_files, mut tx) = store()?;
    tx.log_store_mut().reject_transition = Some(6);
    let mut sessions = LinksSessions::new(tx);
    let id = sessions.open(None);
    let mut changes = Vec::new();
    let reply = sessions.execute_observed(id, &query_document(QUERY), &mut changes);
    assert!(error_message(&reply)
        .unwrap()
        .contains("later write rejected"));
    assert!(changes.is_empty());
    assert!(sessions.store_mut().all_links().is_empty());
    for name in ["data", "sync"] {
        assert_eq!(sessions.store_mut().get_by_name(name)?, None);
    }
    assert!(!sessions
        .store()
        .log_store()
        .entries
        .iter()
        .any(|entry| entry.starts_with(COMMIT)));
    let reply = sessions.execute_observed(id, &query_document(QUERY), &mut changes);
    assert_eq!(error_message(&reply), None);
    assert_eq!(changes.len(), 2);
    Ok(())
}

#[test]
fn commit_failure_suppresses_subscription_changes() -> Result<()> {
    let (_files, mut tx) = store()?;
    tx.log_store_mut().reject_commit = true;
    let mut sessions = LinksSessions::new(tx);
    let id = sessions.open(None);
    let mut changes = Vec::new();
    let reply = sessions.execute_observed(id, &query_document(QUERY), &mut changes);
    assert!(error_message(&reply).unwrap().contains("commit rejected"));
    assert!(changes.is_empty());
    Ok(())
}

#[path = "common/permissions_world.rs"]
mod world;

#[test]
fn denied_update_keeps_the_sessions_prior_ownership() -> Result<()> {
    let (_files, mut tx) = store()?;
    let (types, subjects, _, _) = world::make_world(tx.inner_mut(), None)?;
    let policy = link_cli::PermissionPolicy::in_data(tx.inner_mut())?;
    let mut sessions = LinksSessions::with_permissions(tx, policy);
    let alice = sessions.open(Some(subjects["alice"]));
    sessions.request(alice, "(create: (0 0))");
    let created = sessions.created(alice).unwrap().clone();
    assert_eq!(created.len(), 1);
    let link = *created.iter().next().unwrap();
    let before = sessions.store_mut().get_link(link);
    let reply = sessions.request(
        alice,
        &format!("(update: ({link} {} {link}))", types["Secret"]),
    );
    assert_eq!(reply, format!("(error: 'Forbidden: update {link}')"));
    assert_eq!(sessions.created(alice), Some(&created));
    assert_eq!(sessions.store_mut().get_link(link), before);
    let reply = sessions.request(
        alice,
        &format!("(update: ({link} {} {link}))", types["Note"]),
    );
    assert!(!reply.contains("error:"), "{reply}");
    Ok(())
}
