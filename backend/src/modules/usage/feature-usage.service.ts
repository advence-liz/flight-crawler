import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Pool, type QueryResultRow } from 'pg';

/**
 * 跨功能维度的轻量使用计数（城市搜索 / AI 对话 / MCP / 路线规划），
 * 供 top-N 预热排名与产品使用观测。
 *
 * 为什么存 PostgreSQL 而不是 SQLite：Render 免费实例磁盘临时，每次部署/唤醒
 * flight-crawler.db 都会重新拉取快照，SQLite 计数会清零；top-N 排名需要历史热度，
 * 必须跨部署保留。这里复用 Neon 的 FLIGHT_MCP_QUOTA_DATABASE_URL，不新增项目。
 *
 * 免费额度友好（Neon 免费套餐）：
 * - 表按 (dimension, key) 为主键、key 低基数（城市 ≤ ~200、AI 入口 ≤ 4、MCP 工具 ≤ 2），
 *   行数有界，无需保留期清理。
 * - 连接池懒加载、max=1、短超时，pending 上限 8；记录是尽力而为，任何失败静默降级，
 *   绝不阻断用户请求，也不做重试放大。
 */
export const USAGE_DIMENSIONS = ['city_search', 'ai_chat', 'mcp', 'route_plan'] as const;
export type UsageDimension = (typeof USAGE_DIMENSIONS)[number];

const MAX_KEY_LENGTH = 64;

@Injectable()
export class FeatureUsageService implements OnModuleDestroy {
  private readonly logger = new Logger(FeatureUsageService.name);
  private pool?: Pool;
  private ready?: Promise<void>;
  private pending = 0;

  private async ensureReady(): Promise<Pool> {
    const connectionString = process.env.FLIGHT_MCP_QUOTA_DATABASE_URL?.trim();
    if (!connectionString) throw new Error('usage stats not configured');
    if (!this.pool) {
      this.pool = new Pool({
        connectionString, max: 1,
        connectionTimeoutMillis: 3000, statement_timeout: 1500, query_timeout: 2000,
      });
      this.pool.on('error', () => this.logger.warn('usage storage idle connection failed'));
    }
    this.ready ??= this.pool.query(`
      CREATE TABLE IF NOT EXISTS feature_usage (
        dimension varchar(24) NOT NULL,
        key varchar(64) NOT NULL,
        count bigint NOT NULL DEFAULT 0,
        last_seen_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (dimension, key)
      );
    `).then(() => undefined).catch((error: unknown) => { this.ready = undefined; throw error; });
    await this.ready;
    return this.pool;
  }

  /** 尽力而为的计数：不阻断用户请求，未配置 / 连接风暴 / 任何错误都静默跳过。 */
  async record(dimension: string, key: string | undefined): Promise<void> {
    if (!key) return;
    if (!(USAGE_DIMENSIONS as readonly string[]).includes(dimension)) return;
    const normalized = key.slice(0, MAX_KEY_LENGTH);
    if (!normalized) return;
    if (this.pending >= 8) return; // 连接风暴时直接丢弃，避免放大
    this.pending++;
    try {
      const pool = await this.ensureReady();
      await pool.query(
        `INSERT INTO feature_usage (dimension, key, count, last_seen_at) VALUES ($1, $2, 1, now())
         ON CONFLICT (dimension, key) DO UPDATE SET count = feature_usage.count + 1, last_seen_at = now()`,
        [dimension, normalized],
      );
    } catch {
      this.logger.debug(`usage record skipped: ${dimension}`);
    } finally {
      this.pending--;
    }
  }

  /** 按维度分组的使用计数（管理端观测用）。未配置 PG 时抛错，由调用方处理。 */
  async summary(): Promise<Array<{ dimension: string; key: string; count: number; lastSeenAt: string }>> {
    const pool = await this.ensureReady();
    const { rows } = await pool.query<QueryResultRow>(
      `SELECT dimension, key, count AS "count", last_seen_at AS "lastSeenAt"
       FROM feature_usage ORDER BY dimension, count DESC, key`,
    );
    return rows.map(row => ({
      dimension: String(row.dimension),
      key: String(row.key),
      count: Number(row.count),
      lastSeenAt: String(row.lastSeenAt),
    }));
  }

  async onModuleDestroy() { await this.pool?.end(); }
}
