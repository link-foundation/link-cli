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
}

/// Blobs as files of a directory, `<dir>/<first two hex digits>/<sha256>`,
/// each written to a temporary file, synced and renamed into place, so a
/// crash leaves a whole blob or none.
pub struct DirectoryBlobStore {
    root: PathBuf,
    sync: bool,
}

fn valid_id(id: &str) -> Result<()> {
    if id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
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
        let path = self.path(&id);
        if path.exists() {
            return Ok(id);
        }
        let temporary = self
            .root
            .join("tmp")
            .join(format!("{id}.{}", super::new_id()));
        {
            let mut file = fs::File::create(&temporary)?;
            file.write_all(data)?;
            if self.sync {
                file.sync_all()?;
            }
        }
        fs::create_dir_all(path.parent().expect("a blob path has a parent"))?;
        fs::rename(&temporary, &path)?;
        Ok(id)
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
}
