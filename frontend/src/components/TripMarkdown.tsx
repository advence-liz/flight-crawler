import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import styles from './TripMarkdown.module.css';

const schema = { ...defaultSchema, protocols: { ...defaultSchema.protocols, href: ['http', 'https'] } };
function safeLink(href: string | undefined) {
  if (!href || !/^https?:\/\//i.test(href)) return undefined;
  try { const url = new URL(href); return url.username || url.password ? undefined : url.href; }
  catch { return undefined; }
}

/** Model text is untrusted. No raw HTML, automatic images or active partial links. */
export default function TripMarkdown({ text, partial = false }: { text: string; partial?: boolean }) {
  return <div className={styles.markdown}><ReactMarkdown skipHtml remarkPlugins={[remarkGfm]}
    rehypePlugins={[[rehypeSanitize, schema]]} components={{
      h1: ({ children }) => <h3>{children}</h3>,
      h2: ({ children }) => <h3>{children}</h3>,
      a: ({ href, children }) => !safeLink(href) || partial ? <span>{children}</span>
        : <a href={safeLink(href)} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{children}</a>,
      img: ({ alt }) => alt ? <span className={styles.imageNote}>[图片：{alt}]</span> : null,
      table: ({ children }) => <div className={styles.tableScroll} role="region" aria-label="回答表格" tabIndex={0}><table>{children}</table></div>,
    }}>{text}</ReactMarkdown></div>;
}
