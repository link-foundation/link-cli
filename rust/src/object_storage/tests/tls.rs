//! HTTPS: the server and the client over TLS, and active-active
//! replication between two nodes over it.

use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use super::super::features::{stamp_of, ORIGIN};
use super::super::tls::{
    client_config_from_pem, parse_certificates, parse_private_key, server_config_from_pem,
};
use super::network::credentials;
use super::*;

include!("tls_pems.rs");

/// A server over TLS, stopped on drop.
struct Secure {
    url: String,
    stop: S3Shutdown,
    thread: Option<JoinHandle<()>>,
}

impl Drop for Secure {
    fn drop(&mut self) {
        self.stop.shutdown();
        if let Some(thread) = self.thread.take() {
            thread.join().unwrap();
        }
    }
}

/// Serves the store `make` builds, over HTTPS, signed with [`credentials`].
fn serve_tls(server: S3Server, make: impl FnOnce() -> Made + Send + 'static) -> Secure {
    let url = format!("https://{}", server.local_addr().unwrap());
    let stop = server.shutdown_handle().unwrap();
    let settings = S3Settings {
        credentials: vec![credentials()],
        maintain_every: Duration::from_millis(20),
        tls: Some(
            server_config_from_pem(PEMS.certificate.as_bytes(), PEMS.key.as_bytes()).unwrap(),
        ),
        ..S3Settings::default()
    };
    let thread = std::thread::spawn(move || {
        let (_dir, mut store) = make();
        server.serve(&mut store, settings).unwrap();
    });
    Secure {
        url,
        stop,
        thread: Some(thread),
    }
}

fn trusting(url: &str) -> S3ClientStore {
    S3ClientStore::new(url, Some(credentials()), "us-east-1")
        .unwrap()
        .with_tls(client_config_from_pem(Some(PEMS.ca.as_bytes())).unwrap())
}

/// A store and the directory it lives in.
type Made = (TempDir, Box<dyn ObjectStore>);

fn catalog_store() -> Made {
    let (dir, store) = catalog();
    (dir, Box::new(store))
}

#[test]
fn pem_parsing_reports_bad_input() {
    assert_eq!(parse_certificates(PEMS.ca.as_bytes()).unwrap().len(), 1);
    assert!(parse_certificates(b"").is_err());
    assert!(parse_certificates(PEMS.key.as_bytes()).is_err());
    assert!(parse_private_key(PEMS.key.as_bytes()).is_ok());
    assert!(parse_private_key(PEMS.ca.as_bytes()).is_err());
    // A certificate with a key that is not its own.
    let mismatch = format!("{}{}", PEMS.ca, PEMS.certificate);
    assert!(server_config_from_pem(PEMS.ca.as_bytes(), PEMS.key.as_bytes()).is_err());
    assert!(server_config_from_pem(mismatch.as_bytes(), PEMS.key.as_bytes()).is_err());
    assert!(client_config_from_pem(Some(b"not a certificate")).is_err());
}

/// The client and server configurations agree on the post-quantum hybrid
/// `X25519MLKEM768` key exchange, which the deprecated *ring* provider lacks.
#[test]
fn handshakes_use_post_quantum_key_exchange() {
    use rustls::{ClientConnection, NamedGroup, ServerConnection};
    use rustls_pki_types::ServerName;

    let server_config =
        server_config_from_pem(PEMS.certificate.as_bytes(), PEMS.key.as_bytes()).unwrap();
    let client_config = client_config_from_pem(Some(PEMS.ca.as_bytes())).unwrap();
    let name = ServerName::try_from("localhost").unwrap();
    let mut client = ClientConnection::new(client_config, name).unwrap();
    let mut server = ServerConnection::new(server_config).unwrap();
    // Move the TLS records between both ends in memory until the handshake ends.
    for _ in 0..16 {
        if !client.is_handshaking() && !server.is_handshaking() {
            break;
        }
        let mut records = Vec::new();
        while client.wants_write() {
            client.write_tls(&mut records).unwrap();
        }
        let mut reader = records.as_slice();
        while !reader.is_empty() {
            server.read_tls(&mut reader).unwrap();
            server.process_new_packets().unwrap();
        }
        let mut records = Vec::new();
        while server.wants_write() {
            server.write_tls(&mut records).unwrap();
        }
        let mut reader = records.as_slice();
        while !reader.is_empty() {
            client.read_tls(&mut reader).unwrap();
            client.process_new_packets().unwrap();
        }
    }
    assert!(!client.is_handshaking() && !server.is_handshaking());
    for group in [
        client.negotiated_key_exchange_group(),
        server.negotiated_key_exchange_group(),
    ] {
        assert_eq!(
            group.map(|group| group.name()),
            Some(NamedGroup::X25519MLKEM768)
        );
    }
}

#[test]
fn https_serves_clients_that_trust_the_ca() {
    let secure = serve_tls(S3Server::bind("127.0.0.1:0").unwrap(), catalog_store);
    let mut client = trusting(&secure.url);
    client.create_bucket("photos").unwrap();
    client
        .put_object(
            "photos",
            "cat.txt",
            b"meow",
            ObjectMeta::default(),
            &WriteCondition::Always,
        )
        .unwrap();
    assert_eq!(
        client.read_object("photos", "cat.txt", None).unwrap().1,
        b"meow"
    );
    // A client with Mozilla's roots only does not trust the test CA.
    let mut stranger = S3ClientStore::new(&secure.url, Some(credentials()), "us-east-1")
        .unwrap()
        .with_tls(client_config_from_pem(None).unwrap());
    assert!(stranger.list_buckets().is_err());
    // Plain HTTP to the TLS port fails without stopping the server.
    let plain = secure.url.replace("https://", "http://");
    let mut plain = S3ClientStore::new(&plain, Some(credentials()), "us-east-1")
        .unwrap()
        .with_timeout(Duration::from_secs(1));
    assert!(plain.list_buckets().is_err());
    assert_eq!(client.list_buckets().unwrap().len(), 1);
}

#[test]
fn two_nodes_replicate_over_https() {
    let (first, second) = (
        S3Server::bind("127.0.0.1:0").unwrap(),
        S3Server::bind("127.0.0.1:0").unwrap(),
    );
    let urls = [
        format!("https://{}", first.local_addr().unwrap()),
        format!("https://{}", second.local_addr().unwrap()),
    ];
    let node = |id: &'static str, peer: String| {
        move || -> Made {
            let (dir, local) = catalog();
            let peers: Vec<Box<dyn ObjectStore + Send>> =
                vec![Box::new(trusting(&peer).with_replicated(true))];
            let mode = Synchronization::Sync { acks: 1 };
            let store =
                MultiPrimaryObjectStore::new(local, peers, id, mode).with_timing(60_000, 200);
            (dir, Box::new(FeatureObjectStore::new(store)))
        }
    };
    let _a = serve_tls(first, node("a", urls[1].clone()));
    let _b = serve_tls(second, node("b", urls[0].clone()));
    let (mut a, mut b) = (trusting(&urls[0]), trusting(&urls[1]));
    a.create_bucket("photos").unwrap();
    // Sync:1: the write is on the peer once acknowledged.
    a.put_object(
        "photos",
        "cat.txt",
        b"meow",
        ObjectMeta::default(),
        &WriteCondition::Always,
    )
    .unwrap();
    // Replicated requests see the stamps the client-facing API hides.
    let raw = |url: &str| trusting(url).with_replicated(true);
    let theirs = raw(&urls[1]).head_object("photos", "cat.txt").unwrap();
    assert_eq!(theirs.meta.get(ORIGIN), Some("a"));
    let ours = raw(&urls[0]).head_object("photos", "cat.txt").unwrap();
    assert_eq!(stamp_of(&theirs), stamp_of(&ours));
    assert_eq!(
        b.head_object("photos", "cat.txt").unwrap().meta.get(ORIGIN),
        None
    );
    // A delete on the other node comes back.
    b.delete_object("photos", "cat.txt").unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    while a.head_object("photos", "cat.txt").is_ok() {
        assert!(Instant::now() < deadline, "the delete did not replicate");
        std::thread::sleep(Duration::from_millis(20));
    }
    // An unsigned replicated request is refused.
    let mut anonymous = S3ClientStore::new(&urls[1], None, "us-east-1")
        .unwrap()
        .with_tls(client_config_from_pem(Some(PEMS.ca.as_bytes())).unwrap())
        .with_replicated(true);
    let error = anonymous.create_bucket("forged").unwrap_err();
    assert_eq!(error.status, 403);
    assert!(b.head_bucket("forged").is_err());
}
