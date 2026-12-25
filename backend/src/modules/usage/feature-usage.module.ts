import { Module } from '@nestjs/common';
import { FeatureUsageService } from './feature-usage.service';
import { FeatureUsageController } from './feature-usage.controller';

@Module({
  controllers: [FeatureUsageController],
  providers: [FeatureUsageService],
  exports: [FeatureUsageService],
})
export class FeatureUsageModule {}
