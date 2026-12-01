//! Blobs as the objects of one bucket of any [`ObjectStore`]: an LFS volume
//! (`--s3-blobs lfs:IMAGE`), another S3 endpoint (an `s3:` erasure shard)
//! or RAM. The object `<id>` holds the blob `<id>`.

use anyhow::Result;

use super::blob::{valid_id, BlobStore};
use super::digest::sha256_hex;
use super::{ObjectMeta, ObjectStore, S3Error, S3Result, WriteCondition};

type Close<S> = Box<dyn FnOnce(S)>;

/// A [`BlobStore`] over a bucket of an [`ObjectStore`], creating the bucket
/// on first use and again when it disappears (a shard server restarted
/// empty).
pub struct ObjectStoreBlobStore<S: ObjectStore> {
    store: Option<S>,
    bucket: String,
    ready: bool,
    close: Option<Close<S>>,
}

fn is(error: &S3Error, code: &str) -> bool {
    error.code == code
}

impl<S: ObjectStore> ObjectStoreBlobStore<S> {
    pub fn new(store: S, bucket: &str) -> Self {
        Self {
            store: Some(store),
            bucket: bucket.to_string(),
            ready: false,
            close: None,
        }
    }

    /// Runs `close` with the store when this blob store is dropped, so a
    /// store that must be closed (an LFS volume) is.
    pub fn with_close(mut self, close: impl FnOnce(S) + 'static) -> Self {
        self.close = Some(Box::new(close));
        self
    }

    pub fn bucket(&self) -> &str {
        &self.bucket
    }

    pub fn store(&mut self) -> &mut S {
        self.store
            .as_mut()
            .expect("the store is present until drop")
    }

    fn create_bucket(&mut self) -> S3Result<()> {
        let bucket = self.bucket.clone();
        match self.store().create_bucket(&bucket) {
            Ok(()) => {}
            Err(error) if is(&error, "BucketAlreadyOwnedByYou") => {}
            Err(error) if is(&error, "BucketAlreadyExists") => {}
            Err(error) => return Err(error),
        }
        self.ready = true;
        Ok(())
    }

    fn put_object(&mut self, id: &str, data: &[u8]) -> S3Result<()> {
        let meta = ObjectMeta {
            content_type: Some("application/octet-stream".into()),
            ..ObjectMeta::default()
        };
        let bucket = self.bucket.clone();
        self.store()
            .put_object(&bucket, id, data, meta, &WriteCondition::Always)
            .map(|_| ())
    }
}

impl<S: ObjectStore> Drop for ObjectStoreBlobStore<S> {
    fn drop(&mut self) {
        if let (Some(store), Some(close)) = (self.store.take(), self.close.take()) {
            close(store);
        }
    }
}

impl<S: ObjectStore> BlobStore for ObjectStoreBlobStore<S> {
    fn put(&mut self, data: &[u8]) -> Result<String> {
        let id = sha256_hex(data);
        self.put_at(&id, data)?;
        Ok(id)
    }

    fn put_at(&mut self, id: &str, data: &[u8]) -> Result<()> {
        valid_id(id)?;
        if !self.ready {
            self.create_bucket()?;
        }
        match self.put_object(id, data) {
            Err(error) if is(&error, "NoSuchBucket") => {
                self.create_bucket()?;
                Ok(self.put_object(id, data)?)
            }
            result => Ok(result?),
        }
    }

    fn get(&mut self, id: &str, range: Option<(u64, u64)>) -> Result<Vec<u8>> {
        let bucket = self.bucket.clone();
        let store = self.store();
        let range = match range {
            None => None,
            Some((start, end)) => {
                let size = store.head_object(&bucket, id)?.size;
                let end = end.min(size);
                if start >= end {
                    return Ok(Vec::new());
                }
                Some((start, end))
            }
        };
        Ok(store.read_object(&bucket, id, range)?.1)
    }

    fn contains(&mut self, id: &str) -> Result<bool> {
        let bucket = self.bucket.clone();
        match self.store().head_object(&bucket, id) {
            Ok(_) => Ok(true),
            Err(error) if is(&error, "NoSuchKey") || is(&error, "NoSuchBucket") => Ok(false),
            Err(error) => Err(error.into()),
        }
    }

    fn delete(&mut self, id: &str) -> Result<()> {
        let bucket = self.bucket.clone();
        match self.store().delete_object(&bucket, id) {
            Err(error) if !is(&error, "NoSuchBucket") => Err(error.into()),
            _ => Ok(()),
        }
    }

    fn list(&mut self) -> Result<Vec<String>> {
        let bucket = self.bucket.clone();
        match self.store().list_objects(&bucket, "") {
            Ok(objects) => Ok(objects.into_iter().map(|object| object.key).collect()),
            Err(error) if is(&error, "NoSuchBucket") => Ok(Vec::new()),
            Err(error) => Err(error.into()),
        }
    }

    fn maintain(&mut self) -> Result<()> {
        Ok(self.store().maintain()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::object_storage::tests::catalog;
    use std::cell::Cell;
    use std::rc::Rc;

    #[test]
    fn keeps_blobs_as_objects_and_recreates_its_bucket() {
        let closed = Rc::new(Cell::new(false));
        let flag = Rc::clone(&closed);
        let (_dir, store) = catalog();
        let mut blobs =
            ObjectStoreBlobStore::new(store, "blobs").with_close(move |_| flag.set(true));
        assert!(blobs.list().unwrap().is_empty());
        let id = blobs.put(b"hello world").unwrap();
        assert_eq!(id, sha256_hex(b"hello world"));
        assert!(blobs.contains(&id).unwrap());
        assert_eq!(blobs.get(&id, None).unwrap(), b"hello world");
        assert_eq!(blobs.get(&id, Some((6, 100))).unwrap(), b"world");
        assert_eq!(blobs.get(&id, Some((20, 30))).unwrap(), b"");
        let shard = format!("{id}.3");
        blobs.put_at(&shard, b"shard bytes").unwrap();
        assert_eq!(blobs.list().unwrap(), [id.clone(), shard.clone()]);
        assert!(blobs.put_at("not-an-id", b"x").is_err());
        blobs.delete(&id).unwrap();
        assert!(!blobs.contains(&id).unwrap());
        // The bucket disappears (a shard server restarted empty).
        blobs.delete(&shard).unwrap();
        blobs.store().delete_bucket("blobs").unwrap();
        assert!(!blobs.contains(&shard).unwrap());
        assert!(blobs.list().unwrap().is_empty());
        blobs.delete(&shard).unwrap();
        blobs.put_at(&shard, b"again").unwrap();
        assert_eq!(blobs.get(&shard, None).unwrap(), b"again");
        assert!(!closed.get());
        drop(blobs);
        assert!(closed.get());
    }
}
