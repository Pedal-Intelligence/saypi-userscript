import { afterEach, expect, it, vi } from "vitest";
import AnalyticsService from "../src/AnalyticsModule";

const getDataSharing = vi.hoisted(() => vi.fn());
vi.mock("../src/prefs/PreferenceModule", () => ({
  UserPreferenceModule: { getInstance: () => ({ getDataSharing }) },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("only creates an analytics ID after explicit opt-in and stops sending on withdrawal", async () => {
  const post = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", post);
  const randomUUID = vi.fn(() => "generated");
  vi.stubGlobal("crypto", { randomUUID });
  const service = new AnalyticsService("test", "test", "https://example.invalid");
  for (const choice of [undefined, false, "false", 1]) {
    getDataSharing.mockResolvedValue(choice);
    await service.sendEvent("session_started", {});
    expect(localStorage.getItem("ga_client_id")).toBeNull();
    expect(post).not.toHaveBeenCalled();
  }
  getDataSharing.mockRejectedValueOnce(new Error("unavailable"));
  await service.sendEvent("session_started", {});
  expect(post).not.toHaveBeenCalled();

  expect(randomUUID).not.toHaveBeenCalled();
  localStorage.setItem("ga_client_id", "host-supplied");
  getDataSharing.mockResolvedValue(true);
  await service.sendEvent("session_started", {});
  await service.sendEvent("message_sent", {});
  const id = JSON.parse(post.mock.calls[0][1].body).client_id;
  expect(id).toBe("generated");
  expect(randomUUID).toHaveBeenCalledTimes(1);
  expect(id).not.toBe("host-supplied");
  expect(JSON.parse(post.mock.calls[1][1].body).client_id).toBe(id);
  expect(localStorage.getItem("ga_client_id")).toBe("host-supplied");
  getDataSharing.mockResolvedValue(false);
  await service.sendEvent("session_ended", {});
  expect(post).toHaveBeenCalledTimes(2);
});
