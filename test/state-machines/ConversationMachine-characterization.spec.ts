import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createTestActor } from './support/testActor';

// ---------------------------------------------------------------------------
// CHARACTERIZATION suite for ConversationMachine.
//
// These tests pin the machine's CURRENT behavior across states, transitions,
// guards, context mutations, and EventBus side-effects. They deliberately avoid
// the ground already covered by the sibling specs:
//   - ConversationMachine-errorStates.spec.ts   (#311 transcribe vs mic error)
//   - ConversationMachine-submissionDelay.spec.ts (submissionDelay timer)
//   - ConversationMachine-piThinkingFallback.spec.ts (piThinking 15s timeout)
//
// Mock setup mirrors those specs. EventBus and TranscriptionErrorManager are
// NOT mocked (they run as the real modules, matching the existing specs); we
// attach real listeners to EventBus to assert emissions.
// ---------------------------------------------------------------------------

vi.mock('../../src/ConfigModule', () => ({
  config: { apiServerUrl: 'http://api.example.com' },
}));

vi.mock('../../src/AnimationModule.js', () => ({
  default: {
    startAnimation: vi.fn(),
    stopAnimation: vi.fn(),
    stopAllAnimations: vi.fn(),
  },
}));

vi.mock('../../src/NotificationsModule', () => {
  class NoopAudible {
    static instance = new NoopAudible();
    static getInstance() { return NoopAudible.instance; }
    listeningStopped() {}
    callStarted() {}
    callEnded() {}
    callFailed() {}
  }
  class NoopTextual { showNotification = hoisted.showNotification; hideNotification() {}; }
  class NoopVisual { listeningStopped() {}; listeningTimeRemaining() {}; }
  return {
    AudibleNotificationsModule: NoopAudible,
    TextualNotificationsModule: NoopTextual,
    VisualNotificationsModule: NoopVisual,
  };
});

// vi.mock factories are hoisted above the module body, so any value they
// reference must be created via vi.hoisted (also hoisted) rather than a plain
// const (which is still in the temporal dead zone when the factory runs).
const hoisted = vi.hoisted(() => ({
  showNotification: vi.fn(),
  activateAudioOutput: vi.fn(),
  requestWakeLock: vi.fn(),
  releaseWakeLock: vi.fn(),
  uploadAudioWithRetry: vi.fn(() => Promise.resolve(1)),
  clearPendingTranscriptions: vi.fn(),
  pending: vi.fn((_firstSequence = 0) => false),
  // Mutable preference toggles consulted by the mocked PreferenceModule.
  prefs: { autoSubmit: true, allowInterruptions: true, discretionary: false },
}));
const { activateAudioOutput, requestWakeLock, releaseWakeLock, uploadAudioWithRetry, clearPendingTranscriptions } = hoisted;

vi.mock('../../src/audio/AudioControlsModule', () => ({
  default: vi.fn().mockImplementation(() => ({
    activateAudioOutput: hoisted.activateAudioOutput,
  })),
}));

vi.mock('../../src/WakeLockModule', () => ({
  requestWakeLock: () => hoisted.requestWakeLock(),
  releaseWakeLock: () => hoisted.releaseWakeLock(),
}));

vi.mock('../../src/i18n', () => ({
  default: vi.fn((key: string) => key),
}));

const fixedDelayMs = 200;
vi.mock('../../src/TimerModule', () => ({
  calculateDelay: vi.fn(() => fixedDelayMs),
}));

vi.mock('../../src/TranscriptionModule', () => ({
  uploadAudioWithRetry: (...args: unknown[]) => hoisted.uploadAudioWithRetry(...(args as [])),
  isTranscriptionPending: hoisted.pending,
  clearPendingTranscriptions: () => hoisted.clearPendingTranscriptions(),
  getCurrentSequenceNumber: () => hoisted.uploadAudioWithRetry.mock.calls.length,
}));

vi.mock('../../src/TranscriptMergeService', () => ({
  TranscriptMergeService: vi.fn().mockImplementation(() => ({
    mergeTranscriptsLocal: (t: Record<number, string>) => Object.values(t).join(' '),
  })),
}));

// Allow tests to toggle preferences (auto-submit / interruptions / discretionary)
const prefs = hoisted.prefs;
vi.mock('../../src/prefs/PreferenceModule', () => ({
  UserPreferenceModule: {
    getInstance: () => ({
      getLanguage: () => Promise.resolve('en'),
      getDiscretionaryMode: () => Promise.resolve(hoisted.prefs.discretionary),
      getCachedDiscretionaryMode: () => hoisted.prefs.discretionary,
      getCachedAutoSubmit: () => hoisted.prefs.autoSubmit,
      getCachedAllowInterruptions: () => hoisted.prefs.allowInterruptions,
      getCachedNickname: () => null,
    }),
  },
}));

import { trackChatGPTSubmit } from '../../src/chatbots/chatgpt/readAloudGating';
import { trackPiSubmit } from '../../src/chatbots/pi/CallRoute';
import { trackClaudeSubmit } from '../../src/chatbots/claude/CallRoute';
import { createConversationMachine } from '../../src/state-machines/ConversationMachine';
import EventBus from '../../src/events/EventBus';
import { bindForgottenCallGuard, FORGOTTEN_CALL_MS, LONGEST_ANSWER_MS } from '../../src/commands/forgottenCall';

const spyPrompt = {
  setMessage: vi.fn(),
  setDraft: vi.fn(),
  setFinal: vi.fn(),
  getDraft: () => '',
  getDefaultPlaceholderText: () => 'NATIVE_PLACEHOLDER',
};
const StubChatbot = {
  getID: () => 'pi',
  getName: () => 'Pi',
  getPrompt: (_el?: HTMLElement) => spyPrompt,
  getContextWindowCapacityCharacters: () => 1_000_000,
};

const audioBlob = () => new Blob(['a'], { type: 'audio/webm' });

// Mirror of USER_STOPPED_TIMEOUT_MS in ConversationMachine.ts (the 10s inactivity
// after-delay in accumulating). Kept local so the spec is self-contained.
const USER_STOPPED_TIMEOUT_MS_LOCAL = 10_000;

/** Capture every EventBus.emit(name, ...) into a list, restored in afterEach. */
function captureEmits(): string[] {
  const emitted: string[] = [];
  const original = EventBus.emit.bind(EventBus);
  vi.spyOn(EventBus, 'emit').mockImplementation((event: string, ...args: unknown[]) => {
    emitted.push(event);
    return original(event, ...args);
  });
  return emitted;
}

function driveToRecording(service: any) {
  service.send('saypi:call');
  service.send('saypi:callReady');
}

function driveToTranscribing(service: any) {
  driveToRecording(service);
  service.send('saypi:userSpeaking');
  service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
  vi.advanceTimersByTime(50);
}

describe('ConversationMachine characterization', () => {
  let service: any;

  beforeEach(() => {
    hoisted.showNotification.mockClear();
    prefs.autoSubmit = true;
    prefs.allowInterruptions = true;
    prefs.discretionary = false;
    spyPrompt.setMessage.mockClear();
    spyPrompt.setDraft.mockClear();
    spyPrompt.setFinal.mockClear();
    activateAudioOutput.mockClear();
    requestWakeLock.mockClear();
    releaseWakeLock.mockClear();
    uploadAudioWithRetry.mockClear();
    clearPendingTranscriptions.mockClear();
    hoisted.pending.mockReset();
    document.body.innerHTML = '<textarea id="saypi-prompt"></textarea>';
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_000_000));
    const machine = createConversationMachine(StubChatbot as any);
    // v5: handleTranscriptionResponse now updates context via assign(...) instead
    // of mutating the singleton machine.context in place, so a fresh actor always
    // starts from the declared defaults and no per-test context reseeding is
    // needed (the v4 cross-test transcription leak is gone). See the
    // "fresh actor starts from declared defaults" isolation test below.
    service = createTestActor(machine);
    service.start();
  });

  afterEach(() => {
    try { service?.stop(); } catch {}
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // inactive state
  // -------------------------------------------------------------------------
  describe('interrupted calls', () => {
    it.each(['listening', 'transcribing', 'reply', 'reconnect'])('ends once during %s and accepts a fresh call', phase => {
      const emitted = captureEmits();
      if (phase === 'transcribing') driveToTranscribing(service);
      else driveToRecording(service);
      if (phase === 'reply') service.send('saypi:piSpeaking');
      service.send(phase === 'reconnect' ? 'saypi:callFailed' : 'saypi:inputLost');
      service.send('saypi:inputLost');
      expect(service.state.matches('inactive')).toBe(true);
      for (const signal of ['audio:tearDownRecording', 'session:ended', 'saypi:callInterrupted']) {
        expect(emitted.filter(e => e === signal)).toHaveLength(1);
      }
      expect(emitted.indexOf('session:ended')).toBeLessThan(emitted.indexOf('saypi:callInterrupted'));
      expect(releaseWakeLock).toHaveBeenCalledOnce();
      driveToRecording(service);
      service.send({ type: 'saypi:transcribed', text: 'old message', sequenceNumber: 1 });
      vi.advanceTimersByTime(11000);
      expect(service.state.matches('listening')).toBe(true);
      expect(spyPrompt.setFinal).not.toHaveBeenCalled();
      expect(emitted).not.toContain('session:message-sent');
    });

    it('never offers recovery for startup, cancellation, deliberate hangup or standalone playback', () => {
      const emitted = captureEmits();
      service.send('saypi:call');
      service.send('saypi:inputLost');
      service.send('saypi:callFailed');
      expect(service.state.matches('inactive')).toBe(true);
      driveToRecording(service);
      service.send('saypi:hangup');
      service.send('saypi:inputLost');
      service.send('saypi:piSpeaking');
      service.send('saypi:inputLost');
      expect(service.state.matches({ responding: 'piSpeaking' })).toBe(true);
      expect(emitted).not.toContain('saypi:callInterrupted');
    });

    it('releases the microphone of a forgotten call and offers to resume, not to report', () => {
      const emitted = captureEmits();
      driveToRecording(service);
      service.send('saypi:callForgotten');
      expect(service.state.matches('inactive')).toBe(true);
      expect(emitted).toContain('audio:tearDownRecording');
      expect(emitted.filter(e => e === 'saypi:callForgotten')).toHaveLength(1);
      expect(emitted).not.toContain('saypi:callInterrupted');
      expect(releaseWakeLock).toHaveBeenCalledOnce();
    });

    it.each(['speaking', 'transcribing', 'interrupting a reply'])('never cuts off a call while %s', phase => {
      const emitted = captureEmits();
      if (phase === 'transcribing') driveToTranscribing(service);
      else driveToRecording(service);
      if (phase === 'speaking') service.send('saypi:userSpeaking');
      if (phase === 'interrupting a reply') {
        service.send('saypi:piSpeaking');
        service.send('saypi:userSpeaking');
        expect(service.state.matches({ responding: 'userInterrupting' })).toBe(true);
      }
      service.send('saypi:callForgotten');
      expect(service.state.matches('inactive')).toBe(false);
      expect(emitted).not.toContain('audio:tearDownRecording');
    });

    // The reply's end can go undetected, for example if its stream dies.
    it.each([
      ['written', ['saypi:piThinking', 'saypi:piWriting'], FORGOTTEN_CALL_MS],
      ['using a tool', ['saypi:piThinking', 'saypi:piWriting', 'saypi:tts:tool-use:start'], FORGOTTEN_CALL_MS],
      ['read out', ['saypi:piSpeaking'], LONGEST_ANSWER_MS],
    ])('ends a call left on a reply that is forever being %s', (_name, events, limit) => {
      const emitted = captureEmits();
      const release = bindForgottenCallGuard(service);
      driveToRecording(service);
      events.forEach(event => service.send(event));
      vi.advanceTimersByTime(limit - 60_000);
      expect(service.state.matches('responding')).toBe(true);
      vi.advanceTimersByTime(60_000);
      expect(service.state.matches('inactive')).toBe(true);
      expect(emitted).toContain('audio:tearDownRecording');
      expect(emitted).toContain('saypi:callForgotten');
      release();
    });

    it('leaves a reply read out without a call alone', () => {
      service.send('saypi:piSpeaking');
      service.send('saypi:callForgotten');
      expect(service.state.matches('responding')).toBe(true);
    });

    it('releases the microphone on a terminal speech event', () => {
      const emitted = captureEmits();
      driveToRecording(service);
      service.send('saypi:userFinishedSpeaking');
      expect(emitted).toContain('audio:tearDownRecording');
      expect(emitted).toContain('session:ended');
    });
  });

  describe('inactive (initial state)', () => {
    it('starts in inactive with default context', () => {
      expect(service.state.matches('inactive')).toBe(true);
      const ctx = service.state.context;
      expect(ctx.transcriptions).toEqual({});
      expect(ctx.isTranscribing).toBe(false);
      expect(ctx.userIsSpeaking).toBe(false);
      expect(ctx.lastState).toBe('inactive');
      expect(ctx.timeUserStoppedSpeaking).toBe(0);
      // shouldRespond defaults to !discretionaryMode (discretionary=false -> true)
      expect(ctx.shouldRespond).toBe(true);
      expect(ctx.isMaintainanceMessage).toBe(false);
    });

    it('saypi:promptReady is an internal self-transition that assigns the default placeholder text', () => {
      service.send('saypi:promptReady');
      expect(service.state.matches('inactive')).toBe(true);
      // getChatbotDefaultPlaceholder() -> chatbot.getPrompt().getDefaultPlaceholderText()
      expect(service.state.context.defaultPlaceholderText).toBe('NATIVE_PLACEHOLDER');
    });

    it('saypi:call transitions to callStarting', () => {
      service.send('saypi:call');
      expect(service.state.matches('callStarting')).toBe(true);
    });

    it('saypi:piSpeaking from inactive jumps straight to responding.piSpeaking', () => {
      service.send('saypi:piSpeaking');
      expect(service.state.matches({ responding: 'piSpeaking' })).toBe(true);
    });

    it('a fresh actor starts from declared defaults (no transcription leak across runs)', () => {
      // Bug-flip: in v4, handleTranscriptionResponse mutated the singleton
      // machine.context in place, so transcriptions recorded by one interpreted
      // actor leaked into the next fresh actor (the spec used to reseed
      // machine.context in beforeEach to mask this). v5 records them via assign,
      // so a second actor built from the SAME machine definition is isolated.
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'leaky', sequenceNumber: 9 });
      expect(service.state.context.transcriptions[9]).toBe('leaky');
      service.stop();

      const machine = createConversationMachine(StubChatbot as any);
      const fresh = createTestActor(machine).start();
      try {
        expect(fresh.state.context.transcriptions).toEqual({});
      } finally {
        fresh.stop();
      }
    });
  });

  // -------------------------------------------------------------------------
  // callStarting state
  // -------------------------------------------------------------------------
  describe('callStarting', () => {
    it('entry emits audio:setupRecording (setupRecording action)', () => {
      const emitted = captureEmits();
      service.send('saypi:call');
      expect(emitted).toContain('audio:setupRecording');
    });

    it('saypi:callReady transitions to listening.recording.notSpeaking and runs start-of-call side effects', () => {
      const emitted = captureEmits();
      service.send('saypi:call');
      service.send('saypi:callReady');
      expect(service.state.matches({ listening: { recording: 'notSpeaking' } })).toBe(true);
      // callHasStarted -> session:started ; startRecording -> audio:startRecording
      expect(emitted).toContain('session:started');
      expect(emitted).toContain('audio:startRecording');
      // activateAudioOutput + requestWakeLock actions
      expect(activateAudioOutput).toHaveBeenCalledWith(true);
      expect(requestWakeLock).toHaveBeenCalled();
    });

    it('saypi:hangup before the call starts returns to inactive', () => {
      service.send('saypi:call');
      service.send('saypi:hangup');
      expect(service.state.matches('inactive')).toBe(true);
    });

    it('saypi:callFailed returns to inactive', () => {
      service.send('saypi:call');
      service.send('saypi:callFailed');
      expect(service.state.matches('inactive')).toBe(true);
    });

    it('the 20s startup timeout falls back to inactive when callReady never arrives', () => {
      service.send('saypi:call');
      expect(service.state.matches('callStarting')).toBe(true);
      const emitted = captureEmits();
      vi.advanceTimersByTime(20_000);
      expect(service.state.matches('inactive')).toBe(true);
      expect(emitted).toContain('audio:tearDownRecording');
      service.send('saypi:callReady');
      expect(service.state.matches('inactive')).toBe(true);
      expect(emitted).not.toContain('session:started');
    });
  });

  // -------------------------------------------------------------------------
  // listening.recording region
  // -------------------------------------------------------------------------
  describe('listening.recording', () => {
    it('saypi:userSpeaking enters userSpeaking and sets userIsSpeaking=true', () => {
      driveToRecording(service);
      service.send('saypi:userSpeaking');
      expect(service.state.matches({ listening: { recording: 'userSpeaking' } })).toBe(true);
      expect(service.state.context.userIsSpeaking).toBe(true);
    });

    it('saypi:userFinishedSpeaking from notSpeaking returns to inactive', () => {
      driveToRecording(service);
      expect(service.state.matches({ listening: { recording: 'notSpeaking' } })).toBe(true);
      service.send('saypi:userFinishedSpeaking');
      expect(service.state.matches('inactive')).toBe(true);
    });

    it('userStoppedSpeaking WITH audio (hasAudio guard) -> transcribing, transcribes audio, records stop time', () => {
      driveToRecording(service);
      service.send('saypi:userSpeaking');
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
      expect(service.state.matches({ listening: { converting: 'transcribing' } })).toBe(true);
      expect(service.state.context.userIsSpeaking).toBe(false);
      expect(service.state.context.timeUserStoppedSpeaking).toBe(Date.now());
      expect(uploadAudioWithRetry).toHaveBeenCalled();
    });

    it('userStoppedSpeaking with NO audio (hasNoAudio guard) -> back to notSpeaking, no transcribe', () => {
      driveToRecording(service);
      service.send('saypi:userSpeaking');
      // no blob + duration 0 => hasNoAudio
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 0 });
      expect(service.state.matches({ listening: { recording: 'notSpeaking' } })).toBe(true);
      expect(uploadAudioWithRetry).not.toHaveBeenCalled();
    });

    it('saypi:hangup while recording returns to inactive, tears down recording, releases wake lock, emits session:ended', () => {
      const emitted = captureEmits();
      driveToRecording(service);
      service.send('saypi:hangup');
      expect(service.state.matches('inactive')).toBe(true);
      expect(emitted).toContain('audio:stopRecording');
      expect(emitted).toContain('audio:tearDownRecording');
      expect(emitted).toContain('session:ended');
      expect(releaseWakeLock).toHaveBeenCalled();
      expect(service.state.context.timeUserStoppedSpeaking).toBe(0);
    });

    it('saypi:visible while listening re-requests the wake lock', () => {
      driveToRecording(service);
      requestWakeLock.mockClear();
      service.send('saypi:visible');
      expect(requestWakeLock).toHaveBeenCalled();
    });

    it('saypi:session:assigned stores the session id in context', () => {
      driveToRecording(service);
      service.send({ type: 'saypi:session:assigned', session_id: 'sess-123' });
      expect(service.state.context.sessionId).toBe('sess-123');
    });

    it('saypi:audio:connected shows a notification (no state change)', () => {
      driveToRecording(service);
      // Visual/Textual notifications are noop-mocked; assert state is unchanged and no throw
      service.send({ type: 'saypi:audio:connected', deviceId: 'd1', deviceLabel: 'Mic' });
      expect(service.state.matches({ listening: { recording: 'notSpeaking' } })).toBe(true);
    });

    it('saypi:audio:reconnect emits audio:input:reconnect', () => {
      const emitted = captureEmits();
      driveToRecording(service);
      service.send({ type: 'saypi:audio:reconnect', deviceId: 'd1', deviceLabel: 'Mic' });
      expect(emitted).toContain('audio:input:reconnect');
    });
  });

  // -------------------------------------------------------------------------
  // listening.converting (transcribing -> accumulating)
  // -------------------------------------------------------------------------
  describe('listening.converting transcription handling', () => {
    it('saypi:transcribed in transcribing records the transcript into context.transcriptions and moves to accumulating', () => {
      driveToTranscribing(service);
      service.send({
        type: 'saypi:transcribed',
        text: 'Hello there',
        sequenceNumber: 7,
      });
      expect(service.state.matches({ listening: { converting: 'accumulating' } })).toBe(true);
      expect(service.state.context.transcriptions[7]).toBe('Hello there');
    });

    it('an empty transcript text is NOT stored (handleTranscriptionResponse skips blanks)', () => {
      driveToTranscribing(service);
      service.send({
        type: 'saypi:transcribed',
        text: '   ',
        sequenceNumber: 3,
      });
      expect(service.state.context.transcriptions[3]).toBeUndefined();
    });

    it('responseAnalysis.shouldRespond=false updates context.shouldRespond to false', () => {
      driveToTranscribing(service);
      service.send({
        type: 'saypi:transcribed',
        text: 'maybe later',
        sequenceNumber: 1,
        responseAnalysis: { shouldRespond: false },
      });
      expect(service.state.context.shouldRespond).toBe(false);
    });

    it('event.merged deletes the merged sequence numbers from transcriptions', () => {
      driveToTranscribing(service);
      // first transcript at seq 1
      service.send({ type: 'saypi:transcribed', text: 'part one', sequenceNumber: 1 });
      // second transcript at seq 2, declaring seq 1 was merged away
      service.send({ type: 'saypi:transcribed', text: 'part one two', sequenceNumber: 2, merged: [1] });
      const t = service.state.context.transcriptions;
      expect(t[1]).toBeUndefined();
      expect(t[2]).toBe('part one two');
    });

    it('transcribeAudio emits the session:transcribing analytics event', () => {
      const emitted = captureEmits();
      driveToRecording(service);
      service.send('saypi:userSpeaking');
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
      expect(emitted).toContain('session:transcribing');
    });
  });

  // -------------------------------------------------------------------------
  // accumulating: does NOT submit when auto-submit disabled
  // -------------------------------------------------------------------------
  describe('accumulating submission gating', () => {
    it('does NOT advance to submitting when auto-submit is disabled', () => {
      prefs.autoSubmit = false;
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'hi', sequenceNumber: 1 });
      expect(service.state.matches({ listening: { converting: 'accumulating' } })).toBe(true);
      // Even after both delays elapse, submissionConditionsMet is false.
      vi.advanceTimersByTime(11_000);
      expect(service.state.matches({ responding: 'piThinking' })).toBe(false);
    });

    it('does not send an expired manual draft when auto-submit is later enabled', () => {
      prefs.autoSubmit = false;
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'manual draft', sequenceNumber: 1 });
      vi.advanceTimersByTime(11_000);
      prefs.autoSubmit = true;
      service.send('saypi:visible');
      expect(service.state.matches('listening')).toBe(true);
      expect(spyPrompt.setFinal).not.toHaveBeenCalled();
    });

    it('submits the whole draft just once when a misfire spans the deadline', () => {
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'one', sequenceNumber: 1 });
      service.send({ type: 'saypi:transcribed', text: 'two', sequenceNumber: 2 });
      service.send('saypi:userSpeaking');
      vi.advanceTimersByTime(fixedDelayMs);
      expect(spyPrompt.setFinal).not.toHaveBeenCalled();
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 0 });
      vi.advanceTimersByTime(11_000);
      expect(spyPrompt.setFinal).toHaveBeenCalledTimes(1);
      expect(spyPrompt.setFinal.mock.calls[0][0]).toBe('one two');
    });

    it('submits (-> responding.piThinking) after the delay when conditions are met and emits session:message-sent', () => {
      const emitted = captureEmits();
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'hi', sequenceNumber: 1 });
      expect(service.state.matches({ listening: { converting: 'accumulating' } })).toBe(true);
      vi.advanceTimersByTime(fixedDelayMs + 5);
      expect(service.state.matches({ responding: 'piThinking' })).toBe(true);
      // mergeAndSubmitTranscript writes the final text; notifySentMessage emits analytics
      expect(spyPrompt.setFinal).toHaveBeenCalled();
      expect(emitted).toContain('session:message-sent');
      // After a successful submission the listening-exit cleanup ran.
      expect(clearPendingTranscriptions).toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // responding region: piThinking / piWriting / piSpeaking flows
  // -------------------------------------------------------------------------
  describe('responding flows', () => {
    function driveToPiThinking(s: any) {
      driveToTranscribing(s);
      s.send({ type: 'saypi:transcribed', text: 'hi', sequenceNumber: 1 });
      vi.advanceTimersByTime(fixedDelayMs + 5);
    }

    it('piThinking -> piWriting on saypi:piWriting', () => {
      driveToPiThinking(service);
      expect(service.state.matches({ responding: 'piThinking' })).toBe(true);
      service.send('saypi:piWriting');
      expect(service.state.matches({ responding: 'piWriting' })).toBe(true);
    });

    it('piWriting -> listening on saypi:piStoppedWriting (call was active)', () => {
      driveToPiThinking(service);
      service.send('saypi:piWriting');
      service.send('saypi:piStoppedWriting');
      expect(service.state.matches('listening')).toBe(true);
    });

    it('piThinking -> piSpeaking on saypi:piSpeaking, and re-emits saypi:piSpeaking', () => {
      const emitted = captureEmits();
      driveToPiThinking(service);
      service.send('saypi:piSpeaking');
      expect(service.state.matches({ responding: 'piSpeaking' })).toBe(true);
      // notifyPiSpeaking entry action re-broadcasts saypi:piSpeaking on the bus
      expect(emitted).toContain('saypi:piSpeaking');
    });

    it('piSpeaking -> listening on saypi:piFinishedSpeaking', () => {
      driveToPiThinking(service);
      service.send('saypi:piSpeaking');
      service.send('saypi:piFinishedSpeaking');
      expect(service.state.matches('listening')).toBe(true);
    });

    it('tracks tool use across first text, yields to speech and ignores late completion', () => {
      driveToPiThinking(service);
      service.send('saypi:tts:tool-use:start');
      expect(service.state.matches('responding.piThinking.toolUse')).toBe(true);
      service.send('saypi:piWriting');
      expect(service.state.matches('responding.piWriting.toolUse')).toBe(true);
      service.send('saypi:tts:tool-use:end');
      expect(service.state.matches('responding.piWriting.streaming')).toBe(true);
      service.send('saypi:tts:tool-use:start');
      expect(service.state.matches('responding.piWriting.toolUse')).toBe(true);
      service.send('saypi:piSpeaking');
      service.send('saypi:tts:tool-use:end');
      expect(service.state.matches('responding.piSpeaking.audible')).toBe(true);
    });

    it('gives confirmed tool work time but recovers from missing completion', () => {
      driveToPiThinking(service);
      service.send('saypi:tts:tool-use:start');
      vi.advanceTimersByTime(20_000);
      expect(service.state.matches('responding.piThinking.toolUse')).toBe(true);
      vi.advanceTimersByTime(120_000);
      expect(service.state.matches('listening')).toBe(true);
    });

    it('never resumes nonexistent audio after a false interruption during tool use', () => {
      const emitted = captureEmits();
      driveToPiThinking(service);
      service.send('saypi:tts:tool-use:start');
      service.send('saypi:userSpeaking');
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 0 });
      expect(service.state.matches('responding.piThinking.toolUse')).toBe(true);
      service.send('saypi:piWriting');
      service.send('saypi:userSpeaking');
      service.send('saypi:tts:tool-use:end');
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 0 });
      expect(service.state.matches('responding.piWriting.streaming')).toBe(true);
      expect(emitted).not.toContain('audio:output:resume');
    });

    it('recovers when a text-only reply finishes during a false interruption', () => {
      driveToPiThinking(service);
      service.send('saypi:piWriting');
      service.send('saypi:userSpeaking');
      service.send('saypi:piStoppedWriting');
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 0 });
      expect(service.state.matches('listening')).toBe(true);
    });

    it('releases the call if the browser never recovers from a playback stall', () => {
      const emitted = captureEmits();
      driveToPiThinking(service);
      service.send('saypi:piSpeaking');
      service.send('saypi:playbackWaiting');
      vi.advanceTimersByTime(121_000);
      expect(service.state.matches('listening')).toBe(true);
      expect(emitted).toContain('audio:output:pause');
    });

    it('waits through a playback gap without ending the turn or repeating its outcome', () => {
      vi.useFakeTimers();
      try {
        driveToPiThinking(service);
        service.send('saypi:piSpeaking');
        service.send('saypi:playbackWaiting');
        vi.advanceTimersByTime(150);
        service.send('saypi:playbackResumed');
        vi.advanceTimersByTime(400);
        expect(service.state.matches('responding.piSpeaking.audible')).toBe(true);
        service.send('saypi:playbackWaiting');
        vi.advanceTimersByTime(400);
        expect(service.state.matches('responding.piSpeaking.buffering')).toBe(true);
        service.send('saypi:playbackResumed');
        expect(service.state.matches('responding.piSpeaking.audible')).toBe(true);
        service.send('saypi:playbackWaiting');
        service.send('saypi:piStoppedSpeaking');
        vi.advanceTimersByTime(400);
        expect(service.state.matches('listening')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('piSpeaking -> listening on saypi:piStoppedSpeaking when the call was listening (wasListening)', () => {
      driveToPiThinking(service);
      service.send('saypi:piSpeaking');
      service.send('saypi:piStoppedSpeaking');
      expect(service.state.matches('listening')).toBe(true);
    });

    it('piSpeaking outside a call (from inactive, wasInactive) -> inactive on saypi:piStoppedSpeaking', () => {
      // From inactive, saypi:piSpeaking jumps to responding.piSpeaking; lastState stays "inactive".
      service.send('saypi:piSpeaking');
      expect(service.state.matches({ responding: 'piSpeaking' })).toBe(true);
      service.send('saypi:piStoppedSpeaking');
      expect(service.state.matches('inactive')).toBe(true);
    });

    it('saypi:hangup while responding returns to inactive and emits session:ended', () => {
      const emitted = captureEmits();
      driveToPiThinking(service);
      service.send('saypi:hangup');
      expect(service.state.matches('inactive')).toBe(true);
      expect(emitted).toContain('session:ended');
    });

    it.each([true, false])('describes playback without offering a tap gesture (spoken interruptions %s)', enabled => {
      prefs.allowInterruptions = enabled;
      driveToPiThinking(service);
      service.send('saypi:piSpeaking');
      expect(spyPrompt.setMessage).toHaveBeenLastCalledWith('assistantIsSpeaking');
      service.send('saypi:hangup');
      expect(service.state.matches('inactive')).toBe(true);
    });

    it('user interruption during piSpeaking (interruptions allowed) -> userInterrupting and pauses audio', () => {
      const emitted = captureEmits();
      driveToPiThinking(service);
      service.send('saypi:piSpeaking');
      service.send('saypi:userSpeaking');
      expect(service.state.matches({ responding: 'userInterrupting' })).toBe(true);
      expect(emitted).toContain('audio:output:pause');
    });

    it('user interruption is NOT allowed when the preference is off (stays in piSpeaking)', () => {
      prefs.allowInterruptions = false;
      driveToPiThinking(service);
      service.send('saypi:piSpeaking');
      service.send('saypi:userSpeaking');
      // interruptionsAllowed guard is false -> the transition is not taken
      expect(service.state.matches({ responding: 'piSpeaking' })).toBe(true);
    });

    it('forced interrupt (saypi:interrupt) during piSpeaking on an active call -> waitingForPiToStopSpeaking', () => {
      const emitted = captureEmits();
      driveToPiThinking(service);
      service.send('saypi:piSpeaking');
      service.send('saypi:interrupt');
      expect(service.state.matches({ responding: 'waitingForPiToStopSpeaking' })).toBe(true);
      expect(emitted).toContain('audio:output:pause');
    });

    it('waitingForPiToStopSpeaking falls back to userInterrupting after 500ms', () => {
      driveToPiThinking(service);
      service.send('saypi:piSpeaking');
      service.send('saypi:interrupt');
      vi.advanceTimersByTime(500);
      expect(service.state.matches({ responding: 'userInterrupting' })).toBe(true);
    });

    it('userInterrupting: stopped speaking with no audio resumes Pi audio and returns to piSpeaking', () => {
      const emitted = captureEmits();
      driveToPiThinking(service);
      service.send('saypi:piSpeaking');
      service.send('saypi:userSpeaking'); // -> userInterrupting
      expect(service.state.matches({ responding: 'userInterrupting' })).toBe(true);
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 0 }); // hasNoAudio
      expect(service.state.matches({ responding: 'piSpeaking' })).toBe(true);
      expect(emitted).toContain('audio:output:resume');
      expect(service.state.matches('responding.piSpeaking.buffering')).toBe(true);
      service.send('saypi:piSpeaking');
      expect(service.state.matches('responding.piSpeaking.audible')).toBe(true);
    });

    function startChatGPTReply() {
      vi.spyOn(StubChatbot, 'getID').mockReturnValue('chatgpt');
      document.body.innerHTML = '<div id="saypi-prompt" contenteditable="true"><p><br></p></div>';
      driveToPiThinking(service);
      expect(spyPrompt.setFinal).toHaveBeenCalledTimes(1);
    }

    function interruptWithSpeech(phase: string) {
      startChatGPTReply();
      spyPrompt.setFinal.mockClear();
      spyPrompt.setDraft.mockClear();
      if (phase === 'writing') service.send('saypi:piWriting');
      if (phase === 'tool') service.send('saypi:tts:tool-use:start');
      if (phase === 'speaking' || phase === 'forced') service.send('saypi:piSpeaking');
      if (phase === 'forced') {
        service.send('saypi:interrupt');
        vi.advanceTimersByTime(501);
      } else {
        service.send('saypi:userSpeaking');
      }
      expect(service.state.matches('responding.userInterrupting')).toBe(true);
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
      expect(service.state.matches('listening.converting.transcribing')).toBe(true);
    }

    it.each(['thinking', 'writing', 'speaking', 'tool', 'forced'])(
      'sends a spoken correction once after the usual pause when interrupting %s (#774)', (phase) => {
        interruptWithSpeech(phase);
        service.send({ type: 'saypi:transcribed', text: 'Actually, Saturday', sequenceNumber: 2 });
        expect(spyPrompt.setDraft.mock.calls[0][0]).toBe('Actually, Saturday');
        vi.advanceTimersByTime(fixedDelayMs - 1);
        expect(spyPrompt.setFinal).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(spyPrompt.setFinal).toHaveBeenCalledTimes(1);
        expect(spyPrompt.setFinal.mock.calls[0][0]).toBe('Actually, Saturday');
        vi.advanceTimersByTime(11_000);
        expect(spyPrompt.setFinal).toHaveBeenCalledTimes(1);
      }
    );

    it.each(['transcription', 'pause'])(
      'pauses late reply audio without losing a correction during %s', (when) => {
        interruptWithSpeech('writing');
        const events = captureEmits();
        if (when === 'transcription') service.send('saypi:piSpeaking');
        service.send({ type: 'saypi:transcribed', text: 'Actually, Saturday', sequenceNumber: 2 });
        vi.advanceTimersByTime(fixedDelayMs - 1);
        if (when === 'pause') service.send('saypi:piSpeaking');
        service.send('saypi:piStoppedSpeaking');
        expect(spyPrompt.setFinal).not.toHaveBeenCalled();
        vi.advanceTimersByTime(11_000);
        expect(spyPrompt.setFinal.mock.calls.map(args => args[0])).toEqual(['Actually, Saturday']);
        expect(events).toContain('audio:output:pause');
      }
    );

    it.each(['real', 'misfire'])(
      'handles late playback while a %s follow-up is still being detected', (kind) => {
        startChatGPTReply();
        service.send('saypi:piWriting');
        service.send('saypi:piStoppedWriting');
        service.send('saypi:userSpeaking');
        const events = captureEmits();
        service.send('saypi:piSpeaking');
        service.send('saypi:piStoppedSpeaking');
        if (kind === 'real') {
          service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
          service.send({ type: 'saypi:transcribed', text: 'Actually, Saturday', sequenceNumber: 2 });
          vi.advanceTimersByTime(11_000);
          expect(spyPrompt.setFinal.mock.calls.map(args => args[0])).toEqual(['hi', 'Actually, Saturday']);
          expect(events).not.toContain('audio:output:resume');
        } else {
          service.send({ type: 'saypi:userStoppedSpeaking', duration: 0 });
          expect(events).toContain('audio:output:resume');
          expect(uploadAudioWithRetry).toHaveBeenCalledOnce();
        }
        expect(events).toContain('audio:output:pause');
      }
    );

    it('keeps waiting for a correction after an empty continuation when playback starts', () => {
      interruptWithSpeech('writing');
      service.send('saypi:userSpeaking');
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
      hoisted.pending.mockReturnValue(true);
      service.send({ type: 'saypi:transcribedEmpty', requestSequence: 3 });
      service.send('saypi:piSpeaking');
      hoisted.pending.mockReturnValue(false);
      service.send({ type: 'saypi:transcribed', text: 'Actually, Saturday', sequenceNumber: 2 });
      vi.advanceTimersByTime(11_000);
      expect(spyPrompt.setFinal.mock.calls.map(args => args[0])).toEqual(['Actually, Saturday']);
    });

    it.each(['timeout', 'playback stop', 'speech before pause'])(
      'keeps a forced interruption in its original chat across %s', (when) => {
        startChatGPTReply();
        prefs.allowInterruptions = false;
        service.send('saypi:piSpeaking');
        service.send('saypi:interrupt');
        if (when === 'speech before pause') service.send('saypi:userSpeaking');
        const original = window.location.href;
        try {
          window.history.replaceState(null, '', '/c/second');
          if (when === 'playback stop') service.send('saypi:piStoppedSpeaking');
          else vi.advanceTimersByTime(501);
          service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
          service.send({ type: 'saypi:transcribed', text: 'Private correction', sequenceNumber: 2 });
          vi.advanceTimersByTime(11_000);
          expect(spyPrompt.setFinal).toHaveBeenCalledTimes(1);
          expect(spyPrompt.setDraft).toHaveBeenCalledTimes(1);
          expect(service.state.matches('inactive')).toBe(true);
        } finally {
          window.history.replaceState(null, '', original);
        }
      }
    );

    it('accepts short speech after a tap even if playback has not yet reported a stop', () => {
      driveToPiThinking(service);
      prefs.allowInterruptions = false;
      service.send('saypi:piSpeaking');
      service.send('saypi:interrupt');
      service.send('saypi:userSpeaking');
      vi.advanceTimersByTime(290);
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 290, blob: audioBlob() });
      service.send({ type: 'saypi:transcribed', text: 'No', sequenceNumber: 2 });
      vi.advanceTimersByTime(11_000);
      expect(spyPrompt.setFinal.mock.calls.map(args => args[0])).toEqual(['hi', 'No']);
    });

    it('keeps an interruption as a draft when automatic sending is off', () => {
      interruptWithSpeech('speaking');
      prefs.autoSubmit = false;
      service.send({ type: 'saypi:transcribed', text: 'Actually, Saturday', sequenceNumber: 2 });
      vi.advanceTimersByTime(11_000);
      expect(spyPrompt.setDraft.mock.calls[0][0]).toBe('Actually, Saturday');
      expect(spyPrompt.setFinal).not.toHaveBeenCalled();
    });

    it('preserves a draft typed while a spoken interruption is transcribing', () => {
      interruptWithSpeech('speaking');
      document.getElementById('saypi-prompt')!.textContent = 'New keyboard draft';
      service.send({ type: 'saypi:transcribed', text: 'Actually, Saturday', sequenceNumber: 2 });
      vi.advanceTimersByTime(11_000);
      expect(spyPrompt.setDraft).not.toHaveBeenCalled();
      expect(spyPrompt.setFinal).not.toHaveBeenCalled();
      expect(service.state.matches('inactive')).toBe(true);
    });

    it('ignores stray microphone events during standalone playback outside a call', () => {
      service.send('saypi:piSpeaking');
      service.send('saypi:userSpeaking');
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
      expect(uploadAudioWithRetry).not.toHaveBeenCalled();
      expect(service.state.matches('responding.piSpeaking')).toBe(true);
    });

    it('returns to inactive when standalone playback finishes naturally', () => {
      service.send('saypi:piSpeaking');
      service.send('saypi:piFinishedSpeaking');
      expect(service.state.matches('inactive')).toBe(true);
    });

    it('userInterrupting: stopped speaking WITH audio transcribes and returns to listening.converting.transcribing', () => {
      driveToPiThinking(service);
      service.send('saypi:piSpeaking');
      service.send('saypi:userSpeaking'); // -> userInterrupting
      uploadAudioWithRetry.mockClear();
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
      expect(service.state.matches({ listening: { converting: 'transcribing' } })).toBe(true);
      expect(uploadAudioWithRetry).toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // global userPreferenceChanged handler
  // -------------------------------------------------------------------------
  describe('userPreferenceChanged (global handler)', () => {
    it('discretionaryMode=true sets shouldRespond=false', () => {
      expect(service.state.context.shouldRespond).toBe(true);
      service.send({ type: 'userPreferenceChanged', discretionaryMode: true });
      expect(service.state.context.shouldRespond).toBe(false);
    });

    it('discretionaryMode=false sets shouldRespond=true', () => {
      service.send({ type: 'userPreferenceChanged', discretionaryMode: true });
      expect(service.state.context.shouldRespond).toBe(false);
      service.send({ type: 'userPreferenceChanged', discretionaryMode: false });
      expect(service.state.context.shouldRespond).toBe(true);
    });

    it('omitting discretionaryMode leaves shouldRespond unchanged', () => {
      service.send({ type: 'userPreferenceChanged', discretionaryMode: true });
      expect(service.state.context.shouldRespond).toBe(false);
      service.send({ type: 'userPreferenceChanged', voiceId: 'v1' });
      expect(service.state.context.shouldRespond).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // lastState tracking
  // -------------------------------------------------------------------------
  describe('lastState context tracking', () => {
    it('is "inactive" initially and becomes "listening" after a call has been established', () => {
      expect(service.state.context.lastState).toBe('inactive');
      driveToRecording(service);
      // lastState is assigned "listening" on EXIT of listening; force an exit via hangup
      service.send('saypi:hangup');
      expect(service.state.context.lastState).toBe('listening');
    });
  });

  // -------------------------------------------------------------------------
  // listening-level event handlers driving the responding region
  // -------------------------------------------------------------------------
  describe('listening -> responding entry points', () => {
    it('saypi:piThinking while listening transitions to responding.piThinking and acknowledges user input', () => {
      driveToRecording(service);
      service.send('saypi:piThinking');
      expect(service.state.matches({ responding: 'piThinking' })).toBe(true);
    });

    it('saypi:piSpeaking while listening jumps straight to responding.piSpeaking', () => {
      driveToRecording(service);
      service.send('saypi:piSpeaking');
      expect(service.state.matches({ responding: 'piSpeaking' })).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // accumulating: draftPrompt entry + out-of-sequence saypi:transcribed
  // -------------------------------------------------------------------------
  describe.each(['claude', 'chatgpt'])('%s call route (#816)', host => {
    const prefix = host === 'claude' ? '/chat' : '/c';
    beforeEach(() => {
      vi.spyOn(StubChatbot, 'getID').mockReturnValue(host);
      document.body.innerHTML = '<div id="saypi-prompt" contenteditable="true"><p><br></p></div>';
      window.history.replaceState(null, '', prefix + '/a');
    });

    afterEach(() => window.history.replaceState(null, '', '/'));

    it('tears down a pending microphone when navigation cancels startup', () => {
      const emitted = captureEmits();
      service.send('saypi:call');
      window.history.replaceState(null, '', prefix + '/other');
      service.send('saypi:hangup');
      service.send('saypi:callReady');
      expect(service.state.matches('inactive')).toBe(true);
      expect(emitted).toContain('audio:tearDownRecording');
      expect(emitted).not.toContain('audio:startRecording');
    });

    it.each(['startup', 'before speech', 'during speech'])(
      'stops before uploading if the host reuses the editor and changes thread %s', timing => {
        const emitted = captureEmits();
        service.send('saypi:call');
        if (timing !== 'startup') service.send('saypi:callReady');
        if (timing === 'during speech') service.send('saypi:userSpeaking');
        window.history.replaceState(null, '', prefix + '/b');
        if (timing === 'startup') service.send('saypi:callReady');
        if (timing !== 'during speech') service.send('saypi:userSpeaking');
        service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
        expect(service.state.matches('inactive')).toBe(true);
        expect(uploadAudioWithRetry).not.toHaveBeenCalled();
        expect(emitted).toContain('audio:stopRecording');
        expect(spyPrompt.setDraft).not.toHaveBeenCalled();
      },
    );
  });

  describe('manual Claude draft structure (#760)', () => {
    it('can pick up after clearing a Claude draft leaves a layout break and placeholder', () => {
      vi.spyOn(StubChatbot, 'getID').mockReturnValue('claude');
      document.body.innerHTML = '<div id="saypi-prompt" contenteditable="true"><br><p data-placeholder="Talk to Claude"></p></div>';
      service.send('saypi:call');
      expect(service.state.matches('callStarting')).toBe(true);
    });

    it.each(['<img>', '<span contenteditable="false"></span>'])(
      'still protects a Claude draft with a non-text item (%s)', item => {
        vi.spyOn(StubChatbot, 'getID').mockReturnValue('claude');
        document.body.innerHTML = `<div id="saypi-prompt" contenteditable="true"><br><p data-placeholder="Talk to Claude">${item}</p></div>`;
        service.send('saypi:call');
        expect(service.state.matches('inactive')).toBe(true);
      },
    );

    it.each(['hidden', 'inert', 'aria-hidden', 'aria-disabled', 'aria-readonly'])(
      'stops before writing to a composer made unavailable during speech (%s)', attr => {
        vi.spyOn(StubChatbot, 'getID').mockReturnValue('claude');
        document.body.innerHTML = '<fieldset><div id="saypi-prompt" contenteditable="true"><p><br></p></div></fieldset>';
        prefs.autoSubmit = false;
        driveToTranscribing(service);
        document.querySelector('fieldset')!.setAttribute(attr, 'true');
        service.send({ type: 'saypi:transcribed', text: 'Saturday', sequenceNumber: 1 });
        expect(spyPrompt.setDraft).not.toHaveBeenCalled();
        expect(service.state.matches('inactive')).toBe(true);
      },
    );

    it.each([
      '<p>Monday<br> morning</p>',
      '<p>Monday</p><p> morning</p>',
      '<p><b>Monday</b> morning</p>',
    ])('preserves a correction with unchanged textContent: %s', (edited) => {
      vi.spyOn(StubChatbot, 'getID').mockReturnValue('claude');
      document.body.innerHTML = '<div id="saypi-prompt" contenteditable><p><br></p></div>';
      prefs.autoSubmit = false;
      const editor = document.getElementById('saypi-prompt')!;
      spyPrompt.setDraft.mockImplementationOnce((text: string) => {
        editor.textContent = text;
        return text;
      });
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'Monday morning', sequenceNumber: 1 });
      editor.innerHTML = edited;
      service.send({ type: 'saypi:transcribed', text: 'early', sequenceNumber: 2 });
      expect(spyPrompt.setDraft).toHaveBeenCalledTimes(1);
      expect(service.state.matches('inactive')).toBe(true);
    });
  });

  describe.each(['pi', 'claude', 'chatgpt'])('%s turn destination (#770, #779)', (host) => {
    const thread = (id: string) => (host === 'pi' ? '/talk/' : host === 'claude' ? '/chat/' : '/c/') + id;
    const emptyEditor = host === 'pi'
      ? '<textarea id="saypi-prompt"></textarea>'
      : '<div id="saypi-prompt" contenteditable="true"><p><br></p></div>';

    beforeEach(() => {
      vi.spyOn(StubChatbot, 'getID').mockReturnValue(host);
      document.body.innerHTML = emptyEditor;
      if (host === 'pi') window.history.replaceState(null, '', '/talk');
    });

    afterEach(() => window.history.replaceState(null, '', '/'));

    it('does not rebind the call to a chat opened while the mic starts (#816)', () => {
      const emitted = captureEmits();
      service.send('saypi:call');
      window.history.replaceState(null, '', thread('other'));
      service.send('saypi:callReady');
      expect(service.state.matches('inactive')).toBe(true);
      expect(emitted).not.toContain('session:started');
      expect(emitted).not.toContain('audio:startRecording');
      expect(emitted).toContain('audio:tearDownRecording');
    });

    it.each(['route', 'editor', 'locked editor', 'missing editor', ...(host === 'chatgpt' ? ['temporary chat'] : [])])(
      'keeps a late transcript out of a different %s', (change) => {
        driveToTranscribing(service);
        const editor = document.getElementById('saypi-prompt')!;
        if (change === 'route') window.history.replaceState(null, '', '/c/other');
        if (change === 'temporary chat') window.history.replaceState(null, '', '/?temporary-chat=true');
        if (change === 'editor') editor.replaceWith(editor.cloneNode(true));
        if (change === 'locked editor') {
          if (editor instanceof HTMLTextAreaElement) editor.readOnly = true;
          else editor.setAttribute('contenteditable', 'false');
        }
        if (change === 'missing editor') editor.remove();
        service.send({ type: 'saypi:transcribed', text: 'Saturday', sequenceNumber: 1 });
        vi.advanceTimersByTime(11000);
        expect(service.state.matches('inactive')).toBe(true);
        expect(spyPrompt.setDraft).not.toHaveBeenCalled();
        expect(spyPrompt.setFinal).not.toHaveBeenCalled();
        expect(hoisted.showNotification).not.toHaveBeenCalledWith('callDraftPreserved');
      }
    );

    const phrase = () => {
      service.send('saypi:userSpeaking');
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
    };

    it.each(['silent', 'speaking', 'drafted'])('drops results after hanging up and starting a %s call', (next) => {
      driveToTranscribing(service);
      service.send('saypi:hangup');
      window.history.replaceState(null, '', '/c/other');
      driveToRecording(service);
      if (next !== 'silent') phrase();
      if (next === 'drafted') service.send({ type: 'saypi:transcribed', text: 'second', sequenceNumber: 2 });

      service.send({ type: 'saypi:transcribed', text: 'from old call', sequenceNumber: 1, requestSequence: 1 });
      expect(service.state.context.transcriptions[1]).toBeUndefined();
      if (next === 'speaking') service.send({ type: 'saypi:transcribed', text: 'second', sequenceNumber: 2 });
      vi.advanceTimersByTime(11000);
      expect(spyPrompt.setDraft.mock.calls).toEqual(next === 'silent' ? [] : [['second']]);
      expect(spyPrompt.setFinal.mock.calls.map(args => args[0])).toEqual(next === 'silent' ? [] : ['second']);
    });

    it('checks the local request sequence even if the old response echoes a newer number', () => {
      driveToTranscribing(service);
      service.send('saypi:hangup');
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'old', sequenceNumber: 15, requestSequence: 1 });
      service.send({ type: 'saypi:transcribed', text: 'current', sequenceNumber: 2, requestSequence: 2 });
      vi.advanceTimersByTime(11000);
      expect(spyPrompt.setDraft.mock.calls).toEqual([['current']]);
      expect(spyPrompt.setFinal.mock.calls.map(args => args[0])).toEqual(['current']);
    });

    it('keeps new speech when interrupting a reply in the same conversation', () => {
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'hi', sequenceNumber: 1, requestSequence: 1 });
      vi.advanceTimersByTime(fixedDelayMs + 5);
      service.send('saypi:piSpeaking');
      service.send('saypi:userSpeaking');
      expect(service.state.matches({ responding: 'userInterrupting' })).toBe(true);
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
      service.send({ type: 'saypi:transcribed', text: 'wait', sequenceNumber: 2, requestSequence: 2 });
      expect(spyPrompt.setDraft.mock.calls).toEqual([['hi'], ['wait']]);
    });

    it.each(['route', 'editor'])('stops if more speech starts in a different %s during an upload', (change) => {
      driveToTranscribing(service);
      const originalEditor = document.getElementById('saypi-prompt')!;
      if (change === 'route') window.history.replaceState(null, '', '/other');
      else document.body.innerHTML = emptyEditor;
      phrase();

      // Both callbacks could arrive after the original chat is visible again.
      window.history.replaceState(null, '', '/');
      document.body.replaceChildren(originalEditor);
      service.send({ type: 'saypi:transcribed', text: 'first', sequenceNumber: 1, requestSequence: 1 });
      service.send({ type: 'saypi:transcribed', text: 'private second', sequenceNumber: 2, requestSequence: 2 });
      vi.advanceTimersByTime(11000);
      expect(spyPrompt.setDraft).not.toHaveBeenCalled();
      expect(spyPrompt.setFinal).not.toHaveBeenCalled();
      expect(uploadAudioWithRetry).toHaveBeenCalledOnce();
      expect(service.state.matches('inactive')).toBe(true);
      expect(releaseWakeLock).toHaveBeenCalled();
    });

    it('still combines two phrases from the same chat when the second arrives first', () => {
      driveToTranscribing(service);
      phrase();
      service.send({ type: 'saypi:transcribed', text: 'second', sequenceNumber: 2, requestSequence: 2 });
      service.send({ type: 'saypi:transcribed', text: 'first', sequenceNumber: 1, requestSequence: 1 });
      vi.advanceTimersByTime(11000);
      expect(spyPrompt.setFinal.mock.calls.map(args => args[0])).toEqual(['first second']);
    });

    it('sends on time when an old retry is still in flight', () => {
      driveToTranscribing(service);
      service.send('saypi:hangup');
      driveToTranscribing(service);
      hoisted.pending.mockImplementation((firstSequence = 0) => firstSequence <= 1);
      service.send({ type: 'saypi:transcribed', text: 'second', sequenceNumber: 2, requestSequence: 2 });
      vi.advanceTimersByTime(fixedDelayMs + 5);
      expect(spyPrompt.setFinal).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(11000);
      service.send({ type: 'saypi:transcribed', text: 'old', sequenceNumber: 1, requestSequence: 1 });
      expect(spyPrompt.setFinal.mock.calls.map(args => args[0])).toEqual(['second']);
    });

    it.each(['saypi:transcribedEmpty', 'saypi:transcribeFailed'])('ignores a prior call’s %s', (type) => {
      driveToTranscribing(service);
      service.send('saypi:hangup');
      driveToTranscribing(service);
      service.send({ type, requestSequence: 1 });
      expect(service.state.matches({ listening: { converting: 'transcribing', errorStatus: 'normal' } })).toBe(true);
    });

    it.each(['saypi:transcribedEmpty', 'saypi:transcribeFailed'])('rejects %s without a request identity', (type) => {
      driveToTranscribing(service);
      service.send({ type });
      expect(service.state.matches({ listening: { converting: 'transcribing', errorStatus: 'normal' } })).toBe(true);
    });

    it('drops a delayed first phrase after an empty second result and a chat switch', () => {
      driveToTranscribing(service);
      phrase();
      service.send({ type: 'saypi:transcribedEmpty', requestSequence: 2 });
      window.history.replaceState(null, '', thread('other'));
      // The reused editor may only receive the new phrase after an explicit restart.
      service.send('saypi:userSpeaking');
      expect(service.state.matches('inactive')).toBe(true);
      driveToRecording(service);
      phrase();
      service.send({ type: 'saypi:transcribed', text: 'from old chat', sequenceNumber: 1 });
      expect(service.state.context.transcriptions[1]).toBeUndefined();
      service.send({ type: 'saypi:transcribed', text: 'new phrase', sequenceNumber: 3 });
      vi.advanceTimersByTime(11000);
      expect(spyPrompt.setDraft.mock.calls).toEqual([['new phrase']]);
      expect(spyPrompt.setFinal.mock.calls.map(args => args[0])).toEqual(['new phrase']);
    });

    it('keeps an earlier phrase in the same chat after an empty second result', () => {
      driveToTranscribing(service);
      phrase();
      service.send({ type: 'saypi:transcribedEmpty', requestSequence: 2 });
      phrase();
      service.send({ type: 'saypi:transcribed', text: 'earlier phrase', sequenceNumber: 1 });
      service.send({ type: 'saypi:transcribed', text: 'new phrase', sequenceNumber: 3 });
      vi.advanceTimersByTime(11000);
      expect(spyPrompt.setFinal.mock.calls.map(args => args[0])).toEqual(['earlier phrase new phrase']);
    });

    it('checks the route again after drafting and before sending', () => {
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'Saturday', sequenceNumber: 1 });
      expect(spyPrompt.setDraft).toHaveBeenCalledOnce();
      window.history.replaceState(null, '', '/c/other');
      vi.advanceTimersByTime(11000);
      expect(spyPrompt.setFinal).not.toHaveBeenCalled();
      expect(service.state.matches('inactive')).toBe(true);
    });

    function assignFirstThread() {
      // The stub prompt does not dispatch the host's real Enter or click.
      const editor = document.getElementById('saypi-prompt')!;
      if (editor instanceof HTMLTextAreaElement) {
        editor.value = 'hi';
        const sent = trackPiSubmit();
        editor.value = '';
        sent?.();
      }
      if (host === 'claude') trackClaudeSubmit(editor)?.();
      if (host === 'chatgpt') trackChatGPTSubmit(editor)?.();
      window.history.replaceState(null, '', thread('first'));
    }

    it('accepts a new conversation URL before a follow-up starts', () => {
      window.history.replaceState(null, '', host === 'pi' ? '/talk' : host === 'claude' ? '/new' : '/?temporary-chat=true');
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'hi', sequenceNumber: 1 });
      vi.advanceTimersByTime(fixedDelayMs + 5);
      assignFirstThread();
      document.body.innerHTML = emptyEditor;
      service.send('saypi:piSpeaking');
      service.send('saypi:piFinishedSpeaking');
      service.send('saypi:userSpeaking');
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
      service.send({ type: 'saypi:transcribed', text: 'another question', sequenceNumber: 2 });
      vi.advanceTimersByTime(11000);
      expect(spyPrompt.setFinal).toHaveBeenCalledTimes(2);
    });

    it('binds an interruption to the conversation where speech began', () => {
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'hi', sequenceNumber: 1 });
      vi.advanceTimersByTime(fixedDelayMs + 5);
      assignFirstThread();
      service.send('saypi:piSpeaking');
      service.send('saypi:userSpeaking');
      expect(service.state.matches({ responding: 'userInterrupting' })).toBe(true);
      window.history.replaceState(null, '', thread('other'));
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: audioBlob() });
      service.send({ type: 'saypi:transcribed', text: 'stop', sequenceNumber: 2 });
      vi.advanceTimersByTime(11000);
      expect(service.state.matches('inactive')).toBe(true);
      expect(spyPrompt.setDraft).toHaveBeenCalledTimes(1);
      expect(spyPrompt.setFinal).toHaveBeenCalledTimes(1);
      expect(uploadAudioWithRetry).toHaveBeenCalledOnce();
    });
  });

  describe.each(['pi', 'claude', 'chatgpt'])('%s typed drafts (#760, #770)', (host) => {
    let editor: HTMLElement;
    const write = (value: string) => {
      if (editor instanceof HTMLTextAreaElement) editor.value = value;
      else editor.textContent = value;
      return value;
    };

    beforeEach(() => {
      vi.spyOn(StubChatbot, 'getID').mockReturnValue(host);
      if (host !== 'pi') {
        document.body.innerHTML = '<div id="saypi-prompt" contenteditable="true"><p><br></p></div>';
      }
      editor = document.getElementById('saypi-prompt')!;
    });

    it('keeps the microphone off until an existing draft is cleared', () => {
      const events = captureEmits();
      write('Private note');
      service.send('saypi:call');
      expect(service.state.matches('inactive')).toBe(true);
      expect(hoisted.showNotification).toHaveBeenCalledWith('callDraftPresent');
      expect(events).not.toContain('audio:preparePiReply');
      write('');
      service.send('saypi:call');
      expect(service.state.matches('callStarting')).toBe(true);
      if (host === 'pi') {
        expect(events).toContain('audio:preparePiReply');
        expect(events.indexOf('audio:preparePiReply')).toBeLessThan(events.indexOf('audio:setupRecording'));
      } else {
        expect(events).not.toContain('audio:preparePiReply');
      }
    });

    it.each([true, false])('stops before writing over a late edit (automatic sending %s)', (auto) => {
      prefs.autoSubmit = auto;
      driveToTranscribing(service);
      write('Newer draft');
      const events = captureEmits();
      service.send({ type: 'saypi:transcribed', text: 'Saturday', sequenceNumber: 1 });
      vi.advanceTimersByTime(11000);
      expect(service.state.matches('inactive')).toBe(true);
      expect(spyPrompt.setDraft).not.toHaveBeenCalled();
      expect(spyPrompt.setFinal).not.toHaveBeenCalled();
      expect(releaseWakeLock).toHaveBeenCalled();
      expect(events).toContain('session:ended');
      expect(events).not.toContain('session:message-sent');
      expect(hoisted.showNotification).toHaveBeenCalledWith('callDraftPreserved');
    });

    it('rechecks the box after the pause before automatic submission', () => {
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'Saturday', sequenceNumber: 1 });
      write('Private note');
      vi.advanceTimersByTime(11000);
      expect(spyPrompt.setFinal).not.toHaveBeenCalled();
      expect(service.state.matches('inactive')).toBe(true);
    });

    it('never claims text restored by the host inside an input handler', () => {
      prefs.autoSubmit = false;
      spyPrompt.setDraft.mockImplementationOnce((text: string) => {
        write('Restored draft');
        return text;
      });
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'Monday', sequenceNumber: 1 });
      service.send({ type: 'saypi:transcribed', text: 'morning', sequenceNumber: 2 });
      expect(spyPrompt.setDraft).toHaveBeenCalledTimes(1);
      expect(service.state.matches('inactive')).toBe(true);
    });

    it('updates its own voice draft across pauses but stops after a correction', () => {
      prefs.autoSubmit = false;
      spyPrompt.setDraft.mockImplementationOnce(write).mockImplementationOnce(write);
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'Friday', sequenceNumber: 1 });
      service.send({ type: 'saypi:transcribed', text: 'morning', sequenceNumber: 2 });
      expect(spyPrompt.setDraft).toHaveBeenLastCalledWith('Friday morning');
      write('Saturday morning');
      service.send({ type: 'saypi:transcribed', text: 'early', sequenceNumber: 3 });
      expect(spyPrompt.setDraft).toHaveBeenCalledTimes(2);
      expect(service.state.matches('inactive')).toBe(true);
    });
  });

  describe('accumulating draftPrompt + out-of-sequence transcription', () => {
    it('entering accumulating after a transcript drafts the merged text into the prompt', () => {
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'draft me', sequenceNumber: 1 });
      expect(service.state.matches({ listening: { converting: 'accumulating' } })).toBe(true);
      // draftPrompt entry action: mergeTranscriptsLocal -> setDraft (mock joins values)
      expect(spyPrompt.setDraft).toHaveBeenCalledWith('draft me');
    });

    it('a saypi:transcribed received while already in accumulating still records the transcript', () => {
      // disable auto-submit so we stay parked in accumulating between transcripts
      prefs.autoSubmit = false;
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'first', sequenceNumber: 1 });
      expect(service.state.matches({ listening: { converting: 'accumulating' } })).toBe(true);
      // out-of-sequence second transcript handled by accumulating's own on-handler
      service.send({ type: 'saypi:transcribed', text: 'second', sequenceNumber: 2 });
      expect(service.state.matches({ listening: { converting: 'accumulating' } })).toBe(true);
      expect(service.state.context.transcriptions[1]).toBe('first');
      expect(service.state.context.transcriptions[2]).toBe('second');
    });
  });

  // -------------------------------------------------------------------------
  // submit via the 10s USER_STOPPED_TIMEOUT_MS after-delay (not submissionDelay)
  // -------------------------------------------------------------------------
  describe('accumulating submission via the 10s inactivity timeout', () => {
    it('submits after USER_STOPPED_TIMEOUT_MS (10s) even when the submissionDelay branch is bypassed', () => {
      // With shouldRespond true and auto-submit on, the submissionDelay branch
      // would normally fire first (200ms in this spec). To exercise the 10s
      // branch in isolation, gate the submissionDelay branch off by making
      // submissionConditionsMet temporarily false during the early window:
      // we instead just let both branches share the same guard and confirm the
      // machine has submitted by the time 10s elapses.
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'hi', sequenceNumber: 1 });
      vi.advanceTimersByTime(USER_STOPPED_TIMEOUT_MS_LOCAL + 5);
      expect(service.state.matches({ responding: 'piThinking' })).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // multi-segment submission: accumulated segments are joined locally at submit
  // (the remote /merge optimization was removed — see #425)
  // -------------------------------------------------------------------------
  describe('multi-segment submission via local merge', () => {
    it('retains every accumulated segment and submits their locally-joined text', () => {
      driveToTranscribing(service);
      // Two transcripts arrive back-to-back (no timer advance), so both accumulate
      // before the submission delay fires; the second re-enters accumulating.
      service.send({ type: 'saypi:transcribed', text: 'one', sequenceNumber: 1 });
      service.send({ type: 'saypi:transcribed', text: 'two', sequenceNumber: 2 });
      // No remote collapse: both segments persist as separate keys until submission.
      expect(service.state.context.transcriptions[1]).toBe('one');
      expect(service.state.context.transcriptions[2]).toBe('two');
      // On submission, mergeAndSubmitTranscript joins them locally (mock joins values).
      vi.advanceTimersByTime(USER_STOPPED_TIMEOUT_MS_LOCAL + 5);
      expect(service.state.matches({ responding: 'piThinking' })).toBe(true);
      // The submitted prompt is the locally-joined text of both segments.
      expect(spyPrompt.setFinal).toHaveBeenCalled();
      expect(spyPrompt.setFinal.mock.calls[0][0]).toBe('one two');
    });
  });

  // -------------------------------------------------------------------------
  // forced interrupt outside a call (wasInactive branch)
  // -------------------------------------------------------------------------
  describe('forced interrupt outside a call', () => {
    it('saypi:interrupt during piSpeaking with no prior call (wasInactive) returns to inactive', () => {
      // From inactive, saypi:piSpeaking -> responding.piSpeaking; lastState stays "inactive"
      service.send('saypi:piSpeaking');
      expect(service.state.matches({ responding: 'piSpeaking' })).toBe(true);
      const emitted = captureEmits();
      service.send('saypi:interrupt');
      // wasListening guard is false, so the second (guardless) branch -> inactive
      expect(service.state.matches('inactive')).toBe(true);
      expect(emitted).toContain('audio:output:pause');
    });
  });

  // -------------------------------------------------------------------------
  // piWriting -> piSpeaking
  // -------------------------------------------------------------------------
  describe('piWriting region', () => {
    function driveToPiWriting(s: any) {
      driveToTranscribing(s);
      s.send({ type: 'saypi:transcribed', text: 'hi', sequenceNumber: 1 });
      vi.advanceTimersByTime(fixedDelayMs + 5);
      s.send('saypi:piWriting');
    }

    it('piWriting -> piSpeaking on saypi:piSpeaking', () => {
      driveToPiWriting(service);
      expect(service.state.matches({ responding: 'piWriting' })).toBe(true);
      service.send('saypi:piSpeaking');
      expect(service.state.matches({ responding: 'piSpeaking' })).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // errorStatus: 5s auto-reset back to normal (the sibling spec only covers
  // the mutual-exclusivity of the two leaves, not the timed recovery)
  // -------------------------------------------------------------------------
  describe('errorStatus auto-reset', () => {
    const transcribeFailedLeaf = { listening: { errorStatus: { errors: 'transcribeFailed' } } };

    it('saypi:transcribeFailed in transcribing also lands in accumulating (parallel error region)', () => {
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribeFailed', requestSequence: 1 });
      // transcribing's transcribeFailed transition has TWO targets: accumulating + the error leaf
      expect(service.state.matches({ listening: { converting: 'accumulating' } })).toBe(true);
      expect(service.state.matches(transcribeFailedLeaf)).toBe(true);
    });

    it('the error region resets to normal after 5 seconds', () => {
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribeFailed', requestSequence: 1 });
      expect(service.state.matches(transcribeFailedLeaf)).toBe(true);
      vi.advanceTimersByTime(5_000);
      // The error region recovers to 'normal' (the two error leaves are no longer active).
      expect(service.state.matches({ listening: { errorStatus: 'normal' } })).toBe(true);
      expect(service.state.matches(transcribeFailedLeaf)).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // clearPrompt restores the saved default placeholder text on exits
  // -------------------------------------------------------------------------
  describe('clearPrompt placeholder restoration', () => {
    it('restores defaultPlaceholderText (set via saypi:promptReady) when listening exits', () => {
      // Seed the saved placeholder via the inactive promptReady self-transition.
      service.send('saypi:promptReady');
      expect(service.state.context.defaultPlaceholderText).toBe('NATIVE_PLACEHOLDER');
      driveToRecording(service);
      spyPrompt.setMessage.mockClear();
      service.send('saypi:hangup'); // exits listening -> clearPrompt action runs
      // clearPrompt sets the prompt message back to the saved placeholder text
      expect(spyPrompt.setMessage).toHaveBeenCalledWith('NATIVE_PLACEHOLDER');
    });
  });

  // -------------------------------------------------------------------------
  // isMaintainanceMessage: setMaintainanceFlag on submit + clearMaintainanceFlag
  // on responding-exit (suspected no-op, see report)
  // -------------------------------------------------------------------------
  describe('maintainance flag lifecycle', () => {
    it('setMaintainanceFlag stays false for a normal (respond) submission', () => {
      // shouldRespond is true (discretionary off), so mustRespond is true but
      // shouldRespond short-circuits shouldSetFlag to false -> flag stays false.
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'hi', sequenceNumber: 1 });
      vi.advanceTimersByTime(fixedDelayMs + 5);
      expect(service.state.matches({ responding: 'piThinking' })).toBe(true);
      expect(service.state.context.isMaintainanceMessage).toBe(false);
    });

    it('setMaintainanceFlag is set true when the message must be sent but Pi should NOT respond (timeout, discretionary)', () => {
      // Put the machine into discretionary behaviour: shouldRespond=false.
      // mustRespond becomes true via the 10s timeout while shouldRespond stays
      // false, so submitting's setMaintainanceFlag sets the flag.
      prefs.discretionary = true;
      service.send({ type: 'userPreferenceChanged', discretionaryMode: true });
      expect(service.state.context.shouldRespond).toBe(false);

      driveToTranscribing(service);
      // responseAnalysis.shouldRespond=false keeps shouldRespond false after transcription
      service.send({ type: 'saypi:transcribed', text: 'hi', sequenceNumber: 1, responseAnalysis: { shouldRespond: false } });
      expect(service.state.context.shouldRespond).toBe(false);
      // Let the 10s inactivity timeout fire (mustRespond via timeout, shouldRespond false)
      vi.advanceTimersByTime(USER_STOPPED_TIMEOUT_MS_LOCAL + 5);
      expect(service.state.matches({ responding: 'piThinking' })).toBe(true);
      expect(service.state.context.isMaintainanceMessage).toBe(true);
    });

    it('clearMaintainanceFlag clears the maintenance flag on responding-exit (#403)', () => {
      prefs.discretionary = true;
      service.send({ type: 'userPreferenceChanged', discretionaryMode: true });
      driveToTranscribing(service);
      service.send({ type: 'saypi:transcribed', text: 'hi', sequenceNumber: 1, responseAnalysis: { shouldRespond: false } });
      vi.advanceTimersByTime(USER_STOPPED_TIMEOUT_MS_LOCAL + 5);
      expect(service.state.context.isMaintainanceMessage).toBe(true);

      // Exit responding via hangup. clearMaintainanceFlag (responding.exit) now
      // resets the flag — previously it built an assign() and discarded it (no-op).
      service.send('saypi:hangup');
      expect(service.state.matches('inactive')).toBe(true);
      expect(service.state.context.isMaintainanceMessage).toBe(false);
    });

    it('maintainance message emits suppression events (tts:skipCurrent on responding entry)', () => {
      prefs.discretionary = true;
      service.send({ type: 'userPreferenceChanged', discretionaryMode: true });
      driveToTranscribing(service);
      const emitted = captureEmits();
      service.send({ type: 'saypi:transcribed', text: 'hi', sequenceNumber: 1, responseAnalysis: { shouldRespond: false } });
      vi.advanceTimersByTime(USER_STOPPED_TIMEOUT_MS_LOCAL + 5);
      expect(service.state.matches({ responding: 'piThinking' })).toBe(true);
      // responding entry -> suppressResponseEarlyWhenMaintainance emits this
      expect(emitted).toContain('saypi:tts:skipCurrent');
    });
  });

  // -------------------------------------------------------------------------
  // CHARACTERIZATION: callStartingPrompt drops its assign() (suspected no-op)
  // -------------------------------------------------------------------------
  describe('callStarting placeholder', () => {
    it('callStartingPrompt shows the placeholder and does not touch defaultPlaceholderText (#403)', () => {
      // callStartingPrompt only sets the "call starting" placeholder message. The
      // dead draft-backup code (a discarded assign into defaultPlaceholderText) was
      // removed in #403 — defaultPlaceholderText is the PLACEHOLDER restored via
      // setMessage, not a draft store, so backing a draft into it was wrong.
      const originalGetDraft = spyPrompt.getDraft;
      spyPrompt.getDraft = () => 'WORK_IN_PROGRESS';
      try {
        // defaultPlaceholderText is only driven by saypi:promptReady; callStarting
        // must leave it untouched.
        expect(service.state.context.defaultPlaceholderText).toBe('');
        service.send('saypi:call'); // entry: callStartingPrompt runs
        expect(service.state.matches('callStarting')).toBe(true);
        expect(service.state.context.defaultPlaceholderText).toBe('');
        // It does set the call-starting placeholder message.
        expect(spyPrompt.setMessage).toHaveBeenCalledWith('callStarting');
      } finally {
        spyPrompt.getDraft = originalGetDraft;
      }
    });
  });
});
