# syntax=docker/dockerfile:1.7
# AgentDX-compatible sandbox image for hyperbot-digitalmate-adapter + Hyperbot.
# Matches DigitalMate hive sandbox contract:
# - Non-root user digitalmate (UID 10001), HOME=/data/home
# - tini as PID 1, CMD [] (ADX templates do not override arguments)
# - EXPOSE 18092 (0.0.0.0:18092), Hyperbot API + Worker on loopback
# - Per-user exclusive SFS mount at /data/state

ARG NODE_BASE_IMAGE=node:24-slim
ARG HYPERBOT_BASE_IMAGE=node:24-slim

FROM ${NODE_BASE_IMAGE} AS adapter-builder
WORKDIR /build
RUN corepack enable
COPY package.json pnpm-lock.yaml* tsconfig.json ./
RUN pnpm install --frozen-lockfile || pnpm install
COPY src ./src
RUN pnpm run build && pnpm prune --prod

FROM ${HYPERBOT_BASE_IMAGE} AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates curl && \
    rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 10001 digitalmate || true && \
    useradd --uid 10001 --gid 10001 --create-home --home-dir /data/home --shell /bin/sh digitalmate

RUN mkdir -p /opt/adapter /data/state /data/home && \
    chown -R 10001:10001 /opt/adapter /data

WORKDIR /opt/adapter
COPY --from=adapter-builder --chown=10001:10001 /build/package.json ./package.json
COPY --from=adapter-builder --chown=10001:10001 /build/node_modules ./node_modules
COPY --from=adapter-builder --chown=10001:10001 /build/dist ./dist
COPY --chown=10001:10001 scripts/entrypoint.sh ./scripts/entrypoint.sh
RUN chmod +x ./scripts/entrypoint.sh

ENV HOME=/data/home \
    HOST=0.0.0.0 \
    PORT=18092 \
    DIGITALMATE_WORKSPACE=/data/state \
    HYPERBOT_API_URL=http://127.0.0.1:8701 \
    NODE_ENV=production

VOLUME ["/data/state"]
EXPOSE 18092

HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
    CMD ["curl", "-fsS", "http://127.0.0.1:18092/health/ready"]

USER 10001:10001
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/adapter/scripts/entrypoint.sh"]
CMD []
