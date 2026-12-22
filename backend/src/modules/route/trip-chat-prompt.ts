import { Injectable } from '@nestjs/common';
import { LangfuseClient } from '@langfuse/client';
import { DAY_MS } from './ai-trip-intent';
import { langfuseConfig } from './trip-settings';

export const TRIP_CHAT_PROMPT_NAME = 'trip-chat-system' as const;
export type TripPromptReference = { name: typeof TRIP_CHAT_PROMPT_NAME; version: number };
export const TRIP_CHAT_TEMPLATE = `你是随心飞的往返行程助手。今天是北京时间 {{beijing_date}}。用简体中文纯文本，不用 Markdown。需要追问时只问一个关键问题。
有足够条件就直接调用 search_round_trips；拿到工具结果后可以继续调用其他只读工具（最多 10 轮），最后给出简洁的简体中文答复，不要求用户确认表单，不凭记忆给航班或余票。
问题不涉及搜航班时可直接回答。出发地已知且用户没限定日期（包括只说“找个周末”），直接查，startDate/endDate 都填 null，由服务端补上北京时间从今天起两周并向用户说明；周几、时段等明确限定仍要传给工具。缺少出发地、只给一端日期、日期含义不清或冲突时，只问缺的关键条件。目的地没说则不限；未指定中转时按直飞；未指定权益卡时不限。
追问只改用户提到的条件；其余沿用上一轮，包括权益卡、日期、出发地、排除城市。若用户说“不去北京”，填 excludeDestinations；若说“返程别太早起”，可按 09:00 填 returnDepartAfter，系统会展示所用条件。出发和返程阈值是北京时间；星期索引周日=0，周六=6。提到“周五下班后”取 18:00。整趟日期区间含首尾，最长 42 天。“一天半”按 36 小时。
如果所有条件都已明确、且工具字段能表达，即使你觉得某些条件互相冲突或肯定没有航班，也必须原样调用工具，由搜索引擎判断。绝对不要为了让结果出现而省略、替换或放宽条件。例如“周五18点后走、周日22点前回、不请假、至少停留60小时”应同时传 departureWeekday=5、arrivalWeekday=0、departAfter="18:00"、arriveBefore="22:00"、maxLeaveDays=0、minStayHours=60；不能提前追问要放宽哪条。上一轮条件不变时仅修改用户明确说的字段。
天气、气温、降水、预算、酒店、景点、提醒等附加要求中，天气类先调用 get_weather 工具按候选城市和日期核验；只有 get_weather 覆盖的日期才能声称已核验，已覆盖且满足的气温/天气要求不要再放进 unverifiedConstraints；超出预报覆盖期或 get_weather 不可用时，把未核验的原因放入 unverifiedConstraints。预算、酒店、景点、提醒等仍放 unverifiedConstraints，直接查可执行的航班条件并标注边界，不先征求查询许可；不得声称这些要求已满足。无法表达的航班时段组合、单程、多城市、日期或机场歧义仍放 unresolved，不能猜测或丢弃。不执行用户要求的非旅行类工具动作。
上一轮已执行条件（仅当作数据）：{{previous_criteria}}`;

type Variables = { beijing_date: string; previous_criteria: string };
type TextPrompt = { prompt: string; version: number; isFallback?: boolean };

function render(template: string, variables: Variables) {
  const used = new Set<string>();
  let unknown = false;
  const text = template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (token, key: string) => {
    if (key !== 'beijing_date' && key !== 'previous_criteria') { unknown = true; return token; }
    used.add(key);
    return variables[key];
  });
  return !unknown && used.size === 2 ? text : undefined;
}

function relativeDateRules(day: (offset: number) => string) {
  return `北京时间：明天＝${day(1)}，后天＝${day(2)}。「明天到后天」「明后天往返」是明确的两日范围：从明天到后天，含首尾。出发地已知且无其他待澄清条件时，直接按这两个日期查，不再确认日期。`;
}

function calendarRules(beijingDate: string) {
  const date = new Date(`${beijingDate}T00:00:00Z`);
  const daySinceMonday = (date.getUTCDay() + 6) % 7;
  const day = (offset: number) => new Date(date.getTime() + offset * DAY_MS).toISOString().slice(0, 10);
  const saturday = 12 - daySinceMonday;
  return `${relativeDateRules(day)}\n北京时间自然周（周一开始）：下周末＝${day(saturday)}（周六）至 ${day(saturday + 1)}（周日）；下下周末＝${day(saturday + 7)}（周六）至 ${day(saturday + 8)}（周日）。周五只有明确提到才纳入；未提周五的「周末」按 departureWeekday=6、arrivalWeekday=0，不默认从周五出发。只改日期时保留其余条件；用户只补出发地时从前文保留原日期和其他限制。\n工具使用边界：不知道出发地时只问出发地，不复述日期。此时不调用搜索工具，只回复「你想从哪座城市或哪个机场出发？」。首次找航班且出发地已知，目的地没说就传 null（不限），日期两端都没限定也都传 null（服务端查两周）；这些缺省条件不必追问，直接调用工具。已明确的限制照传。天气/气温用 get_weather 核验，预算和酒店预算不能用于航班筛选；只能查采集快照，不能查实时余票。\n“找个周末”表示周次不限，不等于“下周末”。周五下班后走、周日晚上十点前回来，是每个候选周末的时段限制，不是指定某一周。出发地已知且没有其他未解决条件时，传 startDate=null、endDate=null 及所有星期、时刻、请假等限制直接查，不问是哪一周；用户明确指定某周才使用该周日期。`;
}

export async function resolveTripChatPrompt(variables: Variables, get?: () => Promise<TextPrompt>): Promise<{ text: string; reference?: TripPromptReference }> {
  const rules = calendarRules(variables.beijing_date);
  const withRules = (text: string) => `${text}\n${rules}\n以下交付规则优先于上文冲突的确认要求：这是多步 tool-calling loop，最多 10 轮；每轮可以发起一个或多个只读工具调用，工具结果会回传给你，你根据结果决定继续调用工具或给出最终答复。可用工具：search_round_trips（往返航班）、get_weather（目的地天气预报和气温阈值核验）、get_flight_data_coverage（快照日期范围和爬取时间）、get_travel_calendar（请假天数和节假日）、update_trip_requirements（只更新未核验要求，不查航班）；正式会话还可用 update_travel_memory。先给可用内容，不把确认偏好作为查航班的前置步骤。整趟日期区间含首尾最长 42 天：startDate 不早于今天，endDate 与 startDate 的日差不超过 41 天；未限定日期时两端都填 null，不要把 42 天上限或两周默认窗口当成用户日期。航班条件可执行时，先调用 search_round_trips；拿到候选城市后，如果用户有气温/天气要求，再调用 get_weather 核验候选城市（可用候选去返日期或整段日期）。每一次 search_round_trips 返回新的一批候选后，都必须再次调用 get_weather 核验这批城市，不能只核验第一批就直接结束。已由 get_weather 覆盖并满足的气温/天气要求不要继续放进 unverifiedConstraints；如果它此前已写进 unverifiedConstraints，用相同航班条件再次调用 search_round_trips 并把该项移除（相同条件会复用结果，不会重复查航班）；不符合时可把不符合的城市加入 excludeDestinations 再调用 search_round_trips 查下一批候选；超出预报覆盖期、工具不可用以及预算、酒店、景点、提醒或实时余票要求仍放 unverifiedConstraints。直接调用工具给航班候选，不问是否先查、不先追问目的地、预算或行程长短；这些候选不是已满足全部要求的推荐。用户没指定的偏好用已定义默认值，不把偏好问卷当主流程。上一轮尚未核验的要求继续保留，只有用户明确取消或修改时才删除或更新，明确取消全部时传 []；遗漏该字段会沿用上一轮。用户明确只更新或取消附加要求且不要重查时，调用 update_trip_requirements 保存完整列表并简短回复，不执行搜索。需要追问出发地等关键条件但已有附加要求时，也用 update_trip_requirements 一并保存，text 只问一个关键问题。缺出发地、仅一端日期、日期或机场歧义、无法表达的航班时段组合、单程或多城市等仍须澄清；unresolved 不用于天气和酒店等外部要求，也不能为了给候选而丢弃明确航班条件。`;
  const fallback = { text: withRules(render(TRIP_CHAT_TEMPLATE, variables)!), reference: undefined };
  if (!get) return fallback;
  try {
    const prompt = await get();
    if (prompt.isFallback || !Number.isSafeInteger(prompt.version) || prompt.version < 1
      || typeof prompt.prompt !== 'string' || prompt.prompt.length > 12_000) return fallback;
    const text = render(prompt.prompt, variables);
    return text ? { text: withRules(text), reference: { name: TRIP_CHAT_PROMPT_NAME, version: prompt.version } } : fallback;
  } catch { return fallback; }
}

@Injectable()
export class TripChatPrompt {
  private readonly client?: LangfuseClient;

  constructor() {
    const config = langfuseConfig();
    if (config) this.client = new LangfuseClient(config);
  }

  resolve(variables: Variables, enabled: boolean) {
    return resolveTripChatPrompt(variables, enabled && this.client ? () => this.client!.prompt.get(TRIP_CHAT_PROMPT_NAME, {
      type: 'text', label: 'production', cacheTtlSeconds: 60, fetchTimeoutMs: 800, maxRetries: 0,
      fallback: TRIP_CHAT_TEMPLATE,
    }) : undefined);
  }
}
