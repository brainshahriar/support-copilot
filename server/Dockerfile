# syntax=docker/dockerfile:1

# Multi-stage build for the API server.
#   Stage 1 (deps)    installs the production dependencies only.
#   Stage 2 (runtime) is the final image: Node, the dependencies and our source. Nothing else,
#                     so no npm cache, no build tools, and no secrets (.env is excluded by .dockerignore).
#
#   docker build -t support-copilot-server ./server

# ── Stage 1: production dependencies ────────────────────────────────────────
FROM node:22-alpine AS deps
WORKDIR /app

# Copy only the package files first: Docker caches this layer, so dependencies are
# reinstalled only when package.json or the lock file change, not on every code edit.
# (.npmrc holds `legacy-peer-deps`, which the LangChain packages need to install.)
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev

# ── Stage 2: runtime image ──────────────────────────────────────────────────
FROM node:22-alpine AS runtime

# In production the logger writes JSON lines to stdout, which `docker logs` and CloudWatch collect.
ENV NODE_ENV=production
WORKDIR /app

# Uploaded files live here. Created and owned by the unprivileged user before the volume is
# declared, so a fresh named volume inherits that ownership and uploads can be written.
RUN mkdir -p /app/documents && chown node:node /app/documents

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node eval ./eval

# Never run as root inside the container.
USER node

VOLUME ["/app/documents"]
EXPOSE 4000

# Docker marks the container "healthy" once the API answers (compose waits on this).
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:4000/api/health || exit 1

CMD ["node", "src/index.js"]
