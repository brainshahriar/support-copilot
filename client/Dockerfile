# syntax=docker/dockerfile:1

# Multi-stage build for the Next.js frontend, using Next's "standalone" output
# (a small self-contained server; see `output: "standalone"` in next.config.ts).
#   Stage 1 (deps)    installs all dependencies (the build needs the dev ones too).
#   Stage 2 (build)   compiles the app.
#   Stage 3 (runtime) is the final image: only the compiled server, no source and no node_modules.
#
#   docker build -t support-copilot-client --build-arg NEXT_PUBLIC_API_URL=http://localhost:4000 ./client

# ── Stage 1: dependencies ───────────────────────────────────────────────────
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# ── Stage 2: build ──────────────────────────────────────────────────────────
FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# NEXT_PUBLIC_* values are written into the JavaScript at BUILD time, because the code runs in the
# visitor's browser, where it cannot read the server's environment. This is therefore the address
# the BROWSER uses to reach the API (not a Docker-internal name), and changing it means rebuilding.
ARG NEXT_PUBLIC_API_URL=http://localhost:4000
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# ── Stage 3: runtime image ──────────────────────────────────────────────────
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app

# The standalone server, then the static files and public assets it does not copy itself.
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public

USER node
EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:3000/ || exit 1

CMD ["node", "server.js"]
