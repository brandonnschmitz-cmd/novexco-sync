// In-process scheduler: checks once a minute whether a scheduled run is due.
// Respects pause, skips if another run is in progress, never overlaps itself.

export const ALLOWED_INTERVALS = [1, 2, 4, 6, 12, 24];

export function nextRunAt(settings, state, now = Date.now()) {
  if (settings.schedule?.mode !== 'interval' || settings.paused) return null;
  const hours = ALLOWED_INTERVALS.includes(settings.schedule.everyHours) ? settings.schedule.everyHours : 4;
  const last = state.lastScheduledRunAt ? Date.parse(state.lastScheduledRunAt) : null;
  return last ? Math.max(now, last + hours * 3600_000) : now;
}

export function startScheduler(service, { tickMs = 60_000, log = () => {}, setStateKey } = {}) {
  let busy = false;
  const tick = async () => {
    if (busy || service.running) return;
    busy = true;
    try {
      const settings = await service.settings();
      const state = await service.state();
      const due = nextRunAt(settings, state);
      if (due === null || due > Date.now()) return;
      await setStateKey({ lastScheduledRunAt: new Date().toISOString() });
      const r = await service.scheduledRun();
      log({ level: 'info', msg: 'scheduled run', ...r });
    } catch (e) {
      log({ level: 'error', msg: 'scheduled run failed', error: e.message });
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, tickMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer), tick };
}
