import styles from './TripToolActivity.module.css';
import type { TripProcessStep } from '../utils/trip-process';

function resultLabel(step: TripProcessStep) {
  if (step.status === 'running') return '执行中';
  if (step.status === 'failed' || step.outcome === 'error') return '未完成';
  if (step.outcome === 'excluded') return '已排除';
  if (step.outcome === 'unverified') return '未核验';
  if (step.outcome === 'empty') return '无结果';
  return '已完成';
}

export default function TripToolActivity({ steps, complete = false }: { steps: TripProcessStep[]; complete?: boolean }) {
  if (!steps.length) return null;
  const failed = steps.some(step => step.status === 'failed');
  const running = steps.some(step => step.status === 'running');
  return <details className={styles.activity} open={running || failed}>
    <summary>处理过程 · {failed ? '未完成' : running ? '正在执行' : '阶段结束'}</summary>
    <ul>{steps.map(step => <li key={step.id} data-status={step.status} data-outcome={step.outcome}>
      <span className={styles.stepMain}><span>{step.label}</span>{step.detail && <small className={styles.detail}>{step.detail}</small>}</span>
      <small>{resultLabel(step)}</small>
    </li>)}</ul>
    {complete && <p>处理结束不代表行程已保存，请以行程面板的保存回执为准。</p>}
  </details>;
}
