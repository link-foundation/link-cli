//! Embedding the library must leave the caller's environment alone.
use link_cli::cli::{Cli, CliCommand};
use std::{env, fs, process::Command};

const LENV: &str = "CLINK_TEST_FROM_LENV";
const DOTENV: &str = "CLINK_TEST_FROM_DOTENV";
const EXISTING: &str = "CLINK_TEST_EXISTING";

fn main() {
    if env::var_os("CLINK_TEST_ENV_CHILD").is_some() {
        assert_eq!(env::var_os(LENV), None);
        assert_eq!(env::var_os(DOTENV), None);
        assert!(matches!(
            Cli::parse_from(["clink", "--help"]),
            Ok(CliCommand::Help)
        ));
        assert_eq!(env::var_os(LENV), None);
        assert_eq!(env::var_os(DOTENV), None);

        assert!(matches!(Cli::parse(), Ok(CliCommand::Help)));
        assert_eq!(env::var(LENV).unwrap(), "lenv");
        assert_eq!(env::var(DOTENV).unwrap(), "dotenv");
        assert_eq!(env::var(EXISTING).unwrap(), "inherited");
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join(".lenv"),
        format!("{LENV}: lenv\n{EXISTING}: lenv\n"),
    )
    .unwrap();
    fs::write(
        dir.path().join(".env"),
        format!("{LENV}=dotenv\n{DOTENV}=dotenv\n{EXISTING}=dotenv\n"),
    )
    .unwrap();
    let child = Command::new(env::current_exe().unwrap())
        .arg("--help")
        .current_dir(dir.path())
        .env("CLINK_TEST_ENV_CHILD", "1")
        .env_remove(LENV)
        .env_remove(DOTENV)
        .env(EXISTING, "inherited")
        .status()
        .unwrap();
    assert!(child.success(), "environment probe failed with {child}");
}
