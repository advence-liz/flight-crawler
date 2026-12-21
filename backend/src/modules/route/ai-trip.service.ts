import { BadGatewayException, BadRequestException, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { FlightService } from '../flight/flight.service';
import { aiTripIntent, aiTripRequest, beijingNow, searchDateRangeError, tripSearchCriteria } from './ai-trip-intent';
import { DeepSeekTripModel } from './deepseek-trip-model';
import { RoundTripService } from './round-trip.service';
import { RouteResultDto } from './dto/route-result.dto';

const stamp = (value: Date | string) => new Date(value).toISOString();
const durationHours = (out: RouteResultDto, back: RouteResultDto) =>
  (new Date(back.segments[0].departureTime).getTime() -
    new Date(out.segments[out.segments.length - 1].arrivalTime).getTime()) / 3_600_000;

@Injectable()
export class AiTripService {
  private activeSearch?: { lane: 'site' | 'mcp'; done: Promise<void> };
  private siteWaiting = false;

  private async takeSearchSlot(lane: 'site' | 'mcp') {
    const busy = () => new HttpException('航班搜索正在忙，请稍后重试', HttpStatus.TOO_MANY_REQUESTS);
    if (this.siteWaiting) throw busy();
    if (this.activeSearch) {
      if (lane === 'mcp' || this.activeSearch.lane === 'site') throw busy();
      // One site search may wait briefly for a running MCP search. MCP never
      // queues and cannot retake the slot while this site search is waiting.
      this.siteWaiting = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([this.activeSearch.done, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(busy()), 3000);
        })]);
      } finally {
        clearTimeout(timer);
        this.siteWaiting = false;
      }
    }
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    this.activeSearch = { lane, done };
    return () => { this.activeSearch = undefined; finish(); };
  }

  constructor(
    private readonly model: DeepSeekTripModel,
    private readonly flights: FlightService,
    private readonly routes: RoundTripService,
  ) {}

  async interpret(input: unknown) {
    const request = aiTripRequest.safeParse(input);
    if (!request.success) throw new BadRequestException('请输入 1–500 字的出行需求');
    const result = aiTripIntent.safeParse(await this.model.parse(request.data.text, beijingNow()));
    if (!result.success) throw new BadGatewayException('DeepSeek 没能提取有效的行程条件，请换一种表述重试');
    return result.data;
  }

  async search(input: unknown, lane: 'site' | 'mcp' = 'site') {
    const batch = await this.searchCandidates(input, lane);
    return rankTripBatch(batch, 'existing');
  }

  async getCoverage() {
    const [range, freshness] = await Promise.all([
      this.flights.getFlightDateRange(),
      this.flights.getDataFreshness(),
    ]);
    return {
      range,
      crawledAt: freshness.crawledAt ? stamp(freshness.crawledAt) : null,
      total: freshness.total,
      today: beijingNow().slice(0, 10),
    };
  }

  async searchCandidates(input: unknown, lane: 'site' | 'mcp' = 'site') {
    const result = tripSearchCriteria.safeParse(input);
    if (!result.success) throw new BadRequestException('行程条件格式不正确');
    const { origin, destination, startDate, endDate, card, maxTransfers, maxLeaveDays, minStayHours,
      maxStayHours, departureWeekday, arrivalWeekday, departAfter, arriveBefore, unresolved,
      excludeDestinations, returnDepartAfter } = result.data;
    const excluded = new Set(excludeDestinations ?? []);
    const now = beijingNow();
    if (unresolved.length) throw new BadRequestException('请先重新描述尚未支持或不明确的条件');
    if (!origin || !startDate || !endDate) throw new BadRequestException('请确认出发地与起止日期');
    const dateError = searchDateRangeError(startDate, endDate, now.slice(0, 10));
    if (dateError) throw new BadRequestException(dateError);
    if (minStayHours !== null && maxStayHours !== null && minStayHours > maxStayHours) {
      throw new BadRequestException('最短停留时间不能大于最长停留时间');
    }
    const finishSearch = await this.takeSearchSlot(lane);
    try {
      const [range, { crawledAt }, airportCities] = await Promise.all([
        this.flights.getFlightDateRange(), this.flights.getDataFreshness(), this.flights.getAirportCityMap(),
      ]);
      const airports = new Set([...airportCities.keys(), ...airportCities.values()]);
      if (airports.size && (!airports.has(origin) || (destination && !airports.has(destination)))) {
        throw new BadRequestException('出发地或目的地不在机场库中，请使用城市名或机场全名');
      }
      if (!range.minDate || !range.maxDate || endDate < range.minDate || startDate > range.maxDate) {
        return { coverage: 'none' as const, range, crawledAt, destinations: [] };
      }
      const start = startDate > range.minDate ? startDate : range.minDate;
      const end = endDate < range.maxDate ? endDate : range.maxDate;
      const { destinations } = await this.routes.exploreDestinations({
        origin, departureDate: start, departureDateEnd: end, returnDate: start, returnDateEnd: end,
        maxTransfers, flightType: card ? `${card}权益卡航班` : undefined,
      }, {
        acceptOutbound: (route) => {
          const first = new Date(route.segments[0].departureTime);
          const departure = first.toISOString();
          const arrivalAirport = route.segments[route.segments.length - 1].destination;
          const city = airportCities.get(arrivalAirport);
          return departure >= now && (departureWeekday === null || first.getUTCDay() === departureWeekday)
            && (!departAfter || departure.slice(11, 16) >= departAfter)
            && !excluded.has(arrivalAirport) && (!city || !excluded.has(city))
            && (!destination || arrivalAirport === destination || city === destination);
        },
        acceptReturn: (route) => {
          const last = new Date(route.segments[route.segments.length - 1].arrivalTime);
          const arrival = last.toISOString();
          const returnDeparture = stamp(route.segments[0].departureTime);
          return arrival.slice(0, 10) <= end && (arrivalWeekday === null || last.getUTCDay() === arrivalWeekday)
            && (!arriveBefore || arrival.slice(11, 16) <= arriveBefore)
            && (!returnDepartAfter || returnDeparture.slice(11, 16) >= returnDepartAfter);
        },
        acceptPair: (out, back, leaveDays) => {
          const hours = durationHours(out, back);
          return (maxLeaveDays === null || leaveDays <= maxLeaveDays)
            && (minStayHours === null || hours >= minStayHours) && (maxStayHours === null || hours <= maxStayHours);
        },
      });
      const candidates = destinations.map((item) => ({
        ...item,
        stayMinutes: Math.round(durationHours(item.bestOutbound, item.bestReturn) * 60),
        travelMinutes: item.bestOutbound.totalDuration + item.bestReturn.totalDuration,
      }));
      return { coverage: start === startDate && end === endDate ? 'full' as const : 'partial' as const,
        range, crawledAt: crawledAt ? stamp(crawledAt) : null, destinations: candidates };
    } finally {
      finishSearch();
    }
  }
}

export type TripBatch = Awaited<ReturnType<AiTripService['searchCandidates']>>;

/** Both policies see the same batch returned by the existing engine; never mutate it. */
export function rankTripBatch(batch: TripBatch, strategy: 'existing' | 'rules') {
  const remaining = [...batch.destinations];
  type Candidate = typeof remaining[number];
  if (strategy === 'rules') {
    const destinations = remaining.sort((a, b) => a.leaveDays - b.leaveDays || a.travelMinutes - b.travelMinutes
      || a.city.localeCompare(b.city, 'zh-CN')).slice(0, 3).map(item => ({ ...item, reason: '少请假优先，往返耗时次之' }));
    return { ...batch, destinations };
  }
  const destinations: Array<Candidate & { reason: string }> = [];
  const policies: Array<[string, (a: Candidate, b: Candidate) => number]> = [
    ['优先少请假', (a, b) => a.leaveDays - b.leaveDays],
    ['其他目的地中停留最久', (a, b) => b.stayMinutes - a.stayMinutes],
    ['其他目的地中往返耗时最短', (a, b) => a.travelMinutes - b.travelMinutes],
  ];
  for (const [reason, compare] of policies) {
    const next = remaining.sort(compare).shift();
    if (next) destinations.push({ ...next, reason });
  }
  return { ...batch, destinations };
}
