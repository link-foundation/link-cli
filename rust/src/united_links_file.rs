//! The binary database file of the C# CLI, so a `--db` it wrote opens here.
//!
//! `Foundation.Data.Doublets.Cli` keeps its links in a `UnitedMemoryLinks<uint>`
//! file instead of the text rows of [`LinkStorage`](crate::LinkStorage). The
//! layout is the one `doublets::unit::Store<u32>` maps: item 0 is the header
//! (allocated, reserved, free, first free, source root, target root, last
//! free, a reserved word) and item `i` the link at address `i` (source,
//! target, then the left, right and size of its node in the source and in the
//! target tree), every field a little-endian `u32`. The C# store truncates the
//! file to its allocated items when it closes.
//!
//! Freed addresses form a circular list threaded through the freed items
//! (source is the previous item, target the next), entered at the header's
//! first free item, which is the one the store hands out next.
//!
//! [`read`] turns such a file into the links and the freed-address stack of a
//! [`LinkStorage`](crate::LinkStorage); [`write`] builds the same file back
//! through the upstream store, so the C# CLI keeps reading a database after
//! the Rust or JavaScript CLI wrote to it.
use std::fs::File;
use std::io::Read;
use std::path::Path;

use anyhow::{bail, ensure, Context, Result};
use doublets::unit::LinkPart;
use doublets::Doublets;

use crate::storage::{FileMappedUnitStore, PersistentFileMapped};
use crate::Link;

/// Bytes in one item, the header or a link: eight `u32` words.
const ITEM: usize = 32;

/// The links, allocator end and freed-address stack a united file holds.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct UnitedImage {
    pub(crate) links: Vec<Link>,
    pub(crate) allocated: u32,
    /// Most recently freed last, the order [`LinkStorage`](crate::LinkStorage)
    /// pops addresses in.
    pub(crate) unused: Vec<u32>,
}

/// Whether `path` holds a united (binary) file rather than text rows.
///
/// The header has words that are zero in every store below 2^24 links, and
/// a text database never contains a NUL byte: control characters in names
/// are written escaped in metadata comments.
pub(crate) fn is_united(path: &Path) -> Result<bool> {
    let mut head = Vec::with_capacity(ITEM * 2);
    File::open(path)
        .with_context(|| format!("Failed to open database: {}", path.display()))?
        .take((ITEM * 2) as u64)
        .read_to_end(&mut head)
        .with_context(|| format!("Failed to read {}", path.display()))?;
    Ok(head.contains(&0))
}

/// Reads the united file at `path`.
pub(crate) fn read(path: &Path) -> Result<UnitedImage> {
    let bytes = std::fs::read(path)
        .with_context(|| format!("Failed to read database: {}", path.display()))?;
    parse(&bytes).with_context(|| format!("Invalid binary database: {}", path.display()))
}

fn parse(bytes: &[u8]) -> Result<UnitedImage> {
    let word = |item: usize, field: usize| {
        let at = item * ITEM + field * 4;
        u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
    };
    ensure!(bytes.len() >= ITEM, "the file is shorter than its header");
    let allocated = word(0, 0);
    let items = allocated as usize + 1;
    ensure!(
        bytes.len() / ITEM >= items,
        "the header counts {allocated} links but the file holds {}",
        bytes.len() / ITEM - 1
    );
    let (free, first_free) = (word(0, 2), word(0, 3));
    let mut freed = vec![false; items];
    let mut order = Vec::with_capacity(free as usize);
    let mut current = first_free;
    for _ in 0..free {
        if current == 0 || current > allocated || freed[current as usize] {
            bail!("the free list is broken at address {current}");
        }
        freed[current as usize] = true;
        order.push(current);
        current = word(current as usize, 1);
    }
    if (free != 0 && current != first_free) || (free == 0 && first_free != 0) {
        bail!("the free list does not close at address {first_free}");
    }
    let links = (1..items)
        .filter(|&index| !freed[index])
        .map(|index| Link::new(index as u32, word(index, 0), word(index, 1)))
        .collect();
    order.reverse();
    Ok(UnitedImage {
        links,
        allocated,
        unused: order,
    })
}

/// Writes `image` to `path` as a united file of the upstream store.
///
/// The store creates every address up to `allocated`, sets the links, then
/// frees the addresses no link occupies: first those the stack does not
/// record (lowest first), then the stack from its bottom, so the address it
/// would pop is the free list's head. The file is truncated to the allocated
/// items, as the C# store leaves it.
pub(crate) fn write(path: &Path, image: &UnitedImage) -> Result<()> {
    let mem = PersistentFileMapped::<LinkPart<u32>>::from_path(path)
        .with_context(|| format!("Failed to create database: {}", path.display()))?;
    let mut store = FileMappedUnitStore::<u32>::new(mem).map_err(anyhow::Error::msg)?;
    let mut occupied = vec![false; image.allocated as usize + 1];
    for _ in 0..image.allocated {
        store.create().map_err(anyhow::Error::msg)?;
    }
    for link in &image.links {
        occupied[link.index as usize] = true;
        if link.source != 0 || link.target != 0 {
            store
                .update(link.index, link.source, link.target)
                .map_err(anyhow::Error::msg)?;
        }
    }
    let recorded: Vec<u32> = image
        .unused
        .iter()
        .copied()
        .filter(|&address| {
            address != 0
                && address <= image.allocated
                && !std::mem::replace(&mut occupied[address as usize], true)
        })
        .collect();
    let holes = (1..=image.allocated).filter(|&address| !occupied[address as usize]);
    for address in holes.collect::<Vec<_>>().into_iter().chain(recorded) {
        store.delete(address).map_err(anyhow::Error::msg)?;
    }
    drop(store);
    File::options()
        .write(true)
        .open(path)
        .and_then(|file| file.set_len((u64::from(image.allocated) + 1) * ITEM as u64))
        .with_context(|| format!("Failed to truncate database: {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn image(links: &[(u32, u32, u32)], allocated: u32, unused: &[u32]) -> UnitedImage {
        UnitedImage {
            links: links.iter().map(|&(i, s, t)| Link::new(i, s, t)).collect(),
            allocated,
            unused: unused.to_vec(),
        }
    }

    /// The file the C# CLI leaves after `() ((1 1) (2 2) (3 3) (1 2) (2 1))`,
    /// `((2 1)) ()` and `((3 3)) ()`, as in
    /// `js/server/test/fixtures/csharp-united-u32.links`.
    const CSHARP: [[u32; 8]; 5] = [
        [4, 1048575, 1, 3, 2, 2, 3, 0],
        [1, 1, 0, 4, 2, 0, 4, 2],
        [2, 2, 1, 0, 3, 1, 0, 3],
        [3, 3, 0, 0, 0, 0, 0, 0],
        [1, 2, 0, 0, 1, 0, 0, 1],
    ];

    fn csharp_database(dir: &tempfile::TempDir) -> std::path::PathBuf {
        let path = dir.path().join("db.links");
        let bytes: Vec<u8> = CSHARP
            .iter()
            .flatten()
            .flat_map(|w| w.to_le_bytes())
            .collect();
        std::fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn reads_the_file_the_csharp_cli_wrote() {
        let dir = tempfile::tempdir().unwrap();
        let path = csharp_database(&dir);
        let expected = image(&[(1, 1, 1), (2, 2, 2), (4, 1, 2)], 4, &[3]);
        assert_eq!(read(&path).unwrap(), expected);
    }

    #[test]
    fn link_storage_keeps_a_binary_database_binary() {
        let dir = tempfile::tempdir().unwrap();
        let path = csharp_database(&dir);
        let mut storage = crate::LinkStorage::new(&path, false).unwrap();
        assert_eq!(storage.create(4, 1), 3);
        storage.save().unwrap();
        assert!(is_united(&path).unwrap());
        let links = &[(1, 1, 1), (2, 2, 2), (3, 4, 1), (4, 1, 2)];
        assert_eq!(read(&path).unwrap(), image(links, 4, &[]));
    }

    #[test]
    fn link_storage_keeps_names_as_text() {
        let dir = tempfile::tempdir().unwrap();
        let path = csharp_database(&dir);
        let mut storage = crate::LinkStorage::new(&path, false).unwrap();
        storage.set_name(1, "one");
        storage.save().unwrap();
        assert!(!is_united(&path).unwrap());
        let reopened = crate::LinkStorage::new(&path, false).unwrap();
        assert_eq!(reopened.get_name(1).map(String::as_str), Some("one"));
    }

    #[test]
    fn link_storage_reports_a_broken_binary_database() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.links");
        std::fs::write(&path, [2, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 3]).unwrap();
        let error = crate::LinkStorage::new(&path, false).err().unwrap();
        assert_eq!(
            error.to_string(),
            format!("Invalid binary database: {}", path.display())
        );
    }

    #[test]
    fn round_trips_links_and_the_free_list_order() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.links");
        let written = image(&[(1, 1, 1), (3, 1, 4294967212), (6, 0, 0)], 6, &[5, 2, 4]);
        write(&path, &written).unwrap();
        assert!(is_united(&path).unwrap());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 7 * 32);
        assert_eq!(read(&path).unwrap(), written);
    }

    #[test]
    fn frees_unrecorded_holes_below_the_stack() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.links");
        write(&path, &image(&[(4, 4, 4)], 4, &[2])).unwrap();
        assert_eq!(read(&path).unwrap(), image(&[(4, 4, 4)], 4, &[1, 3, 2]));
    }

    #[test]
    fn rejects_broken_files() {
        assert!(parse(&[0; 16]).is_err());
        let mut header = vec![0u8; 32];
        header[0] = 2;
        assert!(parse(&header).is_err());
        let mut list = vec![0u8; 96];
        list[0] = 2;
        list[8] = 1;
        list[12] = 3;
        assert!(parse(&list).is_err());
        list[12] = 1;
        list[32 + 4] = 2;
        assert!(parse(&list).is_err());
        list[8] = 0;
        assert!(parse(&list).is_err());
    }
}
