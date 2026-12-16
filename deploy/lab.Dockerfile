FROM rust:1-bookworm AS build
WORKDIR /src
COPY rust-toolchain.toml Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY contracts ./contracts
# build.rs formats generated snapshot types with rustfmt.
RUN rustup component add rustfmt \
    && cargo build --locked --release -p ih-gateway -p ih-mock -p ih-load

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl mawk \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/ih-gateway /usr/local/bin/ih-gateway
COPY --from=build /src/target/release/ih-mock /usr/local/bin/ih-mock
COPY --from=build /src/target/release/ih-load /usr/local/bin/ih-load
COPY deploy/load/lab.sh /usr/local/bin/ih-lab
RUN chmod 755 /usr/local/bin/ih-lab
ARG GIT_COMMIT=unknown
ENV IH_GIT_COMMIT=$GIT_COMMIT
ENTRYPOINT ["/usr/local/bin/ih-lab"]
