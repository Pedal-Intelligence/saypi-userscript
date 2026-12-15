import { describe, it, beforeAll, beforeEach, afterEach, expect, vi } from 'vitest';
import * as ApiClient from '../src/ApiClient';

// Mock ApiClient.callApi to control the response
vi.mock('../src/ApiClient', () => ({
  callApi: vi.fn(),
}));

// Avoid bootstrapping analytics machine via StateMachineService
const sendMock = vi.fn();
vi.mock('../src/StateMachineService.js', () => ({
  default: { conversationActor: { send: sendMock } },
}));

// Mock prefs used by uploadAudio
vi.mock('../src/prefs/PreferenceModule', () => ({
  UserPreferenceModule: {
    getInstance: () => ({
      getCachedLanguage: () => 'en-US',
      getCachedTranscriptionMode: () => null,
      getCachedDiscretionaryMode: () => false,
      getCachedRemoveFillerWords: () => false,
    }),
  },
}));

// Mock chatbot service
vi.mock('../src/chatbots/ChatbotService', () => ({
  ChatbotService: {
    getChatbot: vi.fn().mockResolvedValue({
      getID: () => 'mockbot',
      getNickname: () => Promise.resolve(null),
      getName: () => 'Mock Bot',
    }),
  },
}));

// Minimal config mock
vi.mock('../src/ConfigModule.js', () => ({
  config: { apiServerUrl: 'http://api.example.com' },
}));

describe('TranscriptionModule forwards tempo and pFinishedSpeaking', () => {
  let uploadAudioWithRetry: any;

  beforeAll(async () => {
    ({ uploadAudioWithRetry } = await import('../src/TranscriptionModule'));
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('includes tempo and pFinishedSpeaking in saypi:transcribed event payload', async () => {
    const audioBlob = new Blob(['test'], { type: 'audio/webm' });
    const responseJson = {
      text: 'I need a moment to...',
      tempo: 0.8611111111111112,
      pFinishedSpeaking: 0.2,
      sequenceNumber: 7,
    };
    (ApiClient.callApi as any).mockResolvedValue(
      new Response(JSON.stringify(responseJson), { status: 200 })
    );

    await uploadAudioWithRetry(audioBlob, 1500, {});

    // Find the call that sent the transcribed event (v5: single event object)
    const calls = sendMock.mock.calls.filter((c) => c[0]?.type === 'saypi:transcribed');
    expect(calls.length).toBe(1);
    const payload = calls[0][0];
    expect(payload).toMatchObject({
      text: responseJson.text,
      sequenceNumber: responseJson.sequenceNumber,
      tempo: responseJson.tempo,
      pFinishedSpeaking: responseJson.pFinishedSpeaking,
    });
  });
});


describe('TranscriptionModule retry ordering (#715)', () => {
  const blob = new Blob(['speech'], {type: 'audio/wav'});
  const api = vi.mocked(ApiClient.callApi);
  const respond: typeof ApiClient.callApi = async (_, options) => {
    const sequenceNumber = Number((options?.body as FormData).get('sequenceNumber'));
    return new Response(JSON.stringify({ text: 'a phrase', sequenceNumber }));
  };

  beforeEach(async () => {
    const { clearPendingTranscriptions } = await import('../src/TranscriptionModule');
    clearPendingTranscriptions();
    api.mockReset().mockImplementation(respond);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([{ text: 'Saturday.' }, { text: 'Saturday.', sequenceNumber: null }])(
    'delivers raw text under the local request number when post-processing times out (#782): %j', async (raw) => {
      const { uploadAudioWithRetry, isTranscriptionPending } = await import('../src/TranscriptionModule');
      const { default: bus } = await import('../src/events/EventBus');
      const completed = vi.fn();
      bus.once('saypi:transcription:completed', completed);
      api.mockResolvedValueOnce(new Response(JSON.stringify(raw)));
      const sequenceNumber = await uploadAudioWithRetry(blob, 1200);
      expect(sendMock).toHaveBeenLastCalledWith({
        type: 'saypi:transcribed', text: raw.text, sequenceNumber, requestSequence: sequenceNumber,
      });
      expect(completed).toHaveBeenCalledWith({ text: raw.text, sequenceNumber });
      expect(isTranscriptionPending()).toBe(false);
    }
  );

  it('finishes an empty raw response and identifies its dictation target (#782)', async () => {
    const { uploadAudioWithRetry, isTranscriptionPending } = await import('../src/TranscriptionModule');
    const { default: bus } = await import('../src/events/EventBus');
    const empty = vi.fn();
    bus.once('saypi:transcription:empty', empty);
    api.mockResolvedValueOnce(new Response(JSON.stringify({ text: '' })));
    const sequenceNumber = await uploadAudioWithRetry(blob, 800);
    expect(isTranscriptionPending()).toBe(false);
    expect(sendMock).toHaveBeenLastCalledWith({ type: 'saypi:transcribedEmpty', requestSequence: sequenceNumber });
    expect(empty).toHaveBeenCalledWith({ sequenceNumber });
  });

  it('keeps the echoed number in the payload but completes only its own upload (#782)', async () => {
    const { uploadAudioWithRetry, isTranscriptionPending, getCurrentSequenceNumber } =
      await import('../src/TranscriptionModule');
    const { default: bus } = await import('../src/events/EventBus');
    const received = vi.fn();
    bus.once('saypi:transcription:received', received);
    const second = getCurrentSequenceNumber() + 2;
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    api.mockImplementation(async (url, options) => {
      const local = Number((options?.body as FormData).get('sequenceNumber'));
      if (local === second) {
        await slow;
        return respond(url, options);
      }
      return new Response(JSON.stringify({ text: 'First', sequenceNumber: second }));
    });
    const firstUpload = uploadAudioWithRetry(blob, 1200);
    const secondUpload = uploadAudioWithRetry(blob, 900);
    expect(await firstUpload).toBe(second - 1);
    const secondStillPending = isTranscriptionPending(second);
    release();
    expect(await secondUpload).toBe(second);
    expect(secondStillPending).toBe(true);
    expect(sendMock).toHaveBeenCalledWith({
      type: 'saypi:transcribed', text: 'First', sequenceNumber: second, requestSequence: second - 1,
    });
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ sequenceNumber: second - 1 }));
    expect(isTranscriptionPending()).toBe(false);
  });

  it('identifies empty and failed phrases for the conversation actor (#770)', async () => {
    const { uploadAudioWithRetry, getCurrentSequenceNumber } = await import('../src/TranscriptionModule');
    const next = getCurrentSequenceNumber() + 1;
    api.mockResolvedValueOnce(new Response(JSON.stringify({ text: '', sequenceNumber: next })));
    await uploadAudioWithRetry(blob, 1200);
    api.mockRejectedValueOnce(new Error('refused'));
    await expect(uploadAudioWithRetry(blob, 1200)).rejects.toThrow('refused');
    expect(sendMock).toHaveBeenCalledWith({ type: 'saypi:transcribedEmpty', requestSequence: next });
    expect(sendMock).toHaveBeenCalledWith({ type: 'saypi:transcribeFailed', requestSequence: next + 1 });
  });

  it('excludes an old retry from the next call’s pending requests (#770)', async () => {
    const { clearPendingTranscriptions, getCurrentSequenceNumber, isTranscriptionPending, uploadAudioWithRetry } =
      await import('../src/TranscriptionModule');
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    api.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const old = uploadAudioWithRetry(blob, 1200);
    await vi.advanceTimersByTimeAsync(500);
    clearPendingTranscriptions();
    const first = getCurrentSequenceNumber() + 1;
    api.mockImplementationOnce(async (...args) => {
      await slow;
      return respond(...args);
    });
    await vi.advanceTimersByTimeAsync(500);
    const current = uploadAudioWithRetry(blob, 800);
    expect(isTranscriptionPending(first)).toBe(true);
    await current;
    expect(isTranscriptionPending()).toBe(true);
    expect(isTranscriptionPending(first)).toBe(false);
    release();
    expect(await old).toBe(first - 1);
    expect(isTranscriptionPending()).toBe(false);
  });

  it('unblocks the draft as soon as the retry succeeds and binds its dictation target once', async () => {
    const { uploadAudioWithRetry, isTranscriptionPending } = await import('../src/TranscriptionModule');
    api.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const bind = vi.fn();
    const first = uploadAudioWithRetry(blob, 1200, {}, undefined, 3, undefined, undefined, undefined, undefined, bind);
    await vi.advanceTimersByTimeAsync(500);
    expect(isTranscriptionPending()).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    const seq = await first;
    expect(api).toHaveBeenCalledTimes(2);
    expect(isTranscriptionPending()).toBe(false);
    expect(bind.mock.calls).toEqual([[seq]]);
  });

  it('keeps speech order if another phrase arrives during backoff', async () => {
    const { uploadAudioWithRetry, isTranscriptionPending } = await import('../src/TranscriptionModule');
    api.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const first = uploadAudioWithRetry(blob, 1200);
    await vi.advanceTimersByTimeAsync(500);
    const second = await uploadAudioWithRetry(blob, 800);
    expect(isTranscriptionPending()).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(await first).toBe(second - 1);
    const sequences = api.mock.calls.map(([, options]) => Number((options?.body as FormData).get('sequenceNumber')));
    expect(sequences).toEqual([second - 1, second, second - 1]);
    expect(isTranscriptionPending()).toBe(false);
  });

  it('does not clear another phrase when the retry completes', async () => {
    const { uploadAudioWithRetry, isTranscriptionPending } = await import('../src/TranscriptionModule');
    let resume!: () => void;
    const slow = new Promise<void>(resolve => { resume = resolve; });
    api.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockImplementationOnce(async (...args) => {
      await slow;
      return respond(...args);
    });
    const first = uploadAudioWithRetry(blob, 1000);
    await vi.advanceTimersByTimeAsync(500);
    const other = uploadAudioWithRetry(blob, 500);
    await vi.advanceTimersByTimeAsync(500);
    await first;
    expect(isTranscriptionPending()).toBe(true);
    resume();
    await other;
    expect(isTranscriptionPending()).toBe(false);
  });

  it('attributes a failed retry to its own phrase even when another upload finished first', async () => {
    const { uploadAudioWithRetry, getCurrentSequenceNumber } = await import('../src/TranscriptionModule');
    const { default: bus } = await import('../src/events/EventBus');
    const failed = vi.fn();
    bus.once('saypi:transcription:failed', failed);
    api.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const first = uploadAudioWithRetry(blob, 1200);
    const firstSequence = getCurrentSequenceNumber();
    await vi.advanceTimersByTimeAsync(500);
    await uploadAudioWithRetry(blob, 800);
    api.mockRejectedValueOnce(new Error('refused'));
    const rejected = expect(first).rejects.toThrow('refused');
    await vi.advanceTimersByTimeAsync(500);
    await rejected;
    expect(failed).toHaveBeenCalledWith({ sequenceNumber: firstSequence });
  });

  it('only sends phrases that preceded the clip even if dictation updates the field during backoff', async () => {
    const { uploadAudioWithRetry, getCurrentSequenceNumber } = await import('../src/TranscriptionModule');
    const previous = getCurrentSequenceNumber();
    const bucket: Record<number, string> = { [previous]: 'first' };
    api.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const middle = uploadAudioWithRetry(blob, 1200, bucket);
    await vi.advanceTimersByTimeAsync(500);
    bucket[previous + 2] = 'third';
    await vi.advanceTimersByTimeAsync(500);
    await middle;
    const messages = api.mock.calls.map(([, options]) =>
      JSON.parse(String((options?.body as FormData).get('messages')))
    );
    const context = [{ role: 'user', content: 'first', sequenceNumber: previous }];
    expect(messages).toEqual([context, context]);
  });

  it('keeps a slow failed attempt pending during the scheduled retry', async () => {
    const { uploadAudioWithRetry, isTranscriptionPending } = await import('../src/TranscriptionModule');
    api.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 9500));
      throw new TypeError('Failed to fetch');
    });
    const first = uploadAudioWithRetry(blob, 1200);
    await vi.advanceTimersByTimeAsync(10100);
    expect(isTranscriptionPending()).toBe(true);
    await vi.advanceTimersByTimeAsync(400);
    await first;
    expect(isTranscriptionPending()).toBe(false);
  });

  it('keeps the existing finite grace period for a terminal failure', async () => {
    const { uploadAudioWithRetry, isTranscriptionPending } = await import('../src/TranscriptionModule');
    api.mockRejectedValueOnce(new Error('refused'));
    await expect(uploadAudioWithRetry(blob, 1200)).rejects.toThrow('refused');
    expect(isTranscriptionPending()).toBe(true);
    await vi.advanceTimersByTimeAsync(10001);
    expect(isTranscriptionPending()).toBe(false);
  });
});
