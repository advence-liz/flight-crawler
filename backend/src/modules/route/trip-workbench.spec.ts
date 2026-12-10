import { randomUUID } from 'node:crypto';
import { TripAgentService } from './trip-agent.service';
import { TripConversationService } from './trip-conversation.service';

const criteria = { origin: '上海浦东', destination: '长沙', startDate: '2026-12-12', endDate: '2026-12-14',
  card: '666', maxTransfers: 0, maxLeaveDays: null, minStayHours: null, maxStayHours: null,
  departureWeekday: null, arrivalWeekday: null, departAfter: null, arriveBefore: null, unresolved: [] };
const option = { city: '长沙', departDate: criteria.startDate, returnDate: criteria.endDate,
  bestOutbound: { segments: [{ flightNo: 'HU1001', origin: '上海浦东', destination: '长沙', departureTime: '2026-12-12T08:00:00+08:00' }] },
  bestReturn: { segments: [{ flightNo: 'HU1002', origin: '长沙', destination: '上海浦东', departureTime: '2026-12-14T18:00:00+08:00' }] } };
function setup() {
  const chat = jest.fn().mockResolvedValue({ text: '仅按航班条件给出候选', criteria, unverifiedConstraints: ['天气未核验'],
    results: { destinations: [option], crawledAt: '2026-12-10T01:00:00Z', coverage: 'full', range: { minDate: criteria.startDate, maxDate: criteria.endDate } } });
  const summarize = jest.fn().mockResolvedValue('保留用户的明确要求。');
  const service = new TripConversationService({ chat, summarize } as unknown as TripAgentService);
  return { service, chat };
}

it('resumes the selected conversation and rejects stale-tab sends before charging quota', async () => {
  const { service, chat } = setup();
  const account = randomUUID();
  const reserve = jest.fn();
  try {
    const first = await service.sendMessage(account, { id: 'first', text: '上海周末', sessionId: null }, reserve);
    await service.reset(account);
    const second = await service.sendMessage(account, { id: 'second', text: '另一个行程', sessionId: null }, reserve);
    await expect(service.sendMessage(account, { id: 'stale', text: '返程晚一点', sessionId: first.sessionId }, reserve)).rejects.toMatchObject({ status: 409 });
    expect(reserve).toHaveBeenCalledTimes(2);
    expect((await service.resume(account, first.sessionId)).turns).toEqual([first.turn]);
    expect((await service.page(account)).sessionId).toBe(first.sessionId);
    await service.sendMessage(account, { id: 'continued', text: '沿用条件继续', sessionId: first.sessionId }, reserve);
    expect(chat.mock.calls.at(-1)![0]).toMatchObject({ previous: criteria, unverifiedConstraints: ['天气未核验'] });
    expect(JSON.stringify(chat.mock.calls.at(-1)![0])).toContain('上海周末');
    expect(JSON.stringify(chat.mock.calls.at(-1)![0])).not.toContain('另一个行程');
    expect((await service.page(account, { sessionId: second.sessionId })).turns).toEqual([second.turn]);
    expect(reserve).toHaveBeenCalledTimes(3);
  } finally { await service.onModuleDestroy(); }
});

it('replays a committed first message with its original null session without charging again', async () => {
  const { service, chat } = setup();
  const account = randomUUID();
  const reserve = jest.fn();
  const input = { id: 'first-retry', text: '首条请求停止等待后重试', sessionId: null };
  try {
    const completed = await service.sendMessage(account, input, reserve);
    expect(await service.sendMessage(account, input, reserve)).toEqual(completed);
    expect((await service.page(account)).turns).toEqual([completed.turn]);
    await expect(service.sendMessage(account, { ...input, text: '相同标识不能改写内容' }, reserve)).rejects.toMatchObject({ status: 409 });
    await expect(service.sendMessage(account, { ...input, id: 'new-stale' }, reserve)).rejects.toMatchObject({ status: 409 });
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(chat).toHaveBeenCalledTimes(1);
    await service.reset(account);
    const other = await service.sendMessage(account, { id: 'different-session', text: '另一个计划', sessionId: null }, reserve);
    await expect(service.sendMessage(account, input, reserve)).rejects.toMatchObject({ status: 409 });
    await expect(service.sendMessage(account, { ...other.turn.message, sessionId: completed.sessionId }, reserve)).rejects.toMatchObject({ status: 409 });
    expect((await service.page(account)).turns).toEqual([other.turn]);
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(chat).toHaveBeenCalledTimes(2);
  } finally { await service.onModuleDestroy(); }
});

it('resumes compressed memory with its own summary and only the latest five turns', async () => {
  const { service, chat } = setup();
  const account = randomUUID();
  try {
    const first = await service.sendMessage(account, { id: 'long-first', text: '原行程起点' }, async () => {});
    for (let n = 1; n <= 7; n++) await service.send(account, { id: `long-${n}`, text: `原行程讨论 ${n}` }, async () => {});
    await service.reset(account);
    await service.send(account, { id: 'separate', text: '另一段独立需求' }, async () => {});
    expect((await service.resume(account, first.sessionId)).turns).toHaveLength(8);
    await service.sendMessage(account, { id: 'long-next', text: '继续原行程', sessionId: first.sessionId }, async () => {});
    const input = chat.mock.calls.at(-1)![0];
    expect(input).toMatchObject({ summary: '保留用户的明确要求。', previous: criteria, unverifiedConstraints: ['天气未核验'] });
    expect(input.messages).toHaveLength(9);
    expect(JSON.stringify(input.messages)).not.toContain('另一段独立需求');
    expect(JSON.stringify(input.messages)).not.toContain('原行程起点');
    expect(JSON.stringify(input.messages)).toContain('原行程讨论 7');
  } finally { await service.onModuleDestroy(); }
});

it('searches beyond the first page and preserves rename, group and archive metadata across continuation', async () => {
  const { service } = setup();
  const account = randomUUID();
  try {
    const first = await service.sendMessage(account, { id: 'original', text: '最早的旅行需求' }, async () => {});
    for (let n = 0; n < 22; n++) {
      await service.reset(account);
      await service.send(account, { id: `new-${n}`, text: `更新的旅行 ${n}` }, async () => {});
    }
    expect((await service.sessions(account)).sessions).toHaveLength(20);
    await service.updateSession(account, first.sessionId, { title: '海岛周末', group: '海边' });
    expect((await service.sessions(account, 0, { q: '海岛' })).sessions).toMatchObject([{ id: first.sessionId, title: '海岛周末', group: '海边', archived: false }]);
    await service.resume(account, first.sessionId);
    await service.send(account, { id: 'after-rename', text: '继续原行程' }, async () => {});
    expect((await service.sessions(account)).sessions[0].id).toBe(first.sessionId);
    expect((await service.page(account)).session).toMatchObject({ title: '海岛周末', group: '海边' });
    await service.updateSession(account, first.sessionId, { archived: true });
    await expect(service.send(account, { id: 'blocked', text: '不能发送' }, async () => {})).rejects.toMatchObject({ status: 409 });
    await expect(service.resume(account, first.sessionId)).rejects.toMatchObject({ status: 409 });
    expect((await service.sessions(account, 0, { archived: 'true', group: '海边' })).sessions).toHaveLength(1);
    expect((await service.sessions(account, 0, { archived: 'false', q: '海岛' })).sessions).toHaveLength(0);
    await service.updateSession(account, first.sessionId, { archived: false });
    expect((await service.resume(account, first.sessionId)).session!.archived).toBe(false);
    await expect(service.updateSession(randomUUID(), first.sessionId, { title: '越权' })).rejects.toMatchObject({ status: 404 });
    await expect(service.resume(randomUUID(), first.sessionId)).rejects.toMatchObject({ status: 404 });
  } finally { await service.onModuleDestroy(); }
});

it('persists a deduplicated editable draft from a real stored candidate, with account isolation and optimistic revisions', async () => {
  const { service, chat } = setup();
  const account = randomUUID();
  try {
    const { sessionId } = await service.sendMessage(account, { id: 'source', text: '查上海到长沙' }, async () => {});
    for (let n = 0; n < 6; n++) await service.send(account, { id: `more-${n}`, text: '继续讨论行程' }, async () => {});
    const plan = await service.savePlan(account, sessionId, { messageId: 'source', city: '长沙' });
    expect(plan).toMatchObject({ city: '长沙', sourceMessageId: 'source', criteria, option, revision: 1, notes: '', unverifiedConstraints: ['天气未核验'] });
    expect(await service.savePlan(account, sessionId, { messageId: 'source', city: '长沙' })).toEqual(plan);
    const changed = await service.updatePlan(account, sessionId, plan.id, { title: '长沙慢旅行', notes: '第一天到达后自行安排住宿，价格待核验。', revision: 1 });
    expect(changed).toMatchObject({ title: '长沙慢旅行', revision: 2, option, criteria });
    expect((await service.plans(account, sessionId)).plans).toEqual([changed]);
    await expect(service.updatePlan(account, sessionId, plan.id, { title: '旧页面覆盖', revision: 1 })).rejects.toMatchObject({ status: 409 });
    await expect(service.savePlan(account, sessionId, { messageId: 'source', city: '三亚' })).rejects.toMatchObject({ status: 400 });
    await expect(service.savePlan(account, sessionId, { messageId: 'source', city: '长沙', option: {} })).rejects.toMatchObject({ status: 400 });
    await expect(service.plans(randomUUID(), sessionId)).rejects.toMatchObject({ status: 404 });
    await expect(service.updatePlan(randomUUID(), sessionId, plan.id, { revision: 2, notes: '越权' })).rejects.toMatchObject({ status: 404 });
    expect(chat).toHaveBeenCalledTimes(7);
    await service.reset(account);
    expect((await service.plans(account, sessionId)).plans).toEqual([changed]);
  } finally { await service.onModuleDestroy(); }
});

(process.env.TEST_TRIP_AI_DATABASE_URL ? it : it.skip)('serializes competing plan creates and revisions across PostgreSQL instances', async () => {
  const prior = process.env.TRIP_CHAT_DATABASE_URL;
  process.env.TRIP_CHAT_DATABASE_URL = process.env.TEST_TRIP_AI_DATABASE_URL;
  const first = setup(), second = setup();
  const account = randomUUID();
  const reserve = jest.fn();
  let release = () => {};
  const pending: Promise<unknown>[] = [];
  try {
    const { sessionId } = await first.service.sendMessage(account, { id: 'concurrent-source', text: '并发行程' }, reserve);
    await second.service.sessions(account);
    const archive = (await first.service['getStore']()).archive;
    const save = archive.savePlan.bind(archive);
    let entered!: () => void;
    const saving = new Promise<void>(resolve => { entered = resolve; });
    const saveGate = new Promise<void>(resolve => { release = resolve; });
    const saveSpy = jest.spyOn(archive, 'savePlan').mockImplementationOnce(async (...args) => {
      entered(); await saveGate; return save(...args);
    });
    const input = { messageId: 'concurrent-source', city: '长沙' };
    const created = first.service.savePlan(account, sessionId, input);
    pending.push(created);
    await saving;
    await expect(second.service.savePlan(account, sessionId, input)).rejects.toMatchObject({ status: 409 });
    release();
    const plan = await created;
    saveSpy.mockRestore();
    expect(await second.service.savePlan(account, sessionId, input)).toEqual(plan);
    expect((await second.service.plans(account, sessionId)).plans).toEqual([plan]);

    const update = archive.updatePlan.bind(archive);
    const updating = new Promise<void>(resolve => { entered = resolve; });
    const updateGate = new Promise<void>(resolve => { release = resolve; });
    const updateSpy = jest.spyOn(archive, 'updatePlan').mockImplementationOnce(async (...args) => {
      entered(); await updateGate; return update(...args);
    });
    const winner = { revision: 1, title: '第一窗口标题', notes: '第一窗口备注' };
    const loser = { revision: 1, title: '第二窗口标题', notes: '第二窗口备注' };
    const changed = first.service.updatePlan(account, sessionId, plan.id, winner);
    pending.push(changed);
    await updating;
    await expect(second.service.updatePlan(account, sessionId, plan.id, loser)).rejects.toMatchObject({ status: 409 });
    release();
    const completed = await changed;
    updateSpy.mockRestore();
    await expect(second.service.updatePlan(account, sessionId, plan.id, loser)).rejects.toMatchObject({ status: 409 });
    expect(completed).toMatchObject({ ...winner, revision: 2 });
    expect((await second.service.plans(account, sessionId)).plans).toEqual([completed]);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(first.chat).toHaveBeenCalledTimes(1);
    expect(second.chat).not.toHaveBeenCalled();
  } finally {
    release();
    await Promise.allSettled(pending);
    jest.restoreAllMocks();
    await Promise.all([first.service.onModuleDestroy(), second.service.onModuleDestroy()]);
    if (prior === undefined) delete process.env.TRIP_CHAT_DATABASE_URL;
    else process.env.TRIP_CHAT_DATABASE_URL = prior;
  }
});

(process.env.TEST_TRIP_AI_DATABASE_URL ? it : it.skip)('restores session metadata and saved drafts through another PostgreSQL service', async () => {
  const prior = process.env.TRIP_CHAT_DATABASE_URL;
  process.env.TRIP_CHAT_DATABASE_URL = process.env.TEST_TRIP_AI_DATABASE_URL;
  const first = setup(), second = setup();
  const account = randomUUID();
  try {
    const { sessionId } = await first.service.sendMessage(account, { id: 'pg-source', text: '持久化行程' }, async () => {});
    await first.service.updateSession(account, sessionId, { title: '周末长沙', group: '国内旅行' });
    const plan = await first.service.savePlan(account, sessionId, { messageId: 'pg-source', city: '长沙' });
    await first.service.reset(account);
    for (let n = 0; n < 22; n++) {
      await first.service.send(account, { id: `pg-new-${n}`, text: `新会话 ${n}` }, async () => {});
      await first.service.reset(account);
    }
    expect((await second.service.sessions(account)).sessions).toHaveLength(20);
    expect((await second.service.sessions(account, 20)).sessions).toHaveLength(3);
    expect((await second.service.sessions(account, 0, { q: '长沙', group: '国内旅行' })).sessions).toMatchObject([{ id: sessionId, title: '周末长沙' }]);
    await second.service.updateSession(account, sessionId, { archived: true });
    expect((await first.service.sessions(account, 0, { archived: 'true', group: '国内旅行' })).sessions).toMatchObject([{ id: sessionId }]);
    expect((await first.service.sessions(account, 0, { q: '长沙', archived: false })).sessions).toEqual([]);
    await first.service.updateSession(account, sessionId, { archived: false });
    expect((await second.service.plans(account, sessionId)).plans).toEqual([plan]);
    expect((await second.service.resume(account, sessionId)).session!.title).toBe('周末长沙');
    expect((await second.service.sessions(account)).sessions[0].id).toBe(sessionId);
    expect(second.chat).not.toHaveBeenCalled();
  } finally {
    await Promise.all([first.service.onModuleDestroy(), second.service.onModuleDestroy()]);
    if (prior === undefined) delete process.env.TRIP_CHAT_DATABASE_URL;
    else process.env.TRIP_CHAT_DATABASE_URL = prior;
  }
});
