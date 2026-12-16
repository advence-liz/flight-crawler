import { useEffect, useState } from 'react';
import { Alert, Button, Card, Input, InputNumber, Space, Spin, Switch, Tag, Typography } from 'antd';
import { getAiSettings, getAiUsage, updateAiBudget, updateAiSettings, SiteRequestError, type AiSettings, type AiUsage } from '@/api/site-auth';
import TripCostStatistics from '@/components/TripCostStatistics';

export default function AiSettingsPage() {
  const [settings, setSettings] = useState<AiSettings>();
  const [daily, setDaily] = useState<number | null>(null);
  const [usage, setUsage] = useState<AiUsage>();
  const [limit, setLimit] = useState('');
  const [usageUnavailable, setUsageUnavailable] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void getAiSettings(controller.signal).then(value => {
      if (!controller.signal.aborted) { setSettings(value); setDaily(value.dailyMessages); }
    }).catch(() => {
      if (!controller.signal.aborted) setError('读取 AI 设置失败，请重试。');
    });
    void getAiUsage(controller.signal).then(value => {
      if (!controller.signal.aborted) { setUsage(value); setLimit((value.limitNanoCny / 1e9).toFixed(2)); }
    }).catch(() => {
      if (!controller.signal.aborted) setUsageUnavailable(true);
    });
    return () => controller.abort();
  }, [reload]);

  async function change(patch: Parameters<typeof updateAiSettings>[0]) {
    setPending(true);
    setSaved(false);
    setError(undefined);
    try {
      const value = await updateAiSettings(patch);
      setSettings(value);
      if (patch.dailyMessages !== undefined) setDaily(value.dailyMessages);
      setSaved(true);
    } catch (err) {
      setError(err instanceof SiteRequestError ? err.message : '保存失败，设置未更新。');
    } finally { setPending(false); }
  }

  const amount = limit.trim();
  const validBudget = /^\d{1,7}(?:\.\d{1,2})?$/.test(amount)
    && Number.isSafeInteger(Math.round(Number(amount) * 100) * 10_000_000);

  async function saveBudget() {
    if (pending || !validBudget || !usage) return;
    setPending(true);
    setSaved(false);
    setError(undefined);
    try {
      await updateAiBudget(amount);
      setUsage({ ...usage, limitNanoCny: Math.round(Number(amount) * 100) * 10_000_000 });
      setLimit(Number(amount).toFixed(2));
      setSaved(true);
    } catch (err) {
      setError(err instanceof SiteRequestError ? err.message : '未能确认预算是否保存，请刷新后核对。');
    } finally { setPending(false); }
  }

  return <Space direction="vertical" size="middle" style={{ width: '100%' }}>
    <Typography.Title level={2}>AI 设置</Typography.Title>
    <Typography.Text type="secondary">统一管理全站行程助手的可用性、用户配额和 Langfuse 集成。设置保存后无需重新部署。</Typography.Text>
    {error && <Alert type="error" message={error} showIcon action={!settings &&
      <Button onClick={() => { setError(undefined); setReload(value => value + 1); }}>重试</Button>} />}
    {!settings && !error && <Spin />}
    {settings && <>
      <Space wrap><Tag>Langfuse Japan</Tag><Tag color={settings.credentialsConfigured ? 'green' : 'orange'}>
        {settings.credentialsConfigured ? '后端已配置密钥' : '后端未配置密钥'}</Tag>
        <Tag>{settings.source === 'database' ? '站点设置' : '部署默认值'}</Tag>
      </Space>
      {!settings.credentialsConfigured && <Alert type="warning" showIcon message="启用前需在后端一次性配置 Japan 项目密钥。" />}
      {saved && <Alert type="success" showIcon message="设置已保存，新对话请求将在数秒内采用新设置。" />}
      <Card title="网站行程助手" extra={<Switch aria-label="网站行程助手" checked={settings.chat}
        disabled={pending} onChange={value => void change({ chat: value })} />}>
        关闭后不再接受新对话请求（含游客体验），不删除历史，不影响普通航班查询。
      </Card>
      <Card title="普通账号每日对话上限">
        <Space wrap><InputNumber aria-label="普通账号每日对话上限" min={0} max={100} precision={0} value={daily}
          disabled={pending} onChange={setDaily} />
          <Button disabled={pending || daily === null || daily === settings.dailyMessages || !Number.isInteger(daily) || daily < 0 || daily > 100}
            onClick={() => { if (daily !== null) void change({ dailyMessages: daily }); }}>保存额度</Button></Space>
        <p>当前 {settings.dailyMessages} 次／人，按北京时间零点重置。设为 0 暂停普通账号的对话；管理员仍受全站模型预算约束。</p>
        <p>游客体验另有匿名限流：每设备每天 20 次、每网络每天 60 次；与普通账号共用全站每日模型预算。</p>
      </Card>
      <Card title="全站每日模型预算">
        {usage ? <>
          <Space wrap><Input aria-label="全站每日金额上限" inputMode="decimal" value={limit}
            disabled={pending} maxLength={10} style={{ width: 160 }} prefix="¥" onChange={event => setLimit(event.target.value)} />
            <Button disabled={pending || !validBudget || Number(amount) === usage.limitNanoCny / 1e9}
              onClick={() => void saveBudget()}>保存预算</Button></Space>
          <p>保存后用于后续模型调用。设为 0 停止新的付费模型调用；不会清零今日用量。</p>
          <p>{usage.date}（北京时间）</p><p>上限 ¥{(usage.limitNanoCny / 1e9).toFixed(2)} · 已计入 ¥{(usage.accountedNanoCny / 1e9).toFixed(4)} · 估算费用 ¥{(usage.estimatedNanoCny / 1e9).toFixed(4)}</p></>
          : usageUnavailable ? '模型账本未配置或暂不可用。' : <Spin size="small" />}
      </Card>
      <TripCostStatistics />
      <Card title="链路观测" extra={<Switch aria-label="链路观测" checked={settings.tracing}
        disabled={pending || (!settings.credentialsConfigured && !settings.tracing)} onChange={value => void change({ tracing: value })} />}>
        记录脱敏后的对话输入、助手回复和查询条件，以及模型与航班查询的耗时、用量、结果摘要和失败阶段。
        用随机会话标识归组多轮请求，不采集 Cookie 或账号身份。规则脱敏可能遗漏，请勿输入敏感信息；Langfuse 的访问权限与数据保留期限需单独配置。
      </Card>
      <Card title="远端 System Prompt" extra={<Switch aria-label="远端 System Prompt" checked={settings.prompt}
        disabled={pending || (!settings.credentialsConfigured && !settings.prompt)} onChange={value => void change({ prompt: value })} />}>
        从 Langfuse 读取 <code>trip-chat-system</code> 的 <code>production</code> 版本。关闭后使用内置提示词；开启时远端不可用且没有有效缓存也会使用内置版本。
      </Card>
    </>}
  </Space>;
}
