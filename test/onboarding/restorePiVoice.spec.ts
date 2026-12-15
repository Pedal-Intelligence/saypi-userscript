import { describe, expect, it, vi } from "vitest";
import { restorePiVoiceOnce } from "../../src/onboarding/restorePiVoice";

const classic = "ig1TeITnnNlsJtfHxJlW";
const expressive = "paola-v3";

function local(voicePreferences: unknown) {
  const values: Record<string, unknown> = { voicePreferences, voicePins: { pi: [classic] } };
  return {
    values,
    get: vi.fn(async () => ({ ...values })),
    set: vi.fn(async (patch: Record<string, unknown>) => { Object.assign(values, patch); }),
  };
}

describe("restore Pi's voice once on upgrade", () => {
  it.each([classic, expressive])("clears only Pi's %s, then respects reselection", async pi => {
    const other = { claude: expressive, chatgpt: classic, otherHost: "future" };
    const storage = local({ pi, ...other });
    await restorePiVoiceOnce("update", storage);
    expect(storage.values.voicePreferences).toEqual(other);
    expect(storage.values.voicePins).toEqual({ pi: [classic] });
    expect(storage.set).toHaveBeenCalledTimes(1);

    storage.values.voicePreferences = { pi, ...other };
    await restorePiVoiceOnce("update", storage);
    expect(storage.values.voicePreferences).toEqual({ pi, ...other });
    expect(storage.set).toHaveBeenCalledTimes(1);
  });

  it.each(["install", "update"])("keeps a later deliberate choice after %s", async reason => {
    const storage = local({});
    await restorePiVoiceOnce(reason, storage);
    storage.values.voicePreferences = { pi: classic };
    await restorePiVoiceOnce("update", storage);
    expect(storage.values.voicePreferences).toEqual({ pi: classic });
  });

  it.each([undefined, null, [], "bad", {}, { pi: "voice4" }, { pi: "other" }, { claude: classic }])(
    "does not rewrite unrelated preferences %j", async voices => {
      const storage = local(voices);
      await restorePiVoiceOnce("update", storage);
      expect(storage.values.voicePreferences).toBe(voices);
      expect(storage.set.mock.calls[0][0]).not.toHaveProperty("voicePreferences");
    }
  );

  it("ignores browser updates", async () => {
    const storage = local({ pi: classic });
    await restorePiVoiceOnce("chrome_update", storage);
    expect(storage.get).not.toHaveBeenCalled();
    expect(storage.set).not.toHaveBeenCalled();
  });

  it("allows retry after a failed write", async () => {
    const storage = local({ pi: expressive });
    storage.set.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(restorePiVoiceOnce("update", storage)).rejects.toThrow("storage unavailable");
    await restorePiVoiceOnce("update", storage);
    expect(storage.values.voicePreferences).toEqual({});
  });
});
