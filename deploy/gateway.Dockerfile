FROM rust:1-bookworm AS build
WORKDIR /src
COPY rust-toolchain.toml Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY contracts ./contracts
# build.rs formats generated snapshot types with rustfmt. The stock rust
# image does not ship that component.
RUN rustup component add rustfmt \
    && cargo build --locked --release -p ih-gateway

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/ih-gateway /usr/local/bin/ih-gateway
EXPOSE 8080
ENTRYPOINT ["ih-gateway"]
