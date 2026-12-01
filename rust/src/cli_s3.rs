//! `--s3`: `--serve` speaks the S3 REST API (issue #216).
//!
//! The store is built of decorators, each optional:
//!
//! * the catalog of buckets, objects and uploads is links in `--db` (with
//!   every links decorator the other options add: transactions, version
//!   control...), the bytes are files in a folder (`--s3-blobs dir:PATH`,
//!   the default `<db>.objects`), in RAM (`memory`) or in an LFS volume image
//!   (`lfs:IMAGE`);
//! * or `--s3-volume IMAGE` keeps catalog and bytes in one LFS volume (one
//!   journal, one commit per request) and opens no links database at all;
//! * `--s3-replica URL` (repeatable) copies every write to other S3 nodes,
//!   in the request (`--s3-replication sync[:ACKS]`) or after it (`async`).

use anyhow::{anyhow, bail, Context, Result};
use link_cli::cli::Cli;
use link_cli::object_storage::api::ApiSettings;
use link_cli::object_storage::sigv4::Credentials;
use link_cli::protocol::ipc;
use link_cli::{
    BlobStore, DirectoryBlobStore, LinksObjectStore, MemoryBlobStore, NamedTypeLinks, ObjectStore,
    ReplicatedObjectStore, S3ClientStore, S3Server, S3Settings, Synchronization,
};
use std::time::Duration;

const OPTIONS: [&str; 13] = [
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
        if let Some(text) = last(cli, "s3-maintain-every") {
            let millis: u64 = text.trim().trim_end_matches("ms").parse().map_err(|_| {
                anyhow!("Invalid --s3-maintain-every value '{text}' (milliseconds).")
            })?;
            settings.maintain_every = Duration::from_millis(millis.max(1));
        }
        let options = Self {
            volume: last(cli, "s3-volume").map(str::to_string),
            volume_size: match last(cli, "s3-volume-size") {
                Some(text) => parse_size("s3-volume-size", text)?,
                None => 1 << 30,
            },
            blobs: last(cli, "s3-blobs").map(str::to_string),
            replicas: cli
                .s3
                .iter()
                .filter(|(name, _)| name == "s3-replica")
                .map(|(_, url)| url.clone())
                .collect(),
            replication: match last(cli, "s3-replication") {
                Some(text) => parse_replication(text)?,
                None => Synchronization::Sync { acks: usize::MAX },
            },
            credentials,
            settings,
            min_part_size: last(cli, "s3-min-part-size")
                .map(|text| parse_size("s3-min-part-size", text))
                .transpose()?,
        };
        if options.volume.is_some() && options.blobs.is_some() {
            bail!("--s3-volume keeps the bytes in the volume; drop --s3-blobs.");
        }
        Ok(options)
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

/// Wraps `primary` in replication when `--s3-replica` is given, serves it
/// until Ctrl+C and returns it.
fn serve<P: ObjectStore>(cli: &Cli, options: S3Options, primary: P, mode: &str) -> Result<P> {
    let address = address(cli)?;
    let server = S3Server::bind(&address)?;
    let stop = server.shutdown_handle()?;
    ctrlc::set_handler(move || stop.shutdown())?;
    let settings = options.settings;
    if settings.credentials.is_empty() {
        eprintln!("warning: --s3 without --s3-access-key: every request is anonymous and allowed.");
    }
    let mut replicas: Vec<Box<dyn ObjectStore>> = Vec::new();
    for url in &options.replicas {
        let client = S3ClientStore::new(url, options.credentials.clone(), &settings.api.region)
            .with_context(|| format!("--s3-replica {url}"))?;
        replicas.push(Box::new(client));
    }
    println!(
        "clink S3 server listening on {} ({mode}{})",
        server.local_addr()?,
        match replicas.len() {
            0 => String::new(),
            count => format!(", {count} replica(s)"),
        }
    );
    std::io::Write::flush(&mut std::io::stdout())?;
    if replicas.is_empty() {
        let mut primary = primary;
        server.serve(&mut primary, settings)?;
        return Ok(primary);
    }
    let mut replicated = ReplicatedObjectStore::new(primary, replicas, options.replication);
    server.serve(&mut replicated, settings)?;
    // A last catch-up for asynchronous replicas; what fails stays missing
    // until `reconcile` on the next start.
    let _ = replicated.maintain();
    Ok(replicated.into_primary())
}

/// Reads `--s3-blobs`: `KIND:PLACE`, `memory` (or `ram`), or a bare folder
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

/// Serves the catalog in the links store `storage` (with its decorators),
/// the bytes where `--s3-blobs` says.
pub fn serve_links<S: NamedTypeLinks>(cli: &Cli, storage: &mut S) -> Result<()> {
    let options = S3Options::parse(cli)?;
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
            let volume =
                link_cli::object_storage::LfsBlobStore::open_image(place, options.volume_size)?;
            let mut store = LinksObjectStore::new(&mut *storage, volume);
            if let Some(size) = options.min_part_size {
                store = store.with_min_part_size(size);
            }
            let store = serve(cli, options, store, "links + LFS volume")?;
            let (_, volume) = store.into_parts();
            volume.close()?;
            storage.save()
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
