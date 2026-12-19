//! Blob-only storage on a links file system volume.

use anyhow::{anyhow, Result};

use super::*;

const BLOBS_DIR: &str = "blobs";

impl LfsBlobStore<MemDevice> {
    /// A fresh volume of `bytes` in RAM.
    pub fn in_memory(bytes: u64) -> Result<Self> {
        let device = format_volume(MemDevice::new(bytes), "clink-blobs")?;
        Self::open(device)
    }
}

impl LfsBlobStore<FileDevice> {
    /// Opens the image at `path`, creating and formatting one of `bytes`
    /// when there is none.
    pub fn open_image(path: impl AsRef<std::path::Path>, bytes: u64) -> Result<Self> {
        let path = path.as_ref();
        let device = if path.exists() {
            FileDevice::open(path, true).map_err(lfs_error)?
        } else {
            let device = FileDevice::create(path, bytes).map_err(lfs_error)?;
            format_volume(device, "clink-blobs")?
        };
        Self::open(device)
    }
}

impl<D: BlockDevice> LfsBlobStore<D> {
    pub fn open(device: D) -> Result<Self> {
        Ok(Self {
            volume: Volume::open(device)?,
        })
    }

    /// Commits and unmounts, returning the device.
    pub fn close(self) -> Result<D> {
        Ok(self.volume.close()?)
    }

    fn blob(&mut self, id: &str) -> Result<Option<u64>> {
        valid_id(id)?;
        let fs = self.volume.fs()?;
        let Some(dir) = lookup(fs, ROOT_INO, BLOBS_DIR)? else {
            return Ok(None);
        };
        Ok(lookup(fs, dir, id)?)
    }
}

fn valid_id(id: &str) -> Result<()> {
    if id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(anyhow!("not a blob address: {id}"))
    }
}

impl<D: BlockDevice> BlobStore for LfsBlobStore<D> {
    fn put(&mut self, data: &[u8]) -> Result<String> {
        let id = sha256_hex(data);
        if self.blob(&id)?.is_some() {
            return Ok(id);
        }
        self.volume.transaction(|fs| {
            let dir = ensure_dir(fs, ROOT_INO, BLOBS_DIR)?;
            write_bytes(fs, dir, &id, data)
        })?;
        Ok(id)
    }

    fn get(&mut self, id: &str, range: Option<(u64, u64)>) -> Result<Vec<u8>> {
        let ino = self
            .blob(id)?
            .ok_or_else(|| anyhow!("blob {id} is missing"))?;
        let fs = self.volume.fs()?;
        let size = fs.getattr(ino).map_err(lfs_error)?.size;
        let (start, end) = range.unwrap_or((0, size));
        let (start, end) = (start.min(size), end.min(size));
        if start >= end {
            return Ok(Vec::new());
        }
        Ok(read_all(fs, ino, start, end)?)
    }

    fn contains(&mut self, id: &str) -> Result<bool> {
        Ok(self.blob(id)?.is_some())
    }

    fn delete(&mut self, id: &str) -> Result<()> {
        if self.blob(id)?.is_none() {
            return Ok(());
        }
        self.volume.transaction(|fs| {
            let dir = ensure_dir(fs, ROOT_INO, BLOBS_DIR)?;
            remove_tree(fs, dir, id)
        })?;
        Ok(())
    }

    fn list(&mut self) -> Result<Vec<String>> {
        let fs = self.volume.fs()?;
        let Some(dir) = lookup(fs, ROOT_INO, BLOBS_DIR)? else {
            return Ok(Vec::new());
        };
        let mut ids: Vec<String> = fs
            .readdir(dir)
            .map_err(lfs_error)?
            .into_iter()
            .map(|entry| entry.name)
            .filter(|name| valid_id(name).is_ok())
            .collect();
        ids.sort();
        Ok(ids)
    }
}
