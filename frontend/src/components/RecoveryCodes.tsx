import { useState } from 'react';
import { Alert, Button, Input, Modal } from 'antd';
import { CopyOutlined } from '@ant-design/icons';

export function RecoveryCodeList({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [feedback, setFeedback] = useState('');
  return <>
    <Alert type="warning" showIcon message="恢复码仅显示这一次" description="每个恢复码只能使用一次。请保存到可信的密码管理器；不要发到聊天、截图分享或提交到仓库。关闭后无法再次查看本组原文。" />
    <Input.TextArea aria-label="账号恢复码" value={codes.join('\n')} readOnly rows={5} style={{ marginBlock: 16, fontFamily: 'monospace' }} />
    <Button icon={<CopyOutlined />} onClick={async () => {
      try { await navigator.clipboard.writeText(codes.join('\n')); setFeedback('已复制'); }
      catch { setFeedback('无法自动复制，请选中文字手动复制。'); }
    }}>复制恢复码</Button>
    <span role="status" style={{ marginLeft: 8 }}>{feedback}</span>
    <p style={{ marginBlock: 16 }}>使用恢复码重置密码会使旧会话、CLI 凭据、MCP Token 和全部旧恢复码失效；行程与业务数据保留。</p>
    <Button type="primary" block onClick={onDone}>我已保存，关闭</Button>
  </>;
}

export default function RecoveryCodes({ codes, onDone }: { codes: string[] | undefined; onDone: () => void }) {
  return <Modal title="保存账号恢复码" open={!!codes} destroyOnHidden onCancel={onDone} footer={null}>
    {codes && <RecoveryCodeList codes={codes} onDone={onDone} />}
  </Modal>;
}
