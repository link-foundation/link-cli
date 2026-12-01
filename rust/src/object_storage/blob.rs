//! Content-addressed blob stores: the bytes of objects, named by their
//! SHA-256, so equal content is stored once and a write is idempotent.

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};

use super::digest::sha256_hex;

/// Where the bytes of objects live.
pub trait BlobStore {
    /// Stores `data` and returns its address, the hex SHA-256.
    fn put(&mut self, data: &[u8]) -> Result<String>;
    /// The bytes `start..end` of a blob, or all of it.
    fn get(&mut self, id: &str, range: Option<(u64, u64)>) -> Result<Vec<u8>>;
    fn contains(&mut self, id: &str) -> Result<bool>;
    /// Deleting an absent blob succeeds.
    fn delete(&mut self, id: &str) -> Result<()>;
    /// Every stored address, for garbage collection.
    fn list(&mut self) -> Result<Vec<String>>;
    /// Stores `data` under the address `id` exactly, replacing what is
    /// there: `<sha256>` or `<sha256>.<n>` (an erasure-coded shard). A store
    /// that only keeps content addresses accepts `id == sha256(data)`.
    fn put_at(&mut self, id: &str, data: &[u8]) -> Result<()> {
        valid_id(id)?;
        if sha256_hex(data) != id {
            bail!("this blob store keeps only content addresses, not {id}");
        }
        self.put(data).map(|_| ())
    }
    /// Background work: scrubbing and healing.
    fn maintain(&mut self) -> Result<()> {
        Ok(())
    }
}

impl<B: BlobStore + ?Sized> BlobStore for Box<B> {
    fn put(&mut self, data: &[u8]) -> Result<String> {
        (**self).put(data)
    }
    fn get(&mut self, id: &str, range: Option<(u64, u64)>) -> Result<Vec<u8>> {
        (**self).get(id, range)
    }
    fn contains(&mut self, id: &str) -> Result<bool> {
        (**self).contains(id)
    }
    fn delete(&mut self, id: &str) -> Result<()> {
        (**self).delete(id)
    }
    fn list(&mut self) -> Result<Vec<String>> {
        (**self).list()
    }
    fn put_at(&mut self, id: &str, data: &[u8]) -> Result<()> {
        (**self).put_at(id, data)
    }
    fn maintain(&mut self) -> Result<()> {
        (**self).maintain()
    }
}

fn slice(data: &[u8], range: Option<(u64, u64)>) -> Vec<u8> {
    match range {
        None => data.to_vec(),
        Some((start, end)) => {
            let end = (end as usize).min(data.len());
            let start = (start as usize).min(end);
            data[start..end].to_vec()
        }
    }
}

/// Blobs in RAM: for tests, caches and nodes whose disk is a RAM disk.
#[derive(Default)]
pub struct MemoryBlobStore {
    blobs: BTreeMap<String, Vec<u8>>,
}

impl MemoryBlobStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl BlobStore for MemoryBlobStore {
    fn put(&mut self, data: &[u8]) -> Result<String> {
        let id = sha256_hex(data);
        self.blobs
            .entry(id.clone())
            .or_insert_with(|| data.to_vec());
        Ok(id)
    }
    fn get(&mut self, id: &str, range: Option<(u64, u64)>) -> Result<Vec<u8>> {
        match self.blobs.get(id) {
            Some(data) => Ok(slice(data, range)),
            None => bail!("blob {id} is missing"),
        }
    }
    fn contains(&mut self, id: &str) -> Result<bool> {
        Ok(self.blobs.contains_key(id))
    }
    fn delete(&mut self, id: &str) -> Result<()> {
        self.blobs.remove(id);
        Ok(())
    }
    fn list(&mut self) -> Result<Vec<String>> {
        Ok(self.blobs.keys().cloned().collect())
    }
    fn put_at(&mut self, id: &str, data: &[u8]) -> Result<()> {
        valid_id(id)?;
        self.blobs.insert(id.to_string(), data.to_vec());
        Ok(())
    }
}

/// Blobs as files of a directory, `<dir>/<first two hex digits>/<sha256>`,
/// each written to a temporary file, synced and renamed into place, so a
/// crash leaves a whole blob or none.
pub struct DirectoryBlobStore {
    root: PathBuf,
    sync: bool,
}

/// Checks a blob address: 64 hex digits, optionally followed by `.` and a
/// decimal shard index.
pub(crate) fn valid_id(id: &str) -> Result<()> {
    let (hash, index) = match id.split_once('.') {
        Some((hash, index)) => (hash, Some(index)),
        None => (id, None),
    };
    let index_ok = index.is_none_or(|index| {
        !index.is_empty() && index.len() <= 3 && index.bytes().all(|byte| byte.is_ascii_digit())
    });
    if hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()) && index_ok {
        Ok(())
    } else {
        bail!("{id:?} is not a blob address")
    }
}

impl DirectoryBlobStore {
    /// Opens (creating) the directory `root`.
    pub fn open(root: impl AsRef<Path>) -> Result<Self> {
        let root = root.as_ref().to_path_buf();
        fs::create_dir_all(root.join("tmp"))
            .with_context(|| format!("cannot create {}", root.display()))?;
        Ok(Self { root, sync: true })
    }

    /// Whether every blob is synced to the device before it counts as
    /// written (on by default; off for RAM disks and throwaway stores).
    pub fn with_sync(mut self, sync: bool) -> Self {
        self.sync = sync;
        self
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn path(&self, id: &str) -> PathBuf {
        self.root.join(&id[..2]).join(id)
    }
}

impl BlobStore for DirectoryBlobStore {
    fn put(&mut self, data: &[u8]) -> Result<String> {
        let id = sha256_hex(data);
        if !self.path(&id).exists() {
            self.put_at(&id, data)?;
        }
        Ok(id)
    }

    fn put_at(&mut self, id: &str, data: &[u8]) -> Result<()> {
        valid_id(id)?;
        let path = self.path(id);
        let temporary = self
            .root
            .join("tmp")
            .join(format!("{id}.{}", super::new_id()));
        // A folder deleted under a running server comes back on the next
        // write, so an erasure scrub can heal the shards it held.
        fs::create_dir_all(self.root.join("tmp"))?;
        {
            let mut file = fs::File::create(&temporary)?;
            file.write_all(data)?;
            if self.sync {
                file.sync_all()?;
            }
        }
        fs::create_dir_all(path.parent().expect("a blob path has a parent"))?;
        fs::rename(&temporary, &path)?;
        Ok(())
    }

    fn get(&mut self, id: &str, range: Option<(u64, u64)>) -> Result<Vec<u8>> {
        valid_id(id)?;
        let mut file =
            fs::File::open(self.path(id)).with_context(|| format!("blob {id} is missing"))?;
        match range {
            None => {
                let mut data = Vec::new();
                file.read_to_end(&mut data)?;
                Ok(data)
            }
            Some((start, end)) => {
                let length = file.metadata()?.len();
                let (start, end) = (start.min(length), end.min(length));
                file.seek(SeekFrom::Start(start))?;
                let mut data = vec![0; (end.max(start) - start) as usize];
                file.read_exact(&mut data)?;
                Ok(data)
            }
        }
    }

    fn contains(&mut self, id: &str) -> Result<bool> {
        Ok(valid_id(id).is_ok() && self.path(id).exists())
    }

    fn delete(&mut self, id: &str) -> Result<()> {
        valid_id(id)?;
        match fs::remove_file(self.path(id)) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
            _ => Ok(()),
        }
    }

    fn list(&mut self) -> Result<Vec<String>> {
        let mut ids = Vec::new();
        for shard in fs::read_dir(&self.root)? {
            let shard = shard?;
            if shard.file_name() == "tmp" || !shard.file_type()?.is_dir() {
                continue;
            }
            for blob in fs::read_dir(shard.path())? {
                let name = blob?.file_name().to_string_lossy().into_owned();
                if valid_id(&name).is_ok() {
                    ids.push(name);
                }
            }
        }
        ids.sort();
        Ok(ids)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exercise(store: &mut dyn BlobStore) {
        let id = store.put(b"hello world").unwrap();
        assert_eq!(id, sha256_hex(b"hello world"));
        assert_eq!(store.put(b"hello world").unwrap(), id);
        assert!(store.contains(&id).unwrap());
        assert_eq!(store.get(&id, None).unwrap(), b"hello world");
        assert_eq!(store.get(&id, Some((6, 11))).unwrap(), b"world");
        assert_eq!(store.get(&id, Some((6, 99))).unwrap(), b"world");
        assert_eq!(store.list().unwrap(), vec![id.clone()]);
        store.delete(&id).unwrap();
        store.delete(&id).unwrap();
        assert!(!store.contains(&id).unwrap());
        assert!(store.get(&id, None).is_err());
    }

    #[test]
    fn memory_store_is_content_addressed() {
        exercise(&mut MemoryBlobStore::new());
    }

    #[test]
    fn directory_store_is_content_addressed() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = DirectoryBlobStore::open(dir.path())
            .unwrap()
            .with_sync(false);
        exercise(&mut store);
        assert!(store.get("../etc", None).is_err());
        assert!(!store.contains("zz").unwrap());
        fs::write(dir.path().join("stray"), b"").unwrap();
        assert!(store.list().unwrap().is_empty());
        assert_eq!(store.root(), dir.path());
    }

    #[test]
    fn put_at_keeps_shard_addresses() {
        let dir = tempfile::tempdir().unwrap();
        let directory = DirectoryBlobStore::open(dir.path()).unwrap();
        let shard = format!("{}.4", sha256_hex(b"x"));
        let stores: Vec<Box<dyn BlobStore>> =
            vec![Box::new(MemoryBlobStore::new()), Box::new(directory)];
        for mut store in stores {
            store.put_at(&shard, b"frame").unwrap();
            store.put_at(&shard, b"frame 2").unwrap();
            assert_eq!(store.get(&shard, None).unwrap(), b"frame 2");
            assert_eq!(store.list().unwrap(), vec![shard.clone()]);
            assert!(store.put_at("../x", b"").is_err());
            assert!(store
                .put_at(&format!("{}.", sha256_hex(b"x")), b"")
                .is_err());
            store.maintain().unwrap();
        }
        struct Addressed(MemoryBlobStore);
        impl BlobStore for Addressed {
            fn put(&mut self, data: &[u8]) -> Result<String> {
                self.0.put(data)
            }
            fn get(&mut self, id: &str, range: Option<(u64, u64)>) -> Result<Vec<u8>> {
                self.0.get(id, range)
            }
            fn contains(&mut self, id: &str) -> Result<bool> {
                self.0.contains(id)
            }
            fn delete(&mut self, id: &str) -> Result<()> {
                self.0.delete(id)
            }
            fn list(&mut self) -> Result<Vec<String>> {
                self.0.list()
            }
        }
        let mut addressed = Addressed(MemoryBlobStore::new());
        addressed.put_at(&sha256_hex(b"x"), b"x").unwrap();
        assert!(addressed.put_at(&shard, b"x").is_err());
        assert_eq!(addressed.list().unwrap(), vec![sha256_hex(b"x")]);
    }
}
