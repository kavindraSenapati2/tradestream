FROM node:22-alpine

WORKDIR /app

COPY backend/package*.json ./
RUN npm ci --omit=dev

COPY backend/src ./src
COPY db/migrations ./db/migrations

ENV NODE_ENV=production
EXPOSE 3000

USER node
CMD ["node", "src/server.js"]
