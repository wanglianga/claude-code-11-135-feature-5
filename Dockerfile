# ---- 构建阶段：安装依赖并产出静态文件 ----
FROM node:22-alpine AS build
WORKDIR /app

# 本环境使用国内 npm 镜像；如在其他网络构建可覆盖 --build-arg NPM_REGISTRY
ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN npm config set registry ${NPM_REGISTRY}

COPY package.json package-lock.json* ./
# 有 lockfile 时使用 npm ci（可复现），否则回退 npm install
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

COPY . .
RUN npm run build

# ---- 运行阶段：nginx 托管静态资源 ----
FROM nginx:1.27-alpine AS runtime
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=10s --timeout=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1/ >/dev/null 2>&1 || exit 1
CMD ["nginx", "-g", "daemon off;"]
