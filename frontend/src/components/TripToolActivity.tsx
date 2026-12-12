import styles from './TripToolActivity.module.css';

export type TripProcessStep = { id: string; label: string; status: 'running' | 'completed' | 'failed' };
export default function TripToolActivity({ steps, complete = false }: { steps: TripProcessStep[]; complete?: boolean }) {
  if (!steps.length) return null;
  const failed = steps.some(step => step.status === 'failed');
  const running = steps.some(step => step.status === 'running');
  return <details className={styles.activity} open={running || failed}>
    <summary>处理过程 · {failed ? '未完成' : running ? '正在执行' : '阶段结束'}</summary>
    <ul>{steps.map(step => <li key={step.id}><span>{step.label}</span><small>{step.status === 'running' ? '执行中' : step.status === 'failed' ? '未完成' : '阶段结束'}</small></li>)}</ul>
    {complete && <p>处理结束不代表行程已保存，请以行程面板的保存回执为准。</p>}
  </details>;
}
