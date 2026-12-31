FROM node:24-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY bridge ./bridge
COPY downloads ./downloads

USER node
EXPOSE 3000

CMD ["node", "src/server.js"]
