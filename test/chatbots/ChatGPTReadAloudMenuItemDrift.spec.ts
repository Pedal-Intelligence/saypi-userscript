import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// Mirror the mocks used by ChatGPTAutoReadAloud.spec.ts so the chatbot/message
// controls can be constructed in isolation.
vi.mock('../../src/tts/TTSControlsModule', () => ({
  TTSControlsModule: {
    getInstance: () => ({
      createGenerateSpeechButton: () => document.createElement('button'),
      createCopyButton: () => document.createElement('button'),
      addCostBasis: () => undefined,
      updateCostBasis: () => undefined,
    }),
  },
}));

let readAloudEnabled = true;
const setCallActive = () => {
  (globalThis as any).StateMachineService = {
    conversationActor: {
      getSnapshot: () => ({
        matches: (s: string) => s === 'listening' || String(s).startsWith('responding'),
      }),
    },
  };
};

vi.mock('../../src/prefs/PreferenceModule', async (orig) => {
  const actual = await vi.importActual<any>('../../src/prefs/PreferenceModule');
  return {
    ...actual,
    UserPreferenceModule: {
      getInstance: () => ({ getCachedAutoReadAloudChatGPT: () => readAloudEnabled }),
    },
  };
});

vi.mock('../../src/chatbots/Pi', () => ({ PiAIChatbot: class {} }));

import { captureMessagesPresentAtCallStart, trackChatGPTSubmit } from '../../src/chatbots/chatgpt/readAloudGating';
import EventBus from '../../src/events/EventBus';
import ChatGPTChatbot from '../../src/chatbots/ChatGPT';

/**
 * Faithful reproduction of the live chatgpt.com DOM (verified 2026-06-21):
 *  - The assistant turn is a <section data-turn="assistant"> (already handled by #384).
 *  - The action bar holds copy / share / "Switch model" / "More actions" buttons.
 *  - There is NO direct read-aloud button — read-aloud lives ONLY in the overflow menu.
 *  - The "Read aloud" menu item is a <div role="menuitem"
 *    data-testid="voice-play-turn-action-button"> (NOT a <button>, and with NO
 *    aria-label). It is portaled to <body> inside a Radix menu and only exists in the
 *    DOM while the menu is open.
 */
describe('ChatGPT auto Read Aloud — direct and overflow controls', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    captureMessagesPresentAtCallStart();
    setCallActive();
    readAloudEnabled = true;
  });

  afterEach(() => {
    EventBus.emit('session:ended');
    window.history.replaceState(null, '', '/');
    vi.useRealTimers();
  });

  function buildAssistantSection() {
    const list = document.createElement('div');
    list.className = 'chat-history present-messages';
    document.body.appendChild(list);

    const section = document.createElement('section');
    section.setAttribute('data-turn', 'assistant');
    section.setAttribute('data-testid', 'conversation-turn-2');
    section.setAttribute('data-turn-id', 'bb42e1c9-6b0d-4677-8a48-60e756717a5a');
    const content = document.createElement('div');
    content.className = 'markdown';
    content.textContent = 'Good morning, Ross.';
    section.appendChild(content);
    list.appendChild(section);
    return { list, section };
  }

  function buildActionBar(section: HTMLElement) {
    // Single flex row whose direct children are all the action buttons (matches live).
    const bar = document.createElement('div');

    const copy = document.createElement('button');
    copy.setAttribute('data-testid', 'copy-turn-action-button');
    copy.setAttribute('aria-label', 'Copy response');
    bar.appendChild(copy);

    const share = document.createElement('button');
    share.setAttribute('aria-label', 'Share');
    bar.appendChild(share);

    const switchModel = document.createElement('button');
    switchModel.setAttribute('aria-haspopup', 'menu');
    switchModel.setAttribute('aria-expanded', 'false');
    switchModel.setAttribute('aria-label', 'Switch model');
    bar.appendChild(switchModel);

    const more = document.createElement('button');
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    more.setAttribute('data-state', 'closed');
    more.setAttribute('aria-label', 'More actions');
    bar.appendChild(more);

    section.appendChild(bar);

    // Radix-style portaled menu, rendered to <body> when the trigger opens.
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('data-radix-menu-content', '');
    menu.setAttribute('data-state', 'open');

    const mkItem = (text: string, testid?: string) => {
      const el = document.createElement('div');
      el.setAttribute('role', 'menuitem');
      // Radix menu items are programmatically focusable via tabindex="-1" (verified live).
      el.setAttribute('tabindex', '-1');
      if (testid) el.setAttribute('data-testid', testid);
      el.textContent = text;
      return el;
    };
    menu.appendChild(mkItem('View sources'));
    menu.appendChild(mkItem('Branch in new chat'));
    const readAloud = mkItem('Read aloud', 'voice-play-turn-action-button');
    menu.appendChild(readAloud);

    const readAloudClickSpy = vi.spyOn(readAloud, 'click');
    vi.spyOn(more, 'click').mockImplementation(() => {
      more.setAttribute('aria-expanded', 'true');
      more.setAttribute('data-state', 'open');
      if (!menu.parentElement) document.body.appendChild(menu);
    });

    return { more, switchModel, readAloud, readAloudClickSpy };
  }

  it('opens the overflow menu and clicks the Read aloud <div role=menuitem>', async () => {
    const { section } = buildAssistantSection();

    const chatbot = new ChatGPTChatbot();
    chatbot.getAssistantResponse(section as HTMLElement, true, true); // streaming

    // Action bar + portaled menu appear after observers attach (streaming completes).
    const { readAloud, readAloudClickSpy, switchModel } = buildActionBar(section);
    const switchClickSpy = vi.spyOn(switchModel, 'click');

    await vi.waitFor(() => expect(readAloudClickSpy).toHaveBeenCalledTimes(1));
    // The div menu item is focused before activation (mirrors the live focusable item).
    expect(document.activeElement === readAloud).toBe(true);
    // The activated turn is recorded so it is not clicked again.
    expect(section.getAttribute('data-saypi-read-aloud-clicked')).toBe('true');
    // Must not have activated the contextual "Switch model" menu.
    expect(switchClickSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['linked portal', 1],
    ['unlinked portal', 0],
    ['hidden toolbar', 0],
    ['hidden turn', 0],
    ['hidden portal', 0],
    ['hidden list', 0],
  ] as const)('checks menu ownership when Radix hides the background (%s)', async (scenario, plays) => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const { list, section } = buildAssistantSection();
    const message = chatbot.getAssistantResponse(section, true, true);
    const { more, readAloud, readAloudClickSpy } = buildActionBar(section);
    const menu = readAloud.parentElement!;
    menu.id = 'answer-menu';
    if (scenario !== 'unlinked portal') more.setAttribute('aria-controls', menu.id);
    const focus = vi.spyOn(readAloud, 'focus');
    await vi.advanceTimersByTimeAsync(20);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(menu.parentElement).toBe(document.body);
    list.setAttribute('aria-hidden', 'true');
    if (scenario === 'hidden toolbar') more.parentElement!.setAttribute('aria-hidden', 'true');
    if (scenario === 'hidden turn') section.setAttribute('aria-hidden', 'true');
    if (scenario === 'hidden portal') menu.setAttribute('aria-hidden', 'true');
    if (scenario === 'hidden list') list.hidden = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(focus).toHaveBeenCalledTimes(plays);
    expect(readAloudClickSpy).toHaveBeenCalledTimes(plays);
    message.teardown();
  });

  it.each(['hangup', 'restart', 'disabled', 'navigation', 'skip', 'detach', 'teardown'])(
    'does not activate a pending menu after %s',
    async action => {
      vi.useFakeTimers();
      window.history.replaceState(null, '', '/c/first');
      const chatbot = new ChatGPTChatbot();
      EventBus.emit('session:started');
      const { section } = buildAssistantSection();
      const reply = chatbot.getAssistantResponse(section, true, true);
      const { readAloudClickSpy, more, readAloud } = buildActionBar(section);
      await vi.advanceTimersByTimeAsync(15);
      expect(more.getAttribute('aria-expanded')).toBe('true');
      expect(readAloudClickSpy).not.toHaveBeenCalled();
      switch (action) {
        case 'hangup':
          EventBus.emit('session:ended');
          delete (globalThis as any).StateMachineService;
          break;
        case 'restart':
          EventBus.emit('session:ended');
          EventBus.emit('session:started');
          break;
        case 'disabled': readAloudEnabled = false; break;
        case 'navigation': window.history.pushState(null, '', '/c/second'); break;
        case 'skip': EventBus.emit('saypi:tts:skipCurrent'); break;
        case 'detach': section.remove(); break;
        case 'teardown': reply.teardown(); break;
      }
      await vi.advanceTimersByTimeAsync(550);
      expect(readAloudClickSpy).not.toHaveBeenCalled();
      expect(document.activeElement).not.toBe(readAloud);
      expect(document.querySelector('[data-saypi-shielded]')).toBeNull();
    }
  );

  it('only uses the current turn action row when the transcript also has Replay and menu buttons', async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const { section } = buildAssistantSection();
    section.dataset.talvtTurnState = 'complete';
    const transcript = section.firstElementChild!;
    transcript.setAttribute('data-turn-transcript', 'live');
    transcript.innerHTML = `<button aria-label="Replay animation"></button><button aria-haspopup="menu">More</button>
      <div data-turn-response="answer"><div data-chatgpt-assistant-response>
        <div data-response-body>Galway.</div>
      </div></div>`;
    const otherClick = vi.fn();
    transcript.addEventListener('click', otherClick);
    chatbot.getAssistantResponse(section, true, true);
    await vi.advanceTimersByTimeAsync(500);

    const row = document.createElement('div');
    row.className = 'turn-action-controls';
    row.innerHTML = '<div><button aria-label="Read aloud"></button></div>';
    const read = vi.fn();
    row.addEventListener('click', read);
    section.append(row);
    await vi.advanceTimersByTimeAsync(500);
    expect(otherClick).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    expect(row.classList.contains('message-action-bar')).toBe(true);
  });

  it('waits for a direct Read aloud button to become available, then clicks once', async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const { section } = buildAssistantSection();
    chatbot.getAssistantResponse(section, true, true);
    const row = document.createElement('div');
    row.className = 'turn-action-controls';
    row.innerHTML = '<div><button aria-label="Read aloud" disabled></button></div>';
    const button = row.querySelector('button')!;
    const read = vi.spyOn(button, 'click');
    section.append(row);
    await vi.advanceTimersByTimeAsync(500);
    expect(read).not.toHaveBeenCalled();
    button.disabled = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(1);
  });

  async function waitForMoreActions() {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const { section } = buildAssistantSection();
    section.dataset.talvtTurnState = 'complete';
    section.innerHTML = `
      <div data-turn-response="answer"><div data-chatgpt-assistant-response>
        <div data-response-body>Galway.</div>
      </div></div>
      <div class="turn-action-controls"><button aria-haspopup="menu" aria-label="More actions"></button></div>`;
    const more = section.querySelector('button')!;
    const open = vi.spyOn(more, 'click').mockImplementation(() => more.setAttribute('aria-expanded', 'true'));
    const message = chatbot.getAssistantResponse(section, true, true);
    await vi.advanceTimersByTimeAsync(20);
    expect(open).toHaveBeenCalledTimes(1);
    return { more, message, open };
  }

  it.each(['replace', 'append', 'hangup'])(
    'checks a late direct button during the More actions wait (%s)',
    async change => {
      const { more, message, open } = await waitForMoreActions();
      const direct = document.createElement('button');
      direct.setAttribute('aria-label', 'Read aloud');
      const play = vi.spyOn(direct, 'click');
      if (change === 'replace') more.replaceWith(direct);
      else more.after(direct);
      if (change === 'hangup') EventBus.emit('session:ended');
      await vi.advanceTimersByTimeAsync(500);
      expect(play).toHaveBeenCalledTimes(change === 'hangup' ? 0 : 1);
      expect(open).toHaveBeenCalledTimes(1);
      message.teardown();
    }
  );

  it('ignores a dismissed inline menu and waits for a real direct button', async () => {
    const { more, message, open } = await waitForMoreActions();
    more.setAttribute('aria-expanded', 'false');
    const stale = document.createElement('div');
    stale.innerHTML = `
      <div role="menu" hidden data-state="closed">
        <div role="menuitem" data-testid="voice-play-turn-action-button">Read aloud</div>
      </div>
      <div role="menu"><button aria-label="Read aloud"></button></div>
      <button role="menuitem" aria-label="Replay"></button>`;
    const wrongClick = vi.fn();
    stale.addEventListener('click', wrongClick);
    more.after(stale);
    await vi.advanceTimersByTimeAsync(100);
    expect(wrongClick).not.toHaveBeenCalled();

    const direct = document.createElement('button');
    direct.setAttribute('aria-label', 'Read aloud');
    direct.dataset.state = 'closed'; // Radix tooltip, not a closed menu.
    const play = vi.spyOn(direct, 'click');
    stale.after(direct);
    await vi.advanceTimersByTimeAsync(100);
    expect(play).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
    expect(wrongClick).not.toHaveBeenCalled();
    message.teardown();
  });

  it.each(['hidden', 'aria-hidden'])('waits until a direct button loses its %s ancestor', async attribute => {
    const { more, message } = await waitForMoreActions();
    more.setAttribute('aria-expanded', 'false');
    const wrapper = document.createElement('div');
    wrapper.setAttribute(attribute, 'true');
    wrapper.innerHTML = '<button aria-label="Read aloud"></button>';
    const play = vi.spyOn(wrapper.querySelector('button')!, 'click');
    more.after(wrapper);
    await vi.advanceTimersByTimeAsync(100);
    expect(play).not.toHaveBeenCalled();
    wrapper.removeAttribute(attribute);
    await vi.advanceTimersByTimeAsync(100);
    expect(play).toHaveBeenCalledTimes(1);
    message.teardown();
  });

  it('leaves a hidden toolbar alone until it can play the direct action', async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const { section } = buildAssistantSection();
    const { more, readAloudClickSpy } = buildActionBar(section);
    const toolbar = more.parentElement!;
    toolbar.setAttribute('aria-hidden', 'true');
    const direct = document.createElement('button');
    direct.setAttribute('aria-label', 'Read aloud');
    more.before(direct);
    const play = vi.spyOn(direct, 'click');
    const focus = vi.spyOn(more, 'focus');
    const message = chatbot.getAssistantResponse(section, true, true);
    await vi.advanceTimersByTimeAsync(500);
    expect(focus).not.toHaveBeenCalled();
    expect(more.click).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    toolbar.removeAttribute('aria-hidden');
    await vi.advanceTimersByTimeAsync(500);
    expect(play).toHaveBeenCalledTimes(1);
    expect(more.click).not.toHaveBeenCalled();
    expect(readAloudClickSpy).not.toHaveBeenCalled();
    message.teardown();
  });

  it.each(['trigger focus', 'waiting for menu', 'menu item focus'])(
    'stops following a trigger when its toolbar becomes hidden during %s',
    async phase => {
      vi.useFakeTimers();
      const chatbot = new ChatGPTChatbot();
      EventBus.emit('session:started');
      const { section } = buildAssistantSection();
      const { more, readAloud, readAloudClickSpy } = buildActionBar(section);
      const hide = () => more.parentElement!.setAttribute('hidden', '');
      const focus = vi.spyOn(readAloud, 'focus');
      if (phase === 'trigger focus') more.addEventListener('focus', hide);
      if (phase === 'menu item focus') readAloud.addEventListener('focus', hide);
      const message = chatbot.getAssistantResponse(section, true, true);
      await vi.advanceTimersByTimeAsync(20);
      if (phase === 'waiting for menu') hide();
      await vi.advanceTimersByTimeAsync(500);
      expect(more.click).toHaveBeenCalledTimes(phase === 'trigger focus' ? 0 : 1);
      expect(focus).toHaveBeenCalledTimes(phase === 'menu item focus' ? 1 : 0);
      expect(readAloudClickSpy).not.toHaveBeenCalled();
      expect(document.querySelector('[data-saypi-shielded]')).toBeNull();
      message.teardown();
    }
  );

  it('uses the late direct button once and leaves an already open menu alone', async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const { section } = buildAssistantSection();
    const { more, readAloud, readAloudClickSpy } = buildActionBar(section);
    const menu = readAloud.parentElement!;
    menu.id = 'answer-actions';
    more.setAttribute('aria-controls', menu.id);
    more.setAttribute('aria-expanded', 'true');
    more.dataset.state = 'open';
    document.body.append(menu);
    readAloud.focus();
    const message = chatbot.getAssistantResponse(section, true, true);
    await vi.advanceTimersByTimeAsync(20);
    const direct = document.createElement('button');
    direct.setAttribute('aria-label', 'Read aloud');
    const play = vi.spyOn(direct, 'click');
    more.before(direct);
    await vi.advanceTimersByTimeAsync(500);
    expect(play).toHaveBeenCalledTimes(1);
    expect(readAloudClickSpy).not.toHaveBeenCalled();
    expect(more.click).not.toHaveBeenCalled();
    expect(menu.dataset.saypiShielded).toBeUndefined();
    expect(document.activeElement).toBe(readAloud);
    message.teardown();
  });

  it('does not click a popup dismissed synchronously on focus', async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const { section } = buildAssistantSection();
    chatbot.getAssistantResponse(section, true, true);
    const { more, readAloud, readAloudClickSpy } = buildActionBar(section);
    readAloud.addEventListener('focus', () => {
      more.setAttribute('aria-expanded', 'false');
      more.dataset.state = 'closed';
      readAloud.parentElement!.dataset.state = 'closed';
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(readAloudClickSpy).not.toHaveBeenCalled();
    expect(readAloud.parentElement!.dataset.saypiShielded).toBeUndefined();
  });

  it.each(['direct', 'overflow'])('never starts %s playback from a standalone player outside a call', async control => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:ended');
    (globalThis as any).StateMachineService = {
      conversationActor: {
        getSnapshot: () => ({
          context: { lastState: 'inactive' },
          matches: (state: string) => state === 'responding',
        }),
      },
    };
    const { section } = buildAssistantSection();
    chatbot.getAssistantResponse(section, true, true);
    const { more, readAloudClickSpy } = buildActionBar(section);
    const play = document.createElement('button');
    play.setAttribute('aria-label', 'Read aloud');
    const direct = vi.spyOn(play, 'click');
    if (control === 'direct') section.append(play);
    await vi.advanceTimersByTimeAsync(500);
    expect(more.click).not.toHaveBeenCalled();
    expect(readAloudClickSpy).not.toHaveBeenCalled();
    expect(direct).not.toHaveBeenCalled();
  });

  it.each(['aria-label', 'title'])('activates a direct control once when only its %s becomes ready', async label => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const { section } = buildAssistantSection();
    chatbot.getAssistantResponse(section, true, true);
    const row = document.createElement('div');
    row.className = 'turn-action-controls';
    const button = document.createElement('button');
    button.setAttribute(label, 'Loading');
    const read = vi.spyOn(button, 'click');
    row.append(button);
    section.append(row);
    await vi.advanceTimersByTimeAsync(500);
    expect(read).not.toHaveBeenCalled();
    button.setAttribute(label, 'Read aloud');
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each(['trigger', 'item'])('rejects a menu whose trigger disappeared on %s focus', async target => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const { section } = buildAssistantSection();
    chatbot.getAssistantResponse(section, true, true);
    const { more, readAloud, readAloudClickSpy } = buildActionBar(section);
    (target === 'trigger' ? more : readAloud).addEventListener('focus', () => more.remove());
    await vi.advanceTimersByTimeAsync(500);
    expect(more.isConnected).toBe(false);
    if (target === 'trigger') expect(more.click).not.toHaveBeenCalled();
    expect(readAloudClickSpy).not.toHaveBeenCalled();
  });

  it.each([
    { previous: 'inactive', started: true, clicks: 0 },
    { previous: 'listening', started: false, clicks: 0 },
    { previous: 'listening', started: true, clicks: 1 },
  ])('requires an active call during a response ($previous, snapshot=$started)', async ({ previous, started, clicks }) => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    if (!started) EventBus.emit('session:ended');
    (globalThis as any).StateMachineService = {
      conversationActor: {
        getSnapshot: () => ({
          context: { lastState: previous },
          matches: (state: string) => state === 'responding',
        }),
      },
    };
    const { section } = buildAssistantSection();
    chatbot.getAssistantResponse(section, true, true);
    const { readAloudClickSpy } = buildActionBar(section);
    await vi.advanceTimersByTimeAsync(500);
    expect(readAloudClickSpy).toHaveBeenCalledTimes(clicks);
  });

  it('cancels the direct read-aloud click if the call ends before the next task', async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const { section } = buildAssistantSection();
    chatbot.getAssistantResponse(section, true, true);
    const button = document.createElement('button');
    button.dataset.testid = 'voice-play-turn-action-button';
    const onClick = vi.fn();
    button.addEventListener('click', onClick);
    section.append(button);
    await Promise.resolve(); // The action observer has seen the button.
    EventBus.emit('session:ended');
    delete (globalThis as any).StateMachineService;
    await vi.advanceTimersByTimeAsync(500);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('does not use a different turn’s menu while waiting for the current one', async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const { section } = buildAssistantSection();
    chatbot.getAssistantResponse(section, true, true);
    const { more, readAloudClickSpy, readAloud } = buildActionBar(section);
    more.id = 'current';
    const menu = readAloud.parentElement!;
    menu.id = 'current-actions';
    more.setAttribute('aria-controls', menu.id);
    menu.setAttribute('aria-labelledby', more.id);
    const other = menu.cloneNode(true) as HTMLElement;
    other.id = 'other-actions';
    other.setAttribute('aria-labelledby', 'not-current');
    const wrongClick = vi.fn();
    other.addEventListener('click', wrongClick);
    // Even when the other popup mounts after the requested action, it has
    // its own explicit owner. Distance or DOM order can't identify the reply.
    document.body.append(other);
    await vi.advanceTimersByTimeAsync(500);
    expect(wrongClick).not.toHaveBeenCalled();
    expect(readAloudClickSpy).toHaveBeenCalledTimes(1);
  });

  it('leaves a dismissed menu alone and never switches to a different open menu', async () => {
    vi.useFakeTimers();
    const { section } = buildAssistantSection();
    const chatbot = new ChatGPTChatbot();
    chatbot.getAssistantResponse(section, true, true);
    const { more, readAloudClickSpy, readAloud } = buildActionBar(section);
    await vi.advanceTimersByTimeAsync(15);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    more.setAttribute('aria-expanded', 'false');
    more.dataset.state = 'closed';
    readAloud.parentElement!.dataset.state = 'closed';
    const other = readAloud.parentElement!.cloneNode(true) as HTMLElement;
    other.dataset.state = 'open';
    const wrongClick = vi.fn();
    other.addEventListener('click', wrongClick);
    document.body.append(other);
    await vi.advanceTimersByTimeAsync(500);
    expect(readAloudClickSpy).not.toHaveBeenCalled();
    expect(wrongClick).not.toHaveBeenCalled();
    expect(more.getAttribute('aria-expanded')).toBe('false');
  });

  it('releases the playback menu and its original position when the call ends', async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const { section } = buildAssistantSection();
    chatbot.getAssistantResponse(section, true, true);
    const { readAloud, readAloudClickSpy } = buildActionBar(section);
    const menu = readAloud.parentElement!;
    menu.style.transform = 'translate(8px, 20px)';
    await vi.advanceTimersByTimeAsync(500);
    expect(readAloudClickSpy).toHaveBeenCalledTimes(1);
    expect(menu.dataset.saypiShielded).toBe('true');
    EventBus.emit('session:ended');
    expect(menu.dataset.saypiShielded).toBeUndefined();
    expect(menu.style.transform).toBe('translate(8px, 20px)');
  });

  it("leaves the guest sources menu closed even during an active call", async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit("session:started");
    document.body.innerHTML = `<section data-web-mobile-conversation>
      <ol data-conversation-transcript class="present-messages">
        <li id="reply" data-message-role="assistant" data-assistant-content-started data-message-complete>
          <div data-assistant-markdown data-assistant-markdown-root>Howth.</div>
          <div data-assistant-message-actions><button aria-haspopup="menu" aria-label="More actions"></button></div>
        </li>
      </ol>
    </section>`;
    const sources = vi.spyOn(document.querySelector("button")!, "click");
    const row = document.querySelector<HTMLElement>(chatbot.getAssistantResponseSelector())!;
    const message = chatbot.getAssistantResponse(row);
    await vi.advanceTimersByTimeAsync(500);
    expect(sources).not.toHaveBeenCalled();
    const read = document.createElement("button");
    read.setAttribute("aria-label", "Read aloud");
    const play = vi.spyOn(read, "click");
    row.querySelector("[data-assistant-message-actions]")!.append(read);
    await vi.advanceTimersByTimeAsync(500);
    expect(play).toHaveBeenCalledTimes(1);
    message.teardown();
  });

  function mountWithPromptToolbar() {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    document.body.innerHTML = `<div class="present-messages" data-thread-find-target="conversation">
      <div data-turn-key="story">
        <div data-talvt-turn-state="complete">
          <div><div class="turn-action-controls">
            <button aria-label="Copy message"></button><button aria-label="Edit message"></button>
          </div></div>
          <div data-turn-response="answer"><div data-chatgpt-assistant-response>
            <div data-response-body>Do not answer the knocking.</div>
          </div></div>
        </div>
      </div>
    </div>`;
    const row = document.querySelector<HTMLElement>(chatbot.getAssistantResponseSelector())!;
    const prompt = row.querySelector<HTMLElement>('.turn-action-controls')!;
    const actions = document.createElement('div');
    actions.className = 'turn-action-controls';
    actions.innerHTML = '<button aria-label="Copy"></button><button aria-label="Read aloud"></button>';
    const play = vi.spyOn(actions.querySelector<HTMLButtonElement>('[aria-label="Read aloud"]')!, 'click');
    return { row, prompt, actions, play, message: chatbot.getAssistantResponse(row) };
  }

  it('uses the late answer toolbar when the signed-in row also contains prompt controls', async () => {
    const { row, prompt, actions, play, message } = mountWithPromptToolbar();
    await vi.advanceTimersByTimeAsync(20);
    row.append(actions);
    await vi.advanceTimersByTimeAsync(50);
    expect(play).toHaveBeenCalledTimes(1);
    expect(prompt.classList.contains('message-action-bar')).toBe(false);
    expect(actions.classList.contains('message-action-bar')).toBe(true);
    message.teardown();
  });

  it('leaves nested actions alone while waiting and stays silent after hangup', async () => {
    const { row, prompt, actions, play, message } = mountWithPromptToolbar();
    prompt.innerHTML = '<button aria-label="Replay"></button>';
    const replay = vi.spyOn(prompt.querySelector('button')!, 'click');
    await vi.advanceTimersByTimeAsync(50);
    expect(replay).not.toHaveBeenCalled();
    prompt.innerHTML = '<button aria-haspopup="menu" aria-label="More actions"></button>';
    const open = vi.spyOn(prompt.querySelector('button')!, 'click');
    await vi.advanceTimersByTimeAsync(50);
    expect(open).not.toHaveBeenCalled();
    EventBus.emit('session:ended');
    row.append(actions);
    await vi.advanceTimersByTimeAsync(50);
    expect(play).not.toHaveBeenCalled();
    message.teardown();
  });

  function mountSharedTurn(chatbot: ChatGPTChatbot, key: string, text: string) {
    document.body.innerHTML = `<div class="present-messages" data-thread-find-target="conversation">
      <div data-turn-key="${key}">
        <div data-talvt-turn-state="complete">
          <div data-turn-response="answer"><div data-chatgpt-assistant-response>
            <div data-response-body></div>
          </div></div>
          <div class="turn-action-controls"><button aria-label="Read aloud"></button></div>
        </div>
      </div>
    </div>`;
    const token = document.createTextNode(text);
    document.querySelector("[data-response-body]")!.append(token);
    const read = vi.spyOn(document.querySelector("button")!, "click");
    const element = document.querySelector<HTMLElement>(chatbot.getAssistantResponseSelector())!;
    return { token, read, message: chatbot.getAssistantResponse(element) };
  }

  it('waits for words even when a native Read aloud control appears first', async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const { token, read, message } = mountSharedTurn(chatbot, "shared", "");
    await vi.advanceTimersByTimeAsync(20);
    expect(read).not.toHaveBeenCalled();
    token.data = "Galway.";
    await vi.advanceTimersByTimeAsync(20);
    expect(read).toHaveBeenCalledTimes(1);
    message.teardown();
  });

  it('uses the enclosing shared turn key to deduplicate native playback after remount', async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const first = mountSharedTurn(chatbot, "first", "Galway.");
    await vi.advanceTimersByTimeAsync(20);
    expect(first.read).toHaveBeenCalledTimes(1);
    first.message.teardown();
    const again = mountSharedTurn(chatbot, "first", "Galway.");
    await vi.advanceTimersByTimeAsync(20);
    expect(again.read).not.toHaveBeenCalled();
    again.message.teardown();
    const next = mountSharedTurn(chatbot, "second", "Galway.");
    await vi.advanceTimersByTimeAsync(20);
    expect(next.read).toHaveBeenCalledTimes(1);
    next.message.teardown();
  });

  it('does not re-read the same turn after the host remounts it', async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    const original = buildAssistantSection();
    chatbot.getAssistantResponse(original.section, true, true);
    const first = buildActionBar(original.section);
    await vi.advanceTimersByTimeAsync(500);
    expect(first.readAloudClickSpy).toHaveBeenCalledTimes(1);
    original.section.remove();
    first.readAloud.parentElement!.remove();

    const remount = buildAssistantSection(); // Same data-turn-id on a fresh node.
    chatbot.getAssistantResponse(remount.section, true, true);
    const second = buildActionBar(remount.section);
    await vi.advanceTimersByTimeAsync(500);
    expect(second.readAloudClickSpy).not.toHaveBeenCalled();
    expect(second.more.getAttribute('aria-expanded')).toBe('false');
  });

  it('does not read history opened before the first prompt (#801)', async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    window.history.replaceState(null, '', '/');
    EventBus.emit('session:started');
    window.history.pushState(null, '', '/c/returning');
    const { section } = buildAssistantSection();
    chatbot.getAssistantResponse(section, true, true);
    const previous = buildActionBar(section);
    await vi.advanceTimersByTimeAsync(500);
    expect(previous.readAloudClickSpy).not.toHaveBeenCalled();
    expect(previous.more.getAttribute('aria-expanded')).toBe('false');
  });

  it('reads the first completed turn on a new chat, then stays silent on another thread', async () => {
    vi.useFakeTimers();
    const chatbot = new ChatGPTChatbot();
    EventBus.emit('session:started');
    trackChatGPTSubmit(document.createElement("textarea"))?.();
    window.history.replaceState(null, '', '/c/assigned');
    const first = buildAssistantSection();
    chatbot.getAssistantResponse(first.section, true, false);
    const original = buildActionBar(first.section);
    await vi.advanceTimersByTimeAsync(500);
    expect(original.readAloudClickSpy).toHaveBeenCalledTimes(1);
    document.body.replaceChildren();

    window.history.replaceState(null, '', '/c/different');
    const { section } = buildAssistantSection();
    section.dataset.turnId = 'different-reply';
    chatbot.getAssistantResponse(section, true, false);
    const next = buildActionBar(section);
    await vi.advanceTimersByTimeAsync(500);
    expect(next.readAloudClickSpy).not.toHaveBeenCalled();
  });

  it('does not expose a direct read-aloud button on the turn (control lives only in the overflow menu)', () => {
    const { section } = buildAssistantSection();
    buildActionBar(section);
    // The live action bar has copy/share/switch/more — but NO direct read-aloud
    // control; the only voice-play element is the portaled <div role="menuitem">.
    expect(
      section.querySelector('button[data-testid="voice-play-turn-action-button"]')
    ).toBeNull();
    expect(
      section.querySelector('[data-testid="copy-turn-action-button"]')
    ).not.toBeNull();
  });
});
