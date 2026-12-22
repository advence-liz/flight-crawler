export type TripProcessOutcome = 'ok' | 'empty' | 'excluded' | 'unverified' | 'error';
export type TripProcessStep = {
  id: string;
  label: string;
  status: 'running' | 'completed' | 'failed';
  detail?: string;
  outcome?: TripProcessOutcome;
};

export function tripActiveStep(steps?: TripProcessStep[]) {
  return steps?.slice().reverse().find(step => step.status === 'running');
}
