#!/bin/bash

# Render 构建脚本
# 执行位置：项目根目录
# 作用：安装依赖、构建后端；构建时从 data 分支拉取 GitHub Actions 每日爬取的最新数据库

set -e

echo "▶ 安装后端依赖..."
cd backend
# 跳过 optional 依赖（puppeteer），保留 dev 依赖（构建需要 @nestjs/cli）
npm install --omit=optional

echo "▶ 构建后端..."
npm run build

echo "▶ 拉取 data 分支最新数据库（GitHub Actions 每日爬取产出）..."
# 改用 git clone 而不是 raw.githubusercontent.com：raw 内容走 CDN 缓存
# （max-age=300s，且验证过 query string 不参与缓存 key 计算，加时间戳参数也没用），
# 短时间内连续 push+deploy 会拿到过期数据；git 协议直连没有这层缓存
DATA_FETCH_DIR=$(mktemp -d)
SNAPSHOT_TMP=$(mktemp data/.snapshot.XXXXXX)
trap 'rm -rf "$DATA_FETCH_DIR"; rm -f "$SNAPSHOT_TMP"' EXIT
if ! node - "$DATA_FETCH_DIR" <<'JS'
const { spawnSync } = require('node:child_process');
const result = spawnSync('git', ['clone', '--depth=1', '--branch=data', '--quiet',
  'https://github.com/advence-liz/flight-crawler.git', process.argv[2]], { stdio: 'inherit', timeout: 90000 });
process.exit(result.status === 0 ? 0 : 1);
JS
then
  echo "✗ 拉取 data 分支失败或超时，拒绝回退旧库；本轮构建失败"
  exit 1
fi
cp "$DATA_FETCH_DIR/backend/data/flight-crawler.db" "$SNAPSHOT_TMP"
node scripts/check-crawl-coverage.cjs "$SNAPSHOT_TMP" --seed
mv "$SNAPSHOT_TMP" data/flight-crawler.db
echo "✓ 已使用经完整性校验的 data 分支最新数据库"

echo "✓ 构建完成"
