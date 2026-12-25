import { Controller, Get, Header, HttpCode, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { AdminGuard } from '../../admin.guard';
import { FeatureUsageService } from './feature-usage.service';

@Controller('usage')
export class FeatureUsageController {
  constructor(private readonly usage: FeatureUsageService) {}

  @Get()
  @UseGuards(AdminGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async summary() {
    try {
      return { rows: await this.usage.summary() };
    } catch {
      throw new ServiceUnavailableException('使用统计暂不可用（未配置统计数据库）');
    }
  }
}
