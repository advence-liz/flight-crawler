import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

@Controller()
export class AppController {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /**
   * 就绪探针：不只回报进程存活，还确认 SQLite 能应答。
   * Render 用该路径做健康检查，端口打开就切流量的默认行为会在数据库还没就绪时
   * 把请求打进一个"半吊子"实例；这里让探针反映真实可服务状态。
   */
  @Get('health')
  async health() {
    try {
      await this.dataSource.query('SELECT 1');
    } catch {
      throw new ServiceUnavailableException('database not ready');
    }
    return { status: 'ok' };
  }
}
