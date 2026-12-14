import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { calculateDelay } from '../../src/TimerModule';
import { createTestActor } from './support/testActor';

// Mocks needed by ConversationMachine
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
  }
  class NoopTextual { showNotification() {}; hideNotification() {}; }
  class NoopVisual { listeningStopped() {}; listeningTimeRemaining() {}; }
  return {
    AudibleNotificationsModule: NoopAudible,
    TextualNotificationsModule: NoopTextual,
    VisualNotificationsModule: NoopVisual,
  };
});

vi.mock('../../src/audio/AudioControlsModule', () => ({
  default: vi.fn().mockImplementation(() => ({
    activateAudioOutput: vi.fn(),
  })),
}));

vi.mock('../../src/WakeLockModule', () => ({
  requestWakeLock: vi.fn(),
  releaseWakeLock: vi.fn(),
}));

vi.mock('../../src/i18n', () => ({
  default: vi.fn(() => 'msg'),
}));

// Force a deterministic dynamic delay from submissionDelay
let selectedPause = "natural";
const fixedDelayMs = 200;
vi.mock('../../src/TimerModule', () => ({
  calculateDelay: vi.fn(() => fixedDelayMs),
}));

// Ensure no pending transcriptions block readiness
vi.mock('../../src/TranscriptionModule', () => ({
  uploadAudioWithRetry: vi.fn(() => Promise.resolve(1)),
  isTranscriptionPending: vi.fn(() => false),
  clearPendingTranscriptions: vi.fn(),
  getCurrentSequenceNumber: vi.fn(() => 1),
}));

// Keep local merge cheap; the machine joins segments locally at submission time.
vi.mock('../../src/TranscriptMergeService', () => ({
  TranscriptMergeService: vi.fn().mockImplementation(() => ({
    mergeTranscriptsLocal: (t: Record<number,string>) => Object.values(t).join(' '),
  })),
}));

vi.mock('../../src/prefs/PreferenceModule', () => ({
  UserPreferenceModule: {
    getInstance: () => ({
      getLanguage: () => Promise.resolve('en'),
      getDiscretionaryMode: () => Promise.resolve(false),
      getCachedDiscretionaryMode: () => false,
      getCachedAutoSubmit: () => true,
      getCachedConversationPause: () => selectedPause,
      getCachedAllowInterruptions: () => true,
      getCachedNickname: () => null,
    }),
  },
}));

// System under test
import { createConversationMachine } from '../../src/state-machines/ConversationMachine';

// Minimal Chatbot stub for the machine
class StubPrompt {
  setMessage(_: string) {}
  setDraft(_: string) {}
  setFinal(_: string) {}
}
const StubChatbot = {
  getName: () => 'MockBot',
  getPrompt: () => new StubPrompt(),
  getContextWindowCapacityCharacters: () => 1000000,
};

describe('ConversationMachine submissionDelay scheduling', () => {
  let service: any;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_000_000));
    const machine = createConversationMachine(StubChatbot as any);
    service = createTestActor(machine);
    service.start();
    // Start call and begin recording
    service.send('saypi:call');
    service.send('saypi:callReady');
    expect(service.state.matches({ listening: { recording: 'notSpeaking', converting: 'accumulating' } }) ||
           service.state.matches({ listening: { recording: 'notSpeaking', converting: 'transcribing' } }) ||
           service.state.matches({ listening: { recording: 'notSpeaking' } })).toBe(true);
  });

  afterEach(() => {
    try { service?.stop(); } catch {}
    selectedPause = "natural";
    vi.useRealTimers();
  });

  function finishSegment() {
    service.send('saypi:userSpeaking');
    service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: new Blob(['a']) });
  }

  function transcript() {
    service.send({ type: 'saypi:transcribed', text: 'Finished.', sequenceNumber: 1, pFinishedSpeaking: 0.9 });
  }

  function misfire() {
    service.send('saypi:userSpeaking');
    service.send({ type: 'saypi:userStoppedSpeaking', duration: 0 });
  }

  it('uses the last spoken phrase for timing even when an older upload finishes last', () => {
    finishSegment();
    finishSegment();
    service.send({ type: 'saypi:transcribed', text: 'and then', sequenceNumber: 2,
      pFinishedSpeaking: 0.1, tempo: 0.8 });
    transcript();
    expect(vi.mocked(calculateDelay).mock.calls.at(-1)).toEqual([
      service.state.context.timeUserStoppedSpeaking, 0.1, 0.8, 7000,
    ]);
  });

  it('does not let an old retry override the latest response decision', () => {
    finishSegment();
    finishSegment();
    service.send({ type: 'saypi:transcribed', text: 'and then', sequenceNumber: 2,
      responseAnalysis: { shouldRespond: false } });
    transcript();
    vi.advanceTimersByTime(500);
    expect(service.state.context.shouldRespond).toBe(false);
    expect(service.state.matches('listening')).toBe(true);
  });

  it.each([50, 500, 11000])('submits a buffered draft after a rejected sound lasting %i ms', duration => {
    finishSegment();
    transcript();
    vi.advanceTimersByTime(75);
    service.send('saypi:userSpeaking');
    vi.advanceTimersByTime(duration);
    expect(service.state.matches('listening')).toBe(true);
    service.send({ type: 'saypi:userStoppedSpeaking', duration: 0 });
    vi.advanceTimersByTime(11000);
    expect(service.state.matches('responding')).toBe(true);
  });

  it.each([['short', 4500], ['natural', 7000], ['long', 10000]] as const)(
    'passes the %s pause to the adaptive delay for a real turn', (mode, budget) => {
      selectedPause = mode;
      finishSegment();
      transcript();
      expect(vi.mocked(calculateDelay).mock.calls.at(-1)?.[3]).toBe(budget);
    },
  );

  it('handles a misfire while transcription is still in flight', () => {
    finishSegment();
    misfire();
    expect(service.state.matches({ listening: { converting: 'transcribing' } })).toBe(true);
    transcript();
    vi.advanceTimersByTime(11000);
    expect(service.state.matches('responding')).toBe(true);
  });

  it('keeps the original deadline when a short sound is discarded', () => {
    finishSegment();
    const end = Date.now();
    transcript();
    vi.advanceTimersByTime(75);
    misfire();
    expect(service.state.context.userIsSpeaking).toBe(false);
    expect(service.state.context.timeUserStoppedSpeaking).toBe(end);
    vi.advanceTimersByTime(fixedDelayMs - 76);
    expect(service.state.matches('listening')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(service.state.matches('responding')).toBe(true);
  });

  it('does not send if a real continuation is still being encoded or transcribed', () => {
    finishSegment();
    transcript();
    service.send('saypi:userSpeaking');
    vi.advanceTimersByTime(11000);
    service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, audioBuffer: new ArrayBuffer(16) });
    expect(service.state.matches({ listening: { recording: 'userSpeaking' } })).toBe(true);
    service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: new Blob(['b']) });
    vi.advanceTimersByTime(11000);
    expect(service.state.matches({ listening: { converting: 'transcribing' } })).toBe(true);
    service.send({ type: 'saypi:transcribed', text: 'And another thing.', sequenceNumber: 2 });
    expect(service.state.context.transcriptions).toEqual({ 1: 'Finished.', 2: 'And another thing.' });
    vi.advanceTimersByTime(fixedDelayMs);
    expect(service.state.matches('responding')).toBe(true);
  });

  it('does not send a blank draft or revive one after hangup', () => {
    misfire();
    vi.advanceTimersByTime(11000);
    expect(service.state.matches('listening')).toBe(true);
    finishSegment();
    transcript();
    service.send('saypi:userSpeaking');
    vi.advanceTimersByTime(fixedDelayMs);
    service.send('saypi:hangup');
    service.send({ type: 'saypi:userStoppedSpeaking', duration: 0 });
    vi.advanceTimersByTime(11000);
    expect(service.state.matches('inactive')).toBe(true);
  });

  it('honours the silence fallback at the exact deadline after a misfire', () => {
    finishSegment();
    service.send({ type: 'saypi:transcribed', text: 'More...', sequenceNumber: 1, responseAnalysis: { shouldRespond: false } });
    misfire();
    vi.advanceTimersByTime(9999);
    expect(service.state.matches('listening')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(service.state.matches('responding')).toBe(true);
  });

  for (const result of ['saypi:transcribedEmpty', 'saypi:transcribeFailed']) {
    it.each([true, false])('keeps recording across ' + result + ' (transcribing=%s)', transcribing => {
      finishSegment();
      transcript();
      if (transcribing) finishSegment();
      service.send('saypi:userSpeaking');
      service.send({ type: result });
      vi.advanceTimersByTime(11000);
      expect(service.state.matches({ listening: { recording: 'userSpeaking' } })).toBe(true);
      service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob: new Blob(['c']) });
      service.send({ type: 'saypi:transcribed', text: 'More.', sequenceNumber: 3 });
      expect(service.state.context.transcriptions).toEqual({ 1: 'Finished.', 3: 'More.' });
      vi.advanceTimersByTime(fixedDelayMs);
      expect(service.state.matches('responding')).toBe(true);
    });
  }

  it('fires submitting after the calculated remaining delay', async () => {
    // Move to speaking then stopped speaking
    service.send('saypi:userSpeaking');
    expect(service.state.matches({ listening: { recording: 'userSpeaking' } })).toBe(true);

    // User stops speaking now
    const blob = new Blob(['a'], { type: 'audio/webm' });
    service.send({ type: 'saypi:userStoppedSpeaking', duration: 800, blob });
    expect(service.state.matches({ listening: { converting: 'transcribing' } })).toBe(true);

    // After 50ms we receive a transcript (delay computation mocked)
    vi.advanceTimersByTime(50);
    const pFinished = 0.2; // not used when mocked
    const tempo = 0.8611111111111112;
    service.send({
      type: 'saypi:transcribed',
      text: 'I need a moment to...',
      sequenceNumber: 1,
      pFinishedSpeaking: pFinished,
      tempo,
    });
    expect(service.state.matches({ listening: { converting: 'accumulating' } })).toBe(true);
    // Sanity on readiness criteria
    const ctx = service.state.context as any;
    expect(Object.keys(ctx.transcriptions).length).toBe(1);
    expect(ctx.isTranscribing).toBe(false);
    expect(ctx.userIsSpeaking).toBe(false);
    expect(ctx.shouldRespond).toBe(true);

    const expectedRemaining = fixedDelayMs;

    // Advance almost to the expected delay; should still be accumulating (not yet submitting/responding)
    vi.advanceTimersByTime(Math.max(expectedRemaining - 2, 0));
    expect(service.state.matches({ listening: { converting: 'accumulating' } }) || service.state.matches({ listening: 'accumulating' } as any)).toBe(true);
    expect(service.state.matches({ responding: 'piThinking' })).toBe(false);

    // Advance past the remaining time; now it should be submitting
    vi.advanceTimersByTime(4);
    // Submitting transitions immediately (always) to responding.piThinking
    expect(service.state.matches({ responding: 'piThinking' })).toBe(true);
  });
});
