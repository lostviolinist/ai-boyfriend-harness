FROM node:26-bookworm-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig*.json vite.config.ts index.html ./
COPY src ./src
COPY migrations ./migrations
RUN pnpm build && pnpm prune --prod

FROM node:26-bookworm-slim AS runtime
ENV NODE_ENV=production
RUN groupadd --gid 10001 companion && useradd --uid 10001 --gid companion --no-create-home --shell /usr/sbin/nologin companion
WORKDIR /app
COPY --from=build --chown=companion:companion /app/package.json ./package.json
COPY --from=build --chown=companion:companion /app/node_modules ./node_modules
COPY --from=build --chown=companion:companion /app/dist ./dist
COPY --from=build --chown=companion:companion /app/migrations ./migrations
USER 10001:10001
EXPOSE 3210
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:3210/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["node", "dist/server/index.js"]
