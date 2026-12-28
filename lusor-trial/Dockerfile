# lusor-trial: one comparison run on one phone, then thrown away. The phone service's image as it is in daily use (tools, adb, no shell),
# plus bun and Lusor at one commit, unchanged. Context: this directory.
ARG BUILD_IMAGE=docker.io/library/node:22.23.3-trixie-slim@sha256:154ba2f4d6fec323d28e4f4bb86bba4677f1223391a1979cf521304e03a98dfa
ARG PHONE_IMAGE=ghcr.io/mouse9527/mobile-mcp-image:sha-db84164@sha256:a94c501c0c0ebdf2fa4f12c6e98b32d0e9408d7b38418dddfc33b116b8e6088d

FROM ${BUILD_IMAGE} AS build
ARG BUN_VERSION=1.5.0
ARG BUN_SHA256=a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e
ARG LUSOR_COMMIT=732c4fc3ebdd8158fad9299a87c1c2bdcfacccce
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip git && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL --retry 3 -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" \
 && echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c - && unzip -q -j /tmp/bun.zip -d /opt/bun && rm /tmp/bun.zip && /opt/bun/bun --version
# only the parts of the local version; no install scripts; every package as in Lusor's lock file (sha512)
RUN git init -q /src && cd /src && git fetch -q --depth 1 https://github.com/lusor-ai/lusor "${LUSOR_COMMIT}" && git checkout -q FETCH_HEAD \
 && test "$(git rev-parse HEAD)" = "${LUSOR_COMMIT}" \
 && mkdir -p /opt/lusor/apps /opt/lusor/packages && cp -r LICENSE NOTICE skills /opt/lusor/ && cp -r apps/agent-service /opt/lusor/apps/ \
 && cp -r packages/local packages/format /opt/lusor/packages/ && rm -rf /src
RUN cd /opt/lusor/packages/local && /opt/bun/bun install --frozen-lockfile --ignore-scripts --production \
 && cd /opt/lusor/apps/agent-service && /opt/bun/bun install --frozen-lockfile --ignore-scripts --production

FROM ${PHONE_IMAGE} AS trial
COPY --from=build /opt/bun/bun /opt/bun/bun
COPY --from=build /opt/lusor /opt/lusor
COPY *.js *.ts /trial/
COPY lib /trial/lib
ENV PATH=/opt/bun:/opt/platform-tools:/nodejs/bin:/usr/local/bin:/usr/bin:/bin BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
WORKDIR /trial
ENTRYPOINT ["/opt/bun/bun", "/trial/run.js"]

# the same with the tests; never pushed
FROM trial AS test
COPY test /trial/test
