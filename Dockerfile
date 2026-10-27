FROM node:22-bookworm-slim

WORKDIR /app

# 使用腾讯云 Debian 镜像源
RUN sed -i \
    's|http://deb.debian.org/debian|http://mirrors.cloud.tencent.com/debian|g; s|http://deb.debian.org/debian-security|http://mirrors.cloud.tencent.com/debian-security|g' \
    /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
       python3 \
       make \
       g++ \
       ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./

RUN npm install

COPY src ./src

ENV DATA_DIR=/app/data

CMD ["npm", "run", "scan"]
