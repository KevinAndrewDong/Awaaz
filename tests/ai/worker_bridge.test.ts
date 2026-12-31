import { describe, expect, it, vi } from 'vitest';
import {
  AIWorkerBridge,
  type AIWorkerRequest,
  type AIWorkerResponse,
} from '../../src/shared/workers/aiWorkerBridge';

class TestWorker extends EventTarget {
  postMessage = vi.fn((message: AIWorkerRequest<string>) => {
    structuredClone(message);
  });
  terminate = vi.fn();

  reply(data: AIWorkerResponse<number>) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

function setup() {
  const worker = new TestWorker();
  const bridge = new AIWorkerBridge<string, number>(worker as unknown as Worker);
  return { worker, bridge };
}

describe('AIWorkerBridge', () => {
  it('routes interleaved progress and results by task ID', async () => {
    const { worker, bridge } = setup();
    const progress = vi.fn();
    const first = bridge.runTask('transcribe', { onProgress: progress });
    const second = bridge.runTask('speak');
    const [[a], [b]] = worker.postMessage.mock.calls;
    expect(a).toMatchObject({ type: 'run', payload: 'transcribe' });
    expect(b.id).not.toBe(a.id);

    worker.reply({ id: b.id, type: 'progress', progress: 20 });
    worker.reply({ id: a.id, type: 'progress', progress: 50 });
    worker.reply({ id: b.id, type: 'result', result: 2 });
    worker.reply({ id: a.id, type: 'result', result: 1 });
    worker.reply({ id: a.id, type: 'progress', progress: 100 });

    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(progress.mock.calls).toEqual([[50]]);
  });

  it('cancels only the aborted task and ignores late replies', async () => {
    const { worker, bridge } = setup();
    const controller = new AbortController();
    const onProgress = vi.fn(() => controller.abort());
    const task = bridge.runTask('slow', { signal: controller.signal, onProgress });
    const other = bridge.runTask('fast');
    const [[{ id }], [b]] = worker.postMessage.mock.calls;

    worker.reply({ id, type: 'progress', progress: 25 });
    await expect(task).rejects.toMatchObject({ name: 'AbortError' });
    expect(worker.postMessage).toHaveBeenLastCalledWith({ id, type: 'cancel' });
    worker.reply({ id, type: 'progress', progress: 50 });
    worker.reply({ id, type: 'result', result: -1 });
    worker.reply({ id: b.id, type: 'result', result: 7 });
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(await other).toBe(7);
  });

  it('skips a pre-aborted task and preserves the abort reason', async () => {
    const { worker, bridge } = setup();
    const reason = new Error('superseded');
    await expect(bridge.runTask('old', { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(worker.postMessage).not.toHaveBeenCalled();
  });

  it('releases abort listeners after normal replies and task errors', async () => {
    const { worker, bridge } = setup();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const ok = bridge.runTask('ok', { signal: controller.signal });
    const bad = bridge.runTask('bad', { signal: controller.signal });
    const [[a], [b]] = worker.postMessage.mock.calls;
    worker.reply({ id: b.id, type: 'error', error: 'unsupported input' });
    worker.reply({ id: a.id, type: 'result', result: 0 });
    await expect(bad).rejects.toThrow('unsupported input');
    expect(await ok).toBe(0);
    expect(remove).toHaveBeenCalledTimes(2);
    controller.abort();
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
  });

  it('cleans up when posting fails synchronously', async () => {
    const { worker, bridge } = setup();
    const signal = new AbortController().signal;
    const remove = vi.spyOn(signal, 'removeEventListener');
    const reason = new DOMException('cannot clone payload', 'DataCloneError');
    worker.postMessage.mockImplementationOnce(() => { throw reason; });
    await expect(bridge.runTask('invalid', { signal })).rejects.toBe(reason);
    expect(remove).toHaveBeenCalledOnce();
  });

  it('cancels a task if its progress handler throws', async () => {
    const { worker, bridge } = setup();
    const reason = new Error('cannot update progress');
    const task = bridge.runTask('work', { onProgress: () => { throw reason; } });
    const [[{ id }]] = worker.postMessage.mock.calls;
    worker.reply({ id, type: 'progress', progress: 5 });
    await expect(task).rejects.toBe(reason);
    expect(worker.postMessage).toHaveBeenLastCalledWith({ id, type: 'cancel' });
  });

  it.each(['terminate', 'error', 'messageerror'])('releases every pending task on %s', async event => {
    const { worker, bridge } = setup();
    const signal = new AbortController().signal;
    const remove = vi.spyOn(signal, 'removeEventListener');
    const results = Promise.allSettled([
      bridge.runTask('one', { signal }),
      bridge.runTask('two', { signal }),
    ]);

    if (event === 'terminate') bridge.terminate();
    else worker.dispatchEvent(new Event(event));
    expect((await results).map(x => x.status)).toEqual(['rejected', 'rejected']);
    expect(remove).toHaveBeenCalledTimes(2);
    await expect(bridge.runTask('late')).rejects.toThrow();
    bridge.terminate();
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
  });
});
