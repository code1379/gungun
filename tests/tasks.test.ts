import { it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../apps/desktop/src/main/store";
import { TaskCenter, ConcurrencyGate } from "../apps/desktop/src/main/tasks";
import type { Task } from "../packages/domain/src/index";
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
it("失败任务可重新执行，并保留原失败记录", async () => {
  const path = mkdtempSync(join(tmpdir(), "gungun-task-retry-"));
  const store = new Store(join(path, "db"));
  const center = new TaskCenter(store, () => {}, 2);
  let attempts = 0;
  const createRun = () => async () => {
    attempts++;
    if (attempts === 1) throw new Error("temporary failure");
    return { retried: true };
  };
  try {
    const originalId = center.submit(
      "retryable deployment",
      "retry-vps",
      createRun(),
      "retry summary",
      createRun,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.get<Task>("tasks", originalId).state).toBe("failed");
    expect(center.canRetry(originalId)).toBe(true);

    const retryId = center.retry(originalId);
    expect(retryId).not.toBe(originalId);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(store.get<Task>("tasks", originalId).state).toBe("failed");
    expect(store.get<Task>("tasks", retryId).state).toBe("success");
    expect(store.get<Task>("tasks", retryId).output).toEqual({ retried: true });
    expect(center.canRetry(retryId)).toBe(false);
    expect(attempts).toBe(2);
  } finally {
    store.close();
    rmSync(path, { recursive: true, force: true });
  }
});

it("失败任务可重新执行，并保留原失败记录", async () => {
  const path = mkdtempSync(join(tmpdir(), "gungun-task-retry-"));
  const store = new Store(join(path, "db"));
  const center = new TaskCenter(store, () => {}, 2);
  let attempts = 0;
  const createRun = () => async () => {
    attempts++;
    if (attempts === 1) throw new Error("temporary failure");
    return { retried: true };
  };
  try {
    const originalId = center.submit(
      "retryable deployment",
      "retry-vps",
      createRun(),
      "retry summary",
      createRun,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.get<Task>("tasks", originalId).state).toBe("failed");
    expect(center.canRetry(originalId)).toBe(true);
    const retryId = center.retry(originalId);
    expect(retryId).not.toBe(originalId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.get<Task>("tasks", originalId).state).toBe("failed");
    expect(store.get<Task>("tasks", retryId).state).toBe("success");
    expect(store.get<Task>("tasks", retryId).output).toEqual({ retried: true });
    expect(center.canRetry(retryId)).toBe(false);
    expect(attempts).toBe(2);
  } finally {
    store.close();
    rmSync(path, { recursive: true, force: true });
  }
});

it("并行任务共用全局并发上限，失败也释放槽位", async () => {
  let active = 0,
    maximum = 0;
  const gate = new ConcurrencyGate(() => 3);
  await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) =>
      gate.run(async () => {
        active++;
        maximum = Math.max(active, maximum);
        try {
          await new Promise((r) => setTimeout(r, 3));
          if (i === 2) throw new Error("failed test");
        } finally {
          active--;
        }
      }),
    ),
  );
  expect(maximum).toBe(3);
  expect(active).toBe(0);
});
it("同 VPS 串行，不同 VPS 并行，并持久化实际任务输出", async () => {
  const path = mkdtempSync(join(tmpdir(), "gungun-tasks-"));
  const store = new Store(join(path, "db"));
  const first = deferred(),
    other = deferred(),
    secondStarted = deferred();
  const events: string[] = [];
  const center = new TaskCenter(store, () => {}, 4);
  try {
    const firstTask = center.submit("a1", "a", async (step) =>
      step("wait", async () => {
        events.push("a1");
        await first.promise;
        return { verified: true };
      }),
    );
    const second = center.submit("a2", "a", async () => {
      events.push("a2");
      secondStarted.resolve();
    });
    center.submit("b1", "b", async () => {
      events.push("b1");
      other.resolve();
    });
    await other.promise;
    expect(events).toEqual(["a1", "b1"]);
    center.report(firstTask, 5, 10);
    expect(store.get<Task>("tasks", firstTask).progress).toBeGreaterThan(0);
    first.resolve();
    await secondStarted.promise;
    await new Promise((r) => setTimeout(r, 10));
    expect(store.get<Task>("tasks", second).state).toBe("success");
    expect(
      store.all<Task>("tasks").find((t) => t.type === "a1")?.output,
    ).toEqual({ verified: true });
  } finally {
    store.close();
    rmSync(path, { recursive: true, force: true });
  }
});

it("任务步骤持续保存文件传输百分比和字节数", async () => {
  const path = mkdtempSync(join(tmpdir(), "gungun-transfer-"));
  const store = new Store(join(path, "db"));
  const center = new TaskCenter(store, () => {}, 2);
  const waiting = deferred();
  const release = deferred();
  try {
    const id = center.submit("upload", "vps-upload", async (step) =>
      step("上传 fq", async (reportTransfer) => {
        reportTransfer(512, 1024);
        waiting.resolve();
        await release.promise;
      }),
    );
    await waiting.promise;
    const task = store.get<Task>("tasks", id);
    expect(task.steps[0].transfer).toEqual({
      transferred: 512,
      total: 1024,
      percent: 50,
    });
    expect(task.progress).toBeGreaterThan(0);
    release.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(store.get<Task>("tasks", id).steps[0].transfer?.percent).toBe(100);
  } finally {
    release.resolve();
    store.close();
    rmSync(path, { recursive: true, force: true });
  }
});


it("排队中的任务可以立即取消且不会执行", async () => {
  const path = mkdtempSync(join(tmpdir(), "gungun-task-cancel-"));
  const store = new Store(join(path, "db"));
  const center = new TaskCenter(store, () => {}, 1);
  const blocker = deferred();
  let secondRan = false;
  try {
    center.submit("blocker", "same-vps", async () => blocker.promise);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const queued = center.submit("queued", "same-vps", async () => {
      secondRan = true;
    });
    expect(center.cancel(queued)).toBe(true);
    expect(store.get<Task>("tasks", queued).state).toBe("cancelled");
    blocker.resolve();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(secondRan).toBe(false);
  } finally {
    blocker.resolve();
    store.close();
    rmSync(path, { recursive: true, force: true });
  }
});

it("运行中的任务收到 AbortSignal 并标记为已取消", async () => {
  const path = mkdtempSync(join(tmpdir(), "gungun-task-abort-"));
  const store = new Store(join(path, "db"));
  const center = new TaskCenter(store, () => {}, 1);
  const started = deferred();
  const cancelled = deferred();
  try {
    const id = center.submit("abortable", "abort-vps", async (_step, signal) => {
      started.resolve();
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      cancelled.resolve();
    });
    await started.promise;
    expect(center.cancel(id)).toBe(true);
    await cancelled.promise;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(store.get<Task>("tasks", id).state).toBe("cancelled");
  } finally {
    store.close();
    rmSync(path, { recursive: true, force: true });
  }
});


it("submit 返回任务 ID 后才执行任务体，允许安全引用任务 ID", async () => {
  const path = mkdtempSync(join(tmpdir(), "gungun-task-id-order-"));
  const store = new Store(join(path, "db"));
  const center = new TaskCenter(store, () => {}, 1);
  let observedId = "";
  try {
    const taskId = center.submit("deferred task start", null, async () => {
      observedId = taskId;
      return { taskId };
    });
    expect(observedId).toBe("");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(observedId).toBe(taskId);
    expect(store.get<Task>("tasks", taskId).state).toBe("success");
    expect(store.get<Task>("tasks", taskId).output).toEqual({ taskId });
  } finally {
    store.close();
    rmSync(path, { recursive: true, force: true });
  }
});
