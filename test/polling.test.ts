import { describe, expect, test } from "bun:test";
import { GrammyError } from "grammy";
import { TelegramPoller } from "../src/server/polling.ts";

function conflict(): GrammyError {
  return new GrammyError(
    "Call to 'getUpdates' failed!",
    { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" },
    "getUpdates",
    {},
  );
}

function setup(reminderMs = 10_000) {
  const log: string[] = [];
  const state = { stopping: false };
  const poller = new TelegramPoller({
    retryMs: () => 2,
    reminderMs,
    isStopping: () => state.stopping,
    onConflict: () => log.push("conflict"),
    onStillConflicting: () => log.push("still"),
    onTookOver: () => log.push("took over"),
  });
  return { log, state, poller };
}

describe("telegram poller", () => {
  test("announces the conflict once and says when it took over", async () => {
    const { log, poller } = setup();
    let calls = 0;
    await poller.run(async () => {
      if (++calls <= 3) throw conflict();
      expect(log).toEqual(["conflict"]);
      poller.polled();
      poller.polled();
    });
    expect(log).toEqual(["conflict", "took over"]);
  });

  test("a later conflict is announced again", async () => {
    const { log, poller } = setup();
    let calls = 0;
    await poller.run(async () => {
      calls++;
      if (calls === 1) throw conflict();
      poller.polled();
      if (calls === 2) throw conflict();
    });
    expect(log).toEqual(["conflict", "took over", "conflict", "took over"]);
  });

  test("never gives up on a conflict and reminds while it lasts", async () => {
    const { log, state, poller } = setup(10);
    let calls = 0;
    await poller.run(async () => {
      if (++calls === 60) state.stopping = true;
      throw conflict();
    });
    expect(calls).toBe(60);
    expect(log[0]).toBe("conflict");
    expect(log).toContain("still");
    expect(log).not.toContain("took over");
  });

  test("stays silent without a conflict, and other errors are passed on", async () => {
    const { log, poller } = setup();
    await poller.run(async () => poller.polled());
    expect(log).toEqual([]);
    await expect(
      poller.run(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  });
});
