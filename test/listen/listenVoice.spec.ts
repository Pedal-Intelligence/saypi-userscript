import { expect, it } from "vitest";
import { pickListenVoice } from "../../src/listen/listenVoice";

const voice = (id: string, section: string, more = {}) => ({ id, name: id, section, ...more }) as any;
const hd = voice("paola", "hd", { recommended: true, featured: true });
const plain = voice("alloy", "everyday");
const featured = voice("nova", "everyday", { featured: true });

it("uses the everyday voice the server recommends, or else features", () => {
  const recommended = voice("onyx", "everyday", { recommended: true });
  expect(pickListenVoice([hd, plain, featured, recommended], undefined)?.id).toBe("onyx");
  expect(pickListenVoice([hd, plain, featured], undefined)?.id).toBe("nova");
  expect(pickListenVoice([hd, plain], undefined)?.id).toBe("alloy");
});

it("uses an HD voice only if it was chosen", () => {
  expect(pickListenVoice([hd, plain], "paola")?.id).toBe("paola");
  expect(pickListenVoice([hd], undefined)).toBeUndefined();
  expect(pickListenVoice([hd], "gone")).toBeUndefined();
});

it("goes by the price of a voice that is on the shelf for its language", () => {
  const costly = voice("maeve", "language", { recommended: true, price_per_thousand_chars_in_credits: 2000 });
  const cheap = voice("aoife", "language", { featured: true, price_per_thousand_chars_in_credits: 50 });
  expect(pickListenVoice([costly, plain], undefined)?.id).toBe("alloy");
  expect(pickListenVoice([costly, plain, cheap], undefined)?.id).toBe("aoife");
  expect(pickListenVoice([costly, plain], "maeve")?.id).toBe("maeve");
});

it("replaces a choice that is gone or down with an everyday voice", () => {
  expect(pickListenVoice([hd, plain], "gone")?.id).toBe("alloy");
  const down = voice("nova", "everyday", { availability: "unavailable" });
  expect(pickListenVoice([hd, down, plain], "nova")?.id).toBe("alloy");
});
