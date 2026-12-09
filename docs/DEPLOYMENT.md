# 部署指南

## 自动清理默认关闭，启用后先预演再授权删除

独立维护任务每小时北京时间第 23 分钟执行，不依赖爬虫开关，不在启动时立即清理。默认不连接 PostgreSQL 或操作 SQLite；配置只通过已授权的后端进程环境设置，不把生产连接复制到本地。

| 设置 | 默认值 | 含义 |
|---|---|---|
| `DATA_RETENTION_ENABLED` | `false` | `true` 才运行维护任务 |
| `DATA_RETENTION_DRY_RUN` | `true` | 只统计待清理数量；删除还需显式设为 `false` |
| `DATA_RETENTION_CONVERSATION_DAYS` | `30` | checkpoint 保留天数；整段超过期限未写入的会话才整体删除 |
| `DATA_RETENTION_USAGE_DAYS` | `90` | 日次数保留天数，按北京时间日界计算 |
| `DATA_RETENTION_LOG_DAYS` | `30` | 爬虫日志保留天数，跳过 `running` |
| `DATA_RETENTION_SQLITE_WARN_MB` | `64` | SQLite 主文件与 WAL/SHM 合计告警阈值，单位 MiB |
| `DATA_RETENTION_POSTGRES_WARN_MB` | `400` | 每个已配置 PostgreSQL 数据库的大小告警阈值，单位 MiB；不是服务商额度 |

- SQLite 删除北京时间今天之前的航班、已过期缓存和旧日志。普通表每轮最多 500 条；航班变更时同一事务清空全部查询缓存。保留今天航班，不在线运行全库 `VACUUM`。
- 对话按写入使用的同一账号锁跳过活跃写入，每轮最多检查 100 个候选会话。仍有近期写入的会话只剪除过期历史 checkpoint，保留各 namespace 最新状态及恢复依赖；不会清空仍在使用的最新状态。
- 日次数仅清理 `flight_mcp_daily_quota`、`flight_trip_regression_daily`、`flight_site_daily_email`、`flight_site_daily_chat`、`flight_mcp_user_daily_usage`，每表每轮最多 500 条。账号、Token、会话登录与 `trip_ai_*` 金额账本不在删除范围。
- 日志仅记录数据源角色、预演标记、数量和字节阈值，不记录连接串、账号或对话。超过阈值发出 `storage` 警告；默认单轮 30 秒取消，数据库另设锁与语句超时，多个实例用数据库锁互斥。

生产启用和取消预演分别需要明确授权：先检查预演数量、配置对应的数据源及可恢复备份，再允许删除。删除使数据库页可复用，不保证物理文件立即缩小；SQLite 离线发布链路仍负责压缩，PostgreSQL 空间回收依赖托管库自身维护。当前实现与隔离测试见 [maintenance 模块](../backend/src/modules/maintenance/retention.service.ts)。

## 环境要求

- Node.js >= 18.0.0
- npm >= 9.0.0

## 本地开发

### 1. 安装依赖

```bash
# 后端
cd backend
npm install

# 前端
cd ../frontend
npm install
```

### 2. 配置环境变量

复制 `.env.example` 为 `.env` 并修改配置：

```bash
cd backend
cp .env.example .env
```

编辑 `.env` 文件：

```env
PORT=3000
NODE_ENV=development
DB_TYPE=sqlite
DB_DATABASE=./data/flight-crawler.db
CRAWLER_HEADLESS=true
CRAWLER_TIMEOUT=30000
CORS_ORIGIN=http://localhost:5173
```

### 3. 启动服务

```bash
# 启动后端（终端1）
cd backend
npm run dev

# 启动前端（终端2）
cd frontend
npm run dev
```

访问 http://localhost:5173 即可使用应用。

## 生产部署

### 1. 构建项目

```bash
# 构建后端
cd backend
npm run build

# 构建前端
cd ../frontend
npm run build
```

### 2. 使用 PM2 部署后端

```bash
# 安装 PM2
npm install -g pm2

# 启动后端
cd backend
pm2 start dist/main.js --name flight-crawler-backend

# 查看状态
pm2 status

# 查看日志
pm2 logs flight-crawler-backend
```

### 3. 使用 Nginx 部署前端

创建 Nginx 配置文件 `/etc/nginx/sites-available/flight-crawler`:

```nginx
server {
    listen 80;
    server_name your-domain.com;

    # 前端静态文件
    root /path/to/flight-crawler/frontend/dist;
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }

    # API 代理
    location /api {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
    }
}
```

启用配置：

```bash
sudo ln -s /etc/nginx/sites-available/flight-crawler /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

## Docker 部署（推荐）

### 1. 创建 Dockerfile（后端）

`backend/Dockerfile`:

```dockerfile
FROM node:18-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --only=production

COPY . .
RUN npm run build

EXPOSE 3000

CMD ["node", "dist/main.js"]
```

### 2. 创建 Dockerfile（前端）

`frontend/Dockerfile`:

```dockerfile
FROM node:18-alpine as builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM nginx:alpine

COPY --from=builder /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
```

### 3. 创建 docker-compose.yml

项目根目录创建 `docker-compose.yml`:

```yaml
version: '3.8'

services:
  backend:
    build: ./backend
    ports:
      - "3000:3000"
    environment:
      - NODE_ENV=production
      - DB_DATABASE=/data/flight-crawler.db
    volumes:
      - ./data:/data
    restart: unless-stopped

  frontend:
    build: ./frontend
    ports:
      - "80:80"
    depends_on:
      - backend
    restart: unless-stopped
```

### 4. 启动服务

```bash
docker-compose up -d
```

## 数据库迁移

### 切换到 PostgreSQL

1. 安装 PostgreSQL 驱动：

```bash
cd backend
npm install pg
```

2. 修改 `.env`:

```env
DB_TYPE=postgres
DB_HOST=localhost
DB_PORT=5432
DB_USERNAME=your_username
DB_PASSWORD=your_password
DB_DATABASE=flight_crawler
```

3. 更新 `app.module.ts` 中的 TypeORM 配置。

## 定时任务

在 `backend/src/modules/crawler/crawler.service.ts` 中添加定时任务：

```typescript
import { Cron, CronExpression } from '@nestjs/schedule';

@Cron(CronExpression.EVERY_DAY_AT_2AM)
async handleCron() {
  this.logger.log('开始定时爬取任务');
  await this.triggerCrawl();
}
```

## 监控和日志

### 使用 PM2 监控

```bash
pm2 monit
```

### 日志管理

```bash
# 查看实时日志
pm2 logs flight-crawler-backend --lines 100

# 清空日志
pm2 flush
```

## 性能优化

1. **启用 Gzip 压缩**（Nginx）
2. **使用 CDN** 加速静态资源
3. **数据库索引优化**
4. **Redis 缓存**（可选）
5. **负载均衡**（高并发场景）

## 安全建议

1. 使用 HTTPS
2. 配置防火墙规则
3. 定期备份数据库
4. 限制 API 请求频率
5. 使用环境变量管理敏感信息

## 故障排查

### 后端无法启动

- 检查端口是否被占用
- 检查数据库连接
- 查看日志文件

### 前端无法访问后端

- 检查 CORS 配置
- 检查 Nginx 代理配置
- 检查防火墙规则

### 爬虫失败

- 检查网络连接
- 检查目标网站是否可访问
- 查看爬虫日志

---

**更新时间**: 2026-03-16
