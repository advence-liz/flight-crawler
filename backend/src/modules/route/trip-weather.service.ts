import { BadGatewayException, BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { FlightService } from '../flight/flight.service';
import { beijingNow, DAY_MS, MAX_SEARCH_DAYS } from './ai-trip-intent';
import { WEATHER_CITY_COORDS } from './trip-weather-cities';

const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const FORECAST_DAYS = 16;
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_LIMIT = 200;

export type WeatherDay = {
  date: string;
  maxC: number;
  minC: number;
  precipitationProbabilityMax: number | null;
};

export type WeatherQuery = {
  city: string;
  startDate: string;
  endDate: string;
  minDailyHighC?: number | null;
  maxDailyHighC?: number | null;
  minDailyLowC?: number | null;
};

export type WeatherResult = {
  city: string;
  requestedCity: string;
  range: { startDate: string; endDate: string };
  coverage: 'full' | 'partial' | 'none';
  forecastRange: { from: string; to: string } | null;
  source: 'open-meteo';
  timezone: 'Asia/Shanghai';
  days: WeatherDay[];
  uncoveredDates: string[];
  threshold: { minDailyHighC: number | null; maxDailyHighC: number | null; minDailyLowC: number | null };
  requirementMet: boolean | null;
  meetingDates: string[];
  failingDates: string[];
  note: string;
};

function dateList(startDate: string, endDate: string) {
  const dates: string[] = [];
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  for (let current = start; current <= end && dates.length < 370; current += DAY_MS) {
    dates.push(new Date(current).toISOString().slice(0, 10));
  }
  return dates;
}

function normalizeCity(value: string) {
  return value.trim().replace(/\s+/g, '');
}

function forecastDay(value: unknown): value is WeatherDay {
  if (!value || typeof value !== 'object') return false;
  const day = value as Record<string, unknown>;
  return typeof day.date === 'string' && typeof day.maxC === 'number' && Number.isFinite(day.maxC)
    && typeof day.minC === 'number' && Number.isFinite(day.minC);
}

@Injectable()
export class TripWeatherService {
  private readonly logger = new Logger(TripWeatherService.name);
  private readonly cache = new Map<string, { expiresAt: number; days: WeatherDay[] }>();
  private airportMap?: { expiresAt: number; map: Map<string, string> };

  constructor(@Optional() private readonly flights?: FlightService) {}

  private async airportCityMap() {
    if (!this.flights) return new Map<string, string>();
    if (this.airportMap && this.airportMap.expiresAt > Date.now()) return this.airportMap.map;
    try {
      const map = await this.flights.getAirportCityMap();
      this.airportMap = { expiresAt: Date.now() + CACHE_TTL_MS, map };
      return map;
    } catch {
      return new Map<string, string>();
    }
  }

  private async resolveCity(input: string) {
    const raw = normalizeCity(input);
    let city = raw;
    const map = await this.airportCityMap();
    city = map.get(raw) ?? raw;
    city = city.replace(/市$/, '');
    const coordinates = WEATHER_CITY_COORDS[city] ?? WEATHER_CITY_COORDS[raw] ?? WEATHER_CITY_COORDS[city.replace(/市$/, '')];
    if (coordinates) return { city, coordinates };
    for (const mapped of new Set(map.values())) {
      const normalized = mapped.replace(/市$/, '');
      if (normalized === city && WEATHER_CITY_COORDS[normalized]) {
        return { city: normalized, coordinates: WEATHER_CITY_COORDS[normalized] };
      }
    }
    throw new BadRequestException(`天气查询暂不支持城市“${raw}”，无法核验当地天气`);
  }

  private async forecastDays(latitude: number, longitude: number): Promise<WeatherDay[]> {
    const key = `${latitude.toFixed(4)},${longitude.toFixed(4)}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.days;
    const url = new URL(FORECAST_URL);
    url.search = new URLSearchParams({
      latitude: String(latitude), longitude: String(longitude),
      daily: 'temperature_2m_max,temperature_2m_min,precipitation_probability_max',
      timezone: 'Asia/Shanghai', forecast_days: String(FORECAST_DAYS),
    }).toString();
    let response: Response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json' } });
    } catch (error) {
      this.logger.warn(`Weather request failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      throw new BadGatewayException('天气服务暂时不可用，无法核验天气或气温条件');
    }
    if (!response.ok) {
      this.logger.warn(`Weather request failed: HTTP ${response.status}`);
      throw new BadGatewayException('天气服务暂时不可用，无法核验天气或气温条件');
    }
    const payload = await response.json().catch(() => null) as {
      daily?: { time?: unknown; temperature_2m_max?: unknown; temperature_2m_min?: unknown; precipitation_probability_max?: unknown };
    } | null;
    const times = payload?.daily?.time;
    const highs = payload?.daily?.temperature_2m_max;
    const lows = payload?.daily?.temperature_2m_min;
    const rains = payload?.daily?.precipitation_probability_max;
    if (!Array.isArray(times) || !Array.isArray(highs) || !Array.isArray(lows)) {
      throw new BadGatewayException('天气服务返回了无法识别的数据，无法核验天气或气温条件');
    }
    const days: WeatherDay[] = times.flatMap((date, index) => {
      const maxC = Number(highs[index]);
      const minC = Number(lows[index]);
      if (typeof date !== 'string' || !Number.isFinite(maxC) || !Number.isFinite(minC)) return [];
      const rain = Array.isArray(rains) ? Number(rains[index]) : NaN;
      return [{
        date, maxC: Math.round(maxC * 10) / 10, minC: Math.round(minC * 10) / 10,
        precipitationProbabilityMax: Number.isFinite(rain) ? Math.round(rain) : null,
      }];
    }).filter(forecastDay);
    if (!days.length) throw new BadGatewayException('天气服务没有返回有效预报，无法核验天气或气温条件');
    if (this.cache.size >= CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, days });
    return days;
  }

  async getForecast(query: WeatherQuery): Promise<WeatherResult> {
    const { city: requestedCity, startDate, endDate } = query;
    if (startDate > endDate) throw new BadRequestException('天气查询的开始日期不能晚于结束日期');
    const requestedDates = dateList(startDate, endDate);
    if (requestedDates.length > MAX_SEARCH_DAYS) {
      throw new BadRequestException(`天气查询日期范围含首尾最多 ${MAX_SEARCH_DAYS} 天`);
    }
    const resolved = await this.resolveCity(requestedCity);
    if (!resolved.coordinates) throw new BadRequestException(`天气查询暂不支持城市“${requestedCity}”，无法核验当地天气`);
    const forecast = await this.forecastDays(resolved.coordinates.lat, resolved.coordinates.lon);
    const byDate = new Map(forecast.map(day => [day.date, day]));
    const days = requestedDates.flatMap(date => byDate.has(date) ? [byDate.get(date)!] : []);
    const uncoveredDates = requestedDates.filter(date => !byDate.has(date));
    const coverage = uncoveredDates.length === 0 ? 'full' as const : days.length ? 'partial' as const : 'none' as const;
    const threshold = {
      minDailyHighC: query.minDailyHighC ?? null,
      maxDailyHighC: query.maxDailyHighC ?? null,
      minDailyLowC: query.minDailyLowC ?? null,
    };
    const hasThreshold = Object.values(threshold).some(value => value !== null);
    const matches = (day: WeatherDay) => (threshold.minDailyHighC === null || day.maxC >= threshold.minDailyHighC)
      && (threshold.maxDailyHighC === null || day.maxC <= threshold.maxDailyHighC)
      && (threshold.minDailyLowC === null || day.minC >= threshold.minDailyLowC);
    const meetingDates = hasThreshold ? days.filter(matches).map(day => day.date) : [];
    const failingDates = hasThreshold ? days.filter(day => !matches(day)).map(day => day.date) : [];
    let requirementMet: boolean | null = null;
    if (hasThreshold && days.length) requirementMet = failingDates.length ? false : uncoveredDates.length ? null : true;
    else if (hasThreshold) requirementMet = false;
    const note = coverage === 'none'
      ? `请求日期不在天气预报覆盖范围内（当前预报 ${forecast[0]?.date ?? '未知'} 至 ${forecast.at(-1)?.date ?? '未知'}），无法核验气温要求`
      : !hasThreshold ? '仅返回天气预报，未提供气温阈值，未做符合性判断'
        : requirementMet === true ? '覆盖日期均满足气温要求'
          : requirementMet === false ? '覆盖日期中存在不满足气温要求的日期'
            : `仅覆盖部分日期，未覆盖日期（${uncoveredDates.join('、')}）不能核验气温要求`;
    const today = beijingNow().slice(0, 10);
    const usable = days;
    return {
      city: resolved.city, requestedCity, range: { startDate, endDate }, coverage,
      forecastRange: usable.length || forecast.length ? { from: forecast[0]!.date, to: forecast.at(-1)!.date } : null,
      source: 'open-meteo', timezone: 'Asia/Shanghai', days: usable, uncoveredDates, threshold,
      requirementMet, meetingDates, failingDates,
      note: startDate < today && uncoveredDates.length ? `${note}；只能核验今天（${today}）起的预报` : note,
    };
  }
}
