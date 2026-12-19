/**
 * 分享链接工具：本项目使用 HashRouter，路由和查询参数都在 hash 内。
 * 链接只保存查询条件（出发地、目的地、日期等），不包含账号或会话信息。
 */

export type ShareParamValue = string | number | boolean | null | undefined;

/** 生成指向指定页面并携带查询参数的完整分享链接 */
export function buildHashShareUrl(
  routePath: string,
  params: Record<string, ShareParamValue>,
  currentHref?: string,
): string {
  const base = new URL(currentHref ?? window.location.href);
  base.search = '';
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    query.set(key, String(value));
  }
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
