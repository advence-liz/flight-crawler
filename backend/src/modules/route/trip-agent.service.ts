import { BadGatewayException, BadRequestException, GatewayTimeoutException, HttpException, HttpStatus, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { AIMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { z } from 'zod/v4';
import { beijingNow, tripSearchCriteria } from './ai-trip-intent';
import { AiTripService } from './ai-trip.service';
import { DeepSeekTripModel } from './deepseek-trip-model';
import { TripTelemetry, type TripTrace } from './trip-telemetry';
import { resolveTripChatPrompt, TripChatPrompt } from './trip-chat-prompt';
import { TripSettings } from './trip-settings';

const requestSchema = z.object({
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(1500) }).strict()).min(1).max(11),
  previous: tripSearchCriteria.optional(),
}).strict();

type LabTimings = { modelMs: number | null; searchMs: number | null };
type SearchResult = Awaited<ReturnType<AiTripService['search']>>;

function summarize(result: SearchResult) {
  const { minDate, maxDate } = result.range;
  const coverage = minDate && maxDate ? `航班快照日期范围：${minDate} 至 ${maxDate}。` : '目前没有航班快照。';
  if (result.coverage === 'none') return `你要查的日期不在当前数据范围内。${coverage}`;
  const caveat = result.coverage === 'partial' ? `只查了有快照覆盖的日期。${coverage}\n` : '';
  if (!result.destinations.length) return `${caveat}这次没找到符合全部条件的往返。我没有放宽条件；你可以告诉我哪条有弹性，比如日期或停留时长。`;
  const cities = result.destinations.map((item) => item.city).join('、');
  return `${caveat}找到 ${result.destinations.length} 个符合条件的方案：${cities}。点开方案可看去返航班和时刻。采集结果不代表实时余票。`;
}

@Injectable()
export class TripAgentService {
  private readonly logger = new Logger(TripAgentService.name);
  private inFlight = 0;

  constructor(private readonly planner: AiTripService, private readonly model: DeepSeekTripModel,
    private readonly telemetry?: TripTelemetry, private readonly prompt?: TripChatPrompt, private readonly settings?: TripSettings) {}

  async chat(input: unknown, trace?: TripTrace, timings?: LabTimings) {
    const switches = await this.settings?.runtime();
    const run = () => this.answer(input, switches?.prompt ?? false, timings);
    return switches?.tracing && this.telemetry ? this.telemetry.spans.turn(run, trace) : run();
  }

  async chatForLab(input: unknown) {
    const timings: LabTimings = { modelMs: null, searchMs: null };
    const reply = await this.chat(input, undefined, timings);
    return { reply, timings };
  }

  private async answer(input: unknown, remotePrompt: boolean, timings?: LabTimings) {
    const spans = this.telemetry?.spans;
    if (!this.model.enabled()) throw new ServiceUnavailableException('行程助手未启用');
    const request = requestSchema.safeParse(input);
    if (!request.success || request.data.messages.at(-1)?.role !== 'user') {
      throw new BadRequestException('请提供一条有效的对话消息');
    }
    if (this.inFlight >= 2) throw new HttpException('行程助手正在忙，请稍后重试', HttpStatus.TOO_MANY_REQUESTS);
    this.inFlight++;
    const deadline = AbortSignal.timeout(45_000);
    const { messages, previous } = request.data;
    try {
      spans?.phase('prompt');
      const variables = { beijing_date: beijingNow().slice(0, 10), previous_criteria: JSON.stringify(previous ?? null) };
      const instruction = await (this.prompt ? this.prompt.resolve(variables, remotePrompt) : resolveTripChatPrompt(variables));
      spans?.prompt(remotePrompt, instruction.reference);
      const searchTool = tool((criteria) => this.planner.search(criteria), {
        name: 'search_round_trips',
        description: '从航班快照查找满足条件的往返。origin/startDate/endDate 必填且不能为 null。其余未知字段填 null（maxTransfers 默认 0，unresolved 必须为空数组）。',
        schema: tripSearchCriteria,
      });
      spans?.phase('model');
      const modelStarted = performance.now();
      const response = await this.model.invokeChat([
        new SystemMessage(instruction.text),
        ...messages.map(({ role, content }) => role === 'user' ? new HumanMessage(content) : new AIMessage(content)),
      ], searchTool, deadline, instruction.reference);
      if (timings) timings.modelMs = Math.round(performance.now() - modelStarted);
      if (deadline.aborted) throw new GatewayTimeoutException('行程助手响应超时，请稍后重试');
      // Only one validated search; the resulting cards do not need another model call.
      spans?.phase('tool_validation');
      const call = response.tool_calls?.find(({ name }) => name === searchTool.name);
      if (call) {
        const parsed = tripSearchCriteria.safeParse(call.args);
        if (!parsed.success) throw new BadGatewayException('没能完成这次规划，请换一种说法重试');
        try {
          spans?.phase('search');
          const search = async () => {
            const started = performance.now();
            const result = await searchTool.invoke(parsed.data);
            if (timings) timings.searchMs = Math.round(performance.now() - started);
            spans?.searchResult(result.coverage, result.destinations.length);
            return result;
          };
          const results = await (spans ? spans.search(search) : search());
          if (deadline.aborted) throw new GatewayTimeoutException('行程助手响应超时，请稍后重试');
          spans?.phase('response');
          spans?.outcome(results.coverage === 'none' ? 'outside_coverage' : results.destinations.length ? 'matches' : 'no_matches');
          return { text: summarize(results), results, criteria: parsed.data };
        } catch (error) {
          if (error instanceof BadRequestException) {
            spans?.outcome('invalid_criteria');
            return { text: `${error.message}。你可以直接补充或更正，我再查。` };
          }
          if (error instanceof HttpException) throw error;
          throw new BadGatewayException('航班搜索暂不可用，请稍后重试');
        }
      }
      const metadata = response.response_metadata;
      if ('finish_reason' in metadata && metadata.finish_reason === 'stop' && response.text.trim()
        && !response.tool_calls?.length && !response.invalid_tool_calls?.length) {
        spans?.outcome('assistant_reply');
        return { text: response.text.trim().slice(0, 1500) };
      }
      throw new BadGatewayException('没能完成这次规划，请换一种说法重试');
    } catch (error) {
      if (deadline.aborted) throw new GatewayTimeoutException('行程助手响应超时，请稍后重试');
      if (error instanceof HttpException) throw error;
      this.logger.warn(`Trip agent failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      throw new BadGatewayException('行程助手暂时无法回答，请重试或使用手动规划');
    } finally {
      this.inFlight--;
    }
  }
}
