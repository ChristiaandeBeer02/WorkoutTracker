import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { finishRestAlert, restFinishPlan } from "../src/restAlert.ts";

test("a visible page owns the rest alert and cancels the worker", () => {
  assert.deepEqual(restFinishPlan("visible", false), { alertFromPage: true, cancelWorker: true });
});

test("a hidden page leaves the rest alert to the worker", () => {
  assert.deepEqual(restFinishPlan("hidden", false), { alertFromPage: false, cancelWorker: false });
  assert.deepEqual(restFinishPlan("prerender", false), { alertFromPage: false, cancelWorker: false });
});

test("opening the page after the rest ended does not alert again", () => {
  assert.deepEqual(restFinishPlan("visible", true), { alertFromPage: false, cancelWorker: false });
});

type RestClient = {
  visibilityState: string;
  url: string;
  focus?: () => Promise<void>;
};

function loadRestWorker() {
  const notifications: { title: string; options: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const clients: RestClient[] = [];
  const listeners = new Map<string, (event: Record<string, unknown>) => void>();
  const clock = { now: 1_000_000 };
  let nextId = 1;
  const timers: { id: number; at: number; fn: () => void; cleared: boolean }[] = [];
  function expectWindowQuery(query: { type?: string; includeUncontrolled?: boolean }) {
    assert.equal(query?.type, "window");
    assert.equal(query?.includeUncontrolled, true);
  }

  let matchAll = async (query: { type?: string; includeUncontrolled?: boolean }) => {
    expectWindowQuery(query);
    return clients.map((client) => ({ ...client }));
  };

  const self = {
    registration: {
      scope: "https://example.com/WorkoutTracker/",
      showNotification: async (title: string, options: Record<string, unknown>) => {
        notifications.push({ title, options });
      },
    },
    clients: {
      matchAll: (query: { type?: string; includeUncontrolled?: boolean }) => matchAll(query),
      openWindow: async (url: string) => {
        opened.push(url);
      },
    },
    addEventListener(type: string, fn: (event: Record<string, unknown>) => void) {
      listeners.set(type, fn);
    },
  };

  const sandbox = {
    self,
    Promise,
    Date: { now: () => clock.now },
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      timers.push({ id, at: clock.now + ms, fn, cleared: false });
      return id;
    },
    clearTimeout(id: number) {
      const timer = timers.find((item) => item.id === id);
      if (timer) timer.cleared = true;
    },
  };

  runInContext(readFileSync(new URL("../public/rest-sw.js", import.meta.url), "utf8"), createContext(sandbox), {
    filename: "rest-sw.js",
  });

  let armed: Promise<unknown> = Promise.resolve();

  function post(data: { type: string; action: string; endAt?: number }) {
    listeners.get("message")?.({
      data,
      waitUntil(promise: Promise<unknown>) {
        armed = promise;
      },
    });
  }

  return {
    notifications,
    opened,
    clients,
    get now() {
      return clock.now;
    },
    holdMatchAll() {
      let release: (rows: RestClient[]) => void = () => {};
      const gate = new Promise<RestClient[]>((resolve) => {
        release = resolve;
      });
      matchAll = async (query) => {
        expectWindowQuery(query);
        return gate;
      };
      return (rows: RestClient[]) => release(rows);
    },
    start(endAt: number) {
      post({ type: "rest-timer", action: "start", endAt });
    },
    cancel() {
      post({ type: "rest-timer", action: "cancel" });
    },
    async advance(ms: number) {
      clock.now += ms;
      for (;;) {
        const next = timers
          .filter((timer) => !timer.cleared && timer.at <= clock.now)
          .sort((a, b) => a.at - b.at)[0];
        if (!next) return;
        next.cleared = true;
        const done = armed;
        next.fn();
        await done;
      }
    },
    click() {
      let waited: Promise<unknown> = Promise.resolve();
      const notification = { close() {} };
      listeners.get("notificationclick")?.({
        notification,
        waitUntil(promise: Promise<unknown>) {
          waited = promise;
        },
      });
      return waited;
    },
  };
}

test("the worker notifies once when no window is visible", async () => {
  const worker = loadRestWorker();
  worker.clients.push({ visibilityState: "hidden", url: "https://example.com/WorkoutTracker/" });
  worker.start(worker.now + 1000);
  await worker.advance(999);
  assert.equal(worker.notifications.length, 0);
  await worker.advance(1);
  assert.equal(worker.notifications.length, 1);
  assert.equal(worker.notifications[0]?.title, "Rest finished");
  assert.equal(worker.notifications[0]?.options.body, "Time for the next set.");
  assert.equal(worker.notifications[0]?.options.tag, "workout-rest");
  await worker.advance(10_000);
  assert.equal(worker.notifications.length, 1);
});

test("the worker stays quiet when any window is visible", async () => {
  const worker = loadRestWorker();
  worker.clients.push(
    { visibilityState: "hidden", url: "https://example.com/WorkoutTracker/" },
    { visibilityState: "visible", url: "https://example.com/WorkoutTracker/" },
  );
  worker.start(worker.now + 500);
  await worker.advance(500);
  assert.equal(worker.notifications.length, 0);
});

test("a visible page and the worker do not both alert", async () => {
  const plan = restFinishPlan("visible", false);
  const worker = loadRestWorker();
  worker.clients.push({ visibilityState: "visible", url: "https://example.com/WorkoutTracker/" });
  worker.start(worker.now + 500);
  await worker.advance(500);
  const alerts = (plan.alertFromPage ? 1 : 0) + worker.notifications.length;
  assert.equal(alerts, 1);
  assert.equal(plan.cancelWorker, true);
});

test("a hidden page leaves exactly one alert to the worker", async () => {
  const plan = restFinishPlan("hidden", false);
  const worker = loadRestWorker();
  worker.start(worker.now + 500);
  await worker.advance(500);
  const alerts = (plan.alertFromPage ? 1 : 0) + worker.notifications.length;
  assert.equal(alerts, 1);
  assert.equal(plan.alertFromPage, false);
});

test("cancel drops a pending worker alert", async () => {
  const worker = loadRestWorker();
  worker.start(worker.now + 1000);
  worker.cancel();
  await worker.advance(1000);
  assert.equal(worker.notifications.length, 0);
});

test("a new countdown cancels the previous worker alert", async () => {
  const worker = loadRestWorker();
  const firstEnd = worker.now + 1000;
  worker.start(firstEnd);
  worker.start(worker.now + 5000);
  await worker.advance(1000);
  assert.equal(worker.notifications.length, 0);
  await worker.advance(4000);
  assert.equal(worker.notifications.length, 1);
  await worker.advance(5000);
  assert.equal(worker.notifications.length, 1);
});

test("two starts for one rest do not schedule two worker alerts", async () => {
  const worker = loadRestWorker();
  const endAt = worker.now + 800;
  worker.start(endAt);
  worker.start(endAt);
  await worker.advance(800);
  assert.equal(worker.notifications.length, 1);
});

test("a cancel during the visibility check stops a stale worker alert", async () => {
  const worker = loadRestWorker();
  const release = worker.holdMatchAll();
  worker.start(worker.now + 100);
  const pending = worker.advance(100);
  worker.cancel();
  release([]);
  await pending;
  assert.equal(worker.notifications.length, 0);
});

test("a notification click focuses a window in scope", async () => {
  const worker = loadRestWorker();
  let focused = 0;
  worker.clients.push({
    visibilityState: "hidden",
    url: "https://example.com/WorkoutTracker/",
    focus: async () => {
      focused += 1;
    },
  });
  await worker.click();
  assert.equal(focused, 1);
  assert.equal(worker.opened.length, 0);
});

test("a notification click opens the scope when no window is open", async () => {
  const worker = loadRestWorker();
  await worker.click();
  assert.deepEqual(worker.opened, ["https://example.com/WorkoutTracker/"]);
});

const counts = { beeps: 0, vibrates: 0 };
const shown: { title: string; options: NotificationOptions }[] = [];
let permission: NotificationPermission = "granted";
let registration: ServiceWorkerRegistration | null = null;
let failNotification = false;

function installAlertDom() {
  counts.beeps = 0;
  counts.vibrates = 0;
  shown.length = 0;
  permission = "granted";
  failNotification = false;
  registration = {
    showNotification: async (title: string, options?: NotificationOptions) => {
      if (failNotification) throw new Error("notification failed");
      shown.push({ title, options: options ?? {} });
    },
    active: null,
  } as unknown as ServiceWorkerRegistration;

  class FakeAudio {
    currentTime = 0;
    destination = {};
    resume() {
      return Promise.resolve();
    }
    createOscillator() {
      const gain = {
        connect(node: unknown) {
          return node;
        },
      };
      return {
        type: "sine",
        frequency: { value: 0 },
        connect() {
          return gain;
        },
        start() {
          counts.beeps += 1;
        },
        stop() {},
      };
    }
    createGain() {
      return {
        gain: {
          setValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect(node: unknown) {
          return node;
        },
      };
    }
  }

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      AudioContext: FakeAudio,
      Notification: {
        get permission() {
          return permission;
        },
      },
      setTimeout(fn: () => void, ms?: number) {
        const id = setTimeout(fn, ms);
        id.unref();
        return id;
      },
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      vibrate(pattern: number[]) {
        counts.vibrates += 1;
        assert.deepEqual(pattern, [200, 100, 200, 100, 200]);
      },
      serviceWorker: {
        get ready() {
          return Promise.resolve(registration);
        },
      },
    },
  });
}

test("the page alert is one beep, one vibration, and at most one notification", async () => {
  installAlertDom();
  await finishRestAlert();
  assert.equal(counts.vibrates, 1);
  assert.equal(counts.beeps, 1);
  assert.equal(shown.length, 1);
  assert.equal(shown[0]?.title, "Rest finished");
  assert.equal(shown[0]?.options.body, "Time for the next set.");
  assert.equal(shown[0]?.options.tag, "workout-rest");

  installAlertDom();
  failNotification = true;
  await finishRestAlert();
  assert.equal(counts.vibrates, 1);
  assert.equal(counts.beeps, 1);
  assert.equal(shown.length, 0);

  installAlertDom();
  permission = "denied";
  await finishRestAlert();
  assert.equal(counts.vibrates, 1);
  assert.equal(counts.beeps, 1);
  assert.equal(shown.length, 0);
});
