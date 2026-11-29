use std::collections::{BTreeMap, BTreeSet};

use anyhow::{ensure, Result};
use link_cli::{LinksStorage, QueryProcessor};
use serde::{Deserialize, Serialize};

use super::{Applied, CliTransaction};

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Image {
    row: Option<[u32; 2]>,
    name: Option<String>,
}

type Snapshot = BTreeMap<u32, Image>;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Change {
    index: u32,
    before: Image,
    after: Image,
}

impl Change {
    pub(super) fn loses_identity(&self) -> bool {
        self.before.row.is_some() && self.after.row.is_none()
    }
}

pub(super) fn capture(storage: &mut impl CliTransaction) -> Result<Snapshot> {
    let inner = storage.transactions().inner_mut();
    let mut result = Snapshot::new();
    for row in inner.all_links() {
        result.entry(row.index).or_default().row = Some([row.source, row.target]);
    }
    for (index, name) in inner.capture_names()?.unwrap_or_default() {
        result.entry(index).or_default().name = Some(name);
    }
    Ok(result)
}

pub(super) fn changes(before: &Snapshot, after: &Snapshot) -> Vec<Change> {
    before
        .keys()
        .chain(after.keys())
        .copied()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter_map(|index| {
            let left = before.get(&index).cloned().unwrap_or_default();
            let right = after.get(&index).cloned().unwrap_or_default();
            (left != right).then_some(Change {
                index,
                before: left,
                after: right,
            })
        })
        .collect()
}

pub(super) fn reverse(
    storage: &mut impl CliTransaction,
    processor: &QueryProcessor,
    applied: &Applied,
) -> Result<()> {
    let current = capture(storage)?;
    for change in &applied.changes {
        let actual = current.get(&change.index).cloned().unwrap_or_default();
        ensure!(
            actual == change.after,
            "Rollback conflict at link {}.",
            change.index
        );
    }
    if let Some(down) = &applied.down {
        processor.process_query(storage, down)?;
        let after = capture(storage)?;
        let touched: BTreeSet<_> = applied.changes.iter().map(|change| change.index).collect();
        for change in changes(&current, &after) {
            ensure!(
                change.before == Image::default() || touched.contains(&change.index),
                "Explicit rollback would change unrelated link {}.",
                change.index
            );
        }
        protect_references(&current, &after)?;
        return Ok(());
    }
    let mut desired = current.clone();
    for change in &applied.changes {
        if change.before == Image::default() {
            desired.remove(&change.index);
        } else {
            desired.insert(change.index, change.before.clone());
        }
    }
    protect_references(&current, &desired)?;
    // Release changing pairs and names before assigning their former owners.
    for change in &applied.changes {
        if change.before.row != change.after.row && change.after.row.is_some() {
            storage.update(change.index, 0, 0)?;
        }
        if change.before.name != change.after.name && change.after.name.is_some() {
            storage.remove_name(change.index)?;
        }
    }
    for change in &applied.changes {
        if change.before.row.is_none() && change.after.row.is_some() {
            storage.delete(change.index)?;
        }
    }
    for change in &applied.changes {
        if let Some([source, target]) = change
            .before
            .row
            .filter(|_| change.before.row != change.after.row)
        {
            storage.update(change.index, source, target)?;
        }
        if let Some(name) = change
            .before
            .name
            .as_ref()
            .filter(|_| change.before.name != change.after.name)
        {
            storage.set_name(change.index, name)?;
        }
    }
    ensure!(
        capture(storage)? == desired,
        "Rollback conflicts with existing links or names."
    );
    Ok(())
}

fn protect_references(before: &Snapshot, after: &Snapshot) -> Result<()> {
    let removed: BTreeSet<_> = before
        .iter()
        .filter(|(index, image)| {
            image.row.is_some() && after.get(index).and_then(|image| image.row).is_none()
        })
        .map(|(&index, _)| index)
        .collect();
    for (index, image) in after {
        if let Some([source, target]) = image.row {
            ensure!(
                !removed.contains(&source) && !removed.contains(&target),
                "Rollback would remove a link still referenced by link {index}."
            );
        }
    }
    Ok(())
}
