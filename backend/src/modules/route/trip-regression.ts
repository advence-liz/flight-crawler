import { ConflictException, Controller, Delete, Get, Header, HttpCode, HttpException, Param, Post, Req, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { beijingNow, DAY_MS } from './ai-trip-intent';
import { DeepSeekTripModel } from './deepseek-trip-model';
import { FlightMcpQuota } from './flight-mcp-quota';
import { TripConversationService } from './trip-conversation.service';
import { TripSettings } from './trip-settings';

const issuer = 'https://token.actions.githubusercontent.com';
const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`), { timeoutDuration: 3000 });
const runPart = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
export async function verifyRegressionToken(token: string, key: JWTVerifyGetKey = keys) {
  const { payload } = await jwtVerify(token, key, { issuer, audience: 'flight-crawler:trip-regression',
    algorithms: ['RS256'], requiredClaims: ['exp', 'iat'], maxTokenAge: '5 minutes', clockTolerance: 5 });
  return payload;
}
export function regressionSubject(claims: JWTPayload) {
  if (claims.repository_id !== '1185061458' || claims.repository_owner_id !== '18550990'
    || claims.ref !== 'refs/heads/main' || claims.event_name !== 'workflow_dispatch'
    || claims.workflow_ref !== 'advence-liz/flight-crawler/.github/workflows/trip-regression.yml@refs/heads/main'
    || !runPart(claims.run_id) || !runPart(claims.run_attempt)) throw new UnauthorizedException();
  return `trip-regression:${claims.run_id}:${claims.run_attempt}`;
}

@Controller('routes/ai-trip/regression')
export class TripRegressionController {
  private verifying = 0;
  constructor(private readonly conversation: TripConversationService, private readonly quotas: FlightMcpQuota,
    private readonly settings: TripSettings, private readonly model: DeepSeekTripModel) {}

  private async subject(req: Request) {
    if (process.env.TRIP_REGRESSION_DISABLED === 'true') throw new ServiceUnavailableException('Regression disabled');
    const header = req.headers.authorization;
    if (req.headers.origin !== undefined || req.headers.cookie !== undefined || typeof header !== 'string'
      || header.length > 8192 || !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(header)) throw new UnauthorizedException();
    if (this.verifying >= 4) throw new HttpException('Regression authentication busy', 429);
    this.verifying++;
    try { return regressionSubject(await verifyRegressionToken(header.slice(7))); }
    catch { throw new UnauthorizedException('Invalid regression identity'); }
    finally { this.verifying--; }
  }

  @Post(':step')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async send(@Req() req: Request, @Param('step') step: string) {
    const id = await this.subject(req);
    if (step !== 'first' && step !== 'follow-up') throw new ConflictException('Unknown regression step');
    const day = (offset: number) => new Date(Date.parse(beijingNow()) + offset * DAY_MS).toISOString().slice(0, 10);
    const text = step === 'first' ? `查上海浦东出发，从 ${day(2)} 到 ${day(9)} 的直飞往返，目的地不限，用666权益卡。`
      : '其他条件不变，只筛选返程 14:00 后起飞的航班。';
    const state = await this.conversation.read(id);
    const existing = state.turns.find(turn => turn.message.id === step);
    if (step === 'follow-up' && !state.turns[0]?.reply.criteria) throw new ConflictException('First search not completed');
    const turn = existing ?? await this.conversation.send(id, { id: step, text }, async () => {
      if (!(await this.settings.runtime()).chat || !this.model.enabled()) throw new ServiceUnavailableException('Trip assistant disabled');
      if (!await this.quotas.reserveTripRegression()) throw new HttpException('Regression daily limit reached', 429);
    });
    return { criteria: turn.reply.criteria, coverage: turn.reply.results?.coverage,
      results: turn.reply.results?.destinations.map(item => ({ outboundSegments: item.bestOutbound.segments.length,
        returnDeparture: item.bestReturn.segments[0].departureTime })) };
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  async read(@Req() req: Request) { return this.conversation.regressionState(await this.subject(req)); }

  @Delete()
  @HttpCode(204)
  async reset(@Req() req: Request) { await this.conversation.reset(await this.subject(req)); }
}
