import { BadRequestException, Body, Controller, HttpCode, Injectable, Post, UseGuards } from '@nestjs/common';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { z } from 'zod/v4';
import { AdminGuard } from '../../admin.guard';
import { AiTripService } from './ai-trip.service';
import { beijingNow, DAY_MS, MAX_SEARCH_DAYS, tripSearchCriteria } from './ai-trip-intent';

const inputSchema = tripSearchCriteria.pick({ origin: true, destination: true, startDate: true, endDate: true,
  card: true, maxTransfers: true, returnDepartAfter: true }).partial({ destination: true, card: true, maxTransfers: true }).strict();
type Criteria = z.infer<typeof tripSearchCriteria>;
type Results = Awaited<ReturnType<AiTripService['search']>>;
type Outcome = 'matches' | 'no_matches' | 'outside_coverage';
const state = Annotation.Root({ input: Annotation<unknown>(), criteria: Annotation<Criteria>(),
  results: Annotation<Results>(), outcome: Annotation<Outcome>(), steps: Annotation<string[]>() });

@Injectable()
export class TripLab {
  private readonly graph = new StateGraph(state)
    .addNode('prepare', ({ input }) => {
      const normalized = inputSchema.safeParse(input);
      if (!normalized.success) throw new BadRequestException('实验条件格式不正确');
      const { origin, destination = null, startDate, endDate, card = null, maxTransfers = 0, returnDepartAfter = null } = normalized.data;
      if (!origin || !startDate || !endDate || startDate < beijingNow().slice(0, 10) || startDate > endDate
        || (Date.parse(endDate) - Date.parse(startDate)) / DAY_MS >= MAX_SEARCH_DAYS) {
        throw new BadRequestException('请填写出发地，并选择今天起最多 42 天的日期范围');
      }
      return { criteria: { origin, destination, startDate, endDate, card, maxTransfers, returnDepartAfter, maxLeaveDays: null,
        minStayHours: null, maxStayHours: null, departureWeekday: null, arrivalWeekday: null,
        departAfter: null, arriveBefore: null, unresolved: [] }, steps: ['prepare'] };
    })
    .addNode('search', async ({ criteria, steps }) => ({ results: await this.search.search(criteria), steps: [...steps, 'search'] }))
    .addNode('outside_coverage', ({ steps }) => ({ outcome: 'outside_coverage' as const, steps: [...steps, 'outside_coverage'] }))
    .addNode('no_matches', ({ steps }) => ({ outcome: 'no_matches' as const, steps: [...steps, 'no_matches'] }))
    .addNode('rank', ({ results, steps }) => ({ outcome: 'matches' as const, steps: [...steps, 'rank'],
      results: results.coverage === 'none' ? results : { ...results, destinations: [...results.destinations]
        .sort((a, b) => a.leaveDays - b.leaveDays || a.travelMinutes - b.travelMinutes || a.city.localeCompare(b.city, 'zh-CN'))
        .map(item => ({ ...item, reason: '少请假优先，往返耗时次之' })) } }))
    .addEdge(START, 'prepare').addEdge('prepare', 'search')
    .addConditionalEdges('search', ({ results }) => results.coverage === 'none' ? 'outside_coverage'
      : results.destinations.length === 0 ? 'no_matches' : 'rank', ['outside_coverage', 'no_matches', 'rank'])
    .addEdge('rank', END).addEdge('no_matches', END).addEdge('outside_coverage', END)
    .compile();

  constructor(private readonly search: AiTripService) {}

  async plan(input: unknown) {
    const start = performance.now();
    const { outcome, criteria, results, steps } = await this.graph.invoke({ input }, { recursionLimit: 8 });
    return { outcome, criteria, results, steps, durationMs: Math.round(performance.now() - start) };
  }
}

@Controller('routes/trip-lab')
@UseGuards(AdminGuard)
export class TripLabController {
  constructor(private readonly lab: TripLab) {}

  @Post('graph')
  @HttpCode(200)
  plan(@Body() input: unknown) { return this.lab.plan(input); }
}
