FROM rust:1.88-slim-bookworm AS builder
WORKDIR /app
COPY Cargo.toml ./
COPY src ./src
RUN cargo build --release

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
RUN useradd --system --uid 10001 appuser
WORKDIR /app
COPY --from=builder /app/target/release/universal-photo-organizer-render /app/server
COPY static ./static
USER appuser
ENV PORT=10000
EXPOSE 10000
CMD ["/app/server"]
