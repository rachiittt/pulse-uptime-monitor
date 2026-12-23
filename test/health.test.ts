import { describe, expect, it } from 'vitest';
import { formatDuration, formatUptime } from '../shared/format.js';
import { nextHealth, type HealthState } from '../server/health.js';

const fresh: HealthState = { status: 'pending', consecutiveFailures: 0 };

describe('nextHealth (incident state machine)', () => {
  it('marks a new monitor up on its first success without an incident', () => {
    expect(nextHealth(fresh, true, 2)).toEqual({ state: { status: 'up', consecutiveFailures: 0 }, transition: null });
  });

  it('does not open an incident on a single blip below the threshold', () => {
    const up: HealthState = { status: 'up', consecutiveFailures: 0 };
    const r = nextHealth(up, false, 3);
    expect(r.transition).toBeNull();
    expect(r.state).toEqual({ status: 'up', consecutiveFailures: 1 });
  });

  it('opens exactly one incident when failures reach the threshold', () => {
    let s: HealthState = { status: 'up', consecutiveFailures: 0 };
    const transitions = [];
    for (let i = 0; i < 6; i++) {
      const r = nextHealth(s, false, 3);
      transitions.push(r.transition);
      s = r.state;
    }
    expect(transitions).toEqual([null, null, 'opened', null, null, null]);
    expect(s).toEqual({ status: 'down', consecutiveFailures: 6 });
  });

  it('resolves on the first success after being down', () => {
    const r = nextHealth({ status: 'down', consecutiveFailures: 4 }, true, 2);
    expect(r).toEqual({ state: { status: 'up', consecutiveFailures: 0 }, transition: 'resolved' });
  });

  it('a pending monitor that keeps failing goes down', () => {
    const a = nextHealth(fresh, false, 2);
    expect(a.state.status).toBe('pending');
    expect(nextHealth(a.state, false, 2).transition).toBe('opened');
  });

  it('threshold 1 pages on the first failure; invalid thresholds behave like 1', () => {
    expect(nextHealth(fresh, false, 1).transition).toBe('opened');
    expect(nextHealth(fresh, false, 0).transition).toBe('opened');
  });

  it('a success resets the failure streak', () => {
    let s = nextHealth({ status: 'up', consecutiveFailures: 0 }, false, 3).state;
    s = nextHealth(s, false, 3).state;
    s = nextHealth(s, true, 3).state;
    expect(nextHealth(s, false, 3).transition).toBeNull();
  });
});

describe('formatting', () => {
  it('formats durations with two significant units', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(45_000)).toBe('45s');
    expect(formatDuration(12 * 60_000 + 5_000)).toBe('12m 5s');
    expect(formatDuration(3 * 86_400_000 + 4 * 3_600_000 + 59_000)).toBe('3d 4h');
    expect(formatDuration(3_600_000 + 30_000)).toBe('1h 30s');
  });

  it('never rounds an imperfect uptime up to 100%', () => {
    expect(formatUptime(1)).toBe('100%');
    expect(formatUptime(0.99999)).toBe('99.99%');
    expect(formatUptime(0.5)).toBe('50.00%');
    expect(formatUptime(null)).toBe('—');
  });
});
