FROM node:22-alpine
WORKDIR /app
COPY tidal.html tidal-lan.cjs tidal-cloud-save.cjs ./
ENV TIDAL_CLOUD=1 PORT=8080
ENV TIDAL_WORLD_DIR=/data/worlds
RUN mkdir -p /data/worlds && chown node:node /data/worlds
VOLUME ["/data/worlds"]
USER node
EXPOSE 8080
CMD ["node", "tidal-lan.cjs"]
