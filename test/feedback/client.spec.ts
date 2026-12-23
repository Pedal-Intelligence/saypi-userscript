import { it, expect, vi } from "vitest";
import { sendProblem } from "../../src/feedback/client";

it("sends a single report, closes the port and handles lost replies without retry", async () => {
  for (const result of ["ack","lost","timeout"]) {
    vi.useFakeTimers();
    try {
      let ack = (_:boolean) => {};
      let lost = () => {};
      const port = { postMessage:vi.fn(),disconnect:vi.fn(),
        onMessage:{addListener:(cb:typeof ack)=>{ack=cb;}},
        onDisconnect:{addListener:(cb:typeof lost)=>{lost=cb;}} };
      const connect = vi.fn(()=>port as any);
      const pending = sendProblem({problem:"ended"},connect);
      expect(port.postMessage.mock.calls).toEqual([[{problem:"ended"}]]);
      if(result==="ack") ack(true);
      if(result==="lost") lost();
      await vi.advanceTimersByTimeAsync(9000);
      expect(await pending).toBe(result==="ack");
      expect(connect).toHaveBeenCalledTimes(1);
      expect(port.disconnect).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  }
});
