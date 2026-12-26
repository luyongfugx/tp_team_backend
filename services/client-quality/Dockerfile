FROM node:24-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 QUALITY_DB_PATH=/data/quality.sqlite
WORKDIR /app
RUN mkdir -p /data && chown node:node /data
COPY --chown=node:node *.mjs package.json ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=20s --timeout=4s --start-period=12s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:'+process.env.PORT+'/healthz',{signal:AbortSignal.timeout(2500)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node","--max-old-space-size=128","server.mjs"]
