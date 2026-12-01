//! Erasure coding: a [`BlobStore`] that cuts every blob into K data shards
//! and M parity shards (Reed-Solomon over GF(2^8)) kept in K+M child
//! stores, so any M of them can be lost (`--s3-erasure K+M`).
//!
//! The code, the shard frame and the addresses are shared by the Rust, C#
//! and JavaScript `clink` (`docs/case-studies/issue-216/features-spec.md`,
//! section 5), so a shard written by one is read by the others.

use anyhow::{bail, Result};

use super::blob::{valid_id, BlobStore};
use super::digest::{sha256, sha256_hex};
use super::now_millis;

/// `"clec"`, the first bytes of every stored shard.
const MAGIC: &[u8; 4] = b"clec";
const VERSION: u8 = 1;
/// The frame header: magic, version, K, M, index, length, SHA-256.
pub const HEADER: usize = 48;

const fn tables() -> ([u8; 512], [u8; 256]) {
    let mut exp = [0u8; 512];
    let mut log = [0u8; 256];
    let mut x: u16 = 1;
    let mut i = 0;
    while i < 255 {
        exp[i] = x as u8;
        log[x as usize] = i as u8;
        x <<= 1;
        if x & 0x100 != 0 {
            x ^= 0x11d;
        }
        i += 1;
    }
    while i < 512 {
        exp[i] = exp[i - 255];
        i += 1;
    }
    (exp, log)
}

const TABLES: ([u8; 512], [u8; 256]) = tables();

/// Multiplication in GF(2^8) with the polynomial `0x11d`.
pub fn mul(a: u8, b: u8) -> u8 {
    if a == 0 || b == 0 {
        0
    } else {
        TABLES.0[TABLES.1[a as usize] as usize + TABLES.1[b as usize] as usize]
    }
}

/// The multiplicative inverse of a non-zero element.
pub fn inv(a: u8) -> u8 {
    TABLES.0[255 - TABLES.1[a as usize] as usize]
}

/// The parity rows: `C[i][j] = 1 / ((K + i) XOR j)`.
pub fn cauchy(k: usize, m: usize) -> Vec<Vec<u8>> {
    (0..m)
        .map(|i| (0..k).map(|j| inv(((k + i) ^ j) as u8)).collect())
        .collect()
}

/// Cuts `data` into K zero-padded data shards and computes M parity shards.
pub fn encode(data: &[u8], k: usize, m: usize) -> Vec<Vec<u8>> {
    let size = data.len().div_ceil(k);
    let mut shards: Vec<Vec<u8>> = (0..k)
        .map(|j| {
            let mut shard = vec![0; size];
            let start = (j * size).min(data.len());
            let end = ((j + 1) * size).min(data.len());
            shard[..end - start].copy_from_slice(&data[start..end]);
            shard
        })
        .collect();
    for row in cauchy(k, m) {
        let mut parity = vec![0u8; size];
        for (j, coefficient) in row.iter().enumerate() {
            for (out, byte) in parity.iter_mut().zip(&shards[j]) {
                *out ^= mul(*coefficient, *byte);
            }
        }
        shards.push(parity);
    }
    shards
}

/// Inverts a K×K matrix (Gauss-Jordan); `None` when it is singular.
fn invert(rows: &[Vec<u8>]) -> Option<Vec<Vec<u8>>> {
    let k = rows.len();
    let mut a: Vec<Vec<u8>> = rows
        .iter()
        .enumerate()
        .map(|(i, row)| {
            let mut wide = row.clone();
            wide.extend((0..k).map(|j| u8::from(i == j)));
            wide
        })
        .collect();
    for column in 0..k {
        let pivot = (column..k).find(|&row| a[row][column] != 0)?;
        a.swap(column, pivot);
        let factor = inv(a[column][column]);
        for value in a[column].iter_mut() {
            *value = mul(factor, *value);
        }
        for row in 0..k {
            if row != column && a[row][column] != 0 {
                let factor = a[row][column];
                let pivot_row = a[column].clone();
                for (value, other) in a[row].iter_mut().zip(pivot_row) {
                    *value ^= mul(factor, other);
                }
            }
        }
    }
    Some(a.into_iter().map(|row| row[k..].to_vec()).collect())
}

/// Rebuilds `length` bytes from any K shards (`(index, bytes)`).
pub fn decode(
    available: &[(usize, Vec<u8>)],
    k: usize,
    m: usize,
    length: usize,
) -> Result<Vec<u8>> {
    let mut chosen: Vec<&(usize, Vec<u8>)> = available.iter().collect();
    chosen.sort_by_key(|(index, _)| *index);
    chosen.dedup_by_key(|(index, _)| *index);
    chosen.truncate(k);
    if chosen.len() < k {
        bail!("only {} of {k} shards are readable", chosen.len());
    }
    let parity = cauchy(k, m);
    let rows: Vec<Vec<u8>> = chosen
        .iter()
        .map(|(index, _)| {
            if *index < k {
                (0..k).map(|j| u8::from(j == *index)).collect()
            } else {
                parity[*index - k].clone()
            }
        })
        .collect();
    let Some(inverse) = invert(&rows) else {
        bail!("the shards do not decode");
    };
    let size = chosen[0].1.len();
    let mut data = Vec::with_capacity(size * k);
    for row in &inverse {
        let mut piece = vec![0u8; size];
        for (coefficient, (_, shard)) in row.iter().zip(&chosen) {
            for (out, byte) in piece.iter_mut().zip(shard) {
                *out ^= mul(*coefficient, *byte);
            }
        }
        data.extend(piece);
    }
    data.truncate(length);
    Ok(data)
}

/// The stored shard: the 48-byte header, then the bytes.
pub fn frame(shard: &[u8], k: usize, m: usize, index: usize, length: u64) -> Vec<u8> {
    let mut framed = Vec::with_capacity(HEADER + shard.len());
    framed.extend_from_slice(MAGIC);
    framed.extend([VERSION, k as u8, m as u8, index as u8]);
    framed.extend(length.to_be_bytes());
    framed.extend(sha256(shard));
    framed.extend_from_slice(shard);
    framed
}

/// The shard and the blob length of a frame whose header matches and whose
/// checksum holds.
pub fn unframe(framed: &[u8], k: usize, m: usize, index: usize) -> Option<(Vec<u8>, u64)> {
    if framed.len() < HEADER
        || &framed[..4] != MAGIC
        || framed[4..8] != [VERSION, k as u8, m as u8, index as u8]
    {
        return None;
    }
    let length = u64::from_be_bytes(framed[8..16].try_into().ok()?);
    let shard = &framed[HEADER..];
    let expected = usize::try_from(length).ok()?.div_ceil(k);
    if shard.len() != expected || sha256(shard)[..] != framed[16..48] {
        return None;
    }
    Some((shard.to_vec(), length))
}

/// A [`BlobStore`] spread over K+M child stores.
pub struct ErasureBlobStore {
    k: usize,
    m: usize,
    children: Vec<Box<dyn BlobStore>>,
    scrub_every: u64,
    scrubbed: u64,
}

impl ErasureBlobStore {
    /// K data and M parity shards in `children` (exactly K+M of them).
    pub fn new(k: usize, m: usize, children: Vec<Box<dyn BlobStore>>) -> Result<Self> {
        if k == 0 || k + m > 255 {
            bail!("--s3-erasure K+M needs 1 <= K and K+M <= 255.");
        }
        if children.len() != k + m {
            bail!(
                "--s3-erasure {k}+{m} needs {} --s3-shard, not {}.",
                k + m,
                children.len()
            );
        }
        Ok(Self {
            k,
            m,
            children,
            scrub_every: 3_600_000,
            scrubbed: now_millis(),
        })
    }

    /// How often, in milliseconds, [`BlobStore::maintain`] reads every blob
    /// and rewrites its lost or damaged shards.
    pub fn with_scrub_every(mut self, millis: u64) -> Self {
        self.scrub_every = millis;
        self
    }

    /// The child stores, in shard order.
    pub fn children(&mut self) -> &mut [Box<dyn BlobStore>] {
        &mut self.children
    }

    fn quorum(&self) -> usize {
        if self.k == self.m {
            self.k + 1
        } else {
            self.k
        }
    }

    fn shard_id(id: &str, index: usize) -> String {
        format!("{id}.{index}")
    }

    /// Reads shard `index`, `None` when it is missing or damaged.
    fn read_shard(&mut self, id: &str, index: usize) -> Option<(Vec<u8>, u64)> {
        let framed = self.children[index]
            .get(&Self::shard_id(id, index), None)
            .ok()?;
        unframe(&framed, self.k, self.m, index)
    }

    /// The whole blob, healing the shards that were lost or damaged.
    fn read(&mut self, id: &str, heal: bool) -> Result<Vec<u8>> {
        valid_id(id)?;
        let (k, m) = (self.k, self.m);
        let mut good: Vec<(usize, Vec<u8>)> = Vec::new();
        let mut bad = Vec::new();
        let mut length: Option<u64> = None;
        let mut take = |index: usize, shard: Option<(Vec<u8>, u64)>, good: &mut Vec<_>| match shard
        {
            Some((bytes, size)) if length.is_none_or(|known| known == size) => {
                length = Some(size);
                good.push((index, bytes));
            }
            _ => bad.push(index),
        };
        for index in 0..k {
            let shard = self.read_shard(id, index);
            take(index, shard, &mut good);
        }
        let mut next = k;
        while good.len() < k && next < k + m {
            let shard = self.read_shard(id, next);
            take(next, shard, &mut good);
            next += 1;
        }
        let Some(length) = length.filter(|_| good.len() >= k) else {
            bail!("only {} of {k} shards are readable", good.len());
        };
        let data = decode(&good, k, m, usize::try_from(length)?)?;
        if sha256_hex(&data) != id.to_ascii_lowercase() {
            bail!("blob {id} does not match its address");
        }
        if heal {
            // Parity shards past the ones read were not checked: check them now.
            for index in next..k + m {
                if self.read_shard(id, index).is_none() {
                    bad.push(index);
                }
            }
        }
        if !bad.is_empty() {
            let shards = encode(&data, k, m);
            for index in bad {
                let framed = frame(&shards[index], k, m, index, length);
                match self.children[index].put_at(&Self::shard_id(id, index), &framed) {
                    Ok(()) => eprintln!("warning: erasure: rewrote shard {index} of blob {id}"),
                    Err(error) => {
                        eprintln!(
                            "warning: erasure: cannot heal shard {index} of blob {id}: {error:#}"
                        )
                    }
                }
            }
        }
        Ok(data)
    }
}

impl BlobStore for ErasureBlobStore {
    fn put(&mut self, data: &[u8]) -> Result<String> {
        let id = sha256_hex(data);
        let shards = encode(data, self.k, self.m);
        let mut written = Vec::new();
        let mut failure = None;
        for (index, shard) in shards.iter().enumerate() {
            let framed = frame(shard, self.k, self.m, index, data.len() as u64);
            match self.children[index].put_at(&Self::shard_id(&id, index), &framed) {
                Ok(()) => written.push(index),
                Err(error) => failure = Some(error),
            }
        }
        if written.len() < self.quorum() {
            for index in written.iter().copied() {
                let _ = self.children[index].delete(&Self::shard_id(&id, index));
            }
            bail!(
                "only {} of {} shards were stored (at least {} are needed): {:#}",
                written.len(),
                self.k + self.m,
                self.quorum(),
                failure.unwrap_or_else(|| anyhow::anyhow!("no shard store"))
            );
        }
        if let Some(error) = failure {
            eprintln!("warning: erasure: blob {id} is missing a shard until the scrub: {error:#}");
        }
        Ok(id)
    }

    fn get(&mut self, id: &str, range: Option<(u64, u64)>) -> Result<Vec<u8>> {
        let data = self.read(id, false)?;
        Ok(match range {
            None => data,
            Some((start, end)) => {
                let end = (end as usize).min(data.len());
                let start = (start as usize).min(end);
                data[start..end].to_vec()
            }
        })
    }

    fn contains(&mut self, id: &str) -> Result<bool> {
        if valid_id(id).is_err() {
            return Ok(false);
        }
        let mut found = 0;
        for index in 0..self.k + self.m {
            if self.children[index]
                .contains(&Self::shard_id(id, index))
                .unwrap_or(false)
            {
                found += 1;
                if found >= self.k {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    fn delete(&mut self, id: &str) -> Result<()> {
        valid_id(id)?;
        let mut failure = None;
        for index in 0..self.k + self.m {
            if let Err(error) = self.children[index].delete(&Self::shard_id(id, index)) {
                failure = Some(error);
            }
        }
        match failure {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    fn list(&mut self) -> Result<Vec<String>> {
        let mut ids = std::collections::BTreeSet::new();
        let mut listed = 0;
        let mut failure = None;
        for child in &mut self.children {
            match child.list() {
                Ok(names) => {
                    listed += 1;
                    ids.extend(names.into_iter().filter_map(|name| {
                        let (hash, _) = name.split_once('.')?;
                        (valid_id(hash).is_ok() && hash.len() == 64).then(|| hash.to_string())
                    }));
                }
                Err(error) => failure = Some(error),
            }
        }
        match failure {
            Some(error) if listed == 0 => Err(error),
            _ => Ok(ids.into_iter().collect()),
        }
    }

    fn maintain(&mut self) -> Result<()> {
        for child in &mut self.children {
            if let Err(error) = child.maintain() {
                eprintln!("warning: erasure: a shard store failed its maintenance: {error:#}");
            }
        }
        let now = now_millis();
        if now.saturating_sub(self.scrubbed) < self.scrub_every {
            return Ok(());
        }
        self.scrubbed = now;
        self.scrub()
    }
}

impl ErasureBlobStore {
    /// Reads every blob and rewrites its lost or damaged shards now.
    pub fn scrub(&mut self) -> Result<()> {
        for id in self.list()? {
            if let Err(error) = self.read(&id, true) {
                eprintln!("warning: erasure: scrub cannot read blob {id}: {error:#}");
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::object_storage::digest::hex;
    use crate::object_storage::MemoryBlobStore;

    fn vector() -> serde_json::Value {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../examples/object-storage/erasure/vector.json"
        );
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    fn data() -> Vec<u8> {
        let mut data: Vec<u8> = (0..100).collect();
        data.extend(b"clink erasure coding");
        data
    }

    #[test]
    fn matches_the_shared_test_vector() {
        let vector = vector();
        let (k, m) = (3, 2);
        let data = data();
        assert_eq!(hex(&data), vector["data_hex"].as_str().unwrap());
        assert_eq!(sha256_hex(&data), vector["sha256"].as_str().unwrap());
        let expected: Vec<Vec<u64>> = serde_json::from_value(vector["cauchy"].clone()).unwrap();
        let cauchy: Vec<Vec<u64>> = cauchy(k, m)
            .into_iter()
            .map(|row| row.into_iter().map(u64::from).collect())
            .collect();
        assert_eq!(cauchy, expected);
        let shards = encode(&data, k, m);
        let hexes: Vec<String> = shards.iter().map(|shard| hex(shard)).collect();
        let expected: Vec<String> = serde_json::from_value(vector["shards_hex"].clone()).unwrap();
        assert_eq!(hexes, expected);
        let length = data.len() as u64;
        assert_eq!(
            hex(&frame(&shards[0], k, m, 0, length)),
            vector["frame0_hex"].as_str().unwrap()
        );
        assert_eq!(
            hex(&frame(&shards[4], k, m, 4, length)),
            vector["frame4_hex"].as_str().unwrap()
        );
        for lost_a in 0..5 {
            for lost_b in lost_a + 1..5 {
                let left: Vec<(usize, Vec<u8>)> = shards
                    .iter()
                    .cloned()
                    .enumerate()
                    .filter(|(index, _)| *index != lost_a && *index != lost_b)
                    .collect();
                assert_eq!(decode(&left, k, m, data.len()).unwrap(), data);
            }
        }
        let framed = frame(&shards[4], k, m, 4, length);
        assert_eq!(unframe(&framed, k, m, 4), Some((shards[4].clone(), length)));
        assert_eq!(unframe(&framed, k, m, 3), None);
        let mut damaged = framed.clone();
        damaged[HEADER] ^= 1;
        assert_eq!(unframe(&damaged, k, m, 4), None);
    }

    #[test]
    fn empty_and_tiny_blobs_round_trip() {
        for data in [&b""[..], b"a", b"ab", b"abcd"] {
            let shards = encode(data, 3, 2);
            assert!(shards
                .iter()
                .all(|shard| shard.len() == data.len().div_ceil(3)));
            let left: Vec<_> = shards.into_iter().enumerate().skip(2).collect();
            assert_eq!(decode(&left, 3, 2, data.len()).unwrap(), data);
        }
        assert!(decode(&[], 3, 2, 0).is_err());
    }

    fn store(k: usize, m: usize) -> ErasureBlobStore {
        let children: Vec<Box<dyn BlobStore>> = (0..k + m)
            .map(|_| Box::new(MemoryBlobStore::new()) as Box<dyn BlobStore>)
            .collect();
        ErasureBlobStore::new(k, m, children).unwrap()
    }

    #[test]
    fn survives_lost_and_damaged_shards_and_heals_them() {
        let mut store = store(3, 2);
        let data = data();
        let id = store.put(&data).unwrap();
        assert_eq!(id, sha256_hex(&data));
        assert!(store.contains(&id).unwrap());
        assert_eq!(store.list().unwrap(), vec![id.clone()]);
        store.children()[0].delete(&format!("{id}.0")).unwrap();
        store.children()[4]
            .put_at(&format!("{id}.4"), b"garbage")
            .unwrap();
        assert_eq!(store.get(&id, None).unwrap(), data);
        assert_eq!(store.get(&id, Some((100, 105))).unwrap(), b"clink");
        // The read rewrote shard 0; the scrub rewrites the damaged parity.
        assert!(store.children()[0].contains(&format!("{id}.0")).unwrap());
        store.with_scrub_every(0).maintain().unwrap();
    }

    #[test]
    fn scrub_heals_parity_and_too_many_losses_fail() {
        let mut store = store(3, 2).with_scrub_every(0);
        let data = data();
        let id = store.put(&data).unwrap();
        store.children()[4]
            .put_at(&format!("{id}.4"), b"garbage")
            .unwrap();
        store.maintain().unwrap();
        let framed = store.children()[4].get(&format!("{id}.4"), None).unwrap();
        assert!(unframe(&framed, 3, 2, 4).is_some());
        for index in 0..3 {
            store.children()[index]
                .delete(&format!("{id}.{index}"))
                .unwrap();
        }
        assert!(!store.contains(&id).unwrap());
        let error = store.get(&id, None).unwrap_err().to_string();
        assert_eq!(error, "only 2 of 3 shards are readable");
        store.delete(&id).unwrap();
        assert!(store.list().unwrap().is_empty());
        assert!(ErasureBlobStore::new(0, 1, Vec::new()).is_err());
        assert!(ErasureBlobStore::new(2, 1, Vec::new()).is_err());
    }

    struct Broken;
    impl BlobStore for Broken {
        fn put(&mut self, _: &[u8]) -> Result<String> {
            bail!("down")
        }
        fn get(&mut self, _: &str, _: Option<(u64, u64)>) -> Result<Vec<u8>> {
            bail!("down")
        }
        fn contains(&mut self, _: &str) -> Result<bool> {
            bail!("down")
        }
        fn delete(&mut self, _: &str) -> Result<()> {
            bail!("down")
        }
        fn list(&mut self) -> Result<Vec<String>> {
            bail!("down")
        }
        fn put_at(&mut self, _: &str, _: &[u8]) -> Result<()> {
            bail!("down")
        }
    }

    #[test]
    fn writes_need_a_quorum_and_undo_otherwise() {
        let children: Vec<Box<dyn BlobStore>> = vec![
            Box::new(MemoryBlobStore::new()),
            Box::new(Broken),
            Box::new(MemoryBlobStore::new()),
        ];
        let mut store = ErasureBlobStore::new(2, 1, children).unwrap();
        let id = store.put(b"quorum of two").unwrap();
        assert_eq!(store.get(&id, None).unwrap(), b"quorum of two");
        let children: Vec<Box<dyn BlobStore>> = vec![
            Box::new(MemoryBlobStore::new()),
            Box::new(Broken),
            Box::new(MemoryBlobStore::new()),
            Box::new(MemoryBlobStore::new()),
        ];
        // K = M = 2 needs three shards; three are written.
        let mut store = ErasureBlobStore::new(2, 2, children).unwrap();
        store.put(b"three of four").unwrap();
        let children: Vec<Box<dyn BlobStore>> = vec![
            Box::new(MemoryBlobStore::new()),
            Box::new(Broken),
            Box::new(Broken),
            Box::new(MemoryBlobStore::new()),
        ];
        let mut store = ErasureBlobStore::new(2, 2, children).unwrap();
        assert!(store.put(b"two of four").is_err());
        assert!(store.children()[0].list().unwrap().is_empty());
        assert!(store.list().unwrap().is_empty());
    }
}
