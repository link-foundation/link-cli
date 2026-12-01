//! `clink --serve ADDR --s3` end to end (issue #216): the binary serves the
//! S3 REST API over a links catalog with files, RAM or an LFS volume, keeps
//! what it stored across restarts and replicates to other nodes.

#[path = "common/stop_server.rs"]
mod stop_server;
#[path = "../src/object_storage/tests/tls_pems.rs"]
mod tls_pems;

use link_cli::cli::{Cli, CliCommand};
use link_cli::object_storage::{Credentials, ObjectMeta, WriteCondition};
use link_cli::{ObjectStore, S3ClientStore};
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use tempfile::TempDir;

const ACCESS: &str = "clink-test";
const SECRET: &str = "clink-test-secret";

fn parse_run(args: &[&str]) -> Cli {
    match Cli::parse_from(args).expect("CLI arguments should parse") {
        CliCommand::Run(cli) => *cli,
        other => panic!("expected run command, got {other:?}"),
    }
}

#[test]
fn parses_the_s3_options_in_order() {
    let cli = parse_run(&[
        "clink",
        "--serve",
        "127.0.0.1:0",
        "--s3",
        "--s3-blobs=memory",
        "--s3-replica",
        "http://a:1",
        "--s3-replica=http://b:2",
        "--s3-replication",
        "sync:1",
    ]);
    let pairs: Vec<(&str, &str)> = cli
        .s3
        .iter()
        .map(|(name, value)| (name.as_str(), value.as_str()))
        .collect();
    assert_eq!(
        pairs,
        [
            ("s3", "true"),
            ("s3-blobs", "memory"),
            ("s3-replica", "http://a:1"),
            ("s3-replica", "http://b:2"),
            ("s3-replication", "sync:1"),
        ]
    );
    assert!(parse_run(&["clink"]).s3.is_empty());
    assert_eq!(parse_run(&["clink", "--s3=false"]).s3[0].1, "false");
    let help = Cli::help_text();
    for option in [
        "--s3\n",
        "--s3-blobs",
        "--s3-volume",
        "--s3-replica",
        "--s3-replication",
        "--s3-peer",
        "--s3-node-id",
        "--s3-reconcile-every",
        "--s3-tombstone-ttl",
        "--s3-erasure",
        "--s3-shard",
        "--s3-scrub-every",
        "--s3-tls-cert",
        "--s3-tls-key",
        "--s3-tls-ca",
        "--s3-lifecycle-day",
        "--s3-lifecycle-every",
    ] {
        assert!(help.contains(option), "help lacks {option}");
    }
}

struct Server {
    child: Child,
    address: String,
    banner: String,
}

impl Server {
    fn start(args: &[&str]) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_clink"))
            .args(["--serve", "127.0.0.1:0", "--s3"])
            .args(["--s3-access-key", ACCESS, "--s3-secret-key", SECRET])
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut banner = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut banner)
            .unwrap();
        let address = banner
            .trim()
            .strip_prefix("clink S3 server listening on ")
            .and_then(|rest| rest.split_once(' '))
            .map(|(address, _)| address.to_string())
            .unwrap_or_else(|| panic!("unexpected banner {banner:?}"));
        Self {
            child,
            address,
            banner,
        }
    }

    fn url(&self) -> String {
        format!("http://{}", self.address)
    }

    fn client(&self) -> S3ClientStore {
        S3ClientStore::new(
            &self.url(),
            Some(Credentials::new(ACCESS, SECRET)),
            "us-east-1",
        )
        .unwrap()
    }

    /// Stops the server the way a supervisor does and checks it exited cleanly.
    fn stop(mut self) {
        let status = stop_server::terminate(&mut self.child);
        if cfg!(unix) {
            assert!(status.is_some_and(|status| status.success()), "{status:?}");
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        stop_server::terminate(&mut self.child);
    }
}

fn put(store: &mut dyn ObjectStore, bucket: &str, key: &str, data: &[u8]) {
    let meta = ObjectMeta {
        content_type: Some("text/plain".into()),
        ..ObjectMeta::default()
    };
    store
        .put_object(bucket, key, data, meta, &WriteCondition::Always)
        .unwrap();
}

fn read(store: &mut dyn ObjectStore, bucket: &str, key: &str) -> Vec<u8> {
    store.read_object(bucket, key, None).unwrap().1
}

/// Writes through one server, restarts it with the same arguments and reads back.
fn survives_a_restart(args: &[&str], mode: &str) {
    let server = Server::start(args);
    assert!(server.banner.contains(mode), "{}", server.banner);
    let mut client = server.client();
    client.create_bucket("kept").unwrap();
    put(
        &mut client,
        "kept",
        "notes/a.txt",
        b"stored as links and bytes",
    );
    let id = client
        .create_upload("kept", "big", ObjectMeta::default())
        .unwrap();
    let first = client.upload_part("kept", "big", &id, 1, b"ab").unwrap();
    let second = client.upload_part("kept", "big", &id, 2, b"cd").unwrap();
    client
        .complete_upload("kept", "big", &id, &[(1, first), (2, second)])
        .unwrap();
    server.stop();

    let server = Server::start(args);
    let mut client = server.client();
    assert_eq!(
        read(&mut client, "kept", "notes/a.txt"),
        b"stored as links and bytes"
    );
    assert_eq!(read(&mut client, "kept", "big"), b"abcd");
    let keys: Vec<String> = client
        .list_objects("kept", "")
        .unwrap()
        .into_iter()
        .map(|object| object.key)
        .collect();
    assert_eq!(keys, ["big", "notes/a.txt"]);
    server.stop();
}

fn path(directory: &TempDir, name: &str) -> String {
    directory.path().join(name).to_str().unwrap().to_string()
}

#[test]
fn a_links_catalog_with_a_folder_of_files_survives_restarts() {
    let directory = TempDir::new().unwrap();
    let database = path(&directory, "s3.links");
    survives_a_restart(
        &["--db", &database, "--s3-min-part-size", "1"],
        "links + files",
    );
    assert!(Path::new(&format!("{database}.objects")).is_dir());
}

#[cfg(feature = "lfs")]
#[test]
fn a_links_catalog_with_an_lfs_blob_volume_survives_restarts() {
    let directory = TempDir::new().unwrap();
    let database = path(&directory, "s3.links");
    let image = format!("lfs:{}", path(&directory, "blobs.lfs"));
    survives_a_restart(
        &[
            "--db",
            &database,
            "--s3-blobs",
            &image,
            "--s3-volume-size",
            "16M",
            "--s3-min-part-size",
            "1",
        ],
        "links + LFS volume",
    );
}

#[cfg(feature = "lfs")]
#[test]
fn a_whole_lfs_volume_survives_restarts() {
    let directory = TempDir::new().unwrap();
    let image = path(&directory, "store.lfs");
    survives_a_restart(
        &[
            "--s3-volume",
            &image,
            "--s3-volume-size",
            "16M",
            "--s3-min-part-size",
            "1",
        ],
        "LFS volume",
    );
    assert_eq!(std::fs::metadata(&image).unwrap().len(), 16 << 20);
}

#[test]
fn ram_blobs_serve_and_wrong_keys_are_refused() {
    let directory = TempDir::new().unwrap();
    let server = Server::start(&[
        "--db",
        &path(&directory, "s3.links"),
        "--s3-blobs",
        "memory",
    ]);
    assert!(server.banner.contains("links + RAM"));
    let mut client = server.client();
    client.create_bucket("ram").unwrap();
    put(&mut client, "ram", "k", b"volatile");
    assert_eq!(read(&mut client, "ram", "k"), b"volatile");

    let mut stranger = S3ClientStore::new(
        &server.url(),
        Some(Credentials::new(ACCESS, "wrong-secret")),
        "us-east-1",
    )
    .unwrap();
    let error = stranger.list_buckets().unwrap_err();
    assert_eq!(
        (error.status, error.code.as_str()),
        (403, "SignatureDoesNotMatch")
    );
    let mut anonymous = S3ClientStore::new(&server.url(), None, "us-east-1").unwrap();
    assert_eq!(anonymous.list_buckets().unwrap_err().status, 403);
    server.stop();
}

#[test]
fn a_primary_replicates_every_write_to_its_replicas() {
    let directory = TempDir::new().unwrap();
    let replica = Server::start(&["--db", &path(&directory, "replica.links")]);
    let replica_url = replica.url();
    let primary = Server::start(&[
        "--db",
        &path(&directory, "primary.links"),
        "--s3-replica",
        &replica_url,
        "--s3-replication",
        "sync",
    ]);
    assert!(
        primary.banner.contains("1 replica(s)"),
        "{}",
        primary.banner
    );
    let mut client = primary.client();
    client.create_bucket("mirrored").unwrap();
    put(
        &mut client,
        "mirrored",
        "doc",
        b"written once, stored twice",
    );
    assert_eq!(
        read(&mut replica.client(), "mirrored", "doc"),
        b"written once, stored twice"
    );
    client.delete_object("mirrored", "doc").unwrap();
    assert!(replica
        .client()
        .list_objects("mirrored", "")
        .unwrap()
        .is_empty());
    primary.stop();
    replica.stop();
}

fn fails(args: &[&str]) -> String {
    let output = Command::new(env!("CARGO_BIN_EXE_clink"))
        .args(args)
        .output()
        .unwrap();
    assert!(!output.status.success(), "{args:?} should fail");
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[test]
fn rejects_inconsistent_s3_options() {
    let directory = TempDir::new().unwrap();
    let database = path(&directory, "s3.links");
    let db = ["--db", database.as_str()];
    let with = |extra: &[&str]| -> Vec<String> {
        db.iter()
            .chain(extra)
            .map(|arg| arg.to_string())
            .collect::<Vec<_>>()
    };
    let check = |extra: &[&str], message: &str| {
        let args = with(extra);
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let stderr = fails(&args);
        assert!(stderr.contains(message), "{extra:?}: {stderr}");
    };
    check(&["--s3"], "--s3 needs --serve");
    check(
        &["--serve", "127.0.0.1:0", "--s3-colour", "red"],
        "--s3-colour",
    );
    check(
        &["--serve", "127.0.0.1:0", "--s3-access-key", "only"],
        "go together",
    );
    check(
        &["--serve", "127.0.0.1:0", "--s3-blobs", "tape:/dev/st0"],
        "Invalid --s3-blobs",
    );
    check(
        &["--serve", "127.0.0.1:0", "--s3-replication", "sometimes"],
        "Invalid --s3-replication",
    );
    check(
        &[
            "--serve",
            "127.0.0.1:0",
            "--s3-volume",
            "memory",
            "--s3-blobs",
            "memory",
        ],
        "drop --s3-blobs",
    );
    check(
        &[
            "--serve",
            "127.0.0.1:0",
            "--s3-volume-size",
            "12Q",
            "--s3-volume",
            "memory",
        ],
        "--s3-volume-size",
    );
    check(&["--serve", "unix:/tmp/x.sock", "--s3"], "TCP only");
    let serve = |extra: &[&str], message: &str| {
        let args: Vec<&str> = ["--serve", "127.0.0.1:0", "--s3"]
            .iter()
            .chain(extra)
            .copied()
            .collect();
        check(&args, message);
    };
    serve(
        &["--s3-tls-cert", "server.pem"],
        "--s3-tls-cert and --s3-tls-key go together.",
    );
    serve(
        &["--s3-tls-cert", "absent.pem", "--s3-tls-key", "absent.key"],
        "absent.pem",
    );
    serve(
        &["--s3-shard", "memory"],
        "--s3-shard needs --s3-erasure K+M.",
    );
    serve(
        &["--s3-erasure", "2+1", "--s3-shard", "memory"],
        "--s3-erasure 2+1 needs 3 --s3-shard, not 1.",
    );
    serve(&["--s3-erasure", "0+1"], "needs 1 <= K");
    serve(&["--s3-erasure", "two"], "Invalid --s3-erasure value 'two'");
    serve(
        &[
            "--s3-erasure",
            "1+1",
            "--s3-shard",
            "tape:x",
            "--s3-shard",
            "memory",
        ],
        "Invalid --s3-shard value 'tape:x'",
    );
    serve(&["--s3-node-id", ""], "--s3-node-id needs a non-empty id.");
    serve(
        &["--s3-reconcile-every", "soon"],
        "Invalid --s3-reconcile-every value 'soon' (milliseconds).",
    );
    serve(
        &["--s3-peer", "ftp://elsewhere"],
        "Only http:// and https://",
    );
}

#[test]
fn erasure_coded_blobs_survive_restarts() {
    let directory = TempDir::new().unwrap();
    let database = path(&directory, "s3.links");
    let shards: Vec<String> = (0..3)
        .map(|index| format!("dir:{}", path(&directory, &format!("shard{index}"))))
        .collect();
    let mut args = vec!["--db", &database, "--s3-erasure", "2+1"];
    for shard in &shards {
        args.extend(["--s3-shard", shard.as_str()]);
    }
    args.extend(["--s3-min-part-size", "1"]);
    survives_a_restart(&args, "links + erasure 2+1");
    for index in 0..3 {
        let shard = directory.path().join(format!("shard{index}"));
        assert!(std::fs::read_dir(shard).unwrap().next().is_some());
    }
}

#[test]
fn a_node_forwards_its_writes_to_its_peers() {
    let directory = TempDir::new().unwrap();
    let other = Server::start(&["--db", &path(&directory, "other.links")]);
    let node = Server::start(&[
        "--db",
        &path(&directory, "node.links"),
        "--s3-peer",
        &other.url(),
        "--s3-node-id",
        "node",
        "--s3-replication",
        "sync:1",
    ]);
    assert!(node.banner.contains("1 peer(s)"), "{}", node.banner);
    let mut client = node.client();
    client.create_bucket("shared").unwrap();
    put(&mut client, "shared", "doc", b"written on one node");
    assert_eq!(
        read(&mut other.client(), "shared", "doc"),
        b"written on one node"
    );
    // The stamps stay internal.
    let info = other.client().head_object("shared", "doc").unwrap();
    assert!(info.meta.get("clink-origin").is_none());
    node.stop();
    other.stop();
}

#[test]
fn serves_https_with_a_certificate() {
    let directory = TempDir::new().unwrap();
    let write = |name: &str, text: &str| {
        let file = path(&directory, name);
        std::fs::write(&file, text).unwrap();
        file
    };
    let (certificate, key) = (
        write("server.pem", &tls_pems::PEMS.certificate),
        write("server.key", &tls_pems::PEMS.key),
    );
    let server = Server::start(&[
        "--db",
        &path(&directory, "s3.links"),
        "--s3-tls-cert",
        &certificate,
        "--s3-tls-key",
        &key,
    ]);
    assert!(
        server.banner.trim_end().ends_with(", tls)"),
        "{}",
        server.banner
    );
    let url = server.url().replace("http://", "https://");
    let trust =
        link_cli::object_storage::tls::client_config_from_pem(Some(tls_pems::PEMS.ca.as_bytes()))
            .unwrap();
    let mut client = S3ClientStore::new(&url, Some(Credentials::new(ACCESS, SECRET)), "us-east-1")
        .unwrap()
        .with_tls(trust);
    client.create_bucket("secure").unwrap();
    put(&mut client, "secure", "doc", b"over tls");
    assert_eq!(read(&mut client, "secure", "doc"), b"over tls");
    server.stop();
}
