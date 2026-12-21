import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { TripWeatherService } from './trip-weather.service';

function forecastResponse(dates: string[], highs: number[], lows: number[], rains: number[] = []) {
  return new Response(JSON.stringify({ daily: {
    time: dates, temperature_2m_max: highs, temperature_2m_min: lows, precipitation_probability_max: rains,
  } }), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('TripWeatherService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns covered forecast days, thresholds and exact coverage', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(forecastResponse(
      ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'],
      [21, 22.4, 19.5, 23, 24], [16, 17, 15, 18, 19], [10, 60, 20, 0, 5],
    ));
    const service = new TripWeatherService();
    const result = await service.getForecast({
      city: '海口', startDate: '2026-12-22', endDate: '2026-12-25', minDailyHighC: 20,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('latitude=20.0342');
    expect(result).toMatchObject({
      city: '海口', coverage: 'full', source: 'open-meteo', timezone: 'Asia/Shanghai',
      range: { startDate: '2026-12-22', endDate: '2026-12-25' },
      threshold: { minDailyHighC: 20, maxDailyHighC: null, minDailyLowC: null },
      requirementMet: false, meetingDates: ['2026-12-22', '2026-12-24', '2026-12-25'], failingDates: ['2026-12-23'],
    });
    expect(result.days).toHaveLength(4);
    expect(result.days[0]).toEqual({ date: '2026-12-22', maxC: 22.4, minC: 17, precipitationProbabilityMax: 60 });
    expect(result.note).toContain('不满足气温要求');
  });

  it('distinguishes partial and missing forecast coverage instead of claiming verification', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(forecastResponse(
      ['2026-12-21', '2026-12-22', '2026-12-23'], [22, 23, 24], [15, 16, 17],
    ));
    const service = new TripWeatherService();
    const partial = await service.getForecast({
      city: '三亚', startDate: '2026-12-22', endDate: '2026-12-25', minDailyHighC: 20,
    });
    expect(partial).toMatchObject({
      coverage: 'partial', requirementMet: null, meetingDates: ['2026-12-22', '2026-12-23'],
      uncoveredDates: ['2026-12-24', '2026-12-25'],
    });
    expect(partial.note).toContain('不能核验');
    const none = await service.getForecast({ city: '三亚', startDate: '2027-02-01', endDate: '2027-02-03', minDailyHighC: 20 });
    expect(none).toMatchObject({ coverage: 'none', requirementMet: false, days: [] });
    expect(none.note).toContain('不在天气预报覆盖范围内');
  });

  it('caches the same city forecast and resolves airport names through the airport city map', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(forecastResponse(
      ['2026-12-21', '2026-12-22'], [25, 26], [18, 19],
    ));
    const flights = { getAirportCityMap: jest.fn().mockResolvedValue(new Map([['海口美兰', '海口']])) };
    const service = new TripWeatherService(flights as never);
    const first = await service.getForecast({ city: '海口美兰', startDate: '2026-12-22', endDate: '2026-12-22' });
    const second = await service.getForecast({ city: '海口', startDate: '2026-12-22', endDate: '2026-12-22' });
    expect(first).toMatchObject({ city: '海口', coverage: 'full', requirementMet: null });
    expect(second.days).toEqual(first.days);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(flights.getAirportCityMap).toHaveBeenCalledTimes(1);
  });

  it('rejects unsupported cities and invalid ranges, and maps provider failures to safe errors', async () => {
    const service = new TripWeatherService();
    await expect(service.getForecast({ city: '不存在市', startDate: '2026-12-22', endDate: '2026-12-23' }))
      .rejects.toBeInstanceOf(BadRequestException);
    await expect(service.getForecast({ city: '海口', startDate: '2026-12-25', endDate: '2026-12-22' }))
      .rejects.toBeInstanceOf(BadRequestException);
    await expect(service.getForecast({ city: '海口', startDate: '2026-12-22', endDate: '2027-02-20' }))
      .rejects.toBeInstanceOf(BadRequestException);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('upstream secret body', { status: 503 }));
    await expect(service.getForecast({ city: '海口', startDate: '2026-12-22', endDate: '2026-12-23' }))
      .rejects.toBeInstanceOf(BadGatewayException);
  });
});
