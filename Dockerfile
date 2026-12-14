FROM node:20-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates \
  fontconfig \
  libass9 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci || npm install

COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV PORT=4000
EXPOSE 4000

CMD ["npm", "start"]
