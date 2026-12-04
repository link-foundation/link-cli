//! TLS for the S3 server and its clients (`docs/case-studies/issue-216/features-spec.md`,
//! section 7), with rustls over the aws-lc-rs provider (post-quantum key exchange).

use std::path::Path;
use std::sync::{Arc, OnceLock};

use anyhow::{anyhow, Context, Result};
use rustls::crypto::aws_lc_rs::default_provider;
use rustls::{ClientConfig, RootCertStore, ServerConfig};
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};

/// The certificates of a PEM text.
pub fn parse_certificates(pem: &[u8]) -> Result<Vec<CertificateDer<'static>>> {
    let certificates = CertificateDer::pem_slice_iter(pem)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| anyhow!("bad PEM certificate: {error:?}"))?;
    if certificates.is_empty() {
        return Err(anyhow!("no PEM certificate found"));
    }
    Ok(certificates)
}

/// The private key of a PEM text: PKCS#8, PKCS#1 or SEC1.
pub fn parse_private_key(pem: &[u8]) -> Result<PrivateKeyDer<'static>> {
    PrivateKeyDer::from_pem_slice(pem).map_err(|error| anyhow!("bad PEM private key: {error:?}"))
}

fn read(path: &Path) -> Result<Vec<u8>> {
    std::fs::read(path).with_context(|| format!("cannot read {}", path.display()))
}

/// The configuration of a server with a certificate chain and its key.
pub fn server_config_from_pem(chain: &[u8], key: &[u8]) -> Result<Arc<ServerConfig>> {
    let config = ServerConfig::builder_with_provider(Arc::new(default_provider()))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(parse_certificates(chain)?, parse_private_key(key)?)
        .context("the TLS certificate and key do not match")?;
    Ok(Arc::new(config))
}

/// [`server_config_from_pem`] of the files `--s3-tls-cert` and `--s3-tls-key`.
pub fn server_config(cert: &Path, key: &Path) -> Result<Arc<ServerConfig>> {
    server_config_from_pem(&read(cert)?, &read(key)?)
        .with_context(|| format!("TLS with {} and {}", cert.display(), key.display()))
}

/// A client configuration trusting Mozilla's roots and the CA certificates
/// of `extra` (PEM).
pub fn client_config_from_pem(extra: Option<&[u8]>) -> Result<Arc<ClientConfig>> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    if let Some(pem) = extra {
        for certificate in parse_certificates(pem)? {
            roots
                .add(certificate)
                .map_err(|error| anyhow!("bad CA certificate: {error}"))?;
        }
    }
    let config = ClientConfig::builder_with_provider(Arc::new(default_provider()))
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(Arc::new(config))
}

/// [`client_config_from_pem`] of the file `--s3-tls-ca`.
pub fn client_config(ca: Option<&Path>) -> Result<Arc<ClientConfig>> {
    let pem = ca.map(read).transpose()?;
    client_config_from_pem(pem.as_deref()).with_context(|| {
        format!(
            "TLS CA {}",
            ca.map_or(String::new(), |ca| ca.display().to_string())
        )
    })
}

/// The client configuration with Mozilla's roots only.
pub fn default_client_config() -> Arc<ClientConfig> {
    static CONFIG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    Arc::clone(CONFIG.get_or_init(|| {
        client_config_from_pem(None).expect("the built-in roots make a TLS configuration")
    }))
}
