FROM node:24-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c
LABEL cn.duli.component="p42"
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY bind-mcp-call-id.mjs ./
RUN node bind-mcp-call-id.mjs
COPY --chown=0:0 runner.mjs cordis.patch.yml duli-native-tools.mjs ./
USER 1000:1000
ENV HOME=/state/home TMPDIR=/tmp NARB_DISABLE_NATIVE_CACHE=1 NODE_ENV=production
ENTRYPOINT ["node", "/app/runner.mjs"]
