# Focus on Pi

When you're talking hands-free, a glance should tell you whose turn it is. The ribbon rests between turns, turns amber and opens as you speak, then gathers into a tighter loop while Pi thinks. A reply shifts it back towards green. The words below the ribbon track the same call state, including interruptions. They stay useful when motion is reduced.

| Night | Day |
| --- | --- |
| ![Focus at night](focus-dark.jpg) | ![Focus by day](focus-light.jpg) |

Open **Focus** from Pi’s sidebar. The first visit follows the system colour scheme. The sun or moon saves a personal choice across tabs without changing the Pi page. The phone button still starts and ends a call. Closing Focus returns to the conversation and keeps a call in progress.

## Where the pulse comes from

The microphone path samples a level from frames the speech detector is already processing. Focus never requests its own microphone. Chrome sends a number over the existing extension channel to the tab that owns the call. Firefox reads the level in the same document. See [the VAD lifecycle](../../src/vad/README.md) for what happens if a tab disappears.

During native Pi speech, a browser with `captureStream` can analyse a local copy of Pi's voice audio. Nothing is connected back to the speakers. Pauses can be silent even while the player is still running. If the browser cannot provide samples, or a custom voice plays offscreen, the ribbon follows the turn with a gentle swell. A hidden tab, reduced motion or leaving Focus stops sampling and drawing continuous frames.

## Checking it locally

The [Chromium tests](../../e2e/specs/pi-focus.e2e.ts) use a mock Pi conversation, a local audio clip and the real speech detector. After the [development build](../../e2e/README.md), run `npm run test:e2e -- pi-focus`. The two screenshots above come from the mock conversation at 1320 × 880. No real chat or audio from a user is needed.
