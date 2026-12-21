/**
 * 分享链接工具：本项目使用 HashRouter，路由和查询参数都在 hash 内。
 * 链接只保存查询条件（出发地、目的地、日期等），不包含账号或会话信息。
 *
 * 分享链接使用短参数名和紧凑值（中文城市名以 . 前缀转 base64url、日期转 YYMMDD、
 * 权益卡类型转 666/2666），旧的长参数链接仍然可以通过 normalizeShareParams 解析。
 */

export type ShareParamValue = string | number | boolean | null | undefined;

const SHORT_KEY_BY_LEGACY: Record<string, string> = {
  origin: 'o',
  destination: 'd',
  departureDate: 'a',
  departureDateEnd: 'b',
  returnDate: 'c',
  returnDateEnd: 'e',
  tab: 't',
  maxTransfers: 'x',
  flightType: 'f',
  sortBy: 's',
  maxStayDays: 'm',
  viewMode: 'v',
};

const LEGACY_KEY_BY_SHORT: Record<string, string> = Object.fromEntries(
  Object.entries(SHORT_KEY_BY_LEGACY).map(([legacy, short]) => [short, legacy]),
);

const FLIGHT_TYPE_TO_SHORT: Record<string, string> = {
  '666权益卡航班': '666',
  '2666权益卡航班': '2666',
  '全部': 'all',
};

const FLIGHT_TYPE_FROM_SHORT: Record<string, string> = Object.fromEntries(
  Object.entries(FLIGHT_TYPE_TO_SHORT).map(([legacy, short]) => [short, legacy]),
);

const DATE_KEYS = new Set(['departureDate', 'departureDateEnd', 'returnDate', 'returnDateEnd']);

function hasOwn(record: Record<string, string>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function encodeBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(value: string): string | null {
  try {
    if (!/^[A-Za-z0-9_-]*$/.test(value)) return null;
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function hasNonAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return true;
  }
  return false;
}

function encodeCompactValue(key: string, raw: string): string {
  if (key === 'flightType' && hasOwn(FLIGHT_TYPE_TO_SHORT, raw)) return FLIGHT_TYPE_TO_SHORT[raw];
  if (DATE_KEYS.has(key)) {
    const date = /^20(\d{2})-(\d{2})-(\d{2})$/.exec(raw);
    if (date) return `${date[1]}${date[2]}${date[3]}`;
  }
  if (hasNonAscii(raw)) return `.${encodeBase64Url(raw)}`;
  return raw;
}

function decodeCompactValue(key: string, raw: string): string {
  if (key === 'flightType' && hasOwn(FLIGHT_TYPE_FROM_SHORT, raw)) return FLIGHT_TYPE_FROM_SHORT[raw];
  if (raw.startsWith('.')) return decodeBase64Url(raw.slice(1)) ?? raw;
  if (DATE_KEYS.has(key)) {
    const date = /^(\d{2})(\d{2})(\d{2})$/.exec(raw);
    if (date) {
      const month = Number(date[2]);
      const day = Number(date[3]);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        return `20${date[1]}-${date[2]}-${date[3]}`;
      }
    }
  }
  return raw;
}

/** 将页面参数编码成紧凑的 hash 查询参数（未知参数保持原名原值） */
export function compactShareParams(params: Record<string, ShareParamValue>): URLSearchParams {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    const raw = String(value);
    const shortKey = SHORT_KEY_BY_LEGACY[key];
    if (shortKey) query.set(shortKey, encodeCompactValue(key, raw));
    else query.set(key, raw);
  }
  return query;
}

/**
 * 将地址栏参数统一还原成旧的长参数名，兼容历史分享链接；
 * 同时存在长参数和短参数时，以显式长参数为准。
 */
export function normalizeShareParams(params: URLSearchParams): URLSearchParams {
  const normalized = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (!hasOwn(LEGACY_KEY_BY_SHORT, key)) normalized.set(key, value);
  }
  for (const [shortKey, value] of params.entries()) {
    if (!hasOwn(LEGACY_KEY_BY_SHORT, shortKey)) continue;
    const key = LEGACY_KEY_BY_SHORT[shortKey];
    if (normalized.has(key)) continue;
    normalized.set(key, decodeCompactValue(key, value));
  }
  return normalized;
}

/** 生成指向指定页面并携带查询参数的完整分享链接 */
export function buildHashShareUrl(
  routePath: string,
  params: Record<string, ShareParamValue>,
  currentHref?: string,
): string {
  const base = new URL(currentHref ?? window.location.href);
  base.search = '';
  const query = compactShareParams(params);
  const path = routePath.startsWith('/') ? routePath : `/${routePath}`;
  const queryString = query.toString();
  base.hash = `#${path}${queryString ? `?${queryString}` : ''}`;
  return base.toString();
}

/** 复制文字到剪贴板；非安全上下文下回退到旧的 execCommand 方案 */
export async function copyPlainText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path.
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '0';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const copied = document.execCommand('copy');
    document.body.removeChild(textarea);
    return copied;
  } catch {
    return false;
  }
}
