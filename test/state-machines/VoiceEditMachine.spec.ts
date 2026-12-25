import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fromPromise } from "xstate";
import { VoiceEditError, type EditProblem } from "../../src/voice-edit/contract";
import { NO_SPEECH_TIMEOUT_MS, UNDO_OFFER_MS, voiceEditMachine } from "../../src/state-machines/VoiceEditMachine";
import { createTestActor } from "./support/testActor";

const clip = { blob: new Blob(["x"]), duration: 900 };
const tick = () => vi.advanceTimersByTimeAsync(0);

function setup() {
  const actions = { openMic: vi.fn(), startListening: vi.fn(), closeMic: vi.fn(), askToSignIn: vi.fn() };
  const work = {
    transcribe: vi.fn(async (_: unknown) => "make it shorter"),
    edit: vi.fn(async (_: unknown) => "Short."),
    apply: vi.fn(async (_: unknown) => true),
    undo: vi.fn(async () => true),
    copy: vi.fn(async (_: unknown) => {}),
  };
  const actor = createTestActor(voiceEditMachine.provide({
    actions,
    actors: {
      transcribe: fromPromise(({ input }) => work.transcribe(input)),
      edit: fromPromise(({ input }) => work.edit(input)),
      apply: fromPromise(({ input }) => work.apply(input)),
      undo: fromPromise(() => work.undo()),
      copy: fromPromise(({ input }) => work.copy(input)),
    },
  })).start();
  const speak = async () => {
    actor.send("micReady");
    actor.send("speechStarted");
    actor.send({ type: "speechEnded", clip });
    await tick();
  };
  return { actor, actions, work, speak };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("listens for one instruction, edits, and offers Undo until the panel closes", async () => {
  const { actor, actions, work, speak } = setup();
  expect(actions.openMic).toHaveBeenCalledOnce();
  expect(actions.startListening).not.toHaveBeenCalled();
  await speak();
  expect(actions.startListening).toHaveBeenCalledOnce();
  expect(actions.closeMic).toHaveBeenCalledOnce();
  expect(work.edit).toHaveBeenCalledWith({ instruction: "make it shorter", spoken: true });
  expect(work.apply).toHaveBeenCalledWith("Short.");
  expect(actor.state.value).toBe("done");
  actor.send("undo");
  await tick();
  expect(actor.state.value).toBe("undone");
  expect(work.undo).toHaveBeenCalledOnce();
  await vi.runAllTimersAsync();
  expect(actor.state.status).toBe("done");
});

it("closes the microphone as soon as a quick edit is chosen", async () => {
  const { actor, actions, work } = setup();
  actor.send({ type: "instruct", instruction: "Fix the grammar." });
  expect(actions.closeMic).toHaveBeenCalledOnce();
  await tick();
  expect(work.transcribe).not.toHaveBeenCalled();
  expect(work.edit).toHaveBeenCalledWith({ instruction: "Fix the grammar.", spoken: false });
  expect(actor.state.value).toBe("done");
  await vi.advanceTimersByTimeAsync(UNDO_OFFER_MS);
  expect(actor.state.status).toBe("done");
});

describe("cancelling", () => {
  it("releases the microphone at once", () => {
    const { actor, actions } = setup();
    actor.send("cancel");
    expect(actions.closeMic).toHaveBeenCalledOnce();
    expect(actor.state.value).toBe("closed");
  });

  it.each(["transcribe", "edit"] as const)("during %s means the answer never reaches the text", async step => {
    const { actor, work, speak } = setup();
    let answer!: (text: string) => void;
    work[step].mockReturnValue(new Promise<string>(resolve => { answer = resolve; }));
    await speak();
    actor.send("cancel");
    answer("too late");
    await tick();
    expect(actor.state.value).toBe("closed");
    expect(work.apply).not.toHaveBeenCalled();
  });

  it("waits for a write in progress, so its Undo is never lost", async () => {
    const { actor, work, speak } = setup();
    let finish!: (done: boolean) => void;
    work.apply.mockReturnValue(new Promise<boolean>(resolve => { finish = resolve; }));
    await speak();
    actor.send("cancel");
    expect(actor.state.value).toBe("applying");
    finish(true);
    await tick();
    expect(actor.state.value).toBe("done");
  });
});

it("ignores a noise and keeps listening", () => {
  const { actor } = setup();
  actor.send("micReady");
  actor.send("speechStarted");
  actor.send("speechEnded");
  expect(actor.state.value).toEqual({ capturing: { listening: "waiting" } });
});

it("releases the microphone when nobody speaks, and can try again", async () => {
  const { actor, actions } = setup();
  actor.send("micReady");
  await vi.advanceTimersByTimeAsync(NO_SPEECH_TIMEOUT_MS);
  expect(actor.state.value).toBe("failed");
  expect(actor.state.context.problem).toBe("noSpeech");
  expect(actions.closeMic).toHaveBeenCalledOnce();
  actor.send("retry");
  expect(actions.openMic).toHaveBeenCalledTimes(2);
});

it("gives up on a speaker who never pauses", async () => {
  const { actor, actions } = setup();
  actor.send("micReady");
  actor.send("speechStarted");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(actor.state.context.problem).toBe("longInstruction");
  expect(actions.closeMic).toHaveBeenCalledOnce();
});

it.each<[string, EditProblem]>([["", "noSpeech"], [" … ", "noSpeech"], ["word ".repeat(300), "longInstruction"]])(
  "doesn't send %j as an instruction", async (heard, problem) => {
    const { actor, work, speak } = setup();
    work.transcribe.mockResolvedValue(heard);
    await speak();
    expect(actor.state.value).toBe("failed");
    expect(actor.state.context.problem).toBe(problem);
    expect(work.edit).not.toHaveBeenCalled();
  });

it("offers quick edits when the microphone fails", async () => {
  const { actor } = setup();
  actor.send("micLost");
  expect(actor.state.context.problem).toBe("noMicrophone");
  actor.send({ type: "instruct", instruction: "Shorten it." });
  await tick();
  expect(actor.state.value).toBe("done");
});

it("asks a signed-out user to sign in, and explains other failures", async () => {
  const signedOut = setup();
  signedOut.work.edit.mockRejectedValue(new VoiceEditError("signedOut"));
  await signedOut.speak();
  expect(signedOut.actions.askToSignIn).toHaveBeenCalledOnce();
  expect(signedOut.actor.state.value).toBe("closed");
  const limited = setup();
  limited.work.edit.mockRejectedValue(new VoiceEditError("limit"));
  await limited.speak();
  expect(limited.actor.state.context.problem).toBe("limit");
  expect(limited.actions.askToSignIn).not.toHaveBeenCalled();
});

it("offers a copy when the text can't be replaced, and says if copying failed", async () => {
  const { actor, work, speak } = setup();
  work.apply.mockResolvedValue(false);
  work.copy.mockRejectedValueOnce(new Error("denied"));
  await speak();
  expect(actor.state.value).toBe("leftAlone");
  actor.send("copy");
  await tick();
  expect(actor.state.value).toBe("leftAlone");
  expect(actor.state.context.copyFailed).toBe(true);
  actor.send("copy");
  await tick();
  expect(work.copy).toHaveBeenLastCalledWith({ offer: "result", result: "Short." });
  expect(actor.state.value).toBe("copied");
});

it("offers the original when Undo can't put it back", async () => {
  const { actor, work, speak } = setup();
  work.undo.mockResolvedValue(false);
  await speak();
  actor.send("undo");
  await tick();
  expect(actor.state.value).toBe("leftAlone");
  expect(actor.state.context.offer).toBe("original");
});
