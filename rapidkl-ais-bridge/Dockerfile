FROM node:22-alpine

WORKDIR /app

COPY package.json ./
COPY src ./src

ENV NODE_ENV=production \
    AIS_HOST=0.0.0.0 \
    AIS_PORT=4001

EXPOSE 4001

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const net = require('node:net'); const port = Number(process.env.AIS_PORT || 4001); const s = net.createConnection({ host: '127.0.0.1', port }); s.setTimeout(3000); s.on('connect', () => { s.end(); process.exit(0); }); s.on('timeout', () => { s.destroy(); process.exit(1); }); s.on('error', () => process.exit(1));"

CMD ["node", "src/index.js"]
