# clink as an S3-compatible object storage node (issue #216).
#
#   docker build -f examples/object-storage/deploy/Dockerfile -t clink-s3 .
#   docker run --rm -p 9000:9000 -e CLINK_S3_ACCESS_KEY=key -e CLINK_S3_SECRET_KEY=secret clink-s3
#
# Build from the repository root: only rust/ is sent to the builder (see
# Dockerfile.dockerignore). The binary has the `lfs` feature, so every mode of
# docs/OBJECT-STORAGE.md works: links + files, links + RAM, links + LFS blobs
# and a whole LFS volume.

FROM rust:1-slim-trixie AS build
WORKDIR /src
COPY rust/ ./
RUN cargo build --release --locked --bin clink \
 && strip target/release/clink

FROM debian:trixie-slim
RUN useradd --uid 10001 --no-log-init --shell /usr/sbin/nologin --home-dir /data --create-home clink
COPY --from=build /src/target/release/clink /usr/local/bin/clink
COPY examples/object-storage/deploy/docker-entrypoint.sh /usr/local/bin/clink-s3
USER 10001
WORKDIR /data
VOLUME /data
EXPOSE 9000
ENTRYPOINT ["clink-s3"]
# Links catalog in /data/s3.links, object bytes in /data/s3.links.objects.
CMD ["--db", "/data/s3.links"]
