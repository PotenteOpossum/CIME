// State belongs to this polling instance, not to a render captured by a timer.
export function createQualityPolling({ request, statisticsUrl, onData, onError, onLoading,
  schedule = setInterval, cancel = clearInterval, later = setTimeout, cancelLater = clearTimeout,
  runningInterval = 4000 }) {
  let disposed = false;
  // AI metrics run as server-side jobs; while one runs, results are fetched every few
  // seconds until it finishes.
  let followUp = null;
  let hasStats = false;
  let lastMessageCount = null;
  let pending = null;
  const controller = new AbortController();

  function refresh(force = false, compute = null) {
    if (disposed) return Promise.resolve();
    if (pending) return compute ? pending.then(() => refresh(force, compute)) : pending;
    pending = Promise.resolve().then(async () => {
      if (disposed) return;
      if (force || !hasStats) onLoading(true);
      try {
        let count = null;
        try {
          const data = await request('/admin/decision-process/message-count', { signal: controller.signal });
          if (Number.isFinite(data?.count)) count = data.count;
        } catch (error) {
          if (controller.signal.aborted) return;
        }
        if (disposed) return;
        const changed = count !== null && (lastMessageCount === null || count < lastMessageCount || count - lastMessageCount >= 5);
        if (force || !hasStats || changed) {
          const data = await request(compute ? `${statisticsUrl}${statisticsUrl.includes("?") ? "&" : "?"}compute=${encodeURIComponent(compute)}` : statisticsUrl, { signal: controller.signal });
          if (disposed) return;
          hasStats = true;
          lastMessageCount = count;
          onData(data);
          onError(data.analysisError || null);
          if (followUp) cancelLater(followUp);
          followUp = Object.values(data.analysisRunning || {}).some(Boolean)
            ? later(() => {
                followUp = null;
                refresh(true);
              }, runningInterval)
            : null;
        }
      } catch (error) {
        if (!disposed) onError(error.message || 'Failed to fetch statistics');
      } finally {
        if (!disposed) onLoading(false);
      }
    }).finally(() => { pending = null; });
    return pending;
  }

  const interval = schedule(() => refresh(), 15000);
  refresh(true);
  return {
    refresh,
    dispose() {
      disposed = true;
      cancel(interval);
      if (followUp) cancelLater(followUp);
      controller.abort();
    }
  };
}
