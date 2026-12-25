# syntax=docker/dockerfile:1.7
# AgentDX-compatible sandbox image for hyperbot-digitalmate-adapter + Hyperbot.
# Matches DigitalMate hive sandbox contract and ThinkFlowLab/hyperbot#808:
# - Non-root UID 10001, HOME=/data/home
# - tini as PID 1, CMD [] (ADX templates do not override arguments)
# - EXPOSE 18092 (0.0.0.0:18092), Hyperbot API + Worker on loopback (127.0.0.1:8701)
# - Per-user exclusive SFS mount at /data/state
#
# Build against the official Hyperbot runtime image from ThinkFlowLab/hyperbot:
#   docker build --build-arg HYPERBOT_BASE_IMAGE=hyperbot:latest -t hyperbot-digitalmate-adapter:latest .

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
USER root

RUN if ! command -v tini >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then \
      apt-get update && apt-get install -y --no-install-recommends tini ca-certificates curl && \
      rm -rf /var/lib/apt/lists/*; \
    fi

RUN if ! getent group 10001 >/dev/null 2>&1; then groupadd --gid 10001 digitalmate; fi && \
    if ! id -u 10001 >/dev/null 2>&1; then \
      useradd --uid 10001 --gid 10001 --create-home --home-dir /data/home --shell /bin/sh digitalmate; \
    fi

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
    HYPERBOT_HOST=127.0.0.1 \
    HYPERBOT_PORT=8701 \
    HYPERBOT_API_URL=http://127.0.0.1:8701 \
    HYPERBOT_HEALTH_PATH=/health/ready \
    NODE_ENV=production

VOLUME ["/data/state"]
EXPOSE 18092

HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
    CMD ["curl", "-fsS", "http://127.0.0.1:18092/health/ready"]

USER 10001:10001
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/adapter/scripts/entrypoint.sh"]
CMD []
