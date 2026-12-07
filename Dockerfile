# A Naivecoin-PQ node.
#   docker build -t naivecoin-pq .
#   docker run -d -v naivecoin:/data -p 6001:6001 -p 8080:8080 --log-opt max-size=10m --log-opt max-file=3 -e PUBLIC_HTTP_PORT=8080 naivecoin-pq
# The chain, the peer list and the wallet seed live in /data. P2P listens on 6001 and the public API (wallet, explorer,
# faucet) on PUBLIC_HTTP_PORT; the admin API (which spends this node's coins) stays on 127.0.0.1 inside the container.

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npx tsc

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data SEED_FILE=/data/seed
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY wallet ./wallet
COPY explorer ./explorer
RUN mkdir /data && chown node:node /data
VOLUME /data
EXPOSE 6001 8080
USER node
CMD ["node", "dist/main.js"]
