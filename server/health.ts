import type { HealthStatus } from '../shared/types.js';

export interface HealthState {
  status: HealthStatus;
  consecutiveFailures: number;
}

export type Transition = 'opened' | 'resolved' | null;

/**
 * The incident state machine, kept pure so every edge case is unit-testable.
 *
 *   pending/up --(failures >= threshold)--> down   [incident opened]
 *   down       --(one success)-----------> up      [incident resolved]
 *
 * A single failed check never pages anyone: the monitor must fail
 * `threshold` times in a row. That filters out network blips (flapping).
 */
export function nextHealth(state: HealthState, ok: boolean, threshold: number): { state: HealthState; transition: Transition } {
  if (ok) {
    return {
      state: { status: 'up', consecutiveFailures: 0 },
      transition: state.status === 'down' ? 'resolved' : null,
    };
  }
  const consecutiveFailures = state.consecutiveFailures + 1;
  if (state.status !== 'down' && consecutiveFailures >= Math.max(1, threshold)) {
    return { state: { status: 'down', consecutiveFailures }, transition: 'opened' };
  }
  return { state: { status: state.status, consecutiveFailures }, transition: null };
}
