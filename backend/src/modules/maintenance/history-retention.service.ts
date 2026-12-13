import { ConflictException, HttpException, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Pool } from 'pg';
import { TripConversationHistory } from '../route/trip-conversation-history';
import { readRetentionConfig } from './retention.config';
import { readHistoryRetentionConfig } from './history-retention.config';
import { expireHistory, type HistoryExpiryReport } from './history-retention';

@Injectable()
export class HistoryRetentionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly config = readHistoryRetentionConfig();
  private readonly logger = new Logger(HistoryRetentionService.name);
  private stopped = false;
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private operation?: Promise<HistoryExpiryReport>;
  private lastRun?: HistoryExpiryReport;
  constructor() {
    this.logger.log(`History retention enabled=${this.config.enabled} dryRun=${this.config.dryRun} days=90 checkpointConfiguredDays=${readRetentionConfig().conversationDays} recovery=false schedule=every-6-hours`);
  }
  status() {
    return { enabled: this.config.enabled, dryRun: this.config.dryRun, days: 90, checkpointConfiguredDays: readRetentionConfig().conversationDays,
      recoveryEnabled: false, schedule: 'every-6-hours', maxThreads: this.config.maxThreads, maxTurns: this.config.maxTurns, ...(this.lastRun ? { lastRun: this.lastRun } : {}) };
  }
  onApplicationBootstrap() {
    if (process.env.NODE_ENV !== 'production' || !this.config.enabled || this.stopped || this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.run(); }, 120000); this.timer.unref();
  }
  async cleanup(dryRun: boolean, authorize?: () => Promise<void>) {
    if (this.stopped || !this.config.enabled || (!dryRun && this.config.dryRun)) throw new ServiceUnavailableException('历史清理未启用或仅允许预演');
    if (this.running) throw new ConflictException('历史清理正在执行，请稍后查看结果');
    this.running = true;
    this.operation = this.execute(dryRun, authorize).finally(() => { this.running = false; this.operation = undefined; });
    return this.operation;
  }
  private async execute(dryRun: boolean, authorize?: () => Promise<void>) {
    const url = process.env.TRIP_CHAT_DATABASE_URL || process.env.TRIP_AI_BUDGET_DATABASE_URL;
    if (!url) throw new ServiceUnavailableException('会话存储尚未配置');
    const controller = this.controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000); timeout.unref();
    const pool = new Pool({ connectionString: url, max: 3, connectionTimeoutMillis: 3000, statement_timeout: 4000, query_timeout: 5000, idleTimeoutMillis: 1000 });
    pool.on('error', () => this.logger.warn('History retention connection unavailable'));
    try {
      await authorize?.();
      const schema = await pool.connect();
      try {
        await schema.query('BEGIN');
        if (!(await schema.query("SELECT pg_try_advisory_xact_lock(hashtextextended('suixinfei-trip-conversation-schema-v1',0)) AS locked")).rows[0]?.locked) throw new ConflictException('会话存储正在初始化');
        controller.signal.throwIfAborted(); await new TripConversationHistory(pool).setup(); controller.signal.throwIfAborted();
      } finally { await schema.query('ROLLBACK').catch(() => {}); schema.release(); }
      const report = await expireHistory(pool, { ...this.config, dryRun, authorize }, new Date(), controller.signal);
      this.lastRun = report;
      this.logger.log(`History expiry dryRun=${dryRun} candidates=${report.candidateThreads} expiredTurns=${report.expiredTurns} backfilled=${report.backfilledTurns} legacyCopies=${report.legacyCopies} streamPayloads=${report.streamPayloads} checkpointThreads=${report.checkpointThreads} busy=${report.busyThreads} pending=${report.pendingThreads} failed=${report.failedThreads}`);
      return report;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('历史清理暂不可用，请先核对状态，不要自动重复执行');
    } finally { clearTimeout(timeout); await pool.end(); this.controller = undefined; }
  }
  @Cron('0 45 */6 * * *', { name: 'complete-history-retention', timeZone: 'Asia/Shanghai' })
  async run() {
    if (!this.config.enabled || this.stopped || this.running) return;
    await this.cleanup(this.config.dryRun).catch(() => this.logger.warn('Scheduled history expiry unavailable'));
  }
  async onModuleDestroy() {
    this.stopped = true; if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.controller?.abort();
    await this.operation?.catch(() => {});
  }
}
