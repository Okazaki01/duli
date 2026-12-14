FROM node:24-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c
ENV NODE_ENV=production
WORKDIR /workspace
COPY package.json package-lock.json services/knowledge/rag-mcp/
COPY runtime services/knowledge/rag-mcp/runtime
COPY sources services/knowledge/rag-mcp/sources
COPY data services/knowledge/rag-mcp/data
USER 65532:65532
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["node", "services/knowledge/rag-mcp/runtime/health.mjs"]
CMD ["node", "services/knowledge/rag-mcp/runtime/main.mjs"]
