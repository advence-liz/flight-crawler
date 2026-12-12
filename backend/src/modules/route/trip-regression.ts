import { ConflictException, Controller, Delete, Get, Header, HttpCode, HttpException, Param, Post, Req, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { isDeepStrictEqual } from 'node:util';
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { beijingNow, DAY_MS, tripSearchCriteria } from './ai-trip-intent';
import { AiTripService } from './ai-trip.service';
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

const REGRESSION_ORIGIN = '上海浦东';
const REGRESSION_RETURN_AFTER = '14:00';
const dateAt = (now: string, offset: number) => new Date(Date.parse(now) + offset * DAY_MS).toISOString().slice(0, 10);
type DateStep = 'weekend' | 'relative-date';

export function dateRegressionCase(step: DateStep, now: string) {
  const weekend = step === 'weekend';
  const criteria = tripSearchCriteria.parse({
    origin: '深圳', destination: null, card: null, maxTransfers: 0, maxLeaveDays: 0,
    minStayHours: null, maxStayHours: null, departureWeekday: 5, arrivalWeekday: 0,
    departAfter: '18:00', arriveBefore: '22:00', unresolved: [],
    startDate: dateAt(now, weekend ? 0 : 1), endDate: dateAt(now, weekend ? 13 : 2),
  });
  return { criteria, text: weekend ? '深圳出发找个周末出去玩，周五下班后走，周日晚上10点前必须到家，别请假，只要直飞，卡不限。'
    : '改成明天到后天，其他照旧。' };
}

export async function selectRegressionWindow(now: string, probe: (criteria: ReturnType<typeof tripSearchCriteria.parse>) => Promise<boolean>) {
  const day = (offset: number) => dateAt(now, offset);
  // Keep the original fixture when usable, then try one fixed broader window.
  // No caller-supplied airport, dates, tool arguments, or prompt are accepted.
  for (const [start, end] of [[2, 9], [0, 13]]) {
    const startDate = day(start), endDate = day(end);
    if (await probe({ origin: REGRESSION_ORIGIN, destination: null, startDate, endDate, card: '666', maxTransfers: 0,
      maxLeaveDays: null, minStayHours: null, maxStayHours: null, departureWeekday: null, arrivalWeekday: null,
      departAfter: null, arriveBefore: null, unresolved: [], returnDepartAfter: REGRESSION_RETURN_AFTER })) return { startDate, endDate };
  }
  throw new HttpException('No usable flight fixture in the current snapshot', 422);
}

@Controller('routes/ai-trip/regression')
export class TripRegressionController {
  private verifying = 0;
  constructor(private readonly conversation: TripConversationService, private readonly quotas: FlightMcpQuota,
    private readonly settings: TripSettings, private readonly model: DeepSeekTripModel, private readonly planner: AiTripService) {}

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

  private async reserve() {
    if (!(await this.settings.runtime()).chat || !this.model.enabled()) throw new ServiceUnavailableException('Trip assistant disabled');
    if (!await this.quotas.reserveTripRegression()) throw new HttpException('Regression daily limit reached', 429);
  }

  private verifyDateTurn(reply: Awaited<ReturnType<TripConversationService['send']>>['reply'], step: DateStep, now: string) {
    const { criteria } = dateRegressionCase(step, now);
    const actual = reply.criteria;
    if (!actual || Object.entries(criteria).some(([field, value]) => !isDeepStrictEqual(actual[field as keyof typeof actual], value))
      || actual.returnDepartAfter || actual.excludeDestinations?.length
      || (step === 'weekend' && !reply.text.includes(`先按 ${criteria.startDate} 至 ${criteria.endDate} 查找（北京时间）`))) {
      throw new ConflictException('Date turn did not preserve the expected criteria or disclose the default window');
    }
    return actual;
  }

  private async sendDate(id: string, step: DateStep) {
    const state = await this.conversation.read(id);
    const existing = state.turns.find(turn => turn.message.id === step);
    const required = step === 'weekend' ? [] : ['weekend'];
    if (!existing && !isDeepStrictEqual(state.turns.map(turn => turn.message.id), required)) {
      throw new ConflictException('Date regression steps must run in order');
    }
    const now = beijingNow();
    if (step === 'relative-date') {
      const first = state.turns[0]?.reply;
      if (!first?.results?.destinations.length) throw new ConflictException('Weekend search not completed');
      this.verifyDateTurn(first, 'weekend', now);
    }
    const test = dateRegressionCase(step, now);
    const oracle = await this.planner.search(test.criteria);
    if (oracle.coverage === 'none' || (step === 'weekend' && !oracle.destinations.length)) {
      throw new HttpException('No usable flight fixture in the current snapshot', 422);
    }
    const { reply } = existing ?? await this.model.withRegressionSource(() => this.conversation.send(id, { id: step, text: test.text }, () => this.reserve()));
    const actual = this.verifyDateTurn(reply, step, now);
    const results = reply.results;
    if (!results || results.coverage !== oracle.coverage || results.destinations.length !== oracle.destinations.length) {
      throw new ConflictException('Date turn did not match the current snapshot');
    }
    return { criteria: actual, coverage: results.coverage, cardCount: results.destinations.length,
      expectedCards: oracle.destinations.length };
  }

  @Post(':step')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async send(@Req() req: Request, @Param('step') step: string) {
    const id = await this.subject(req);
    if (step === 'weekend' || step === 'relative-date') return this.sendDate(id, step);
    const candidate = ['candidates', 'candidate-follow-up', 'clear-requirements'].includes(step);
    const steps = candidate ? ['candidates', 'candidate-follow-up', 'clear-requirements'] : ['first', 'follow-up'];
    const index = steps.indexOf(step);
    if (index < 0) throw new ConflictException('Unknown regression step');
    const state = await this.conversation.read(id);
    const existing = state.turns.find(turn => turn.message.id === step);
    if (!existing && !isDeepStrictEqual(state.turns.map(turn => turn.message.id), steps.slice(0, index))) {
      throw new ConflictException('Regression steps must run in order');
    }
    const first = state.turns[0]?.reply;
    if (index > 0 && !first?.criteria) throw new ConflictException('First search not completed');
    const window = index === 0 && !existing ? await selectRegressionWindow(beijingNow(), async criteria =>
      (await this.planner.search(criteria)).destinations.length > 0) : undefined;
    const text = window ? `查${REGRESSION_ORIGIN}出发，整趟行程在 ${window.startDate} 至 ${window.endDate} 内，直飞往返，目的地不限，用666权益卡。${candidate ? '希望不下雨，酒店每晚不超过500元。' : ''}`
      : step === 'clear-requirements' ? '取消天气和酒店预算要求，先别重新查航班。'
        : `其他条件不变，只筛选返程 ${REGRESSION_RETURN_AFTER} 后起飞的航班。`;
    const turn = existing ?? await this.model.withRegressionSource(() => this.conversation.send(id, { id: step, text }, () => this.reserve()));
    const criteria = turn.reply.criteria;
    if (step === 'clear-requirements') {
      if (criteria || turn.reply.results || !isDeepStrictEqual(turn.reply.unverifiedConstraints, [])) {
        throw new ConflictException('Requirements were not cleared without searching');
      }
      return { cleared: true };
    }
    if (index === 0) {
      // Check stored requests too, so replay cannot turn a mismatched first turn into success.
      const dates = /整趟行程在 (\d{4}-\d{2}-\d{2}) 至 (\d{4}-\d{2}-\d{2}) 内/.exec(turn.message.text);
      if (!dates || criteria?.origin !== REGRESSION_ORIGIN || criteria.card !== '666' || criteria.maxTransfers !== 0
        || criteria.destination !== null || criteria.startDate !== dates[1] || criteria.endDate !== dates[2]) {
        throw new ConflictException('First turn did not preserve the preflight criteria');
      }
    }
    const pending = turn.reply.unverifiedConstraints;
    if (candidate) {
      if (!criteria || !turn.reply.results?.destinations.length || turn.reply.results.coverage === 'none'
        || !pending?.some(value => /天气|雨/.test(value)) || !pending.some(value => /酒店|住宿/.test(value) && /500|五百/.test(value))
        || !turn.reply.text.includes('尚未核验') || /要先这样查吗|符合全部条件|符合条件的方案/.test(turn.reply.text)) {
        throw new ConflictException('Expected flight candidates with unchecked requirements, not clarification or fully verified recommendations');
      }
      if (index === 1) {
        const comparable = (value: typeof criteria) => ({ ...value, returnDepartAfter: null, excludeDestinations: value.excludeDestinations ?? [] });
        if (criteria.returnDepartAfter !== REGRESSION_RETURN_AFTER || !isDeepStrictEqual(comparable(criteria), comparable(first!.criteria!))
          || !isDeepStrictEqual(pending, first!.unverifiedConstraints)) throw new ConflictException('Follow-up lost flight or unchecked requirements');
      }
    }
    return { criteria, coverage: turn.reply.results?.coverage, ...(candidate ? { unverifiedConstraints: pending } : {}),
      results: turn.reply.results?.destinations.map(item => ({ outboundSegments: item.bestOutbound.segments.length,
        returnDeparture: item.bestReturn.segments[0].departureTime })) };
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  async read(@Req() req: Request) { return this.conversation.regressionState(await this.subject(req)); }

  @Delete()
  @HttpCode(204)
  async reset(@Req() req: Request) { await this.conversation.reset(await this.subject(req), true); }
}
