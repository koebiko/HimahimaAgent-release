// One coordinator owns dispatch and persistence; workers own their resources.
// Set by an executor that verified the scene itself after a false safeToContinue
// verdict (experiment-group's resource check). Symbol keys never reach reports.
export const CONTINUE_AFTER_FAILURE = Symbol('continueAfterFailure');
export function serialized() {
  let tail = Promise.resolve();
  return work => { tail = tail.catch(() => {}).then(work); return tail; };
}

export async function runBatch(rows, { concurrency = 1, signal, execute, onResult = async () => {} }) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 3) throw new Error('invalid_concurrency');
  const stop = new AbortController();
  const cancel = () => stop.abort(signal?.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  let cursor = 0, failure;
  const results = [], persist = serialized();
  const worker = async slot => {
    while (!stop.signal.aborted && cursor < rows.length) {
      const row = rows[cursor++];
      try {
        const result = await execute(row, slot, stop.signal);
        results.push(result);
        if (result.safeToContinue !== true && result[CONTINUE_AFTER_FAILURE] !== true) stop.abort('unsafe_cleanup');
        await persist(() => onResult(result, row, slot));
      } catch (error) { failure ??= error; stop.abort('batch_failed'); }
    }
  };
  try { await Promise.all(Array.from({ length: concurrency }, (_, slot) => worker(slot))); }
  finally { signal?.removeEventListener('abort', cancel); }
  if (failure) throw failure;
  return { results, stopped: stop.signal.aborted, dispatched: cursor };
}
