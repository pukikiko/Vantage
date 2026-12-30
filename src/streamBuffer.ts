// Read-ahead buffer for proxied live media bodies.
//
// Streaming straight from upstream to a slow player propagates backpressure all
// the way to the origin/CDN; some IPTV origins time out slow readers and the
// player then stalls. This wrapper keeps reading ahead into a bounded,
// content-sized queue (small for tiny chunks, up to the segment size / cap for
// normal HLS segments) so upstream finishes promptly and the player drains from
// memory at its own pace.

export const READ_AHEAD_MIN_BYTES = 128 * 1024;
export const READ_AHEAD_DEFAULT_BYTES = 512 * 1024;
export const READ_AHEAD_MAX_BYTES = 4 * 1024 * 1024;

/** Size the read-ahead buffer from the response's declared length. */
export function readAheadLimitFor(contentLength: string | null | undefined): number {
  const declared = Number(contentLength);
  if (!Number.isFinite(declared) || declared <= 0) return READ_AHEAD_DEFAULT_BYTES;
  return Math.min(Math.max(Math.ceil(declared), READ_AHEAD_MIN_BYTES), READ_AHEAD_MAX_BYTES);
}

export interface ReadAheadOptions {
  limitBytes?: number;
}

/**
 * Wrap a source stream with a bounded async read-ahead queue. Pull-based
 * consumers still receive chunks as soon as they are available, while the
 * upstream reader continues filling the buffer up to `limitBytes`.
 */
export function readAheadStream(
  source: ReadableStream<Uint8Array>,
  options: ReadAheadOptions = {},
): ReadableStream<Uint8Array> {
  const limitBytes = Math.max(1, Math.floor(options.limitBytes ?? READ_AHEAD_DEFAULT_BYTES));
  const reader = source.getReader();
  const queue: Uint8Array[] = [];
  let queuedBytes = 0;
  let done = false;
  let failure: unknown = null;
  let pumping = false;
  let cancelled = false;
  let wake: (() => void) | null = null;

  const notify = () => {
    const current = wake;
    wake = null;
    current?.();
  };

  const pump = async (): Promise<void> => {
    if (pumping || cancelled || done || failure) return;
    pumping = true;
    try {
      while (!cancelled && !done && !failure && queuedBytes < limitBytes) {
        const step = await reader.read();
        if (cancelled) break;
        if (step.done) {
          done = true;
          notify();
          break;
        }
        if (step.value && step.value.byteLength > 0) {
          queue.push(step.value);
          queuedBytes += step.value.byteLength;
          notify();
        }
      }
    } catch (error) {
      failure = error;
      notify();
    } finally {
      pumping = false;
    }
  };

  const waitForChange = (): Promise<void> =>
    new Promise<void>((resolve) => {
      wake = resolve;
    });

  return new ReadableStream<Uint8Array>({
    start() {
      void pump();
    },
    async pull(controller) {
      while (queue.length === 0 && !done && !failure && !cancelled) {
        void pump();
        await waitForChange();
      }
      if (queue.length > 0) {
        const chunk = queue.shift()!;
        queuedBytes -= chunk.byteLength;
        controller.enqueue(chunk);
        void pump();
        return;
      }
      if (failure) {
        controller.error(failure);
        return;
      }
      controller.close();
    },
    cancel(reason) {
      cancelled = true;
      notify();
      return reader.cancel(reason).catch(() => undefined);
    },
  });
}
