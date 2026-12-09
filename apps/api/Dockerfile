# Build from the repository root: docker build -f apps/api/Dockerfile -t pos-api .
# The same image runs the worker: docker run pos-api node apps/api/src/worker.ts
FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY packages/contracts/package.json packages/contracts/
COPY packages/domain/package.json packages/domain/
RUN npm ci --omit=dev --workspace=apps/api --workspace=packages/contracts --workspace=packages/domain && npm cache clean --force
COPY packages/contracts/src packages/contracts/src
COPY packages/domain/src packages/domain/src
COPY apps/api/src apps/api/src
USER node
EXPOSE 4000
CMD ["node", "apps/api/src/server.ts"]
