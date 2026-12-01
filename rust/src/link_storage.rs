//! LinkStorage - Persistent storage for links
//!
//! This module provides the LinkStorage struct for managing link persistence.

use anyhow::{Context, Result};
use doublets::decorators::DecoratorsExt;
use doublets::Doublets;
use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};

use crate::error::LinkError;
use crate::indexed_links::LinksMap;
use crate::link::Link;
use crate::named_type_links::escape_lino_reference;
use crate::storage::StorageRevision;
use crate::text_storage_format::{
    name_metadata, needs_name_metadata, parse_link_line, parse_name_metadata, NAME_HEADER,
};
use crate::united_links_file;

/// Callback invoked once per `(before, after)` change a write produced.
///
/// The upstream decorators turn a single write into a cascade of changes, so
/// the layers above the storage — names, transactions, the query processor —
/// only stay in sync if they can see all of them. This is the equivalent of the
/// `WriteHandler` the C# implementation threads through every decorator. A
/// change whose `after` [`is null`](Link::is_null) is a deletion.
pub type ChangeObserver<'a, T = u32> =
    &'a mut dyn FnMut(crate::GenericLink<T>, crate::GenericLink<T>);

/// Adapts a [`ChangeObserver`] to the `doublets` write handler signature.
fn observe(
    observer: &mut dyn FnMut(Link, Link),
    before: doublets::Link<u32>,
    after: doublets::Link<u32>,
) -> doublets::data::Flow {
    observer(Link::from(before), Link::from(after));
    doublets::data::Flow::Continue
}

/// The file a save writes before replacing `db_path`: `db.links.<pid>.<random>.saving`
/// beside it, so the rename stays on one file system and no saves share it (#194).
fn saving_path(db_path: &Path) -> PathBuf {
    let mut name = db_path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{}.saving", crate::storage::lock::unique_token()));
    db_path.with_file_name(name)
}

/// Prefix of the database line that records the freed addresses.
///
/// It is a comment so that a database written by this version still loads in
/// one that predates it, and so that a database written before it still loads
/// here — [`LinkStorage::restore_unused`] reconstructs the list when the line
/// is absent.
const UNUSED_HEADER: &str = "# unused:";

/// LinkStorage provides persistent storage for links
/// Corresponds to the storage functionality in NamedLinksDecorator in C#
pub struct LinkStorage {
    links: LinksMap,
    names: HashMap<u32, String>,
    name_to_id: HashMap<String, u32>,
    /// The highest address ever handed out and not given back, i.e. the
    /// `AllocatedLinks` counter of the C# store.
    allocated: u32,
    /// Addresses below [`Self::allocated`] that were freed and can be handed
    /// out again, most recently freed last.
    ///
    /// The C# store keeps the same set as a linked list threaded through the
    /// freed links themselves, pushing and popping at its head; a stack is the
    /// same structure without the threading.
    unused: Vec<u32>,
    db_path: PathBuf,
    revision: StorageRevision,
    trace: bool,
    /// Whether the file is the binary store of the C# CLI, which a save
    /// then writes again (see [`crate::united_links_file`]).
    united: bool,
}

impl LinkStorage {
    /// Creates a new LinkStorage instance
    ///
    /// The database location is accepted as any [`AsRef<Path>`], so
    /// embedding applications can pass a `PathBuf` (or an `OsStr` on
    /// platforms with non-UTF-8 paths) instead of a `&str`.
    pub fn new<P: AsRef<Path>>(db_path: P, trace: bool) -> Result<Self> {
        let db_path = db_path.as_ref().to_path_buf();
        let exists = db_path.exists();
        let mut storage = Self {
            links: LinksMap::default(),
            names: HashMap::new(),
            name_to_id: HashMap::new(),
            allocated: 0,
            unused: Vec::new(),
            db_path,
            revision: StorageRevision::default(),
            trace,
            united: false,
        };

        // Load existing database if it exists
        if exists {
            storage.load()?;
        }
        storage.revision = StorageRevision::of(&storage.db_path)?;

        Ok(storage)
    }

    /// Creates a storage that lives only in memory: it never reads or writes
    /// a file, and [`LinkStorage::save`] keeps nothing.
    ///
    /// This is the store of the browser workbench, where there is no file
    /// system, so queries there merge, cascade and reuse addresses exactly as
    /// they do in the CLI.
    pub fn in_memory(trace: bool) -> Self {
        Self {
            links: LinksMap::default(),
            names: HashMap::new(),
            name_to_id: HashMap::new(),
            allocated: 0,
            unused: Vec::new(),
            db_path: PathBuf::new(),
            revision: StorageRevision::default(),
            trace,
            united: false,
        }
    }

    /// Own the exact recycling state for query preview without file I/O.
    pub(crate) fn query_copy(&self) -> Self {
        let mut copy = Self::in_memory(false);
        copy.links = LinksMap::Plain(self.links.iter().map(|(id, row)| (*id, *row)).collect());
        copy.names = self.names.clone();
        copy.name_to_id = self.name_to_id.clone();
        copy.allocated = self.allocated;
        copy.unused = self.unused.clone();
        if self.links.indexed().is_some() {
            copy.enable_indexed_lookups();
        }
        copy
    }

    /// Adds an optional lookup-index decorator, retaining the scan-based
    /// implementation when this builder is not called. Indexes use O(n) memory
    /// and are rebuilt from persisted links when enabled after opening a store.
    pub fn with_indexed_lookups(mut self) -> Self {
        self.enable_indexed_lookups();
        self
    }

    pub(crate) fn enable_indexed_lookups(&mut self) {
        self.links.enable_index();
        if self.trace {
            crate::diagnostics::stderr!(
                "[TRACE] IndexedLinksDecorator enabled for {} links",
                self.links.len()
            );
        }
    }

    pub(crate) fn indexed_query(
        &self,
        index: Option<u32>,
        source: Option<u32>,
        target: Option<u32>,
    ) -> Option<Vec<&Link>> {
        self.links
            .indexed()
            .map(|lookup| lookup.query(index, source, target))
    }

    /// Whether this storage was made by [`LinkStorage::in_memory`].
    pub fn is_in_memory(&self) -> bool {
        self.db_path.as_os_str().is_empty()
    }

    /// The database file this storage reads from and writes to, empty for an
    /// [in-memory](LinkStorage::in_memory) storage.
    pub fn database_path(&self) -> &Path {
        &self.db_path
    }

    /// The revision of the database file observed at the last load or save.
    pub fn observed_revision(&self) -> StorageRevision {
        self.revision
    }

    /// Re-reads the database file's revision fingerprint, marking the
    /// current on-disk state as "seen" for
    /// [`LinksStorage::has_external_changes`](crate::LinksStorage::has_external_changes).
    pub fn refresh_observed_revision(&mut self) -> Result<(), LinkError> {
        if self.is_in_memory() {
            return Ok(());
        }
        self.revision = StorageRevision::of(&self.db_path)?;
        Ok(())
    }

    /// Replaces in-memory state only after the entire database loads successfully.
    pub fn reload_from_disk(&mut self) -> Result<()> {
        let mut loaded = if self.is_in_memory() {
            Self::in_memory(self.trace)
        } else {
            Self::new(&self.db_path, self.trace)?
        };
        if self.links.indexed().is_some() {
            loaded.enable_indexed_lookups();
        }
        *self = loaded;
        Ok(())
    }

    /// Loads links from the database file
    fn load(&mut self) -> Result<()> {
        if united_links_file::is_united(&self.db_path)? {
            return self.load_united();
        }
        let file = File::open(&self.db_path)
            .with_context(|| format!("Failed to open database: {}", self.db_path.display()))?;

        let reader = BufReader::new(file);
        let mut recorded_unused = None;

        for (number, line) in reader.lines().enumerate() {
            let line = line.with_context(|| {
                format!(
                    "Failed to read {} at line {}",
                    self.db_path.display(),
                    number + 1
                )
            })?;
            let line = line.trim();

            if let Some(addresses) = line.strip_prefix(UNUSED_HEADER) {
                recorded_unused = Some(Self::parse_unused_header(addresses));
                continue;
            }

            if let Some(metadata) = line.strip_prefix(NAME_HEADER) {
                let (id, name) = parse_name_metadata(metadata).with_context(|| {
                    format!(
                        "Invalid name metadata in {} at line {}",
                        self.db_path.display(),
                        number + 1
                    )
                })?;
                self.set_name(id, &name);
                continue;
            }

            if line.is_empty() || line.starts_with('#') {
                continue;
            }

            // Parse link format: (index source target) or (index source target "name")
            if let Some((link, name)) = parse_link_line(line) {
                self.links.insert(link.index, link);
                if link.index > self.allocated {
                    self.allocated = link.index;
                }
                if let Some(name) = name {
                    self.set_name(link.index, &name);
                }
            }
        }

        self.unused = self.restore_unused(recorded_unused);

        if self.trace {
            crate::diagnostics::stderr!(
                "[TRACE] Loaded {} links from {}",
                self.links.len(),
                self.db_path.display()
            );
        }

        Ok(())
    }

    /// Loads the binary file of the C# CLI; its free list is the stack.
    fn load_united(&mut self) -> Result<()> {
        let image = united_links_file::read(&self.db_path)?;
        for link in image.links {
            self.links.insert(link.index, link);
        }
        self.allocated = image.allocated;
        self.unused = image.unused;
        self.united = true;
        if self.trace {
            crate::diagnostics::stderr!(
                "[TRACE] Loaded {} links from binary {}",
                self.links.len(),
                self.db_path.display()
            );
        }
        Ok(())
    }

    /// Parses the addresses recorded by an [`UNUSED_HEADER`] line into the
    /// stack order the allocator uses.
    ///
    /// The line lists them the way the C# store's free list reads — most
    /// recently freed first — and the stack pops from its end, so the two are
    /// reverses of each other.
    fn parse_unused_header(addresses: &str) -> Vec<u32> {
        let mut unused: Vec<u32> = addresses
            .split_whitespace()
            .filter_map(|address| address.parse().ok())
            .collect();
        unused.reverse();
        unused
    }

    /// The freed-address stack to start from after a load.
    ///
    /// A database this version wrote records the stack, because the order
    /// decides which address the next link gets and nothing in the list of
    /// stored links implies it. A database written before this version (or by
    /// hand) does not, so the addresses missing below the highest stored one
    /// are recovered instead, lowest reused first — an order the file does at
    /// least determine.
    ///
    /// Addresses that a hand-edited file records but that are in use, or that
    /// sit above the highest stored link, are dropped: handing them out would
    /// overwrite a link or leave a hole the allocator would hand out twice.
    fn restore_unused(&self, recorded: Option<Vec<u32>>) -> Vec<u32> {
        match recorded {
            Some(recorded) => {
                let mut seen = HashSet::new();
                recorded
                    .into_iter()
                    .filter(|address| {
                        *address > 0
                            && *address < self.allocated
                            && !self.links.contains_key(address)
                            && seen.insert(*address)
                    })
                    .collect()
            }
            None => (1..self.allocated)
                .filter(|address| !self.links.contains_key(address))
                .rev()
                .collect(),
        }
    }

    /// Hands out the address of the next link, reusing a freed one first.
    ///
    /// This is `ResizableDirectMemoryLinks.AllocateLink` in the C#
    /// implementation: an address is only taken from beyond the end of the
    /// store when no freed one is left. Reuse is observable — it decides the
    /// address a query reports for a link it creates — so the two
    /// implementations have to agree on it.
    fn allocate(&mut self) -> u32 {
        match self.unused.pop() {
            Some(address) => address,
            None => {
                self.allocated += 1;
                self.allocated
            }
        }
    }

    /// Gives `address` back to the allocator.
    ///
    /// Freeing the highest allocated address shrinks the store rather than
    /// growing the free list, and takes with it every freed address that has
    /// become the new end — `ResizableDirectMemoryLinks.Delete` does exactly
    /// this, which is why C# reuses the address of a link it just appended
    /// before it reuses one freed earlier.
    fn release(&mut self, address: u32) {
        if address == 0 || address > self.allocated {
            return;
        }
        if address < self.allocated {
            self.unused.push(address);
            return;
        }
        self.allocated = address - 1;
        while let Some(position) = self
            .unused
            .iter()
            .position(|&freed| freed == self.allocated)
        {
            self.unused.remove(position);
            self.allocated -= 1;
        }
    }

    /// Saves all links to the database file; an in-memory storage has none.
    pub fn save(&self) -> Result<()> {
        if self.is_in_memory() {
            return Ok(());
        }
        // Write a new file next to the database and move it over the old one,
        // instead of truncating the database and rewriting it in place: a
        // process stopped in the middle of a save (Ctrl+C, a crash) then
        // leaves the previous complete file, not a truncated one (issue #108).
        // Nothing is synced to disk, so this does not survive a power loss.
        let saving = saving_path(&self.db_path);
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&saving)
            .with_context(|| format!("Failed to create database: {}", saving.display()))?;
        self.write_file(file, &saving)
            .and_then(|()| {
                std::fs::rename(&saving, &self.db_path).with_context(|| {
                    format!("Failed to replace database: {}", self.db_path.display())
                })
            })
            .inspect_err(|_| drop(std::fs::remove_file(&saving)))?;
        if self.trace {
            crate::diagnostics::stderr!(
                "[TRACE] Saved {} links to {}",
                self.links.len(),
                self.db_path.display()
            );
        }

        Ok(())
    }

    /// Writes the binary store a binary database was loaded from (names have
    /// no place in it, so a storage that holds any keeps them as text), and
    /// the database text otherwise.
    fn write_file(&self, file: File, path: &Path) -> Result<()> {
        if !self.united || !self.names.is_empty() {
            return self.write_to(file);
        }
        drop(file);
        let mut links: Vec<Link> = self.links.values().copied().collect();
        links.sort_by_key(|link| link.index);
        let image = united_links_file::UnitedImage {
            links,
            allocated: self.allocated,
            unused: self.unused.clone(),
        };
        united_links_file::write(path, &image)
    }

    /// Writes the database text of [`save`](Self::save) to `file`.
    fn write_to(&self, file: File) -> Result<()> {
        let mut writer = BufWriter::new(file);

        // The freed addresses first: which of them the next link gets is not
        // implied by the links that follow, and reloading has to resume the
        // allocator exactly where it stopped.
        if !self.unused.is_empty() {
            let recorded: Vec<String> = self.unused.iter().rev().map(u32::to_string).collect();
            writeln!(writer, "{UNUSED_HEADER} {}", recorded.join(" "))?;
        }

        // Sort by index for consistent output
        let mut links: Vec<_> = self.links.values().collect();
        links.sort_by_key(|l| l.index);

        for link in links {
            if let Some(name) = self
                .names
                .get(&link.index)
                .filter(|name| !needs_name_metadata(name))
            {
                writeln!(
                    writer,
                    "({} {} {} \"{}\")",
                    link.index, link.source, link.target, name
                )?;
            } else {
                writeln!(writer, "({} {} {})", link.index, link.source, link.target)?;
            }
        }

        // Names need not have rows. Controls use this versioned comment rather
        // than inserting line breaks into the line-oriented row grammar.
        let mut metadata = self
            .names
            .iter()
            .filter(|(id, name)| !self.links.contains_key(*id) || needs_name_metadata(name))
            .collect::<Vec<_>>();
        metadata.sort_by_key(|(id, _)| **id);
        for (id, name) in metadata {
            writeln!(writer, "{}", name_metadata(*id, name))?;
        }

        writer.flush()?;
        Ok(())
    }

    /// Creates a new link and returns its ID
    ///
    /// The address is the one `allocate` hands out: a freed one
    /// when the store has any, and only otherwise a fresh one past the end.
    pub fn create(&mut self, source: u32, target: u32) -> u32 {
        let id = self.allocate();

        let link = Link::new(id, source, target);
        self.links.insert(id, link);

        if self.trace {
            crate::diagnostics::stderr!("[TRACE] Created link: ({} {} {})", id, source, target);
        }

        id
    }

    /// Creates the link at `id`, as an empty `(id: 0 0)` link.
    ///
    /// Reaching a specific address means asking the allocator for links until
    /// it hands that one out, and the ones it handed out on the way are freed
    /// again — they were never asked for. This is `ILinksExtensions.EnsureCreated`
    /// in the C# implementation:
    ///
    /// ```csharp
    /// do { createdLink = creator(); createdLinks.Add(createdLink); }
    /// while (createdLink != max);
    /// for (var i = 0; i < createdLinks.Count; i++)
    ///     if (!nonExistentAddresses.Contains(createdLinks[i]))
    ///         links.Delete(createdLinks[i]);
    /// ```
    ///
    /// Freeing them in the order they were created is what leaves the last one
    /// on top of the free list, so it is the address the next created link
    /// gets.
    pub fn ensure_created(&mut self, id: u32) -> u32 {
        if id == 0 || self.links.contains_key(&id) {
            return id;
        }

        let mut passed_over = Vec::new();
        loop {
            let created = self.create(0, 0);
            if created == id {
                break;
            }
            passed_over.push(created);
        }

        for address in passed_over {
            let _ = self.delete_raw(address);
        }

        if self.trace {
            crate::diagnostics::stderr!("[TRACE] Ensured link: ({} 0 0)", id);
        }

        id
    }

    /// Gets a link by ID
    pub fn get(&self, id: u32) -> Option<&Link> {
        self.links.get(&id)
    }

    /// Checks if a link exists
    pub fn exists(&self, id: u32) -> bool {
        self.links.contains_key(&id)
    }

    /// Updates a link's source and target **without** applying any policy.
    ///
    /// This is the raw store operation, the equivalent of writing straight to
    /// `UnitedMemoryLinks` in the C# implementation. [`LinkStorage::update`]
    /// wraps it with the upstream uniqueness/usages decorators; use this method
    /// when you are supplying your own decorator stack (or deliberately want
    /// none).
    pub fn update_raw(&mut self, id: u32, source: u32, target: u32) -> Result<Link> {
        if let Some(before) = self.links.get(&id).copied() {
            if self.trace {
                crate::diagnostics::stderr!(
                    "[TRACE] Updating link {} from ({} {}) to ({} {})",
                    id,
                    before.source,
                    before.target,
                    source,
                    target
                );
            }
            self.links.insert(id, Link::new(id, source, target));
            Ok(before)
        } else {
            Err(LinkError::not_found(id).into())
        }
    }

    /// Deletes a link by ID **without** applying any policy.
    ///
    /// The raw counterpart of [`LinkStorage::delete`]: it removes exactly the
    /// requested link (and its name), leaving any link that referenced it
    /// dangling.
    pub fn delete_raw(&mut self, id: u32) -> Result<Link> {
        // Also remove the name mapping
        if let Some(name) = self.names.remove(&id) {
            self.name_to_id.remove(&name);
        }

        if let Some(link) = self.links.remove(&id) {
            self.release(id);
            if self.trace {
                crate::diagnostics::stderr!(
                    "[TRACE] Deleted link: ({} {} {})",
                    link.index,
                    link.source,
                    link.target
                );
            }
            Ok(link)
        } else {
            Err(LinkError::not_found(id).into())
        }
    }

    /// Updates a link's source and target through the upstream
    /// `doublets` uniqueness and usages resolution stack.
    ///
    /// This mirrors the C# implementation, which always talks to a
    /// `UnitedMemoryLinks` wrapped in
    /// `DecorateWithAutomaticUniquenessAndUsagesResolution()`. Concretely: if
    /// another link already holds `(source, target)`, every reference to `id`
    /// is re-pointed at that link and `id` is deleted, instead of storing a
    /// duplicate doublet.
    ///
    /// Returns the state the link was in before the operation. Use
    /// [`LinkStorage::update_raw`] for the undecorated write.
    pub fn update(&mut self, id: u32, source: u32, target: u32) -> Result<Link> {
        self.update_observed(id, source, target, &mut |_, _| {})
    }

    /// [`LinkStorage::update`], reporting every change the decorator stack made.
    ///
    /// Resolving a duplicate doublet re-points and deletes other links, so one
    /// call can produce several changes. Layers above the storage need to see
    /// all of them — the C# implementation gets them for free because its
    /// decorators forward to a `WriteHandler`:
    ///
    /// ```csharp
    /// var result = _links.Update(restriction, substitution, (before, after) => { ... });
    /// ```
    ///
    /// `observer` is that handler. A change with a null `after` is a deletion.
    ///
    /// The upstream resolver also reports the duplicate a link is merged into
    /// as an unchanged `(before, before)` pair — a documented deviation from
    /// C#, whose `LinksUniquenessResolver` reports nothing for it. That pair
    /// is not a change, so it is not passed on, and `--changes` lists the same
    /// records in both languages.
    pub fn update_observed(
        &mut self,
        id: u32,
        source: u32,
        target: u32,
        observer: ChangeObserver<'_>,
    ) -> Result<Link> {
        let before = *self
            .links
            .get(&id)
            .ok_or_else(|| LinkError::not_found(id))?;
        let mut resolved = (&mut *self).with_automatic_uniqueness_and_usages_resolution();
        resolved
            .update_by_with(
                [id],
                [id, source, target],
                &mut |before: doublets::Link<u32>, after| {
                    let merged_into = before == after && before.index != id;
                    if !merged_into {
                        observer(Link::from(before), Link::from(after));
                    }
                    doublets::data::Flow::Continue
                },
            )
            .map_err(LinkError::from)?;
        Ok(before)
    }

    /// Deletes a link through the upstream `doublets` uniqueness and usages
    /// resolution stack, cascading to every link that references it.
    ///
    /// This mirrors the C# implementation's
    /// `DecorateWithAutomaticUniquenessAndUsagesResolution()` behaviour: the
    /// link is reset to `(null, null)`, everything that still references it is
    /// deleted first, and only then is the link itself removed. Cycles
    /// terminate rather than recursing forever.
    ///
    /// Returns the state the requested link was in before the operation. Use
    /// [`LinkStorage::delete_raw`] for the undecorated removal.
    pub fn delete(&mut self, id: u32) -> Result<Link> {
        self.delete_observed(id, &mut |_, _| {})
    }

    /// [`LinkStorage::delete`], reporting every change the decorator stack made.
    ///
    /// A cascading delete removes every link that still referenced `id`, so one
    /// call can produce several changes; see [`LinkStorage::update_observed`].
    pub fn delete_observed(&mut self, id: u32, observer: ChangeObserver<'_>) -> Result<Link> {
        let before = *self
            .links
            .get(&id)
            .ok_or_else(|| LinkError::not_found(id))?;
        let mut resolved = (&mut *self).with_automatic_uniqueness_and_usages_resolution();
        resolved
            .delete_by_with([id], &mut |before, after| observe(observer, before, after))
            .map_err(LinkError::from)?;
        Ok(before)
    }

    /// Every stored link, ordered by address.
    ///
    /// The order is part of the contract, not an implementation detail: the
    /// query processor enumerates links through this method, so an
    /// unspecified order would make pattern matching — and with it the order
    /// `--changes` reports and the order a cascading delete visits usages —
    /// vary between runs of the very same query. `HashMap::values` is exactly
    /// such an order, seeded randomly per process. Sorting reproduces what the
    /// C# store does naturally: `UnitedMemoryLinks` walks allocated addresses
    /// from `1` upwards.
    pub fn all(&self) -> Vec<&Link> {
        let mut links: Vec<&Link> = self.links.values().collect();
        links.sort_unstable_by_key(|link| link.index);
        links
    }

    /// Returns all links matching a query pattern
    pub fn query(
        &self,
        index: Option<u32>,
        source: Option<u32>,
        target: Option<u32>,
    ) -> Vec<&Link> {
        if let Some(matched) = self.indexed_query(index, source, target) {
            return matched;
        }
        self.links
            .values()
            .filter(|link| {
                (index.is_none() || index == Some(link.index))
                    && (source.is_none() || source == Some(link.source))
                    && (target.is_none() || target == Some(link.target))
            })
            .collect()
    }

    /// Searches for a link with the given source and target.
    ///
    /// When several links share the pair, the lowest address wins, so the
    /// result never depends on hash map iteration order.
    pub fn search(&self, source: u32, target: u32) -> Option<u32> {
        if let Some(index) = self.links.indexed() {
            return index.search(source, target);
        }
        self.links
            .values()
            .filter(|link| link.source == source && link.target == target)
            .map(|link| link.index)
            .min()
    }

    /// Gets or creates a link with the given source and target.
    ///
    /// The two calls are fully qualified on purpose. [`LinkStorage`] also
    /// implements the upstream [`Doublets`] trait — including *for
    /// `&mut LinkStorage`*, so that a borrowed store can be decorated — and
    /// inside an inherent `&mut self` method the receiver's type is exactly
    /// `&mut LinkStorage`. Method resolution reaches the trait impl on the
    /// reference before it derefs to the inherent impl, so a bare
    /// `self.search(..)` silently resolves to [`Doublets::search`], which
    /// interprets [`LinksConstants::any`](doublets::data::LinksConstants) as a
    /// wildcard instead of matching it literally. Naming the inherent methods
    /// keeps the exact-match semantics this function documents.
    pub fn get_or_create(&mut self, source: u32, target: u32) -> u32 {
        if let Some(id) = Self::search(self, source, target) {
            id
        } else {
            Self::create(self, source, target)
        }
    }

    /// Formats a link for display
    pub fn format(&self, link: &Link) -> String {
        // Use name if available
        let index_str = self
            .names
            .get(&link.index)
            .cloned()
            .unwrap_or_else(|| link.index.to_string());
        let source_str = self
            .names
            .get(&link.source)
            .cloned()
            .unwrap_or_else(|| link.source.to_string());
        let target_str = self
            .names
            .get(&link.target)
            .cloned()
            .unwrap_or_else(|| link.target.to_string());
        format!("({} {} {})", index_str, source_str, target_str)
    }

    /// Formats a link as LiNo suitable for database export.
    pub fn format_lino(&self, link: &Link) -> String {
        format!(
            "({}: {} {})",
            self.format_lino_reference(link.index),
            self.format_lino_reference(link.source),
            self.format_lino_reference(link.target)
        )
    }

    /// Returns all database links as sorted LiNo lines.
    pub fn lino_lines(&self) -> Vec<String> {
        let mut links: Vec<_> = self.all();
        links.sort_by_key(|l| l.index);
        links
            .into_iter()
            .map(|link| self.format_lino(link))
            .collect()
    }

    /// Writes the complete database as LiNo.
    pub fn write_lino_output<P: AsRef<Path>>(&self, path: P) -> Result<()> {
        let path = path.as_ref();
        let file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(path)
            .with_context(|| format!("Failed to create LiNo output: {}", path.display()))?;

        let mut writer = BufWriter::new(file);
        for line in self.lino_lines() {
            writeln!(writer, "{line}")?;
        }
        writer.flush()?;
        Ok(())
    }

    /// Formats the structure of a link
    pub fn format_structure(&self, id: u32) -> Result<String> {
        let mut visited = HashSet::new();
        self.format_structure_recursive(id, &mut visited)
    }

    /// Formats a source spine using explicit frames rather than call-stack depth.
    fn format_structure_recursive(&self, id: u32, visited: &mut HashSet<u32>) -> Result<String> {
        let mut store = self;
        crate::structure_format::format_structure(
            &mut store,
            id,
            visited,
            |store, address| store.get(address).copied(),
            |store, address| store.exists(address),
            |store, address| Ok(store.format_lino_reference(address)),
        )
    }

    /// Prints all links
    pub fn print_all_links(&self) {
        let mut links: Vec<_> = self.all();
        links.sort_by_key(|l| l.index);
        for link in links {
            println!("{}", self.format(link));
        }
    }

    /// Prints a change (before -> after)
    pub fn print_change(&self, before: &Option<Link>, after: &Option<Link>) {
        let before_text = before.map(|l| self.format(&l)).unwrap_or_default();
        let after_text = after.map(|l| self.format(&l)).unwrap_or_default();
        println!("({}) ({})", before_text, after_text);
    }

    // Named links functionality (corresponds to NamedLinks.cs)

    /// Gets or creates a link with a name
    pub fn get_or_create_named(&mut self, name: &str) -> u32 {
        if let Some(&id) = self.name_to_id.get(name) {
            id
        } else {
            // Create a self-referential link for the name
            // Fully qualified for the same reason as in
            // [`LinkStorage::get_or_create`]: the `Doublets` impl for
            // `&mut LinkStorage` shadows the inherent `create`/`update`.
            let id = Self::create(self, 0, 0);
            Self::update(self, id, id, id).ok();
            self.names.insert(id, name.to_string());
            self.name_to_id.insert(name.to_string(), id);
            if self.trace {
                crate::diagnostics::stderr!("[TRACE] Created named link: {} => {}", name, id);
            }
            id
        }
    }

    /// Sets the name for a link, taking it away from any other link that had it
    pub fn set_name(&mut self, id: u32, name: &str) {
        // Remove old name mapping if exists
        if let Some(old_name) = self.names.remove(&id) {
            self.name_to_id.remove(&old_name);
        }
        // A name belongs to one link at a time
        if let Some(previous) = self.name_to_id.insert(name.to_string(), id) {
            self.names.remove(&previous);
        }
        self.names.insert(id, name.to_string());
        if self.trace {
            crate::diagnostics::stderr!("[TRACE] Set name: {} => {}", id, name);
        }
    }

    /// Gets the name of a link
    pub fn get_name(&self, id: u32) -> Option<&String> {
        self.names.get(&id)
    }

    /// Gets a link ID by name
    pub fn get_by_name(&self, name: &str) -> Option<u32> {
        self.name_to_id.get(name).copied()
    }

    /// Removes the name for a link
    pub fn remove_name(&mut self, id: u32) {
        if let Some(name) = self.names.remove(&id) {
            self.name_to_id.remove(&name);
            if self.trace {
                crate::diagnostics::stderr!("[TRACE] Removed name: {} => {}", id, name);
            }
        }
    }

    /// Returns true if trace mode is enabled
    pub fn is_trace_enabled(&self) -> bool {
        self.trace
    }

    fn format_lino_reference(&self, id: u32) -> String {
        self.names
            .get(&id)
            .map(|name| escape_lino_reference(name))
            .unwrap_or_else(|| id.to_string())
    }
}
