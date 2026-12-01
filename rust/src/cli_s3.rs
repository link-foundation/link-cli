//! `--s3`: `--serve` speaks the S3 REST API (issue #216).
//!
//! The store is built of decorators, each optional:
//!
//! * the catalog of buckets, objects and uploads is links in `--db` (with
//!   every links decorator the other options add: transactions, version
//!   control...), the bytes are files in a folder (`--s3-blobs dir:PATH`,
//!   the default `<db>.objects`), in RAM (`memory`), in an LFS volume image
//!   (`lfs:IMAGE`) or erasure-coded over `--s3-shard` stores
//!   (`--s3-erasure K+M`);
//! * or `--s3-volume IMAGE` keeps catalog and bytes in one LFS volume (one
//!   journal, one commit per request) and opens no links database at all;
//! * `--s3-replica URL` (repeatable) copies every write to other S3 nodes,
//!   in the request (`--s3-replication sync[:ACKS]`) or after it (`async`);
//! * `--s3-peer URL` (repeatable) makes this node one primary of several
//!   (active-active, last writer wins);
//! * on top, versioning, tags, bucket configurations and lifecycle rules.

use anyhow::{anyhow, bail, Context, Result};
use link_cli::cli::Cli;
use link_cli::object_storage::api::ApiSettings;
use link_cli::object_storage::sigv4::Credentials;
use link_cli::object_storage::{
    tls, ErasureBlobStore, FeatureObjectStore, MultiPrimaryObjectStore, ObjectStoreBlobStore,
};
use link_cli::protocol::ipc;
use link_cli::{
    BlobStore, DirectoryBlobStore, LinksObjectStore, MemoryBlobStore, NamedTypeLinks, ObjectStore,
    ReplicatedObjectStore, S3ClientStore, S3Server, S3Settings, Synchronization,
};
use std::hash::{BuildHasher, Hasher};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

const OPTIONS: [&str; 26] = [
    "s3",
    "s3-blobs",
    "s3-volume",
    "s3-volume-size",
    "s3-replica",
    "s3-replication",
    "s3-access-key",
    "s3-secret-key",
    "s3-region",
    "s3-domain",
    "s3-max-body",
    "s3-min-part-size",
    "s3-maintain-every",
    "s3-lifecycle-every",
    "s3-lifecycle-day",
    "s3-peer",
    "s3-node-id",
    "s3-tombstone-ttl",
    "s3-reconcile-every",
    "s3-erasure",
    "s3-shard",
    "s3-scrub-every",
    "s3-tls-cert",
    "s3-tls-key",
    "s3-tls-ca",
    // C# and JavaScript start the Rust `clink` for LFS images; this one
    // serves them itself, so the option is accepted and has no effect.
    "s3-lfs-clink",
];

/// The `--s3*` options, checked.
pub struct S3Options {
    volume: Option<String>,
    #[cfg_attr(not(feature = "lfs"), allow(dead_code))]
    volume_size: u64,
    blobs: Option<String>,
    replicas: Vec<String>,
    replication: Synchronization,
    credentials: Option<Credentials>,
    settings: S3Settings,
    min_part_size: Option<u64>,
    lifecycle_every: u64,
    lifecycle_day: u64,
    peers: Vec<String>,
    node_id: String,
    tombstone_ttl: u64,
    reconcile_every: u64,
    erasure: Option<(usize, usize)>,
    shards: Vec<String>,
    scrub_every: u64,
    /// The trusted roots of the `https://` clients, with `--s3-tls-ca`.
    ca: Option<Arc<rustls::ClientConfig>>,
}

/// True when `--s3` (or any `--s3-*` option) was given.
pub fn requested(cli: &Cli) -> bool {
    cli.s3
        .iter()
        .any(|(name, value)| name != "s3" || value != "false")
}

/// True when the whole store lives in an LFS volume, without `--db`.
pub fn uses_volume(cli: &Cli) -> bool {
    requested(cli) && cli.s3.iter().any(|(name, _)| name == "s3-volume")
}

fn last<'a>(cli: &'a Cli, name: &str) -> Option<&'a str> {
    cli.s3
        .iter()
        .rev()
        .find(|(option, _)| option == name)
        .map(|(_, value)| value.as_str())
}

fn all(cli: &Cli, name: &str) -> Vec<String> {
    cli.s3
        .iter()
        .filter(|(option, _)| option == name)
        .map(|(_, value)| value.clone())
        .collect()
}

/// `1073741824`, `512M`, `1G`, `2T`.
pub fn parse_size(option: &str, text: &str) -> Result<u64> {
    let text = text.trim();
    let (digits, unit) = match text.char_indices().find(|(_, c)| !c.is_ascii_digit()) {
        Some((at, _)) => text.split_at(at),
        None => (text, ""),
    };
    let shift = match unit
        .trim()
        .to_ascii_uppercase()
        .trim_end_matches("IB")
        .trim_end_matches('B')
    {
        "" => 0,
        "K" => 10,
        "M" => 20,
        "G" => 30,
        "T" => 40,
        _ => bail!("Invalid --{option} value '{text}'. Use bytes or a K, M, G or T suffix."),
    };
    let number: u64 = digits
        .parse()
        .map_err(|_| anyhow!("Invalid --{option} value '{text}'."))?;
    number
        .checked_mul(1 << shift)
        .ok_or_else(|| anyhow!("--{option} value '{text}' is too large."))
}

/// The milliseconds of `--name` (an optional `ms` suffix), or `default`.
fn millis(cli: &Cli, name: &str, default: u64) -> Result<u64> {
    let Some(text) = last(cli, name) else {
        return Ok(default);
    };
    text.trim()
        .trim_end_matches("ms")
        .parse()
        .map_err(|_| anyhow!("Invalid --{name} value '{text}' (milliseconds)."))
}

/// `sync` (every replica), `sync:N` (N replicas) or `async`.
pub fn parse_replication(text: &str) -> Result<Synchronization> {
    let text = text.trim().to_ascii_lowercase();
    match text.split_once(':') {
        None if text == "async" => Ok(Synchronization::Async),
        None if text == "sync" => Ok(Synchronization::Sync { acks: usize::MAX }),
        Some(("sync", acks)) => Ok(Synchronization::Sync {
            acks: acks
                .parse()
                .map_err(|_| anyhow!("Invalid --s3-replication acknowledgements '{acks}'."))?,
        }),
        _ => bail!("Invalid --s3-replication value '{text}'. Use 'sync', 'sync:N' or 'async'."),
    }
}

/// `K+M` of `--s3-erasure`, checked against the number of `--s3-shard`.
pub fn parse_erasure(text: &str, shards: usize) -> Result<(usize, usize)> {
    let invalid = || anyhow!("Invalid --s3-erasure value '{text}'. Use K+M, as 4+2.");
    let (k, m) = text.trim().split_once('+').ok_or_else(invalid)?;
    let digits = |part: &str| -> Result<usize> {
        if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(invalid());
        }
        part.parse().map_err(|_| invalid())
    };
    let (k, m) = (digits(k)?, digits(m)?);
    if k == 0 || k.saturating_add(m) > 255 {
        bail!("--s3-erasure K+M needs 1 <= K and K+M <= 255.");
    }
    if shards != k + m {
        bail!(
            "--s3-erasure {k}+{m} needs {} --s3-shard, not {shards}.",
            k + m
        );
    }
    Ok((k, m))
}

/// A random node id: 16 hex digits.
fn random_id() -> String {
    let random = std::collections::hash_map::RandomState::new().build_hasher();
    let mut hasher = random;
    hasher.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos()),
    );
    hasher.write_u32(std::process::id());
    format!("{:016x}", hasher.finish())
}

impl S3Options {
    pub fn parse(cli: &Cli) -> Result<Self> {
        if let Some((name, _)) = cli
            .s3
            .iter()
            .find(|(name, _)| !OPTIONS.contains(&name.as_str()))
        {
            bail!("unknown option '--{name}'");
        }
        let access = last(cli, "s3-access-key")
            .map(str::to_string)
            .or_else(|| std::env::var("CLINK_S3_ACCESS_KEY").ok());
        let secret = last(cli, "s3-secret-key")
            .map(str::to_string)
            .or_else(|| std::env::var("CLINK_S3_SECRET_KEY").ok());
        let credentials = match (access, secret) {
            (Some(access_key), Some(secret_key)) if !access_key.is_empty() => Some(Credentials {
                access_key,
                secret_key,
            }),
            (None, None) => None,
            _ => bail!("--s3-access-key and --s3-secret-key go together."),
        };
        let mut settings = S3Settings::default();
        settings.credentials.extend(credentials.clone());
        settings.api = ApiSettings {
            region: last(cli, "s3-region").unwrap_or("us-east-1").to_string(),
            domain: last(cli, "s3-domain").map(str::to_string),
        };
        if let Some(text) = last(cli, "s3-max-body") {
            settings.max_body = usize::try_from(parse_size("s3-max-body", text)?)?;
        }
        let maintain_every = millis(cli, "s3-maintain-every", 1000)?;
        settings.maintain_every = Duration::from_millis(maintain_every.max(1));
        settings.tls = match (last(cli, "s3-tls-cert"), last(cli, "s3-tls-key")) {
            (Some(cert), Some(key)) => Some(tls::server_config(Path::new(cert), Path::new(key))?),
            (None, None) => None,
            _ => bail!("--s3-tls-cert and --s3-tls-key go together."),
        };
        let ca = last(cli, "s3-tls-ca")
            .map(|ca| tls::client_config(Some(Path::new(ca))))
            .transpose()?;
        let shards = all(cli, "s3-shard");
        let node_id = last(cli, "s3-node-id").map_or_else(random_id, str::to_string);
        if node_id.is_empty() {
            bail!("--s3-node-id needs a non-empty id.");
        }
        let options = Self {
            volume: last(cli, "s3-volume").map(str::to_string),
            volume_size: match last(cli, "s3-volume-size") {
                Some(text) => parse_size("s3-volume-size", text)?,
                None => 1 << 30,
            },
            blobs: last(cli, "s3-blobs").map(str::to_string),
            replicas: all(cli, "s3-replica"),
            replication: match last(cli, "s3-replication") {
                Some(text) => parse_replication(text)?,
                None => Synchronization::Sync { acks: usize::MAX },
            },
            credentials,
            settings,
            min_part_size: last(cli, "s3-min-part-size")
                .map(|text| parse_size("s3-min-part-size", text))
                .transpose()?,
            lifecycle_every: millis(cli, "s3-lifecycle-every", 3_600_000)?,
            lifecycle_day: millis(cli, "s3-lifecycle-day", 86_400_000)?,
            peers: all(cli, "s3-peer"),
            node_id,
            tombstone_ttl: millis(cli, "s3-tombstone-ttl", 604_800_000)?,
            reconcile_every: millis(cli, "s3-reconcile-every", 60_000)?,
            erasure: last(cli, "s3-erasure")
                .map(|text| parse_erasure(text, shards.len()))
                .transpose()?,
            shards,
            scrub_every: millis(cli, "s3-scrub-every", 3_600_000)?,
            ca,
        };
        if options.volume.is_some() && options.blobs.is_some() {
            bail!("--s3-volume keeps the bytes in the volume; drop --s3-blobs.");
        }
        if options.erasure.is_none() && !options.shards.is_empty() {
            bail!("--s3-shard needs --s3-erasure K+M.");
        }
        if options.erasure.is_some() && options.volume.is_some() {
            bail!("--s3-volume keeps the bytes in the volume; drop --s3-erasure.");
        }
        if options.erasure.is_some() && options.blobs.is_some() {
            bail!("--s3-erasure keeps the bytes in its --s3-shard stores; drop --s3-blobs.");
        }
        Ok(options)
    }

    /// A client of the S3 endpoint `url` of `--name`, as every client a
    /// server makes: marked replicated, trusting `--s3-tls-ca`.
    fn client(&self, name: &str, url: &str) -> Result<S3ClientStore> {
        let mut client =
            S3ClientStore::new(url, self.credentials.clone(), &self.settings.api.region)
                .with_context(|| format!("--{name} {url}"))?
                .with_replicated(true);
        if let Some(config) = &self.ca {
            client = client.with_tls(Arc::clone(config));
        }
        Ok(client)
    }
}

/// The address `--serve` gives, which must be TCP.
fn address(cli: &Cli) -> Result<String> {
    let Some(serve) = &cli.serve else {
        bail!("--s3 needs --serve <ADDR> to listen on.");
    };
    if !cli.serve_also.is_empty() || cli.graphql || cli.forward.is_some() {
        bail!("--s3 serves HTTP on one TCP address; give --serve once, without --graphql or --forward.");
    }
    if cli.query.is_some() || cli.query_arg.is_some() {
        bail!("--serve does not take a query.");
    }
    let endpoint = ipc::Endpoint::parse(serve)?;
    if endpoint.kind() != "tcp" {
        bail!(
            "--s3 serves HTTP over TCP only, not over `{}:`.",
            endpoint.kind()
        );
    }
    Ok(endpoint.address().to_string())
}

/// Serves `store` under the features until Ctrl+C and returns it.
fn run<S: ObjectStore>(
    server: S3Server,
    options: &S3Options,
    settings: S3Settings,
    store: S,
) -> Result<S> {
    let mut features = FeatureObjectStore::new(store)
        .with_lifecycle(options.lifecycle_every, options.lifecycle_day);
    server.serve(&mut features, settings)?;
    Ok(features.into_inner())
}

/// `store` replicated to the `--s3-peer` nodes.
fn multi<S: ObjectStore>(
    options: &S3Options,
    store: S,
    peers: Vec<S3ClientStore>,
) -> MultiPrimaryObjectStore<S> {
    let peers = peers
        .into_iter()
        .map(|peer| Box::new(peer) as Box<dyn ObjectStore + Send>)
        .collect();
    MultiPrimaryObjectStore::new(store, peers, &options.node_id, options.replication)
        .with_timing(options.tombstone_ttl, options.reconcile_every)
}

/// Gives the peers a moment to take the last forwards.
fn drain<S: ObjectStore>(store: &MultiPrimaryObjectStore<S>) {
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while store.backlog() > 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn counted(count: usize, what: &str) -> String {
    match count {
        0 => String::new(),
        count => format!(", {count} {what}(s)"),
    }
}

/// Wraps `primary` in the decorators the options ask for, serves it until
/// Ctrl+C and returns it.
fn serve<P: ObjectStore>(cli: &Cli, options: S3Options, primary: P, mode: &str) -> Result<P> {
    let address = address(cli)?;
    let peers = options
        .peers
        .iter()
        .map(|url| options.client("s3-peer", url))
        .collect::<Result<Vec<_>>>()?;
    let mut replicas: Vec<Box<dyn ObjectStore>> = Vec::new();
    for url in &options.replicas {
        replicas.push(Box::new(options.client("s3-replica", url)?));
    }
    let server = S3Server::bind(&address)?;
    let stop = server.shutdown_handle()?;
    ctrlc::set_handler(move || stop.shutdown())?;
    let settings = options.settings.clone();
    if settings.credentials.is_empty() {
        eprintln!("warning: --s3 without --s3-access-key: every request is anonymous and allowed.");
    }
    println!(
        "clink S3 server listening on {} ({mode}{}{}{})",
        server.local_addr()?,
        counted(replicas.len(), "replica"),
        counted(peers.len(), "peer"),
        if settings.tls.is_some() { ", tls" } else { "" },
    );
    std::io::Write::flush(&mut std::io::stdout())?;
    let mode = options.replication;
    match (replicas.is_empty(), peers.is_empty()) {
        (true, true) => run(server, &options, settings, primary),
        (true, false) => {
            let store = run(server, &options, settings, multi(&options, primary, peers))?;
            drain(&store);
            Ok(store.into_local())
        }
        (false, peerless) => {
            let replicated = ReplicatedObjectStore::new(primary, replicas, mode);
            let mut replicated = if peerless {
                run(server, &options, settings, replicated)?
            } else {
                let store = run(
                    server,
                    &options,
                    settings,
                    multi(&options, replicated, peers),
                )?;
                drain(&store);
                store.into_local()
            };
            // A last catch-up for asynchronous replicas; what fails stays
            // missing until `reconcile` on the next start.
            let _ = replicated.maintain();
            Ok(replicated.into_primary())
        }
    }
}

/// Reads `--s3-blobs` and `--s3-shard`: `KIND:PLACE`, `memory` (or `ram`), or a bare folder
/// path, which may start with a Windows drive letter (`C:\data`).
fn blobs_kind(blobs: &str) -> (&str, &str) {
    match blobs.split_once(':') {
        Some((drive, _)) if drive.len() == 1 && drive.as_bytes()[0].is_ascii_alphabetic() => {
            ("dir", blobs)
        }
        Some(split) => split,
        None if blobs == "memory" || blobs == "ram" => ("memory", ""),
        None => ("dir", blobs),
    }
}

/// The blobs of an LFS volume image: the bucket `blobs` of an
/// [`LfsObjectStore`](link_cli::object_storage::LfsObjectStore), closed
/// with the blob store.
#[cfg(feature = "lfs")]
fn lfs_blobs(image: &str, size: u64) -> Result<Box<dyn BlobStore>> {
    let volume = link_cli::object_storage::LfsObjectStore::open_image(image, size)
        .with_context(|| format!("LFS volume {image}"))?;
    let blobs = ObjectStoreBlobStore::new(volume, "blobs").with_close(|volume| {
        if let Err(error) = volume.close() {
            eprintln!("warning: closing an LFS volume failed: {error}");
        }
    });
    Ok(Box::new(blobs))
}

#[cfg(not(feature = "lfs"))]
fn lfs_blobs(_image: &str, _size: u64) -> Result<Box<dyn BlobStore>> {
    bail!("lfs: blobs need clink built with the `lfs` feature.")
}

/// The blob store of the `--s3-shard` `spec`.
fn shard(options: &S3Options, spec: &str) -> Result<Box<dyn BlobStore>> {
    let (kind, place) = blobs_kind(spec);
    Ok(match kind {
        "dir" => Box::new(DirectoryBlobStore::open(place)?),
        "memory" | "ram" => Box::new(MemoryBlobStore::new()),
        "lfs" => lfs_blobs(place, options.volume_size)?,
        "s3" => match place.rsplit_once('/') {
            Some((url, bucket)) if !bucket.is_empty() && url.contains("://") => {
                let client = options.client("s3-shard", url)?;
                Box::new(ObjectStoreBlobStore::new(client, bucket))
            }
            _ => bail!("Invalid --s3-shard value '{spec}'. Use 'dir:PATH', 'memory', 'lfs:IMAGE' or 's3:URL/BUCKET'."),
        },
        _ => bail!("Invalid --s3-shard value '{spec}'. Use 'dir:PATH', 'memory', 'lfs:IMAGE' or 's3:URL/BUCKET'."),
    })
}

/// Serves the catalog in the links store `storage` (with its decorators),
/// the bytes where `--s3-blobs` or `--s3-erasure` says.
pub fn serve_links<S: NamedTypeLinks>(cli: &Cli, storage: &mut S) -> Result<()> {
    let options = S3Options::parse(cli)?;
    if let Some((k, m)) = options.erasure {
        let children = options
            .shards
            .iter()
            .map(|spec| shard(&options, spec).with_context(|| format!("--s3-shard {spec}")))
            .collect::<Result<Vec<_>>>()?;
        let blobs = ErasureBlobStore::new(k, m, children)?.with_scrub_every(options.scrub_every);
        let mode = format!("links + erasure {k}+{m}");
        return serve_catalog(cli, options, storage, blobs, &mode);
    }
    let blobs = options
        .blobs
        .clone()
        .unwrap_or_else(|| format!("dir:{}.objects", cli.db));
    let (kind, place) = blobs_kind(&blobs);
    match kind {
        "memory" | "ram" => {
            serve_catalog(cli, options, storage, MemoryBlobStore::new(), "links + RAM")
        }
        "dir" => {
            let directory = DirectoryBlobStore::open(place)?;
            serve_catalog(cli, options, storage, directory, "links + files")
        }
        #[cfg(feature = "lfs")]
        "lfs" => {
            let volume = lfs_blobs(place, options.volume_size)?;
            serve_catalog(cli, options, storage, volume, "links + LFS volume")
        }
        _ => bail!("Invalid --s3-blobs value '{blobs}'. Use 'dir:PATH', 'memory' or 'lfs:IMAGE'."),
    }
}

fn serve_catalog<S: NamedTypeLinks, B: BlobStore>(
    cli: &Cli,
    options: S3Options,
    storage: &mut S,
    blobs: B,
    mode: &str,
) -> Result<()> {
    let mut store = LinksObjectStore::new(&mut *storage, blobs);
    if let Some(size) = options.min_part_size {
        store = store.with_min_part_size(size);
    }
    drop(serve(cli, options, store, mode)?);
    storage.save()
}

/// Serves a store kept whole in the LFS volume of `--s3-volume` (`memory`
/// for a RAM-only volume of `--s3-volume-size`).
#[cfg(feature = "lfs")]
pub fn serve_volume(cli: &Cli) -> Result<()> {
    use link_cli::object_storage::LfsObjectStore;
    let options = S3Options::parse(cli)?;
    let image = options.volume.clone().unwrap_or_default();
    let min_part_size = options.min_part_size;
    if image == "memory" || image == "ram" {
        let mut store = LfsObjectStore::in_memory(options.volume_size)?;
        if let Some(size) = min_part_size {
            store = store.with_min_part_size(size);
        }
        drop(serve(cli, options, store, "LFS volume in RAM")?);
        return Ok(());
    }
    let mut store = LfsObjectStore::open_image(&image, options.volume_size)
        .with_context(|| format!("--s3-volume {image}"))?;
    if let Some(size) = min_part_size {
        store = store.with_min_part_size(size);
    }
    serve(cli, options, store, "LFS volume")?.close()?;
    Ok(())
}

#[cfg(not(feature = "lfs"))]
pub fn serve_volume(cli: &Cli) -> Result<()> {
    S3Options::parse(cli)?;
    bail!("--s3-volume needs clink built with the `lfs` feature.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sizes() {
        assert_eq!(parse_size("x", "1024").unwrap(), 1024);
        assert_eq!(parse_size("x", "512M").unwrap(), 512 << 20);
        assert_eq!(parse_size("x", "1g").unwrap(), 1 << 30);
        assert_eq!(parse_size("x", "2TiB").unwrap(), 2 << 40);
        assert_eq!(parse_size("x", " 4 KB ").unwrap(), 4096);
        assert!(parse_size("x", "12Q").is_err());
        assert!(parse_size("x", "M").is_err());
        assert!(parse_size("x", "99999999999T").is_err());
    }

    #[test]
    fn reads_blob_kinds_and_bare_paths_with_drive_letters() {
        assert_eq!(blobs_kind("dir:/srv/blobs"), ("dir", "/srv/blobs"));
        assert_eq!(blobs_kind("dir:C:\\blobs"), ("dir", "C:\\blobs"));
        assert_eq!(blobs_kind("lfs:disk.img"), ("lfs", "disk.img"));
        assert_eq!(blobs_kind("ram"), ("memory", ""));
        assert_eq!(blobs_kind("plain"), ("dir", "plain"));
        assert_eq!(blobs_kind("C:\\Temp\\plain"), ("dir", "C:\\Temp\\plain"));
        assert_eq!(blobs_kind("d:/blobs"), ("dir", "d:/blobs"));
        assert_eq!(blobs_kind("tape:/dev/st0"), ("tape", "/dev/st0"));
    }

    #[test]
    fn parses_replication_modes() {
        assert_eq!(parse_replication("async").unwrap(), Synchronization::Async);
        assert_eq!(
            parse_replication("SYNC").unwrap(),
            Synchronization::Sync { acks: usize::MAX }
        );
        assert_eq!(
            parse_replication("sync:2").unwrap(),
            Synchronization::Sync { acks: 2 }
        );
        assert!(parse_replication("sync:many").is_err());
        assert!(parse_replication("later").is_err());
    }
}
