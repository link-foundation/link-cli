# Updating the WebAssembly coverage runtime

[Issue #219](https://github.com/link-foundation/link-cli/issues/219) requires a
released `wasm-bindgen-test` that accepts `minicov` 0.3.9. The crates.io index
still lists 0.3.80 as the latest release as of 2026-12-03. Releases 0.3.78 through
0.3.80 all require exactly 0.3.8, and the upstream issue is open.
[Crates.io index](https://index.crates.io/wa/sm/wasm-bindgen-test) ·
[Upstream issue](https://github.com/wasm-bindgen/wasm-bindgen/issues/5496)

The wrapper links `minicov` into the `cdylib` so it uses the same profiling
runtime as the test runner. The existing pair uses Rust 1.98.1 with LLVM 22 and
`minicov` 0.3.8. The 0.3.9 runtime uses LLVM 23. When the upstream maintainers
tested 0.3.9 with an LLVM 23 toolchain, they found mismatched function data and
zero coverage. The current pinned coverage job passed and uploaded its report
on the default branch. [Upstream CI investigation](https://github.com/wasm-bindgen/wasm-bindgen/pull/5283) ·
[Default branch coverage job](https://github.com/link-foundation/link-cli/actions/runs/46969363278/job/143780574919)

## Reproduce the Cargo conflict

In an empty directory, create this `Cargo.toml` and an empty `lib.rs`.

```toml
[package]
name = "issue-219-resolver"
version = "0.0.0"
edition = "2021"

[lib]
path = "lib.rs"

[dependencies]
minicov = "=0.3.8"
wasm-bindgen-test = "=0.3.80"
```

`cargo generate-lockfile` resolves `minicov` 0.3.8. Change its requirement to
`=0.3.9` and run the same command again. Cargo exits with
`failed to select a version` for `minicov` because the runner requires `=0.3.8`.
This check only resolves dependencies.

## Acceptance checks

- Update the WASM manifest and lockfile once a released runner accepts the new
  runtime. Update the matching `wasm-bindgen` CLI and JS bindings if the
  release requires it. This is blocked by the Cargo conflict above.
- Use a Rust toolchain compatible with the new runtime in the
  [coverage workflow](../../../.github/workflows/wasm.yml) and its
  [coverage script](../../../experiments/issue-138/wasm-coverage.sh). Run the
  WASM coverage job and verify the report passes the linked author guard check.
  Upgraded coverage verification depends on the crate update.
- Remove the two `held back` comments from the WASM manifest and coverage
  workflow once the upgrade passes. Verify the Dependencies audit accepts the
  upgraded versions.
