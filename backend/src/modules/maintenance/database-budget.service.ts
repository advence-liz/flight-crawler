import { ConflictException, HttpException, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Pool, type PoolClient } from 'pg';
import { readDatabaseBudgetConfig } from './database-budget.config';
import { pruneCheckpoints, type CheckpointPruningReport } from './checkpoint-pruning';

type Role = 'chat' | 'usage' | 'budget';
type Target = { id: string; url: string; roles: Role[] };
type Measurement = { id: string; roles: Role[]; status: 'ok' | 'unavailable'; sampledAt?: string; bytes?: number;
  level: 'ok' | 'warning' | 'critical' | 'unknown'; tables: { schema: string; table: string; bytes: number }[];
  history: { at: string; bytes: number }[]; growthBytesPerDay?: number; daysToBudget?: number };
export type CleanupReport = { at: string; status: 'ok' | 'partial' | 'failed'; dryRun: boolean;
  targets: (CheckpointPruningReport & { id: string; roles: Role[]; status: 'ok' | 'unavailable' })[] };

@Injectable()
export class DatabaseBudgetService implements OnModuleDestroy, OnApplicationBootstrap {
  private readonly config = readDatabaseBudgetConfig();
  private readonly logger = new Logger(DatabaseBudgetService.name);
  private readonly cache = new Map<string, { until: number; value: Measurement }>();
  private readonly controllers = new Set<AbortController>();
  private readonly operations = new Set<Promise<unknown>>();
  private statusInFlight?: ReturnType<DatabaseBudgetService['collect']>;
  private cleaning = false;
  private stopped = false;
  private lastCleanup?: CleanupReport;
  private startupTimer?: ReturnType<typeof setTimeout>;

  onApplicationBootstrap() {
    if (process.env.NODE_ENV !== 'production' || !this.config.enabled || this.stopped || this.startupTimer) return;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = undefined;
      void this.run().catch(() => this.logger.warn('Startup database maintenance unavailable'));
    }, 60_000);
    this.startupTimer.unref();
  }

  constructor() { this.logger.log(`Database maintenance enabled=${this.config.enabled} pruning=${this.config.pruningEnabled} schedule=daily keepLatest=${this.config.keepLatest} ageHours=${this.config.minAgeHours}`); }

  private targets(): Target[] {
    const groups = new Map<string, Role[]>();
    for (const [role, url] of [
      ['chat', process.env.TRIP_CHAT_DATABASE_URL || process.env.TRIP_AI_BUDGET_DATABASE_URL],
      ['usage', process.env.FLIGHT_MCP_QUOTA_DATABASE_URL], ['budget', process.env.TRIP_AI_BUDGET_DATABASE_URL],
    ] as const) {
      if (!url) continue;
      if (!groups.has(url)) groups.set(url, []);
      groups.get(url)!.push(role);
    }
    return [...groups].map(([url, roles], index) => ({ id: `database-${index + 1}`, url, roles }));
  }

  private async deadline<T>(run: (signal: AbortSignal) => Promise<T>) {
    if (this.stopped) throw new ServiceUnavailableException('数据库维护已停止');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    this.controllers.add(controller);
    const operation = run(controller.signal);
    this.operations.add(operation);
    try { return await operation; }
    finally { clearTimeout(timer); this.controllers.delete(controller); this.operations.delete(operation); }
  }

  private async withPool<T>(target: Target, run: (pool: Pool) => Promise<T>) {
    const pool = new Pool({ connectionString: target.url, max: 1, connectionTimeoutMillis: 3000, statement_timeout: 4000, query_timeout: 5000, idleTimeoutMillis: 1000 });
    pool.on('error', () => this.logger.warn('Database maintenance connection unavailable'));
    try { return await run(pool); } finally { await pool.end(); }
  }

  private async measure(target: Target, signal: AbortSignal): Promise<Measurement> {
    const unknown: Measurement = { id: target.id, roles: target.roles, status: 'unavailable', level: 'unknown', tables: [], history: [] };
    if (signal.aborted) return unknown;
    try {
      return await this.withPool(target, async pool => {
        let client: PoolClient | undefined, released = false;
        const abort = () => { if (client && !released) { released = true; client.release(true); } };
        try {
          client = await pool.connect();
          signal.addEventListener('abort', abort, { once: true });
          signal.throwIfAborted();
          const query = (sql: string, values: unknown[] = []) => { signal.throwIfAborted(); return client!.query(sql, values); };
          await query('BEGIN');
          await query("SET LOCAL statement_timeout = '4s'");
          await query("SET LOCAL lock_timeout = '1s'");
          if (!(await query('SELECT pg_try_advisory_xact_lock(1050901, 40) AS locked')).rows[0]?.locked) return unknown;
          await query(`CREATE TABLE IF NOT EXISTS maintenance_database_samples (day DATE PRIMARY KEY, sampled_at TIMESTAMPTZ NOT NULL, bytes BIGINT NOT NULL CHECK(bytes>=0))`);
          const bytes = Number((await query('SELECT pg_database_size(current_database()) AS bytes')).rows[0]?.bytes);
          if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('Unavailable measurement');
          const sampledAt = new Date().toISOString();
          await query(`INSERT INTO maintenance_database_samples(day,sampled_at,bytes) VALUES($1::timestamptz::date,$1,$2)
            ON CONFLICT(day) DO UPDATE SET sampled_at=EXCLUDED.sampled_at,bytes=EXCLUDED.bytes
            WHERE EXCLUDED.sampled_at>=maintenance_database_samples.sampled_at`, [sampledAt, bytes]);
          await query("DELETE FROM maintenance_database_samples WHERE day < current_date - 35");
          const tables = (await query(`SELECT n.nspname AS "schema",c.relname AS "table",pg_total_relation_size(c.oid) AS bytes
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE c.relkind='r' AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
            ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 20`)).rows.map(row => ({ schema: String(row.schema), table: String(row.table), bytes: Number(row.bytes) }));
          const history = (await query('SELECT sampled_at,bytes FROM maintenance_database_samples ORDER BY day DESC LIMIT 32')).rows
            .map(row => ({ at: new Date(row.sampled_at).toISOString(), bytes: Number(row.bytes) })).reverse();
          await query('COMMIT');
          const level = bytes >= this.config.criticalBytes ? 'critical' : bytes >= this.config.warningBytes ? 'warning' : 'ok';
          const result: Measurement = { id: target.id, roles: target.roles, status: 'ok', sampledAt, bytes, level, tables, history };
          const recent = history.filter(row => Date.parse(row.at) >= Date.parse(sampledAt) - 7 * 86400_000);
          const oldest = recent[0];
          const elapsed = oldest ? Date.parse(sampledAt) - Date.parse(oldest.at) : 0;
          if (elapsed >= 20 * 3600_000) {
            result.growthBytesPerDay = (bytes - oldest.bytes) / (elapsed / 86400_000);
            if (result.growthBytesPerDay > 0) result.daysToBudget = Math.max(0, (this.config.budgetBytes - bytes) / result.growthBytesPerDay);
          }
          if (level !== 'ok') this.logger.warn(`Database storage level=${level} roles=${target.roles.join(',')} bytes=${bytes} budgetBytes=${this.config.budgetBytes}`);
          return result;
        } finally {
          signal.removeEventListener('abort', abort);
          if (client && !released) { await client.query('ROLLBACK').catch(() => {}); client.release(); }
        }
      });
    } catch { this.logger.warn(`Database storage unavailable roles=${target.roles.join(',')}`); return unknown; }
  }

  private async collect() {
    const databases: Measurement[] = [];
    if (this.config.enabled) await this.deadline(async signal => {
      for (const target of this.targets()) {
        const cached = this.cache.get(target.url);
        if (cached && cached.until > Date.now()) databases.push({ ...cached.value, id: target.id, roles: target.roles });
        else {
          const value = await this.measure(target, signal);
          this.cache.set(target.url, { until: Date.now() + (value.status === 'ok' ? 300_000 : 30_000), value });
          databases.push(value);
        }
      }
    });
    return { enabled: this.config.enabled, scope: 'database-not-neon-project' as const,
      limits: { budgetBytes: this.config.budgetBytes, warningBytes: this.config.warningBytes, criticalBytes: this.config.criticalBytes },
      policy: { enabled: this.config.pruningEnabled, minAgeHours: this.config.minAgeHours, keepLatest: this.config.keepLatest, maxThreads: this.config.maxThreads, maxCheckpoints: this.config.maxCheckpoints, schedule: 'daily' as const },
      platform: { compute: 'unavailable' as const, egress: 'unavailable' as const }, databases, ...(this.lastCleanup ? { lastCleanup: this.lastCleanup } : {}) };
  }

  async status() {
    this.statusInFlight ??= this.collect().finally(() => { this.statusInFlight = undefined; });
    return this.statusInFlight;
  }

  async cleanup(dryRun: boolean, authorize?: () => Promise<void>) {
    if (!this.config.enabled || !this.config.pruningEnabled) throw new ServiceUnavailableException('Checkpoint 清理未启用');
    if (this.cleaning) throw new ConflictException('清理正在执行，请稍后查看结果');
    this.cleaning = true;
    try {
      const targets: CleanupReport['targets'] = [];
      await this.deadline(async signal => {
        for (const target of this.targets().filter(item => item.roles.includes('chat'))) {
          const empty = { id: target.id, roles: target.roles, status: 'unavailable' as const, skipped: true, threads: 0, checkpoints: 0, blobs: 0, writes: 0 };
          if (signal.aborted) { targets.push(empty); continue; }
          let authorizationError: HttpException | undefined;
          const revalidate = authorize ? async () => {
            try { await authorize(); } catch (error) {
              if (error instanceof HttpException && [401, 403].includes(error.getStatus())) authorizationError = error;
              throw error;
            }
          } : undefined;
          try {
            await revalidate?.();
            const result = await this.withPool(target, pool => pruneCheckpoints(pool, {
              dryRun, authorize: revalidate, keepLatest: this.config.keepLatest, minAgeHours: this.config.minAgeHours,
              maxThreads: this.config.maxThreads, maxCheckpoints: this.config.maxCheckpoints,
            }, new Date(), signal));
            targets.push({ id: target.id, roles: target.roles, status: 'ok', ...result });
            if (result.diagnostics) this.logger.log(`Checkpoint pruning target=${target.id} dryRun=${dryRun} ${Object.entries(result.diagnostics).map(([key, value]) => `${key}=${value}`).join(' ')}`);
          } catch (error) {
            if (authorizationError) throw authorizationError;
            if (error instanceof HttpException && [401, 403].includes(error.getStatus())) throw error;
            targets.push(empty); this.logger.warn('Checkpoint pruning target unavailable');
          }
        }
      });
      const success = targets.filter(target => target.status === 'ok').length;
      const report: CleanupReport = { at: new Date().toISOString(), status: success === targets.length && targets.length ? 'ok' : success ? 'partial' : 'failed', dryRun, targets };
      this.lastCleanup = report;
      if (!dryRun) this.cache.clear();
      this.logger.log(`Checkpoint pruning status=${report.status} dryRun=${dryRun} checkpoints=${targets.reduce((count, target) => count + target.checkpoints, 0)}`);
      return report;
    } finally { this.cleaning = false; }
  }

  @Cron('0 15 14 * * *', { name: 'database-budget-maintenance', timeZone: 'Asia/Shanghai' })
  async run() {
    if (!this.config.enabled || this.stopped || this.cleaning) return;
    if (this.config.pruningEnabled) await this.cleanup(false).catch(() => this.logger.warn('Scheduled checkpoint pruning unavailable'));
    await this.status().catch(() => this.logger.warn('Scheduled database measurement unavailable'));
  }

  async onModuleDestroy() {
    this.stopped = true;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = undefined;
    for (const controller of this.controllers) controller.abort();
    await Promise.allSettled([...this.operations]);
  }
}
