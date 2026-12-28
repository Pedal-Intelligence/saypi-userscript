# State machines (XState v5)

The app's complex voice/conversation/dictation flows are modelled as **XState v5**
state machines. This README is the fast-orientation guide for agents working here —
read it before adding or changing a machine, or wiring one into a module.

> **Version: XState v5** (`xstate@^5.20.1`). The codebase was migrated from v4 in
> 2026-06 (#401 safety net, #402 cutover). Do **not** write v4 idioms — they are gone
> on purpose. See the migration spec at
> [`doc/specs/2026-06-21-xstate-v5-migration-design.md`](../../doc/specs/2026-06-21-xstate-v5-migration-design.md).

## What lives here

Twelve machines in `src/state-machines/`. The load-bearing ones:
`ConversationMachine` (the voice call), `DictationMachine` (universal dictation),
`AudioInputMachine` (mic/VAD), `AudioOutputMachine` (TTS playback),
`AudioRetryMachine` (Safari reload), `SessionAnalyticsMachine`. Plus small ones:
`FocusMachine`, `ScreenLockMachine`, `ThemeToggleMachine`, `VoiceConverter`,
`VoiceEditMachine`, `ListenMachine` ([listen anywhere](../../doc/listen-anywhere.md)).

Two construction shapes — check the file:
- **Standalone singletons:** `export const audioInputMachine = setup({...}).createMachine({...})`
  (also `audioOutputMachine`, `voiceConverterMachine`, and `export const machine` in
  `AudioRetryMachine`/`ScreenLockMachine`/`DictationMachine`/`FocusMachine`/`SessionAnalyticsMachine`
  — e.g. `FocusMachine`'s `machine` is consumed by `FullscreenModule` via `import { machine as focusMachine }`).
- **Dependency-injected factories:** `createConversationMachine(bot)`,
  `createDictationMachine(targetElement?)`, `createThemeToggleMachine(themeManager)` —
  call the factory to get the machine.

## Authoring a machine (v5 conventions)

Use `setup({...}).createMachine({...})`. Put implementations in `setup()` and reference
them by name from the state nodes. Mirror `AudioRetryMachine.ts` — it's the compact
reference conversion.

```ts
import { setup, assign, fromPromise } from "xstate";

export const machine = setup({
  types: { context: {} as Ctx, events: {} as Ev },        // no typestates; types live here
  actions: {
    bump: assign({ n: ({ context }) => context.n + 1 }),  // single-object arg
    notify: ({ context, event }) => EventBus.emit("x"),    // side-effect action
  },
  guards: { canX: ({ context }) => context.n < 5 },        // `cond:` is now `guard:`
  actors: { load: fromPromise(async ({ input }) => fetch(input.url)) },
  delays: { WAIT: ({ context }) => context.delay },
}).createMachine({ context: { n: 0 }, initial: "idle", states: { /* ... */ } });
```

Rules that matter (these are the v4→v5 breaks that bite):
- **Context changes go through `assign` — never mutate `context` in place.** Direct
  mutation does not persist in v5 *and* it leaked across actors in v4 (singleton context).
  That whole bug family was fixed in the migration; don't reintroduce it.
- **Handlers take a single object** `({ context, event }) => …`, not `(context, event)`.
- **`cond:` → `guard:`**.
- **Invoked work is an actor**: `services` → `actors` with `fromPromise`/`fromCallback`;
  `invoke.data` → `invoke.input`; on completion read `event.output` (success) /
  `event.error` (failure) — **not** the old `event.data`.
- No `predictableActionArguments` / `preserveActionOrder` (v5 defaults); no typestates.
- To send within a machine use `raise(...)` (self) / `sendTo(...)` / `sendParent(...)`;
  the v4 `send(...)` action creator is gone.

## Consuming a machine (in a module)

```ts
import { createActor } from "xstate";
import { logStateTransitions } from "../LoggingModule.js";

const actor = createActor(machine);            // NOT interpret()
logStateTransitions(actor, "My Machine");      // v5-correct transition logging
actor.start();
actor.send({ type: "play", source: url });     // events are ALWAYS objects
const snap = actor.getSnapshot();              // .value / .context / .matches(...)
```

- **`.subscribe()` returns a `Subscription`, not the actor.** Do *not* write
  `this.x = createActor(m).subscribe(cb)` — that stores the subscription and breaks
  `.start()`/`.send()`. Assign the actor first, then subscribe.
- **Snapshots have no `.changed` / `.history` / `.event`.** For transition logging use
  `LoggingModule.logStateTransitions(actor, label)`; the snapshot from `getSnapshot()`
  (or a `subscribe` callback) is frozen — read it, don't mutate it.
- **Events are single objects only** — no bare strings (`send("x")`), no two-arg
  (`send("x", payload)`), no arrays (`send(["a","b"])` → send twice).
- ⚠️ **Some senders don't import xstate.** `src/events/EventModule.js` (the EventBus→machine
  translator) and `src/TranscriptionModule.ts` send to actors obtained from
  `StateMachineService` without importing `xstate`, so a "find all xstate usages" grep
  misses them and `tsc` can't flag plain-JS sends. If you change an actor's event API,
  `grep -rn "\.send(" src/ entrypoints/` and check **every** call is an object. The
  headless **e2e** gate is what ultimately catches a missed runtime send.

Actors are interpreted by `src/audio/AudioModule.js`, `src/StateMachineService.js`,
`src/FullscreenModule.ts`, and `src/UniversalDictationModule.ts`.

## Testing a machine

**Always drive specs through the test seam — never raw `createActor`/`interpret`:**

```ts
import { createTestActor } from "./support/testActor"; // ("./state-machines/support/testActor" from the test/ root)

const service = createTestActor(machine);
service.start();
service.send("saypi:call");                       // string + two-arg forms are
service.send("saypi:transcribed", { text: "hi" }); // normalized to v5 objects for you
expect(service.state.matches("listening")).toBe(true);
expect(service.state.context.foo).toBe(1);        // service.state === getSnapshot()
```

`createTestActor` (in `test/state-machines/support/testActor.ts`) is the **single seam**
between specs and the XState runtime — it normalizes legacy send forms and exposes a v4-style
`.state` getter, so the version of XState is concentrated in one file. Don't set up scenarios
by mutating `service.state.context` (frozen in v5); drive the machine with events instead.

- **Characterization suites** (`*-characterization.spec.ts`, one per in-scope machine) pin
  current behaviour — the safety net behind the migration. The unit/contract layer
  (`npm test`) is the required gate; for anything touching the offscreen/VAD/STT wiring,
  the headless **e2e** layer exercises the machines end-to-end.
- **Model-based / path testing** (`@xstate/graph` `createTestModel` + `getShortestPaths`/
  `getSimplePaths`) is the planned complement for the critical machines — tracked in **#404**,
  not yet added.

## Adding or changing a machine — checklist

1. Author with `setup().createMachine()` per the conventions above.
2. Add (or extend) a `*-characterization.spec.ts` driven via `createTestActor`; run
   `npx vitest run test/state-machines/<Machine>*` green.
3. If you change an event/API, fix every consumer **and** the non-importing senders
   (`EventModule.js`, `TranscriptionModule.ts`) — grep `\.send(` repo-wide.
4. `npm test` (tsc + Jest + Vitest) green; for wiring changes also `npm run e2e:build && npm run test:e2e`.

Known deferred bugs the characterization net surfaced: **#403**.

## Microphone setup and retry (#869)

Permission denial or device initialization failure ends the pending pickup.
Audio input reports `saypi:callFailed` alongside the specific error notice.
Conversation returns the handset to idle immediately. Dictation shows its
brief error state and waits for a new action. Only an error during an
established dictation session can return to listening on the recovery timer.
If permission never resolves, the startup timeout releases the pending
request so a late grant cannot open a microphone.

## When a voice turn is ready to send

Speech detection can start and then reject a sound. Keep the end time of
the last real utterance while the next sound is provisional. If the send
timer expires during that sound, a misfire releases the waiting draft. A
real continuation waits for its own transcription and a fresh deadline.
A raw buffer can arrive before its encoded audio, so only an empty stop
counts as a misfire. A late transcription error must leave recording alone.

When someone interrupts a reply, the end of their speech brings the
conversation back to listening. Clear the previous turn's end time on exit
so the correction keeps its own pause before sending (#774). A tap
resumes recording immediately, so remember the chat before waiting for
the player to pause. If the previous reply starts playing while the
correction is being transcribed or waiting to send, pause the audio and
keep the correction. Standalone playback returns to idle.

Each recorded phrase keeps its sequence number across network retries (#715).
The retry keeps the original preceding text. If a later phrase arrives first,
its score and tempo still determine how long the composer waits. A successful retry clears that phrase's pending entry so
auto-send can proceed as soon as the other phrases are ready. Dictation uses
the same number to remember which field should receive the phrase.

The submission-delay tests exercise both sides of the deadline. The
Chromium test in `e2e/specs/turn-end.e2e.ts` plays synthetic speech,
waits for the draft, and replays a speech start and misfire through
the offscreen document. The mock chat receives one submit click.

## Switching fields during dictation (#891)

Pressing Tab just as speech starts can leave a few milliseconds in the first
field. Keep a split clip only when both the field time and the samples reach
the shortest speech setting (64 ms). Discard shorter pieces in place so they
cannot be transcribed into either neighbour. A field that received no audio
can still pick up a new selection when the user speaks again.

The audio can include pre-roll and the 32 ms frame that triggered speech
detection. Allow up to 128 ms of leading samples when locating the split.
Each clip ends at or before the recorded speech stop. All clips share the
same browser receipt time. If none qualify, keep listening without waiting
for a transcript.

## Fitting dictated replacements into a sentence

Select “Friday afternoon” in “Plan for Friday afternoon, if the weather holds.”
If the recognizer returns “Saturday morning.”, the comma already in the field
tells us where the phrase ends. Insert “Saturday morning” and leave the caret
before the comma. Keep the original transcript for later speech refinements.

This adjustment applies to plain words adjoining punctuation. Across whitespace
only a single-word replacement uses the earlier rule. Keep the period when the
last word looks like an initial or abbreviation, and preserve complete sentences
and intentional question or exclamation marks (#740, #794).

Keep punctuation attached when a word was already inside parentheses or
quotes. If someone selects “six” while waiting for “Friday” to become
“Saturday” in a text box, leave “six” selected. A longer replacement shifts
the selection forward so the next keystroke still edits the intended word.

## What counts as a spoken reply

The conversation machine uses the same response phases for every assistant.
The historical `pi` prefix on events and states applies to all hosts.

- A host adapter can report tool work through `getToolUseStream()`. Chat history
  forwards start and end events without requiring the machine to read a tool
  name or match text on the page. A tool can span the first written text.
  Before that text arrives, confirmed tool use gets up to two minutes instead
  of the usual 15 seconds. Ending the tool restarts the normal timeout.
- In-page and offscreen players report `play` when playback is requested.
  Only `playing` confirms that the browser has started playback. A `waiting`
  gap longer than 350 ms changes the prompt and Focus to thinking while
  retaining the same turn. After two minutes without recovery the call
  follows its normal playback stop path. Playback can include silence, so these events
  cannot establish whether a tool is running or a word was audible.
- The composer and Focus both describe the assistant speaking. The handset
  ends the call during playback. Turning spoken interruptions off should
  never suggest that tapping it will let you take a turn (#870).
- A discarded microphone trigger during a pending reply restores the current
  response phase. Only a paused reply needs an audio resume request.

Run the conversation characterization and turn-outcome specs alongside
`piNativePlayerLifecycle.spec.ts` and the Focus browser test. The browser test
uses local media, a synthetic waiting event and a fake microphone.

### Hands-free calls and unsent drafts (#760, #770, #779)

Claude, Pi and ChatGPT share the chat box with the user. If it contains a draft,
Say, Pi explains how to start a call and leaves the microphone off. If the
user types while a transcript is on its way or while the send timer is
running, the call ends and the user keeps the draft. The normal hangup
actions stop recording and release the wake lock.

With automatic sending off, Say, Pi can update its own draft as more speech
arrives. Each write finishes synchronously. A later phrase can replace only
the unchanged text in the same editor. The saved reference lasts for that
listening turn. The final typing and submit checks handle edits made after
automatic submission begins.

Claude may still be answering when a voice message is ready. Keep checking
the editor before each sentence and while waiting to press Enter. A plain
paragraph wrapper or a trailing non-breaking space can come from the editor.
A new image, mention, formatting change or extra paragraph belongs to the
user, even if the letters still match. Leave the draft alone if the editor
becomes unavailable or the user clicks Send. If Claude locks an unchanged
message before it can be sent, end that call so Focus no longer waits for
a reply. A manual Send or a later call keeps control (#862).

A site can keep the same empty box when switching chats, or replace it
while staying at the same address. At the start of speech, remember both
the editor and the destination. Check both again before drafting and
sending, including after a pause or delayed preference lookup. A new
turn can start on the conversation URL assigned after the first send.
The ChatGPT prompt writes provisional text even with automatic sending
enabled. Only the exact plain draft may be replaced as more words arrive.

Hanging up clears the pending uploads list, but an HTTP response may
still arrive after another call starts. On Pi, Claude and ChatGPT, check
the local request sequence before handling a result, including errors and
empty replies. An earlier retry cannot delay sending in the new call.
Keep the same lower bound across pauses in the same editor so a slow
earlier phrase still contributes to the turn. If more speech starts in a
different chat while an upload is active, end the call immediately.
Otherwise both phrases could reach the first chat if the user switches back.
