import { it, expect } from "vitest";
import { canReport } from "../../src/feedback/availability";

it("keeps local recovery when no approved permission path exists or the chat is private", () => {
  expect(canReport("chrome-extension://example/",false)).toBe(true);
  for (const root of ["moz-extension://example/","safari-web-extension://example/","https://www.saypi.ai/"]) {
    expect(canReport(root,false)).toBe(false);
  }
  expect(canReport("chrome-extension://example/",true)).toBe(false);
  expect(canReport("chrome-extension://example/",undefined)).toBe(false);
});
