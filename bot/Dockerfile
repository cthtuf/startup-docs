# syntax=docker/dockerfile:1.7
# docs-bot — small Node service: a serverless container (webhook via a message queue) or a pod
# in a cluster (webhook straight to the pod); the same image serves both.
FROM node:20-alpine
# git: the bot shallow-clones each repo at the exact head SHA (clone.mjs) to read whole files before
# writing the card. alpine ships without it. ca-certificates so the HTTPS fetch to the forge verifies.
RUN apk add --no-cache git ca-certificates
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
# config.json (template defaults) + config.local.json of the fork, if present (config.mjs merges them).
COPY config*.json ./
COPY prompt.md ./
COPY plan-review-prompt.md ./
COPY verify-prompt.md ./
COPY verify-human-prompt.md ./
COPY template.md template.ru.md ./
COPY *.mjs ./
# Forge providers (github | forgejo — by FORGE).
COPY forge/ ./forge/
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.mjs"]
