import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RouteService } from './route.service';
import { RoundTripService } from './round-trip.service';
import { RouteController } from './route.controller';
import { FlightModule } from '../flight/flight.module';
import { FeatureUsageModule } from '../usage/feature-usage.module';
import { QueryCache } from './entities/query-cache.entity';
import { AiTripController } from './ai-trip.controller';
import { AiTripService } from './ai-trip.service';
import { DeepSeekTripModel } from './deepseek-trip-model';
import { TripAgentService } from './trip-agent.service';
import { TripRegressionController } from './trip-regression';
import { TripConversationService } from './trip-conversation.service';
import { TripLab, TripLabController } from './trip-lab';
import { TripTelemetry } from './trip-telemetry';
import { TripChatPrompt } from './trip-chat-prompt';
import { TripWeatherService } from './trip-weather.service';
import { TripSettings, TripSettingsController } from './trip-settings';
import { TripAiBudget } from './trip-ai-budget';
import { TripAiLedger } from './trip-ai-ledger';
import { FlightMcpController, FlightMcpTools } from './flight-mcp.controller';
import { FlightMcpUsersController } from './flight-mcp-users.controller';
import { FlightSitePriority } from './flight-site-priority';
import { SiteAccountController } from './site-account.controller';

@Module({
  imports: [FlightModule, FeatureUsageModule, TypeOrmModule.forFeature([QueryCache])],
  controllers: [RouteController, AiTripController, TripRegressionController, FlightMcpController, FlightMcpUsersController, SiteAccountController, TripSettingsController, TripLabController],
  providers: [RouteService, RoundTripService, AiTripService, DeepSeekTripModel, TripAgentService, TripConversationService, TripLab, TripTelemetry, TripChatPrompt, TripWeatherService, TripSettings, TripAiBudget, TripAiLedger, FlightMcpTools, FlightSitePriority],
  exports: [RouteService, FlightSitePriority],
})
export class RouteModule {}
