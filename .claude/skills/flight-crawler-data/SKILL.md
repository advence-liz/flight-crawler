---
name: flight-crawler-data
description: 随心飞航班数据运维：查快照新鲜度和日期覆盖、排查 GitHub Actions 爬取、同步 SQLite 到本地。默认只读。
---

# 航班过期先核对线上快照，别先触发重爬

未经本次明确授权，不重爬、不替换数据库或触发部署。

从仓库根目录检查静态快照：先确认没有后端在写且没有 `-wal`/`-shm` 文件，仅对确定不会变化的快照使用 `immutable=1`。运行中的库不能用 `immutable=1`，否则可能忽略 WAL；诊断运行库应使用普通只读连接。

```sh
sqlite3 -readonly -header 'file:backend/data/flight-crawler.db?immutable=1' \
  'SELECT COUNT(*) AS flights, MIN(DATE(departureTime)) AS first_day, MAX(DATE(departureTime)) AS last_day, MAX(crawledAt) AS latest_crawl FROM flights;'
git ls-remote origin refs/heads/data
```

线上用 `/api/flights/data-freshness` 核验 `crawledAt`。如果确实要把线上数据拉到本地，确认目标 worktree、保留需要的本地数据，先停掉使用该库的后端再运行 `./pull-prod-db.sh`（不要 `--force`）。脚本会替换本地 SQLite 及旧 WAL/SHM；数据库在 Git 中受跟踪，不要把这次下载夹进代码提交。

爬取日志、`data` 分支更新和构建细节见 `docs/DATA_REFRESH.md`、`.github/workflows/daily-crawl.yml` 和 `render-build.sh`。构建取不到 `data`、超时或快照校验失败会直接失败，不会回退到仓库自带快照；部署 `live` 也不等于航班数据已更新。

每次 daily-crawl 完成后先看本轮 `审计本轮数据准确性与稳定性` 步骤与 `crawl-health-<run_id>` artifact：核对 `strategy=json`、`accuracy fatal=0`、fatal/warning 异常样本、耗时（恢复任务的 `effectiveDurationMs`/`span` 覆盖 donor 到恢复结束）与 `previous` 对比。只读复核可用：

```sh
node backend/scripts/audit-crawl-health.cjs backend/data/flight-crawler.db <taskId> \
  --closed --expect-strategy json --previous <上一版快照.db>
```
