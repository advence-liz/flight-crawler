import type { BaseStore } from '@langchain/langgraph';
import { z } from 'zod/v4';
import { tripSearchCriteria } from './ai-trip-intent';

const fields = {
  origin: tripSearchCriteria.shape.origin.unwrap(),
  card: z.enum(['666', '2666']),
  maxTransfers: z.union([z.literal(0), z.literal(1)]),
  departAfter: tripSearchCriteria.shape.departAfter.unwrap(),
  returnDepartAfter: tripSearchCriteria.shape.departAfter.unwrap(),
  excludeDestinations: z.array(z.string().trim().min(1).max(40)).max(10),
};
export const personalMemorySchema = z.object(fields).partial().strict();
export const personalMemoryChanges = z.object({
  origin: fields.origin.nullable().optional(),
  card: fields.card.nullable().optional(),
  maxTransfers: fields.maxTransfers.nullable().optional(),
  departAfter: fields.departAfter.nullable().optional(),
  returnDepartAfter: fields.returnDepartAfter.nullable().optional(),
  excludeDestinations: fields.excludeDestinations.nullable().optional(),
}).strict().refine(value => Object.keys(value).length > 0);
export const personalMemoryCommand = z.object({
  text: z.string().trim().min(1).max(1500),
  evidence: z.string().trim().min(1).max(500),
  changes: personalMemoryChanges,
}).strict();
export type PersonalMemoryChanges = z.infer<typeof personalMemoryChanges>;

const remember = /记住|长期偏好|以后默认|\bremember\b/i;
const forget = /忘记|(?:清除|删除).*(?:记忆|偏好)|\bforget\b|\b(?:clear|delete).*(?:memor|prefer)/i;
const command = /^(?:请(?:你|帮我)?|麻烦(?:你|帮我)?|帮我|我(?:希望|想让)你|我)?[，,\s]*(?:记住|忘记|以后默认|(?:保存|更新|更正|修改|清除|删除).*(?:记忆|偏好))|^(?:please\s+)?(?:remember\b|forget\b|(?:clear|delete).*(?:memor|prefer))/i;
const scope = {
  origin: /出发|\borigin\b/i,
  card: /权益|卡|\bcard\b/i,
  maxTransfers: /直飞|中转|经停|转机|\b(?:direct|nonstop|transfers?)\b/i,
  departAfter: /去程|出发.*(?:时间|时段|点|起飞)|(?:时间|时段|点).*出发|outbound|departAfter/i,
  returnDepartAfter: /返程|回程|\breturn\b/i,
  excludeDestinations: /不去|排除|不考虑|避开|\b(?:exclude|avoid)\b/i,
};

export function hasMemoryConsent(message: string, evidence: string) {
  return message === evidence && command.test(message) && (remember.test(message) || forget.test(message))
    && !/(?:不要|别|不用|不需要|不准|不许|禁止|不希望|不想|没有要求|没让|不打算).*(?:记住|记忆|保存|存储|忘记|清除|删除|长期偏好|以后默认)|\b(?:do not|don't|never).*(?:remember|forget|clear|delete)\b/i.test(message)
    && !/[?？]|什么|哪些|是否|有没有|是不是|能否|能不能|吗|了没|(?:只|仅)(?:是)?这(?:一)?次|\b(?:what|which|whether|can you|could you|did you|do you|have you)\b/i.test(message);
}

export function authorizeMemoryChanges(message: string, evidence: string, changes: PersonalMemoryChanges) {
  if (!hasMemoryConsent(message, evidence)) return;
  if (forget.test(message) && /全部|所有|\ball\b/i.test(message)) {
    if (Object.values(changes).some(value => value !== null)) return;
    return personalMemoryChanges.parse(Object.fromEntries(Object.keys(fields).map(key => [key, null])));
  }
  for (const key of Object.keys(changes) as (keyof PersonalMemoryChanges)[]) {
    const value = changes[key];
    if (!scope[key].test(message) || !(value === null ? forget : remember).test(message)) return;
    if ((key === 'origin' || key === 'card') && typeof value === 'string' && !message.includes(value)) return;
    if (key === 'excludeDestinations' && Array.isArray(value) && value.some(city => !message.includes(city))) return;
    if (key === 'maxTransfers' && value === 1 && /直飞|不.{0,3}中转|\b(?:direct|nonstop)\b/i.test(message)) return;
  }
  return changes;
}

export class TripPersonalMemory {
  constructor(readonly store: BaseStore) {}

  async read(account: string) {
    const entry = await this.store.get(['tripusers', account], 'preferences');
    return personalMemorySchema.parse(entry?.value ?? {});
  }

  async apply(account: string, changes: PersonalMemoryChanges) {
    const patch = personalMemoryChanges.parse(changes);
    const value = personalMemorySchema.parse(Object.fromEntries(
      Object.entries({ ...await this.read(account), ...patch }).filter(([, value]) => value !== null),
    ));
    if (Object.keys(value).length) await this.store.put(['tripusers', account], 'preferences', value, false);
    else await this.clear(account);
  }

  async clear(account: string) { await this.store.delete(['tripusers', account], 'preferences'); }
}
