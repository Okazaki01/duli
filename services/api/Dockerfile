FROM node:24-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c AS build
WORKDIR /build
COPY services/api/deployment/package.json services/api/deployment/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY services/api/src/ ./services/api/src/
COPY services/api/migrations/ ./services/api/migrations/
COPY services/api/deployment/tsconfig.release.json services/api/deployment/migrate.mjs ./services/api/deployment/
COPY packages/contracts/src/ ./packages/contracts/src/
COPY packages/hub-contracts/src/ ./packages/hub-contracts/src/
COPY packages/hub-core/src/ ./packages/hub-core/src/
COPY packages/asset-inspection/src/ ./packages/asset-inspection/src/
COPY packages/revocable/ ./packages/revocable/
COPY packages/scheduler/src/ ./packages/scheduler/src/
COPY packages/scheduler/ordinary-host.mjs packages/scheduler/ordinary-host.d.mts packages/scheduler/worker.mjs packages/scheduler/boot.mjs packages/scheduler/native-process.mjs packages/scheduler/native-integrity.mjs ./packages/scheduler/
COPY packages/recovery-witness/protocol.mjs packages/recovery-witness/protocol.d.mts packages/recovery-witness/before-acceptance.mjs ./packages/recovery-witness/
COPY packages/recovery-witness/asset-publication.mjs packages/recovery-witness/asset-publication.d.mts packages/recovery-witness/exact-object.mjs packages/recovery-witness/exact-object.d.mts ./packages/recovery-witness/
COPY packages/recovery-witness/asset-acceptance.mjs packages/recovery-witness/asset-acceptance.d.mts ./packages/recovery-witness/
COPY packages/recovery-witness/cos-policy.mjs packages/recovery-witness/cos-policy.d.mts ./packages/recovery-witness/
COPY apps/zhiheng/account-service-info/index.html ./apps/zhiheng/account-service-info/index.html
COPY apps/zhiheng/server/ ./apps/zhiheng/server/
COPY apps/zhiheng/shared/ ./apps/zhiheng/shared/
RUN ./node_modules/.bin/tsc -p services/api/deployment/tsconfig.release.json && \
    ./node_modules/.bin/esbuild apps/zhiheng/server/account-web-domain.ts --bundle --platform=node --format=cjs --target=node24 --external:zod --outfile=out/learning-domain.cjs && \
    npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c
ARG DULI_RELEASE_ID=unversioned
WORKDIR /app
ENV NODE_ENV=production \
    DULI_RELEASE_ID=${DULI_RELEASE_ID} \
    PORT=4317 \
    API_BIND_ADDRESS=0.0.0.0 \
    DULI_OFFICE_SANDBOX=off \
    WEB_DIRECTORY=/app/public \
    OBJECT_DIRECTORY=/var/lib/duli/objects
LABEL cn.duli.component="account-api" \
      cn.duli.scope="account-pilot-frozen-tasks"
COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/out/ ./
COPY --from=build /build/packages/scheduler/worker.mjs ./packages/scheduler/worker.mjs
COPY --from=build /build/services/api/migrations/ ./services/api/migrations/
COPY --from=build /build/services/api/deployment/migrate.mjs ./deployment/migrate.mjs
COPY --from=build /build/apps/zhiheng/account-service-info/ ./public/
COPY services/api/deployment/learn/ ./public/learn/
RUN mkdir -p /var/lib/duli && chown node:node /var/lib/duli
USER node
EXPOSE 4317
HEALTHCHECK --interval=20s --timeout=4s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4317/api/v1/health',{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
STOPSIGNAL SIGTERM
CMD ["node", "services/api/src/main.js"]
