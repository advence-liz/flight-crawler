import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Form, Input, Space } from 'antd';
import { GithubOutlined, KeyOutlined } from '@ant-design/icons';
import {
  beginPasswordGithubRecovery, completePasswordGithubRecovery, getPasswordRecoveryProof, resetPasswordWithCode,
  rotateRecoveryCodes, signInPassword, signUpPassword, SiteRequestError,
} from '@/api/site-auth';
import styles from './PasswordAuth.module.css';

type Props = { active?: boolean; onRecoveryReady?: () => void; github: boolean; email?: string; onAuthenticated: () => Promise<void>; onCodes: (codes: string[]) => void; onReset: () => void };
type Mode = 'sign-in' | 'sign-up' | 'reset';
const passwordRules = [{ required: true, message: '请输入密码' }, { min: 12, max: 128, message: '密码须为 12–128 个字符' }];
const revocation = '重置后所有旧会话、CLI 凭据、MCP Token、恢复码及旧找回验证均失效；行程与业务数据保留，必须重新登录。';

export default function PasswordAuth({ active = true, onRecoveryReady, github, email, onAuthenticated, onCodes, onReset }: Props) {
  const [mode, setMode] = useState<Mode>('sign-in');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [proofEmail, setProofEmail] = useState<string>();
  const mounted = useRef(true);
  const operation = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void getPasswordRecoveryProof(controller.signal).then(proof => {
      if (mounted.current && proof.ready && typeof proof.email === 'string') setProofEmail(proof.email);
    }).catch(() => { /* An unavailable proof does not disable ordinary password login. */ });
    return () => { mounted.current = false; controller.abort(); };
  }, []);
  useEffect(() => { if (proofEmail) onRecoveryReady?.(); }, [proofEmail, onRecoveryReady]);
  async function run(action: () => Promise<void>, fallback: string) {
    if (!active || operation.current) return;
    operation.current = true; setBusy(true); setError(''); setNotice('');
    try { await action(); }
    catch (error) {
      if (mounted.current) setError(error instanceof SiteRequestError && error.status === 429 ? '请求过于频繁，请稍后再试。'
        : error instanceof SiteRequestError && error.status === 503 ? '登录服务暂不可用，请稍后重试。' : fallback);
    } finally { operation.current = false; if (mounted.current) setBusy(false); }
  }
  function showCodes(codes: string[]) {
    if (!Array.isArray(codes) || codes.length !== 5 || new Set(codes).size !== 5 || codes.some(code => typeof code !== 'string' || !/^[a-f0-9]{32}$/i.test(code.replace(/-/g, '')))) throw new Error('Invalid recovery-code result');
    if (mounted.current) onCodes(codes);
  }
  async function startGithub(targetEmail: string) {
    const { url } = await beginPasswordGithubRecovery(targetEmail.trim().toLowerCase());
    const destination = new URL(url);
    if (destination.origin !== 'https://github.com' || destination.pathname !== '/login/oauth/authorize' || destination.username || destination.password) throw new Error('Invalid GitHub recovery URL');
    if (mounted.current) location.assign(destination.href);
  }
  const confirmation = <Form.Item name="confirmPassword" label="再次输入新密码" dependencies={['newPassword']} rules={[
    { required: true, message: '请再次输入新密码' }, ({ getFieldValue }) => ({ validator: (_, value) => value === getFieldValue('newPassword') ? Promise.resolve() : Promise.reject(new Error('两次输入的密码不一致')) }),
  ]}><Input.Password aria-label="确认新密码" autoComplete="new-password" maxLength={128} /></Form.Item>;
  return <section className={styles.panel} aria-label={email ? '密码与恢复码管理' : '邮箱密码登录'}>
    {error && <Alert type="error" showIcon message={error} />}
    {notice && <Alert type="success" showIcon message={notice} />}
    {proofEmail ? <>
      <h2>确认找回账号</h2><p>GitHub 已验证邮箱：{proofEmail}</p>
      <Alert type="warning" showIcon message="确认后重置密码并绑定本次 GitHub 账号" description={`会替换此网站账号原有的其他 GitHub 登录关联，不会合并其他用户。${revocation}`} />
      <Form layout="vertical" disabled={busy || !active} onFinish={({ newPassword }: { newPassword: string }) => void run(async () => {
        const result = await completePasswordGithubRecovery(newPassword);
        showCodes(result.recoveryCodes);
        if (mounted.current) { setProofEmail(undefined); setMode('sign-in'); setNotice('密码已重置，请保存新恢复码，再使用新密码重新登录。'); onReset(); }
      }, '找回验证已过期或不可使用，请重新开始 GitHub 找回。')}>
        <Form.Item label="新密码" name="newPassword" rules={passwordRules}><Input.Password aria-label="新密码" autoComplete="new-password" maxLength={128} /></Form.Item>
        {confirmation}<Button type="primary" block htmlType="submit" loading={busy}>确认重置密码并绑定 GitHub</Button>
      </Form>
    </> : email ? <>
      <h2><KeyOutlined /> 密码与恢复码</h2>
      <p>重新生成会使全部旧恢复码失效，新的一组只显示一次。GitHub 登录账号如未设置密码，可先用已验证邮箱显式找回。</p>
      <Form layout="vertical" disabled={busy || !active} onFinish={({ password }: { password: string }) => void run(async () => {
        const result = await rotateRecoveryCodes(password); showCodes(result.recoveryCodes);
      }, '密码校验失败；如尚未设置密码，请使用 GitHub 已验证邮箱找回。')}>
        <Form.Item label="当前密码" name="password" rules={passwordRules}><Input.Password aria-label="当前密码" autoComplete="current-password" maxLength={128} /></Form.Item>
        <Button htmlType="submit" loading={busy}>重新生成恢复码</Button>
      </Form>
      {github && <Button icon={<GithubOutlined />} disabled={busy || !active} onClick={() => void run(() => startGithub(email), '无法开始 GitHub 找回，请稍后重试。')}>用 GitHub 已验证邮箱设置或找回密码</Button>}
    </> : <>
      <nav className={styles.modes} aria-label="密码登录与找回方式"><Space wrap size={4}>
        {([['sign-in', '密码登录'], ['sign-up', '注册账号'], ['reset', '找回密码']] as const).map(([value, label]) => <Button key={value} type={mode === value ? 'primary' : 'text'} aria-pressed={mode === value} disabled={busy || !active} onClick={() => { setMode(value); setError(''); setNotice(''); }}>{label}</Button>)}
      </Space></nav>
      <p>邮箱仅作为登录标识，注册不会验证邮箱，也不会自动关联同邮箱的其他账号。不发送验证邮件。</p>
      <Form key={mode} name={`password-auth-${mode}`} layout="vertical" disabled={busy || !active} onFinish={(values: { email: string; name?: string; password?: string; code?: string; newPassword?: string }) => void run(async () => {
        const address = values.email.trim().toLowerCase();
        if (mode === 'sign-up') {
          const result = await signUpPassword(address, values.password!, values.name!.trim()); showCodes(result.recoveryCodes);
          if (mounted.current) await onAuthenticated();
        } else if (mode === 'sign-in') {
          await signInPassword(address, values.password!); if (mounted.current) await onAuthenticated();
        } else {
          const result = await resetPasswordWithCode(address, values.code!.trim(), values.newPassword!); showCodes(result.recoveryCodes);
          if (mounted.current) { onReset(); setMode('sign-in'); setNotice('密码已重置，请保存新恢复码，再使用新密码重新登录。'); }
        }
      }, mode === 'sign-in' ? '邮箱或密码不正确，请重试。' : mode === 'sign-up' ? '注册未完成，请检查输入；已有账号可登录或找回。' : '恢复码无效、已使用或账号不可恢复，请重新核对。')}>
        <Form.Item label="邮箱地址" name="email" rules={[{ required: true, type: 'email', transform: value => value?.trim(), message: '请输入有效邮箱' }]}><Input type="email" aria-label="密码账号邮箱" autoComplete="email" maxLength={254} /></Form.Item>
        {mode === 'sign-up' && <Form.Item label="显示名称" name="name" rules={[{ required: true, whitespace: true, max: 60, message: '请输入 1–60 个字符的名称' }]}><Input aria-label="显示名称" autoComplete="nickname" maxLength={60} /></Form.Item>}
        {mode !== 'reset' ? <Form.Item label={mode === 'sign-up' ? '设置密码' : '密码'} name="password" rules={passwordRules}><Input.Password aria-label={mode === 'sign-up' ? '注册密码' : '登录密码'} autoComplete={mode === 'sign-up' ? 'new-password' : 'current-password'} maxLength={128} /></Form.Item> : <>
          <p>{revocation}</p>
          <Form.Item label="一次性恢复码" name="code" rules={[{ required: true, message: '请输入保存的恢复码' }]}><Input aria-label="一次性恢复码" autoComplete="off" maxLength={64} /></Form.Item>
          <Form.Item label="新密码" name="newPassword" rules={passwordRules}><Input.Password aria-label="新密码" autoComplete="new-password" maxLength={128} /></Form.Item>{confirmation}
        </>}
        <Button type="primary" block htmlType="submit" loading={busy}>{mode === 'sign-in' ? '使用密码登录' : mode === 'sign-up' ? '注册并保存恢复码' : '使用恢复码重置密码'}</Button>
      </Form>
      {mode === 'reset' && github && <Form layout="vertical" disabled={busy || !active} onFinish={({ email }: { email: string }) => void run(() => startGithub(email), '无法开始 GitHub 找回，请稍后重试。')}>
        <p>没有恢复码？可通过 GitHub 已验证的同邮箱证明归属，再明确确认新密码与绑定。授权回调不会直接登录。</p>
        <Form.Item label="需要找回的邮箱" name="email" rules={[{ required: true, type: 'email', transform: value => value?.trim(), message: '请输入有效邮箱' }]}><Input type="email" aria-label="GitHub 找回邮箱" autoComplete="email" maxLength={254} /></Form.Item>
        <Button block icon={<GithubOutlined />} htmlType="submit" loading={busy}>用 GitHub 已验证邮箱找回</Button>
      </Form>}
    </>}
  </section>;
}
