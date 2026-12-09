import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { Pool } from 'pg';
import { stat } from 'node:fs/promises';
import { readRetentionConfig } from './retention.config';
import { RetentionRole, sweepPostgres } from './retention.postgres';
import { sweepSqlite } from './retention.sqlite';

@Injectable()
export class RetentionService implements OnModuleDestroy {
  private readonly logger = new Logger(RetentionService.name);
  private readonly config = readRetentionConfig();
  private active?: Promise<void>;
  private controller?: AbortController;
  private stopped = false;

  constructor(private readonly dataSource: DataSource) {
    this.logger.log(`retention enabled=${this.config.enabled} dryRun=${this.config.dryRun}`);
  }

  @Cron('23 * * * *', { name: 'data-retention', timeZone: 'Asia/Shanghai' })
  async run() {
    if (!this.config.enabled || this.active || this.stopped) return;
    const controller = new AbortController();
    this.controller = controller;
    const timeout = setTimeout(() => controller.abort(), 30_000);
    this.active = this.sweep(controller.signal).catch(() => this.logger.warn('retention status=failed'));
    try { await this.active; }
    finally { clearTimeout(timeout); this.active = undefined; this.controller = undefined; }
  }

  private async sweep(signal: AbortSignal) {
    const now = new Date();
    const database = this.dataSource.options.database;
    if (this.dataSource.options.type === 'sqlite' && typeof database === 'string' && database !== ':memory:') {
      try {
        const report = await sweepSqlite(database, this.config, now, signal);
        this.logger.log(`retention source=sqlite dryRun=${this.config.dryRun} ${JSON.stringify(report)}`);
      } catch { this.logger.warn('retention source=sqlite status=failed'); }
      let bytes = 0;
      for (const file of [database, `${database}-wal`, `${database}-shm`]) {
        signal.throwIfAborted();
        try { bytes += (await stat(file)).size; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.logger.warn('storage source=sqlite status=unavailable'); }
      }
      if (bytes >= this.config.sqliteWarnBytes) this.logger.warn(`storage source=sqlite bytes=${bytes} thresholdBytes=${this.config.sqliteWarnBytes}`);
    }
    const targets = new Map<string, Set<RetentionRole>>();
    for (const [role, url] of [
      ['chat', process.env.TRIP_CHAT_DATABASE_URL || process.env.TRIP_AI_BUDGET_DATABASE_URL],
      ['usage', process.env.FLIGHT_MCP_QUOTA_DATABASE_URL],
      ['budget', process.env.TRIP_AI_BUDGET_DATABASE_URL],
    ] as const) {
      if (!url) continue;
      if (!targets.has(url)) targets.set(url, new Set());
      targets.get(url)!.add(role);
    }
    for (const [connectionString, roles] of targets) {
      signal.throwIfAborted();
      const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 3000,
        statement_timeout: 4000, query_timeout: 5000, idleTimeoutMillis: 1000 });
      pool.on('error', () => this.logger.warn('retention source=postgres status=connection-failed'));
      try {
        const report = await sweepPostgres(pool, roles, this.config, now, signal);
        this.logger.log(`retention source=postgres roles=${[...roles].join(',')} dryRun=${this.config.dryRun} ${JSON.stringify(report)}`);
        if (report.bytes >= this.config.postgresWarnBytes) this.logger.warn(`storage source=postgres roles=${[...roles].join(',')} bytes=${report.bytes} thresholdBytes=${this.config.postgresWarnBytes}`);
      } catch { this.logger.warn(`retention source=postgres roles=${[...roles].join(',')} status=failed`); }
      finally { await pool.end(); }
    }
  }

  async onModuleDestroy() {
    this.stopped = true;
    this.controller?.abort();
    await this.active;
  }
}
