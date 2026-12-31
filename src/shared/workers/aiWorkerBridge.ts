export type AIWorkerRequest<Input> =
  | { type: 'run'; id: number; payload: Input }
  | { type: 'cancel'; id: number };

export type AIWorkerResponse<Output> =
  | { type: 'progress'; id: number; progress: number }
  | { type: 'result'; id: number; result: Output }
  | { type: 'error'; id: number; error: string };

interface TaskOptions {
  signal?: AbortSignal;
  onProgress?: (percent: number) => void;
}

interface PendingTask<Output> {
  resolve: (result: Output) => void;
  reject: (reason: unknown) => void;
  onProgress?: TaskOptions['onProgress'];
  cleanup: () => void;
}

/**
 * Owns one dedicated worker. Shut it down via bridge.terminate(), since
 * Worker.terminate() itself does not dispatch a close event. Cancellation
 * settles the caller immediately; the worker must cooperate to stop its work.
 */
export class AIWorkerBridge<Input, Output> {
  private nextId = 0;
  private pending = new Map<number, PendingTask<Output>>();
  private closed = false;

  constructor(private readonly worker: Worker) {
    worker.addEventListener('message', this.onMessage);
    worker.addEventListener('error', this.onFailure);
    worker.addEventListener('messageerror', this.onFailure);
  }

  runTask(payload: Input, { signal, onProgress }: TaskOptions = {}): Promise<Output> {
    if (this.closed) return Promise.reject(new Error('AI worker has terminated'));
    if (signal?.aborted) return Promise.reject(signal.reason);

    const id = ++this.nextId;
    return new Promise<Output>((resolve, reject) => {
      const abort = () => this.cancel(id, signal?.reason);
      this.pending.set(id, {
        resolve, reject, onProgress,
        cleanup: () => signal?.removeEventListener('abort', abort),
      });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.worker.postMessage({ type: 'run', id, payload } satisfies AIWorkerRequest<Input>);
      } catch (error) {
        this.take(id)?.reject(error);
      }
    });
  }

  private take(id: number) {
    const task = this.pending.get(id);
    this.pending.delete(id);
    task?.cleanup();
    return task;
  }

  private cancel(id: number, reason: unknown) {
    const task = this.take(id);
    if (!task) return;
    task.reject(reason);
    try {
      this.worker.postMessage({ type: 'cancel', id } satisfies AIWorkerRequest<Input>);
    } catch {
      // The task is already settled even if the worker cannot be notified.
    }
  }

  private onMessage = ({ data }: MessageEvent<AIWorkerResponse<Output>>) => {
    if (!data) return;
    const { id } = data;
    switch (data.type) {
      case 'progress':
        try {
          this.pending.get(id)?.onProgress?.(data.progress);
        } catch (error) {
          this.cancel(id, error);
        }
        break;
      case 'result':
        this.take(id)?.resolve(data.result);
        break;
      case 'error':
        this.take(id)?.reject(new Error(data.error));
        break;
    }
  };

  private onFailure = (event: Event) => {
    const message = 'message' in event ? String(event.message) : 'AI worker message failed';
    this.close(new Error(message));
  };

  terminate() {
    this.close(new DOMException('AI worker terminated', 'AbortError'));
  }

  private close(reason: Error) {
    if (this.closed) return;
    this.closed = true;
    this.worker.removeEventListener('message', this.onMessage);
    this.worker.removeEventListener('error', this.onFailure);
    this.worker.removeEventListener('messageerror', this.onFailure);
    this.worker.terminate();
    for (const id of this.pending.keys()) this.take(id)?.reject(reason);
  }
}
