import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createActor, fromPromise } from "xstate";
import { ListenError } from "../../src/listen/contract";
import {
  LOAD_TIMEOUT_MS, MIC_ANSWER_MS, PREPARE_AHEAD_S, STALL_MS, listenMachine, listenProgress, type ListenInput,
} from "../../src/state-machines/ListenMachine";

let done: string[];
let prepare: (index: number) => Promise<string>;
beforeEach(() => { vi.useFakeTimers(); done = []; prepare = async index => `url-${index}`; });
afterEach(() => { vi.useRealTimers(); });

const flush = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
function start(input: Partial<ListenInput> = {}) {
  const note = (name: string) => () => { done.push(name); };
  const actor = createActor(listenMachine.provide({
    actors: { prepare: fromPromise(({ input }) => prepare(input)) },
    actions: {
      watchMic: note("watch"), unwatchMic: note("unwatch"), resumePlayback: note("resume"), pausePlayback: note("pause"),
      stopPlayback: note("stop"), askToSignIn: note("signIn"),
      startPlayback: (_, { url, speed }) => { done.push(`start ${url} ${speed}`); },
      applySpeed: (_, speed) => { done.push(`speed ${speed}`); },
      prepareNext: (_, index) => { done.push(`next ${index}`); },
    },
  }), { input: { estimates: [40, 40], speed: 1, offer: false, ...input } });
  actor.start();
  return actor;
}
async function audible(input: Partial<ListenInput> = {}) {
  const actor = start(input);
  actor.send({ type: "micClear" });
  await flush();
  actor.send({ type: "heard", state: "playing" });
  return actor;
}

it("asks for nothing before Play on an offer", async () => {
  const actor = start({ offer: true });
  await flush(60_000);
  expect(actor.getSnapshot().value).toBe("offering");
  expect(done).toEqual([]);
  actor.send({ type: "play" });
  expect(actor.getSnapshot().matches({ running: "checking" })).toBe(true);
});

it("waits for the answer about the microphone, but not for ever", async () => {
  const actor = start();
  await flush(MIC_ANSWER_MS - 1);
  expect(done).toEqual(["watch"]);
  await flush(1);
  expect(done).toEqual(["watch", "start url-0 1"]);
  actor.stop();
});

it("prepares the next part once, close to the end, and sooner at a higher speed", async () => {
  const actor = await audible();
  actor.send({ type: "progress", seconds: 40 - PREPARE_AHEAD_S });
  expect(done).not.toContain("next 1");
  actor.send({ type: "progress", seconds: 40 - PREPARE_AHEAD_S + 1 });
  actor.send({ type: "progress", seconds: 40 - PREPARE_AHEAD_S + 2 });
  expect(done.filter(name => name === "next 1")).toHaveLength(1);

  done = [];
  const fast = await audible({ speed: 2 });
  fast.send({ type: "progress", seconds: 40 - 2 * PREPARE_AHEAD_S + 1 });
  expect(done).toContain("next 1");
});

it("never prepares beyond the last part", async () => {
  const actor = await audible({ estimates: [5] });
  actor.send({ type: "progress", seconds: 4.9 });
  expect(done.some(name => name.startsWith("next"))).toBe(false);
  actor.send({ type: "over", outcome: "ended" });
  expect(actor.getSnapshot()).toMatchObject({ value: "stopped", context: { finished: true, index: 0 } });
});

it.each(["pause", "stop", "close", "micOpen"] as const)("%s ends the watch and spends nothing more", async type => {
  const actor = await audible();
  done = [];
  actor.send({ type });
  await flush(120_000);
  expect(done[0]).toBe("unwatch");
  expect(done.some(name => /^(start|next)/.test(name))).toBe(false);
});

it("drops an address that arrives after Stop", async () => {
  let answer!: (url: string) => void;
  prepare = () => new Promise(resolve => { answer = resolve; });
  const actor = start();
  actor.send({ type: "micClear" });
  await flush();
  actor.send({ type: "stop" });
  answer("late");
  await flush();
  expect(done.some(name => name.startsWith("start"))).toBe(false);
});

it("gives up on audio that never starts", async () => {
  const actor = start();
  actor.send({ type: "micClear" });
  await flush(LOAD_TIMEOUT_MS + 1);
  expect(actor.getSnapshot()).toMatchObject({ value: "failed", context: { problem: "failed", loaded: false } });
});

it("notices that nothing is being heard any more", async () => {
  const actor = await audible();
  for (let seconds = 1; seconds <= 5; seconds++) {
    await flush(STALL_MS - 1);
    actor.send({ type: "progress", seconds });
  }
  expect(actor.getSnapshot().matches({ running: "audible" })).toBe(true);
  await flush(STALL_MS);
  expect(actor.getSnapshot()).toMatchObject({ value: "failed", context: { problem: "failed", loaded: false } });

  const paused = await audible();
  paused.send({ type: "pause" });
  await flush(10 * STALL_MS);
  expect(paused.getSnapshot().value).toBe("paused");
});

it("resumes a slow start, whatever the last pause is still saying", async () => {
  const actor = start();
  actor.send({ type: "micClear" });
  await flush();
  actor.send({ type: "pause" });
  actor.send({ type: "play" });
  actor.send({ type: "micClear" });
  actor.send({ type: "heard", state: "paused" });
  await flush(5_000);
  actor.send({ type: "heard", state: "playing" });
  expect(actor.getSnapshot().matches({ running: "audible" })).toBe(true);
  expect(done.filter(name => name.startsWith("start"))).toHaveLength(1);
});

it("closes for sign-in, and shows any other problem", async () => {
  prepare = async () => { throw new ListenError("signedOut"); };
  const out = start();
  out.send({ type: "micClear" });
  await flush();
  expect(out.getSnapshot().value).toBe("closed");
  expect(done).toContain("signIn");

  prepare = async () => { throw new ListenError("outOfCredit"); };
  const broke = start();
  broke.send({ type: "micClear" });
  await flush();
  expect(broke.getSnapshot()).toMatchObject({ value: "failed", context: { problem: "outOfCredit" } });
});

it("moves on if the last word was already out when Pause was pressed", async () => {
  const actor = await audible();
  actor.send({ type: "pause" });
  actor.send({ type: "over", outcome: "ended" });
  expect(actor.getSnapshot()).toMatchObject({ value: "paused", context: { index: 1, loaded: false } });
});

it("corrects the length by what it has heard, and never runs past the end", async () => {
  const actor = await audible();
  actor.send({ type: "progress", seconds: 10, duration: 50 });
  expect(listenProgress(actor.getSnapshot().context)).toEqual({ elapsed: 10, total: 100 });
  actor.send({ type: "over", outcome: "ended" });
  expect(listenProgress(actor.getSnapshot().context)).toEqual({ elapsed: 50, total: 100 });
  actor.send({ type: "progress", seconds: 70 });
  expect(listenProgress(actor.getSnapshot().context)).toEqual({ elapsed: 120, total: 120 });
});
