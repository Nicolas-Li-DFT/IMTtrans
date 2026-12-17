# Stage 1: Build lean static CPU llama-server natively for Debian Bookworm (zero GLIBC mismatch)
FROM node:22-bookworm-slim AS llama-builder

ARG TARGETARCH
ARG APT_MIRROR=http://mirrors.aliyun.com/debian
ARG LLAMA_REPO=https://gitcode.com/GitHub_Trending/ll/llama.cpp.git
ARG LLAMA_TAG=b12809

RUN sed -i "s|http://deb.debian.org/debian-security|${APT_MIRROR}-security|g; s|http://deb.debian.org/debian|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
  && apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    cmake \
    g++ \
    git \
    make \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /build
RUN set -eux; \
    git clone --depth 1 --branch "${LLAMA_TAG}" "${LLAMA_REPO}" llama.cpp; \
    EXTRA_FLAGS=""; \
    if [ "${TARGETARCH}" = "amd64" ] || [ -z "${TARGETARCH}" ]; then \
      EXTRA_FLAGS="-DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON"; \
    fi; \
    cmake -S llama.cpp -B llama.cpp/build \
      -DCMAKE_BUILD_TYPE=Release \
      -DBUILD_SHARED_LIBS=OFF \
      -DLLAMA_BUILD_SERVER=ON \
      -DLLAMA_BUILD_TOOLS=ON \
      -DLLAMA_BUILD_TESTS=OFF \
      -DLLAMA_BUILD_EXAMPLES=OFF \
      -DLLAMA_CURL=OFF \
      -DGGML_NATIVE=OFF \
      ${EXTRA_FLAGS}; \
    cmake --build llama.cpp/build --target llama-server -j"$(nproc)"; \
    strip llama.cpp/build/bin/llama-server

# Stage 2: Minimal runtime image (Node.js + sherpa-onnx-linux + llama-server)
FROM node:22-bookworm-slim

ARG APT_MIRROR=http://mirrors.aliyun.com/debian
ARG NPM_REGISTRY=https://registry.npmmirror.com

RUN sed -i "s|http://deb.debian.org/debian-security|${APT_MIRROR}-security|g; s|http://deb.debian.org/debian|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
  && apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    libgomp1 \
  && rm -rf /var/lib/apt/lists/*

COPY --from=llama-builder /build/llama.cpp/build/bin/llama-server /opt/llama/llama-server

WORKDIR /app

COPY package.json package-lock.json ./
RUN sed -i "s|https://registry.npmjs.org|${NPM_REGISTRY}|g" package-lock.json \
  && npm ci --omit=dev --registry="${NPM_REGISTRY}"

COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY tests ./tests

EXPOSE 3456

CMD ["node", "src/server.mjs"]
