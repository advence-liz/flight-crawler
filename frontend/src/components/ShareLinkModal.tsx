import { useEffect, useRef, useState } from 'react';
import { Button, Input, Modal, Space, Typography, message } from 'antd';
import type { TextAreaRef } from 'antd/es/input/TextArea';
import { CheckOutlined, CopyOutlined, ShareAltOutlined } from '@ant-design/icons';
import { copyPlainText } from '@/utils/share';

interface ShareLinkModalProps {
  open: boolean;
  title?: string;
  /** 给用户看的同时也作为系统分享的文案 */
  summary?: string;
  url: string;
  onClose: () => void;
}

function ShareLinkModal({ open, title = '分享链接', summary = '打开链接即可看到相同的出发地、目的地和时间条件。', url, onClose }: ShareLinkModalProps) {
  const [copied, setCopied] = useState(false);
  const inputRef = useRef<TextAreaRef | null>(null);
  const canNativeShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  useEffect(() => {
    if (!open) setCopied(false);
  }, [open]);

  const copy = async () => {
    const ok = await copyPlainText(url);
    if (ok) {
      setCopied(true);
      message.success('分享链接已复制');
    } else {
      message.warning('无法自动复制，请选中链接手动复制');
      const textarea = inputRef.current?.resizableTextArea?.textArea;
      textarea?.focus();
      textarea?.select();
    }
  };

  const nativeShare = async () => {
    try {
      await navigator.share({ title: '随心飞行程', text: summary, url });
    } catch (error) {
      if ((error as DOMException)?.name !== 'AbortError') message.warning('系统分享不可用，请复制链接');
    }
  };

  return (
    <Modal open={open} title={title} onCancel={onClose} footer={null} width={560} destroyOnClose>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <Typography.Paragraph style={{ margin: 0, color: 'var(--label-2)', fontSize: '0.875rem', lineHeight: 1.6 }}>
          {summary}
        </Typography.Paragraph>
        <Input.TextArea
          ref={inputRef}
          aria-label="分享链接"
          value={url}
          readOnly
          autoSize={{ minRows: 2, maxRows: 4 }}
          onFocus={(event) => event.currentTarget.select()}
          style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '0.8125rem' }}
        />
        <Space wrap style={{ justifyContent: 'flex-end' }}>
          {canNativeShare && (
            <Button icon={<ShareAltOutlined />} onClick={() => void nativeShare()}>
              系统分享
            </Button>
          )}
          <Button type="primary" icon={copied ? <CheckOutlined /> : <CopyOutlined />} onClick={() => void copy()}>
            {copied ? '已复制' : '复制链接'}
          </Button>
        </Space>
      </div>
    </Modal>
  );
}

export default ShareLinkModal;
