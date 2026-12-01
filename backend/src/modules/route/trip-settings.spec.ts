import { FlightMcpQuota } from './flight-mcp-quota';
import { TripSettings } from './trip-settings';

it('rejects secrets and clearing credentials, and applies a saved switch without restart', async () => {
  const old = process.env;
  process.env = { ...old, LANGFUSE_PUBLIC_KEY: 'fixture-pk', LANGFUSE_SECRET_KEY: 'fixture-sk',
    FLIGHT_MCP_QUOTA_DATABASE_URL: 'fixture', LANGFUSE_BASE_URL: 'https://jp.cloud.langfuse.com', TRIP_LANGFUSE_ENABLED: 'false' };
  const site = { readTripSettings: jest.fn().mockResolvedValue(undefined), saveTripSettings: jest.fn() };
  const settings = new TripSettings(site as unknown as FlightMcpQuota);
  try {
    expect(await settings.runtime()).toMatchObject({ tracing: false });
    await expect(settings.update({ tracing: true, secretKey: 'fixture' })).rejects.toMatchObject({ status: 400 });
    expect(site.saveTripSettings).not.toHaveBeenCalled();
    const saved = { tracing: true, prompt: false, chat: false, dailyMessages: 7 };
    site.saveTripSettings.mockResolvedValue(saved);
    site.readTripSettings.mockResolvedValue(saved);
    expect(await settings.update({ tracing: true, chat: false, dailyMessages: 7 })).toMatchObject({ tracing: true, prompt: false, credentialsConfigured: true });
    expect(await settings.runtime()).toMatchObject({ tracing: true, chat: false, dailyMessages: 7 });
    expect(JSON.stringify(await settings.runtime())).not.toContain('fixture-sk');
  } finally { process.env = old; }
});

it('fails closed when settings cannot be read', async () => {
  const readTripSettings = jest.fn().mockRejectedValue(new Error('db offline'));
  const settings = new TripSettings({ readTripSettings } as unknown as FlightMcpQuota);
  const old = process.env;
  process.env = { ...old, FLIGHT_MCP_QUOTA_DATABASE_URL: 'fixture' };
  try {
    await expect(settings.runtime()).resolves.toEqual({ tracing: false, prompt: false, chat: false, dailyMessages: 0 });
    await expect(settings.read()).rejects.toThrow();
  } finally { process.env = old; }
});
