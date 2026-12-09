const OMITTED = '[已省略]';
const sensitiveField = /(?:password|passwd|secret|token|apikey|authorization|cookie|email|phone|mobile|userid|accountid|sessionid|fullname|realname|username|idcard|creditcard|bankaccount|passport|姓名|名字|联系人|手机|电话|邮箱|地址|住址|身份证|护照|银行卡|用户编号|账号|密码|密钥|口令|令牌|验证码)|^(?:name|pwd|user|account|headers|credentials)$/i;

function redactText(text: string, depth: number): string {
  const normalized = text.replace(/[０-９Ａ-Ｚａ-ｚ]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0));
  if (/^[\s]*[\[{]/.test(normalized)) {
    try { return JSON.stringify(redact(JSON.parse(normalized), depth + 1)); } catch { /* Treat non-JSON content as text. */ }
  }
  if (/(?:\b(?:authorization|(?:set-)?cookie)\s*[:：=]|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i.test(normalized)) {
    return '[已省略：可能包含认证信息]';
  }
  if (/(?:我叫[\p{Script=Han}]{2,}|我住在|(?:姓名|名字|联系人|详细地址|住址|收件地址|联系地址)\s*[:：]|[路街巷弄]\s*\d+号)/u.test(normalized)) {
    return '[已省略：可能包含姓名或详细地址]';
  }
  const masked = normalized
    .replace(/(?:https?|postgres(?:ql)?|mysql|redis):\/\/[^\s<>"',;，；]+/gi, '[链接]')
    .replace(/(?<![\w-])(?:["']?(?:[\w-]{0,64}(?:api[_-]?key|secret|token|password|passwd)[\w-]{0,32}|authorization|cookie|密码|口令|密钥|令牌|验证码)["']?\s*(?:[:=：]\s*|\s+))(?:(?:"(?:\\.|[^"\\\r\n])*(?:"|(?=\r?\n|$)))|(?:'(?:\\.|[^'\\\r\n])*(?:'|(?=\r?\n|$)))|(?:“[^”\r\n]*(?:”|(?=\r?\n|$)))|(?:‘[^’\r\n]*(?:’|(?=\r?\n|$)))|[^\r\n,;，；]+)/gi, '[凭证]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, '[凭证]')
    .replace(/\b(?:sk|pk)-(?:lf-)?[A-Za-z0-9_-]{8,}\b/g, '[凭证]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[凭证]')
    .replace(/(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{1,128}@[\p{L}\p{N}.-]{1,253}\.[\p{L}]{2,63}/gu, '[邮箱]')
    .replace(/(?:护照(?:号码?)?|身份证(?:号码?)?|银行卡(?:号码?)?|账号)\s*[:：=]\s*[^\r\n,;，；]+/g, '[证件或账号]')
    .replace(/(?<!\d)(?:\d{4}[- ]){3}\d{4}(?:[- ]\d{1,3})?(?!\d)/g, '[证件或账号]')
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, '[证件或账号]')
    .replace(/(?<!\d)(?:\d ?){15,18}\d(?!\d)/g, '[证件或账号]')
    .replace(/\+\d(?:[ -]?\d){7,14}(?!\d)/g, '[电话]')
    .replace(/(?<!\d)(?:86[ -]?)?1[3-9](?:[ -]?\d){9}(?!\d)/g, '[电话]')
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, '[标识]');
  return masked.length > 1500 ? `${masked.slice(0, 1500)}…[截断]` : masked;
}

function redact(data: unknown, depth = 0): unknown {
  if (depth > 6) return OMITTED;
  if (typeof data === 'string') return redactText(data, depth);
  if (Array.isArray(data)) return data.slice(0, 20).map(item => redact(item, depth + 1));
  if (data && typeof data === 'object') return Object.fromEntries(Object.entries(data)
    .filter(([key]) => !sensitiveField.test(key.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '')))
    .slice(0, 40).map(([key, value]) => [redactText(key, depth + 1), redact(value, depth + 1)]));
  return data;
}

export function maskTripData({ data }: { data: unknown }): unknown {
  try { return redact(data); } catch { return OMITTED; }
}

export function diagnosticJson(data: unknown): string {
  return JSON.stringify(maskTripData({ data })) ?? JSON.stringify(OMITTED);
}
