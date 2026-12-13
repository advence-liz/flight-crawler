import { Module } from '@nestjs/common';
import { RetentionService } from './retention.service';
import { DatabaseBudgetController } from './database-budget.controller';
import { DatabaseBudgetService } from './database-budget.service';

@Module({ providers: [RetentionService, DatabaseBudgetService], controllers: [DatabaseBudgetController] })
export class RetentionModule {}
