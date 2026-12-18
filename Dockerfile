FROM node:20-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server ./server
COPY shared ./shared
COPY public ./public

ENV PORT=8787 \
    HOST=0.0.0.0

EXPOSE 8787
CMD ["node", "server/index.js"]
