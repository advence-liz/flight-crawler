import { TripAiBudget } from './trip-ai-budget';
import { TripAiLedger } from './trip-ai-ledger';
import { TripConversationService } from './trip-conversation.service';
import { TripAgentService } from './trip-agent.service';
import { stepAgent } from './trip-agent.fixture';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { MAX_ATTEMPT_NANO_CNY, quoteUsage } from './trip-ai-pricing';
import { NestFactory } from '@nestjs/core';
import { AiTripController } from './ai-trip.controller';
import { AiTripService } from './ai-trip.service';
import { DeepSeekTripModel } from './deepseek-trip-model';
import { SiteAuthService } from './site-auth.service';
import { FlightMcpQuota } from './flight-mcp-quota';
import { TripSettings } from './trip-settings';
import { FeatureUsageService } from '../usage/feature-usage.service';
import { AdminGuard } from '../../admin.guard';
const usage = { prompt_tokens: 1500, prompt_cache_hit_tokens: 500, prompt_cache_miss_tokens: 1000, completion_tokens: 300 };

describe('per-question accounting context', () => {
  it('attributes retries and summary calls to an opaque account-isolated question with trusted source', async () => {
    const ledger = { reserve: jest.fn().mockImplementation(async () => ({ id: 'ticket', startedAt: new Date() })),
      settle: jest.fn(), markUnknown: jest.fn(), questionCost: jest.fn().mockResolvedValue({ estimatedNanoCny: 123,
        accountedNanoCny: 456, attempts: 3, status: 'unknown' }) };
    const budget = new TripAiBudget(ledger as unknown as TripAiLedger);
    await budget.withQuestion('thread-one', 'message', 'account-one', async () => {
      await budget.run('fixture', 'chat', async () => ({ usage }), value => value.usage);
      await expect(budget.run('fixture', 'chat', async () => { throw new Error('retry'); }, () => undefined)).rejects.toThrow('retry');
      await budget.run('fixture', 'chat', async () => ({ usage }), value => value.usage);
      expect(await budget.questionCost()).toMatchObject({ attempts: 3, status: 'unknown', accountedNanoCny: 456 });
    });
    const scopes = ledger.reserve.mock.calls.map(call => call[2]);
    expect(scopes).toHaveLength(3);
    expect(scopes.every(scope => scope.questionId === scopes[0].questionId)).toBe(true);
    expect(scopes[0]).toMatchObject({ source: 'user', userId: 'account-one' });
    expect(scopes[0].questionId).toMatch(/^[a-f0-9]{64}$/);
    await budget.withSource('regression', () => budget.withQuestion('thread-two', 'message', 'isolated-regression',
      () => budget.run('fixture', 'chat', async () => ({ usage }), value => value.usage)));
    expect(ledger.reserve.mock.calls[3][2]).toMatchObject({ source: 'regression', userId: 'isolated-regression' });
    expect(ledger.reserve.mock.calls[3][2].questionId).not.toBe(scopes[0].questionId);
    expect(await budget.questionCost()).toBeUndefined();
  });

  it('omits cost with no configured ledger or mapped attempts and retains unknown reservation', async () => {
    const ledger = { reserve: jest.fn().mockResolvedValue({ id: 'ticket', startedAt: new Date() }), markUnknown: jest.fn(),
      questionCost: jest.fn().mockResolvedValue(undefined) };
    const budget = new TripAiBudget(ledger as unknown as TripAiLedger);
    await budget.withQuestion('thread', 'id', 'account', async () => {
      expect(await budget.questionCost()).toBeUndefined();
      expect(ledger.questionCost).not.toHaveBeenCalled();
      await budget.run('fixture', 'chat', async () => ({}), () => undefined);
      expect(await budget.questionCost()).toBeUndefined();
      expect(ledger.markUnknown).toHaveBeenCalledWith('fixture', 'ticket');
    });
  });
});

it('captures every chat and automatic summary attempt without adding monetary checkpoint/archive state', async () => {
  const ledger = { reserve: jest.fn().mockImplementation(async () => ({ id: randomUUID(), startedAt: new Date() })),
    settle: jest.fn(), markUnknown: jest.fn(), questionCost: jest.fn() };
  const budget = new TripAiBudget(ledger as unknown as TripAiLedger);
  const call = () => budget.run('fixture', 'chat', async () => ({ usage }), value => value.usage);
  const chat = jest.fn(async () => { await call(); await call(); return { text: '合成答复' }; });
  const summarize = jest.fn(async () => { await call(); return '合成摘要'; });
  const service = new TripConversationService(stepAgent(chat, summarize) as unknown as TripAgentService, budget);
  const account = randomUUID();
  const approve = jest.fn();
  try {
    for (let i = 1; i <= 6; i++) await service.sendMessage(account, { id: `question-${i}`, text: '合成旅行请求' }, approve);
    expect(summarize).toHaveBeenCalledTimes(1);
    const scopes = ledger.reserve.mock.calls.map(call => call[2]);
    const sixth = scopes.filter(scope => scope.messageId === 'question-6');
    expect(sixth).toHaveLength(3);
    expect(new Set(sixth.map(scope => scope.questionId)).size).toBe(1);
    const replay = await service.sendMessage(account, { id: 'question-6', text: '合成旅行请求' }, approve);
    expect(replay.turn.reply).toEqual({ text: '合成答复' });
    expect(ledger.reserve).toHaveBeenCalledTimes(13);
    expect(ledger.questionCost).not.toHaveBeenCalled();
    expect(approve).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(await service.page(account))).not.toMatch(/NanoCny|"cost"/);
    await budget.withSource('regression', () => service.sendMessage('trip-regression:123:1', { id: 'regression', text: '合成请求' }, approve));
    expect(ledger.reserve.mock.calls.at(-1)![2]).toMatchObject({ source: 'regression', userId: 'trip-regression:123:1' });
    await service.sendMessage(randomUUID(), { id: 'question-6', text: '合成旅行请求' }, approve);
    expect(ledger.reserve.mock.calls.at(-1)![2].questionId).not.toBe(sixth[0].questionId);
  } finally { await service.onModuleDestroy(); }
});

it('keeps reused message IDs in different conversations as separate questions', async () => {
  const ledger = { reserve: jest.fn().mockResolvedValue({ id: 'ticket', startedAt: new Date() }), settle: jest.fn(), markUnknown: jest.fn() };
  const budget = new TripAiBudget(ledger as unknown as TripAiLedger);
  const chat = async () => { await budget.run('fixture', 'chat', async () => ({ usage }), value => value.usage); return { text: '合成回答' }; };
  const service = new TripConversationService(stepAgent(chat) as unknown as TripAgentService, budget);
  const account = randomUUID();
  try {
    await service.sendMessage(account, { id: 'reused', text: '合成问题' }, async () => {});
    await service.reset(account);
    await service.sendMessage(account, { id: 'reused', text: '合成问题' }, async () => {});
    expect(ledger.reserve).toHaveBeenCalledTimes(2);
    expect(ledger.reserve.mock.calls[1][2].questionId).not.toBe(ledger.reserve.mock.calls[0][2].questionId);
  } finally { await service.onModuleDestroy(); }
});

it('keeps failed model attempts and same-ID retry in the same conversation question', async () => {
  const ledger = { reserve: jest.fn().mockResolvedValue({ id: 'ticket', startedAt: new Date() }), settle: jest.fn(), markUnknown: jest.fn() };
  const budget = new TripAiBudget(ledger as unknown as TripAiLedger);
  let failed = false;
  const chat = async () => {
    await budget.run('fixture', 'chat', async () => { if (!failed) { failed = true; throw new Error('fixture model failure'); } return { usage }; }, value => value.usage);
    return { text: '合成回答' };
  };
  const service = new TripConversationService(stepAgent(chat) as unknown as TripAgentService, budget);
  const account = randomUUID();
  try {
    const input = { id: 'retry', text: '合成问题' };
    await expect(service.sendMessage(account, input, async () => {})).rejects.toBeDefined();
    await service.sendMessage(account, input, async () => {});
    expect(ledger.reserve).toHaveBeenCalledTimes(2);
    expect(ledger.markUnknown).toHaveBeenCalledTimes(1);
    expect(ledger.reserve.mock.calls[1][2].questionId).toBe(ledger.reserve.mock.calls[0][2].questionId);
  } finally { await service.onModuleDestroy(); }
});

it('exposes cost statistics only behind the real admin guard and keeps public JSON/history/SSE/lab unchanged', async () => {
  const costSummary = { user: { totalEstimatedNanoCny: 123 }, users: [{ userId: 'member' }], questions: [] };
  const costs = jest.fn().mockResolvedValue(costSummary);
  const turn = { message: { id: 'question', text: '合成问题' }, reply: { text: '合成回答' } };
  const auth = { user: jest.fn(async (req: { headers: { cookie?: string } }) => ({ id: 'member', isAdmin: req.headers.cookie === 'fixture-admin' })) };
  const conversation = { page: jest.fn().mockResolvedValue({ turns: [turn] }), sessions: jest.fn().mockResolvedValue({ sessions: [] }),
    sendMessage: jest.fn().mockResolvedValue({ turn, sessionId: randomUUID() }) };
  const app = await NestFactory.create({ module: class CostFixtureModule {}, controllers: [AiTripController], providers: [AdminGuard,
    { provide: AiTripService, useValue: {} }, { provide: DeepSeekTripModel, useValue: { costs, enabled: () => true, streamingEnabled: () => true } },
    { provide: TripAgentService, useValue: { chat: async () => turn.reply, chatForLab: async () => turn.reply } },
    { provide: SiteAuthService, useValue: auth }, { provide: FlightMcpQuota, useValue: { reserveChat: async () => true } },
    { provide: TripConversationService, useValue: conversation }, { provide: TripSettings, useValue: { runtime: async () => ({ chat: true, dailyMessages: 10 }) } },
    { provide: FeatureUsageService, useValue: { record: jest.fn() } },
  ] }, { logger: false });
  try {
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    for (const query of ['', '?userId=member', '?userId=other']) {
      expect((await fetch(`${url}/routes/ai-trip/costs${query}`, { headers: { cookie: 'fixture-member' } })).status).toBe(403);
    }
    expect(costs).not.toHaveBeenCalled();
    expect((await fetch(`${url}/routes/ai-trip/costs/me`, { headers: { cookie: 'fixture-member' } })).status).toBe(404);
    const allowed = await fetch(`${url}/routes/ai-trip/costs`, { headers: { cookie: 'fixture-admin' } });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual(costSummary);
    expect(allowed.headers.get('cache-control')).toBe('no-store');
    expect(costs).toHaveBeenCalledTimes(1);
    for (const path of ['conversation', 'conversations']) {
      const response = await fetch(`${url}/routes/ai-trip/${path}`, { headers: { cookie: 'fixture-member' } });
      expect(response.status).toBe(200);
      expect(await response.text()).not.toMatch(/NanoCny|"cost"/);
    }
    for (const path of ['conversation', 'conversation/stream', 'chat', 'lab-chat']) {
      const response = await fetch(`${url}/routes/ai-trip/${path}`, { method: 'POST',
        headers: { cookie: 'fixture-member', 'content-type': 'application/json' }, body: JSON.stringify(turn.message) });
      expect(response.status).toBe(200);
      expect(await response.text()).not.toMatch(/NanoCny|"cost"/);
    }
    expect(costs).toHaveBeenCalledTimes(1);
  } finally { await app.close(); }
});

const database = process.env.TEST_TRIP_AI_DATABASE_URL;
(database ? describe : describe.skip)('question cost PostgreSQL accounting', () => {
  let ledger: TripAiLedger;
  let other: TripAiLedger;
  let pool: Pool;
  beforeAll(async () => {
    ledger = new TripAiLedger(); other = new TripAiLedger(); pool = new Pool({ connectionString: database });
    await Promise.all([ledger.summary(database!), other.summary(database!)]);
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE trip_ai_attempts, trip_ai_days; UPDATE trip_ai_settings SET limit_nano_cny = 100000000000');
  });
  afterAll(async () => { await Promise.all([ledger.onModuleDestroy(), other.onModuleDestroy(), pool.end()]); });

  it('aggregates receipts, retains unknown reservations, excludes old rows and separates trusted sources and accounts', async () => {
    const scope = { questionId: 'a'.repeat(64), messageId: 'question', userId: randomUUID(), source: 'user' as const };
    const quote = quoteUsage(usage, new Date('2026-11-25T02:00:00Z'))!;
    const settled = await ledger.reserve(database!, 'chat', scope);
    await ledger.settle(database!, settled!.id, quote);
    await other.settle(database!, settled!.id, quote);
    const unknown = await other.reserve(database!, 'chat', scope);
    await other.markUnknown(database!, unknown!.id);
    await ledger.reserve(database!, 'chat', scope);
    const expected = { attempts: 3, status: 'unknown', estimatedNanoCny: quote.estimatedNanoCny,
      accountedNanoCny: quote.upperNanoCny + 2 * MAX_ATTEMPT_NANO_CNY };
    expect(await other.questionCost(database!, scope)).toEqual(expected);
    expect(await other.questionCost(database!, { ...scope, userId: randomUUID() })).toBeUndefined();
    const separate = { ...scope, questionId: 'b'.repeat(64), userId: randomUUID() };
    const complete = await ledger.reserve(database!, 'chat', separate);
    await ledger.settle(database!, complete!.id, quote);
    const regression = { ...scope, questionId: 'c'.repeat(64), userId: 'trip-regression:1:1', source: 'regression' as const };
    const test = await ledger.reserve(database!, 'chat', regression);
    await ledger.settle(database!, test!.id, quote);
    const retry = await other.reserve(database!, 'chat', { ...regression, source: 'user' });
    await other.settle(database!, retry!.id, quote);
    await ledger.reserve(database!, 'interpret');
    const result = await other.costs(database!);
    expect(result.user).toMatchObject({ questionCount: 2, settledQuestionCount: 1, unknownQuestionCount: 1,
      pendingQuestionCount: 0, totalEstimatedNanoCny: 2 * quote.estimatedNanoCny,
      totalAccountedNanoCny: 2 * quote.upperNanoCny + 2 * MAX_ATTEMPT_NANO_CNY,
      averageEstimatedNanoCny: quote.estimatedNanoCny });
    expect(result.regression).toMatchObject({ questionCount: 1, settledQuestionCount: 1,
      totalEstimatedNanoCny: 2 * quote.estimatedNanoCny, averageEstimatedNanoCny: 2 * quote.estimatedNanoCny });
    expect(result.historicalUnmappedAttemptCount).toBe(1);
    expect(result.overall).toEqual({ attempts: 7, totalEstimatedNanoCny: 4 * quote.estimatedNanoCny,
      totalAccountedNanoCny: 4 * quote.upperNanoCny + 3 * MAX_ATTEMPT_NANO_CNY });
    expect(result.users).toHaveLength(2);
    expect(result.users.every(user => user.userId !== regression.userId)).toBe(true);
    expect(result.questions.find(question => question.questionId === scope.questionId)?.cost).toEqual(expected);
  });

  it('uses Beijing incurred-spend dates, includes current retries of old questions and leaves unknown fees reserved', async () => {
    const scope = { questionId: 'd'.repeat(64), messageId: 'date', userId: randomUUID(), source: 'user' as const };
    const attempt = await ledger.reserve(database!, 'chat', scope);
    let result = await ledger.costs(database!);
    expect(result.user).toMatchObject({ questionCount: 1, pendingQuestionCount: 1,
      totalAccountedNanoCny: MAX_ATTEMPT_NANO_CNY, averageEstimatedNanoCny: null });
    await pool.query("UPDATE trip_ai_attempts SET started_at = statement_timestamp() - INTERVAL '2 minutes' WHERE id = $1", [attempt!.id]);
    result = await ledger.costs(database!);
    expect(result.user).toMatchObject({ unknownQuestionCount: 1, pendingQuestionCount: 0, totalAccountedNanoCny: MAX_ATTEMPT_NANO_CNY });
    await pool.query("INSERT INTO trip_ai_days (day, accounted_nano_cny) SELECT (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date - 7, 0 ON CONFLICT DO NOTHING");
    await pool.query("UPDATE trip_ai_attempts SET budget_day = (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date - 7 WHERE id = $1", [attempt!.id]);
    await pool.query(`UPDATE trip_ai_days SET accounted_nano_cny = accounted_nano_cny +
      CASE WHEN day = (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date THEN -$1::bigint ELSE $1::bigint END
      WHERE day IN ((statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date, (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date - 7)`, [MAX_ATTEMPT_NANO_CNY]);
    await ledger.reserve(database!, 'chat', scope);
    result = await ledger.costs(database!);
    expect(result.user).toMatchObject({ questionCount: 1, pendingQuestionCount: 1, unknownQuestionCount: 0,
      totalAccountedNanoCny: MAX_ATTEMPT_NANO_CNY, averageEstimatedNanoCny: null });
    expect(result.questions).toHaveLength(1);
    expect(result.questions[0].cost).toEqual({ attempts: 1, status: 'pending',
      estimatedNanoCny: 0, accountedNanoCny: MAX_ATTEMPT_NANO_CNY });
    // The excluded old attempt remains charged; filtering does not free its reservation.
    expect(await ledger.questionCost(database!, scope)).toMatchObject({ attempts: 2, status: 'unknown',
      accountedNanoCny: 2 * MAX_ATTEMPT_NANO_CNY });
    expect((await ledger.summary(database!)).accountedNanoCny).toBe(MAX_ATTEMPT_NANO_CNY);
    const { rows: [oldDay] } = await pool.query(`SELECT accounted_nano_cny FROM trip_ai_days
      WHERE day = (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date - 7`);
    expect(Number(oldDay.accounted_nano_cny)).toBe(MAX_ATTEMPT_NANO_CNY);
  });
});
