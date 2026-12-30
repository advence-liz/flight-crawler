import { EventEmitter } from 'node:events';
import { AiTripController } from './ai-trip.controller';

const secret = 'guest-controller-secret-'.padEnd(56, 's');
const origin = 'https://flight.example.test';
const env = { ...process.env, NODE_ENV: 'test', SITE_AUTH_ENABLED: 'true', SITE_AUTH_SECRET: secret, SITE_AUTH_ORIGIN: origin };

function controllerFixture(options: { chat?: boolean; enabled?: boolean; streaming?: boolean; reserve?: string } = {}) {
  let switches = { chat: options.chat ?? true, dailyMessages: 10, tracing: false, prompt: false };
  const model = { enabled: () => options.enabled ?? true, streamingEnabled: () => options.streaming ?? true };
  const conversation = {
    page: jest.fn().mockResolvedValue({ sessionId: null, session: null, turns: [], hasMore: false, before: null }),
    streamPage: jest.fn(),
    sendMessage: jest.fn(async (owner: string, input: { id: string; text: string }, reserve: () => Promise<void>, _emit: unknown, envelope: (frame: unknown) => void, guest: boolean) => {
      await reserve();
      if (envelope) {
        envelope({ id: 1, requestId: input.id, event: { type: 'start', sessionId: 'guest-session' } });
        envelope({ id: 2, requestId: input.id, event: { type: 'result', reply: { text: '合成回答' }, sessionId: 'guest-session' } });
      }
      return { turn: { message: input, reply: { text: '合成回答' } }, sessionId: 'guest-session', owner, guest };
    }),
  };
  const access = { reserveGuestChat: jest.fn().mockResolvedValue(options.reserve ?? 'admitted') };
  const settings = { runtime: jest.fn(async () => switches) };
  const auth = { user: jest.fn() };
  const controller = new AiTripController({} as never, model as never, {} as never, auth as never, access as never, conversation as never, settings as never, { record: jest.fn() } as never);
  return { controller, conversation, access, settings, auth, setChat: (chat: boolean) => { switches = { ...switches, chat }; } };
}

const request = (headers: Record<string, string> = {}, ip = '203.0.113.8') => ({ headers, ip, socket: { remoteAddress: ip } }) as never;
const writeResponse = () => Object.assign(new EventEmitter(), {
  status: jest.fn(), setHeader: jest.fn(), flushHeaders: jest.fn(),
  write: jest.fn().mockReturnValue(true), end: jest.fn(), destroy: jest.fn(),
});

describe('guest trip assistant controller', () => {
  const prior = process.env;
  beforeEach(() => { process.env = { ...env }; });
  afterEach(() => { process.env = prior; });

  it('reports guest availability only with valid auth config, model and global chat switch', async () => {
    const { controller, setChat } = controllerFixture();
    await expect(controller.status()).resolves.toEqual({ enabled: true, chatEnabled: true, streamingEnabled: true,
      guestEnabled: true, guestDailyMessages: 20 });
    setChat(false);
    await expect(controller.status()).resolves.toEqual({ enabled: false, chatEnabled: false, streamingEnabled: false,
      guestEnabled: false, guestDailyMessages: 0 });
    process.env.SITE_AUTH_ENABLED = 'false';
    setChat(true);
    await expect(controller.status()).resolves.toMatchObject({ enabled: true, guestEnabled: false, guestDailyMessages: 0 });
  });

  it('issues a signed anonymous cookie on first read and maps only that owner to the current temp conversation', async () => {
    const { controller, conversation, auth } = controllerFixture();
    const response = { setHeader: jest.fn() };
    await controller.guestConversation(request(), response as never);
    expect(auth.user).not.toHaveBeenCalled();
    expect(conversation.page).toHaveBeenCalledWith(expect.stringMatching(/^guest:[0-9a-f-]{36}$/), {});
    expect(response.setHeader).toHaveBeenCalledWith('Set-Cookie', expect.stringMatching(/^sx_trip_guest=[0-9a-f-]+\./));
    const owner = conversation.page.mock.calls[0][0];
    const cookie = response.setHeader.mock.calls[0][1].match(/sx_trip_guest=([^;]+)/)![1];
    const resumed = { setHeader: jest.fn() };
    await controller.guestConversation(request({ cookie: `sx_trip_guest=${cookie}` }), resumed as never);
    expect(resumed.setHeader).not.toHaveBeenCalled();
    expect(conversation.page.mock.calls[1][0]).toBe(owner);
    const tampered = `${cookie.slice(0, -1)}${cookie.endsWith('A') ? 'B' : 'A'}`;
    const newResponse = { setHeader: jest.fn() };
    await controller.guestConversation(request({ cookie: `sx_trip_guest=${tampered}` }), newResponse as never);
    expect(conversation.page.mock.calls[2][0]).not.toBe(owner);
    expect(newResponse.setHeader).toHaveBeenCalledWith('Set-Cookie', expect.any(String));
  });

  it('requires same-origin writes, reserves guest and network quota atomically, and sends as guest without memory', async () => {
    const { controller, conversation, access } = controllerFixture();
    const input = { id: 'guest-turn', text: '周末从上海出发', sessionId: null };
    await expect(controller.guestSend(request(), input, { setHeader: jest.fn() } as never)).rejects.toMatchObject({ status: 403 });
    await expect(controller.guestSend(request({ origin: 'https://evil.example.test' }), input, { setHeader: jest.fn() } as never))
      .rejects.toMatchObject({ status: 403 });
    expect(conversation.sendMessage).not.toHaveBeenCalled();
    const response = { setHeader: jest.fn() };
    await expect(controller.guestSend(request({ origin }), input, response as never)).resolves.toEqual({ message: input, reply: { text: '合成回答' }, sessionId: 'guest-session' });
    expect(response.setHeader).toHaveBeenCalledWith('Set-Cookie', expect.any(String));
    const [owner, sentInput, reserve, emit, envelope, guest] = conversation.sendMessage.mock.calls[0];
    expect(owner).toMatch(/^guest:[0-9a-f-]{36}$/);
    expect(sentInput).toBe(input);
    expect(reserve).toEqual(expect.any(Function));
    expect(emit).toBeUndefined();
    expect(envelope).toBeUndefined();
    expect(guest).toBe(true);
    expect(access.reserveGuestChat).toHaveBeenCalledWith(owner.slice(6), expect.stringMatching(/^[0-9a-f]{64}$/), 20, 60);
    const guestId = owner.slice(6);
    expect(access.reserveGuestChat.mock.calls[0][1]).not.toContain('203.0.113.8');
    expect(access.reserveGuestChat.mock.calls[0][1]).not.toBe(guestId);
  });

  it('returns clear 429s for device and network guest limits without calling the model', async () => {
    for (const [reason, message] of [['guest_quota', /游客今日 20 次体验额度已用完/], ['ip_quota', /当前网络今日游客体验次数已用完/]] as const) {
      const { controller, access } = controllerFixture({ reserve: reason });
      await expect(controller.guestSend(request({ origin }), { id: 'quota', text: '测试', sessionId: null }, { setHeader: jest.fn() } as never))
        .rejects.toMatchObject({ status: 429, message: expect.stringMatching(message) });
      expect(access.reserveGuestChat).toHaveBeenCalledTimes(1);
    }
  });

  it('fails closed when guest config is missing or the global chat switch is off before streaming headers', async () => {
    const missing = controllerFixture();
    process.env.SITE_AUTH_ORIGIN = '';
    await expect(missing.controller.guestConversation(request(), { setHeader: jest.fn() } as never)).rejects.toMatchObject({ status: 503 });
    process.env = { ...env };
    const paused = controllerFixture({ chat: false });
    const response = writeResponse();
    await expect(paused.controller.guestStream(request({ origin }), { id: 'off', text: '测试' }, response as never)).rejects.toMatchObject({ status: 503 });
    expect(response.flushHeaders).not.toHaveBeenCalled();
    process.env = { ...env };
    const pausedJson = controllerFixture({ chat: false });
    await expect(pausedJson.controller.guestSend(request({ origin }), { id: 'off', text: '测试' }, { setHeader: jest.fn() } as never))
      .rejects.toMatchObject({ status: 503 });
    expect(pausedJson.conversation.sendMessage).toHaveBeenCalledTimes(1);
    const nonStreaming = controllerFixture({ streaming: false });
    await expect(nonStreaming.controller.guestStream(request({ origin }), { id: 'off', text: '测试' }, writeResponse() as never))
      .rejects.toMatchObject({ status: 501 });
  });

  it('caps concurrent guest requests without occupying the paid model slot', async () => {
    const { controller, conversation, access } = controllerFixture();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const original = conversation.sendMessage.getMockImplementation()!;
    conversation.sendMessage.mockImplementationOnce(async (...args: unknown[]) => {
      await wait;
      return original(...args as Parameters<typeof original>);
    });
    const first = controller.guestSend(request({ origin }), { id: 'one', text: '第一个', sessionId: null }, { setHeader: jest.fn() } as never);
    await new Promise<void>(resolve => setImmediate(resolve));
    await expect(controller.guestSend(request({ origin }), { id: 'two', text: '第二个', sessionId: null }, { setHeader: jest.fn() } as never))
      .rejects.toMatchObject({ status: 429, message: '游客体验正在忙，请稍后重试。' });
    expect(access.reserveGuestChat).not.toHaveBeenCalled();
    release();
    await expect(first).resolves.toMatchObject({ sessionId: 'guest-session' });
    expect(access.reserveGuestChat).toHaveBeenCalledTimes(1);
  });

  it('streams guest turns through the durable guest journal and replays only the signed guest owner', async () => {
    const { controller, conversation, access } = controllerFixture();
    const response = writeResponse();
    const input = { id: 'guest-stream', text: '周末想出去玩', sessionId: null };
    await controller.guestStream(request({ origin }), input, response as never);
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.setHeader).toHaveBeenCalledWith('Content-Type', 'text/event-stream; charset=utf-8');
    expect(response.setHeader).toHaveBeenCalledWith('Set-Cookie', expect.stringMatching(/^sx_trip_guest=/));
    expect(response.flushHeaders).toHaveBeenCalledTimes(1);
    expect(response.end).toHaveBeenCalledTimes(1);
    const frames = response.write.mock.calls.map(([frame]) => JSON.parse(frame.slice(6)));
    expect(frames.map(frame => frame.event.type)).toEqual(['start', 'result']);
    expect(conversation.sendMessage.mock.calls[0][5]).toBe(true);
    expect(access.reserveGuestChat).toHaveBeenCalledTimes(1);
    const owner = conversation.sendMessage.mock.calls[0][0];
    const cookie = response.setHeader.mock.calls.find(([name]) => name === 'Set-Cookie')![1].match(/sx_trip_guest=([^;]+)/)![1];
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const page = { owner: 'x', sessionId, terminal: true, events: frames };
    conversation.streamPage.mockResolvedValue(page);
    const replay = writeResponse();
    await controller.guestReplayConversation(request({ cookie: `sx_trip_guest=${cookie}` }), 'guest-stream',
      { after: '0', sessionId }, replay as never);
    expect(conversation.streamPage).toHaveBeenCalledWith(owner, 'guest-stream', sessionId, 0);
    expect(replay.status).toHaveBeenCalledWith(200);
    expect(replay.setHeader).toHaveBeenCalledWith('Content-Type', 'text/event-stream; charset=utf-8');
    expect(replay.write.mock.calls.map(([frame]) => JSON.parse(frame.slice(6)))).toEqual(frames);
    expect(replay.end).toHaveBeenCalledTimes(1);
    expect(access.reserveGuestChat).toHaveBeenCalledTimes(1);
    const tampered = `${cookie.slice(0, -1)}${cookie.endsWith('A') ? 'B' : 'A'}`;
    const foreign = writeResponse();
    await controller.guestReplayConversation(request({ cookie: `sx_trip_guest=${tampered}` }), 'guest-stream',
      { sessionId }, foreign as never);
    expect(conversation.streamPage.mock.calls[1][0]).not.toBe(owner);
    expect(foreign.setHeader).toHaveBeenCalledWith('Set-Cookie', expect.any(String));
    await expect(controller.guestReplayConversation(request({ cookie: `sx_trip_guest=${cookie}` }), 'guest-stream',
      { after: 'oops' }, writeResponse() as never)).rejects.toMatchObject({ status: 400 });
    expect(conversation.streamPage).toHaveBeenCalledTimes(2);
  });
});
