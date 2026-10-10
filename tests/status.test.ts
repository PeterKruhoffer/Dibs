import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { readStatus } from "../src/server/status";

test("status identifies Dibs and reports the current server time", async () => {
  const before = Date.now();
  const result = await Effect.runPromise(readStatus);
  const after = Date.now();

  expect(result.service).toBe("dibs");
  expect(result.status).toBe("ok");
  expect(Date.parse(result.checkedAt)).toBeGreaterThanOrEqual(before);
  expect(Date.parse(result.checkedAt)).toBeLessThanOrEqual(after);
});
