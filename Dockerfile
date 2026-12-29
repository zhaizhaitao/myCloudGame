FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --registry=https://registry.npmmirror.com
COPY tidal.html tidal-lan.cjs tidal-cloud-save.cjs ./
ENV TIDAL_CLOUD=1 PORT=8080
ENV TIDAL_WORLD_DIR=/data/worlds TIDAL_DB_ENV=xenogeneic-mule-d1fugww8c59c50f4
RUN mkdir -p /data/worlds && chown node:node /data/worlds
VOLUME ["/data/worlds"]
USER node
EXPOSE 8080
CMD ["node", "tidal-lan.cjs"]
