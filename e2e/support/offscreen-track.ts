import type { Page } from "@playwright/test";

// Keep a handle to the actual simulated microphone track. A quiet API and a
// still-open offscreen document can mean either a stopped or a live microphone.
export async function watchOffscreenTrack(observer: Page, extensionId: string) {
  const cdp = await observer.context().newCDPSession(observer);
  await cdp.send("Target.setDiscoverTargets", { discover: true });
  const targets = async () => (await cdp.send("Target.getTargets")).targetInfos;
  const offscreen = (await targets()).find(t => t.url === `chrome-extension://${extensionId}/offscreen.html`);
  if (!offscreen) throw new Error("Missing offscreen document during recording");
  const { targetId } = offscreen;
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: false });
  // Playwright exposes only the parent CDP session. Route the three Runtime
  // methods through its nested session, scoped to this extension target.
  let serial = 0;
  function request<T>(method: string, params: object): Promise<T> {
    const id = ++serial;
    return new Promise((resolve, reject) => {
      function finish(error?: Error, value?: T) {
        clearTimeout(timeout);
        cdp.off("Target.receivedMessageFromTarget", receive);
        if (error) reject(error);
        else resolve(value!);
      }
      function receive(event: {sessionId: string; message: string}) {
        if (event.sessionId !== sessionId) return;
        const reply = JSON.parse(event.message);
        if (reply.id !== id) return;
        finish(reply.error && new Error(reply.error.message), reply.result);
      }
      const timeout = setTimeout(() => finish(new Error(`Timeout on ${method}`)), 3000);
      cdp.on("Target.receivedMessageFromTarget", receive);
      cdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id, method, params }) })
        .catch(error => finish(error));
    });
  }

  type Handle = { result: { objectId: string } };
  const proto = await request<Handle>("Runtime.evaluate", { expression: "MediaStream.prototype" });
  const streams = await request<{objects: {objectId: string}}>("Runtime.queryObjects", {
    prototypeObjectId: proto.result.objectId,
  });
  const track = await request<Handle>("Runtime.callFunctionOn", {
    objectId: streams.objects.objectId,
    functionDeclaration: "function(){return this.flatMap(s=>s.getAudioTracks()).find(t=>t.readyState==='live')}",
  });
  if (!track.result.objectId) throw new Error("No live microphone track before interruption");
  return {
    async state() {
      if (!(await targets()).some(t => t.targetId === targetId)) return "closed";
      const { result } = await request<{result: {value: string}}>("Runtime.callFunctionOn", {
        objectId: track.result.objectId, functionDeclaration: "function(){return this.readyState}", returnByValue: true,
      });
      return result.value;
    },
    detach: () => cdp.detach(),
  };
}
