FROM node:24-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c
WORKDIR /app
COPY services/knowledge/embedding/package.json services/knowledge/embedding/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY packages/knowledge-retrieval/bge-m3.mjs packages/knowledge-retrieval/bge-m3-profile.json ./packages/knowledge-retrieval/
COPY services/knowledge/embedding/server.mjs ./services/knowledge/embedding/
ENV BGE_MODEL_DIR=/model
USER node
EXPOSE 8087
CMD ["node", "services/knowledge/embedding/server.mjs"]
