# Toolchain for make ci-linux. scripts/tasks.mjs passes every version from the repository pins,
# and the container receives a copy of the source tree at run time, so nothing here needs editing on a bump.
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391

ARG NODE_VERSION
ARG PNPM_VERSION
ARG RUST_VERSION
ARG PLAYWRIGHT_VERSION

SHELL ["/bin/bash", "-o", "pipefail", "-c"]
ENV DEBIAN_FRONTEND=noninteractive PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential ca-certificates clang cmake curl libasound2-dev \
    libayatana-appindicator3-dev libclang-dev libdbus-1-dev libgtk-3-dev librsvg2-dev libssl-dev \
    libwebkit2gtk-4.1-dev make patchelf pkg-config xz-utils \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /tmp/node
RUN arch="$(dpkg --print-architecture)"; archive="node-v${NODE_VERSION}-linux-${arch/amd64/x64}.tar.xz"; \
  curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/${archive}" \
  && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" | grep " ${archive}\$" | sha256sum -c - \
  && tar -xJf "${archive}" -C /usr/local --strip-components=1 --no-same-owner \
  && rm "${archive}" \
  && npm install --global "pnpm@${PNPM_VERSION}" \
  && npx --yes "playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium \
  && rm -rf /var/lib/apt/lists/* /root/.npm

# Named volumes copy ownership from these directories when Docker first creates them.
RUN useradd --create-home ci && mkdir -p /work/src-tauri/target && chown -R ci:ci /work
USER ci
WORKDIR /home/ci
ENV PATH=/home/ci/.cargo/bin:$PATH
RUN dist="https://static.rust-lang.org/rustup/dist/$(uname -m)-unknown-linux-gnu"; \
  curl -fsSLO "${dist}/rustup-init" \
  && echo "$(curl -fsSL "${dist}/rustup-init.sha256" | cut -d' ' -f1)  rustup-init" | sha256sum -c - \
  && chmod +x rustup-init \
  && ./rustup-init -y --no-modify-path --profile minimal --default-toolchain "${RUST_VERSION}" -c rustfmt,clippy \
  && rm rustup-init \
  && mkdir -p .cargo/registry .local/share/pnpm
WORKDIR /work
