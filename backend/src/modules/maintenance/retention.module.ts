import { Module } from '@nestjs/common';
import { RetentionService } from './retention.service';
import { DatabaseBudgetController } from './database-budget.controller';
import { DatabaseBudgetService } from './database-budget.service';
import { HistoryRetentionService } from './history-retention.service';
import { HistoryRetentionController } from './history-retention.controller';

@Module({ providers: [RetentionService, DatabaseBudgetService, HistoryRetentionService], controllers: [DatabaseBudgetController, HistoryRetentionController] })
export class RetentionModule {}
