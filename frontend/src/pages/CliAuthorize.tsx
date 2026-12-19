import { useEffect, useState } from 'react';
import { Alert, Button, Card, Checkbox, Space, Spin, Typography } from 'antd';
import { useSearchParams } from 'react-router-dom';
import { decideCliAuthorization, reviewCliAuthorization } from '@/api/site-auth';
import { useAccountPage } from '@/hooks/useSiteSession';

export default function CliAuthorize() {
  const [params] = useSearchParams();
  const code = params.get('user_code') ?? '';
  const valid = /^[A-Z0-9-]{6,32}$/.test(code);
  const { accountSession: { session, refresh } } = useAccountPage();
  const email = session.status === 'member' ? session.account.email : '';
  const [state, setState] = useState<'checking' | 'ready' | 'approved' | 'denied' | 'error'>('checking');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!email || !valid) return;
    const controller = new AbortController();
    setState('checking'); setConfirmed(false);
    void reviewCliAuthorization(code, controller.signal).then(result => {
      if (!controller.signal.aborted) setState(result.client_id === 'flight-cli' && result.status === 'pending' ? 'ready' : 'error');
    }).catch(() => { if (!controller.signal.aborted) setState('error'); });
    return () => controller.abort();
  }, [code, email, valid]);

  async function decide(approve: boolean) {
    if (state !== 'ready' || busy || (approve && !confirmed)) return;
    setBusy(true);
    try { await decideCliAuthorization(code, approve); setState(approve ? 'approved' : 'denied'); }
    catch { setState('error'); }
    finally { setBusy(false); }
  }

  return <article style={{ maxWidth: 560, margin: '32px auto', padding: '0 16px' }}>
    <Card>
      <Typography.Title level={2}>授权终端 CLI</Typography.Title>
      <Typography.Paragraph>只批准你本人正在使用的终端。不要根据他人发来的链接授权。</Typography.Paragraph>
      {!valid ? <Alert type="error" message="验证码无效，请从终端重新发起登录。" />
        : session.status === 'checking' ? <Spin tip="正在确认登录状态" />
        : session.status !== 'member' ? <Space direction="vertical" size="middle">
          <Alert type="info" message="先登录，再回到此页核对验证码。" description="账号停用或登录不可用时，不能批准 CLI。" />
          <Button href="/#/account" target="_blank" rel="noopener noreferrer">在新标签页登录</Button>
          <Button onClick={() => void refresh()}>重新检查登录</Button>
        </Space>
        : <Space direction="vertical" size="large" style={{ width: '100%' }}>
          <Typography.Text>授权账号：{email}</Typography.Text>
          <section aria-label="终端验证码" style={{ textAlign: 'center', padding: '16px 0' }}>
            <Typography.Text type="secondary">与终端显示的验证码逐字核对</Typography.Text>
            <div style={{ fontSize: '2rem', fontWeight: 700, overflowWrap: 'anywhere', letterSpacing: 3 }}><code>{code}</code></div>
          </section>
          {state === 'checking' ? <Spin />
            : state === 'approved' ? <Alert type="success" message="CLI 已获授权" description="回到终端继续。命令结束后会撤销本次授权，会话最长有效一小时。" />
            : state === 'denied' ? <Alert type="info" message="已拒绝授权" description="此终端不会获得你的账号权限。" />
            : state === 'error' ? <Alert type="error" message="请求已失效或无法核对，请从终端重新发起登录。" />
            : <>
              <Alert type="warning" message="CLI 将获得此账号可用的业务权限" description="包括读取和修改你的会话、行程；管理员仍按账号权限校验。写入和付费调用需在终端显式确认，但不是服务端只读授权。" />
              <Checkbox checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)}>我已核对终端中的验证码</Checkbox>
              <Space wrap>
                <Button type="primary" data-testid="cli-approve" disabled={!confirmed || busy} loading={busy} onClick={() => void decide(true)}>批准本次 CLI 登录</Button>
                <Button data-testid="cli-deny" disabled={busy} onClick={() => void decide(false)}>拒绝授权</Button>
              </Space>
            </>}
        </Space>}
    </Card>
  </article>;
}
