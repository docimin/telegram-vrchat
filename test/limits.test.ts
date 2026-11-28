import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyedQueue, RateLimiter, Semaphore } from "../src/server/limits.ts";
import { MediaError, demuxerFor, inspect, makeSpriteSheet } from "../src/server/media.ts";
import { Store } from "../src/server/store.ts";

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "vrc-limits-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("limits", () => {
  test("rate limiter counts per key", () => {
    const limiter = new RateLimiter(2, 10_000);
    expect([limiter.allow("a"), limiter.allow("a"), limiter.allow("a"), limiter.allow("b")]).toEqual([true, true, false, true]);
  });

  test("semaphore runs at most N jobs and survives failures", async () => {
    const semaphore = new Semaphore(2);
    let running = 0;
    let peak = 0;
    const jobs = Array.from({ length: 8 }, (_, i) =>
      semaphore.run(async () => {
        peak = Math.max(peak, ++running);
        await Bun.sleep(5);
        running--;
        if (i % 2) throw new Error("x");
      }),
    );
    await Promise.allSettled(jobs);
    expect(peak).toBe(2);
    expect(await semaphore.run(async () => "free")).toBe("free");
  });

  test("keyed queue keeps one user's order, also after an error", async () => {
    const queue = new KeyedQueue();
    const order: string[] = [];
    const slow = queue.run("a", async () => {
      await Bun.sleep(30);
      order.push("a1");
      throw new Error("x");
    });
    const second = queue.run("a", async () => void order.push("a2"));
    await queue.run("b", async () => void order.push("b1"));
    await Promise.allSettled([slow, second]);
    expect(order).toEqual(["b1", "a1", "a2"]);
  });
});

describe("files from strangers", () => {
  test("playlists and scripts renamed to .mp4 are refused before ffmpeg sees them", async () => {
    for (const [name, text] of [
      ["hls.mp4", "#EXTM3U\n#EXTINF:1,\n/etc/hostname\n"],
      ["concat.mp4", "ffconcat version 1.0\nfile 'input.mp4'\n"],
      ["text.webm", "just some text that is long enough"],
    ] as const) {
      await Bun.write(join(dir, name), text);
      await expect(makeSpriteSheet(join(dir, name), join(dir, "out.png"), dir)).rejects.toBeInstanceOf(MediaError);
    }
  });

  test("the demuxer follows the file's content, not its name", async () => {
    const clip = join(dir, "really-webm.mp4");
    await Bun.spawn(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=duration=1:size=128x128:rate=5", "-c:v", "libvpx-vp9", "-f", "webm", clip]).exited;
    expect(await demuxerFor(clip)).toBe("matroska");
    expect((await makeSpriteSheet(clip, join(dir, "sheet.png"), dir)).frames).toBe(5);
  });

  test("SVG disguised as PNG and oversized images are refused", async () => {
    await Bun.write(join(dir, "fake.png"), '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="9" height="9"/></svg>');
    await expect(inspect(join(dir, "fake.png"), "png")).rejects.toThrow(/PNG, JPG, WebP and GIF/);
    const huge = join(dir, "huge.png");
    const { default: sharp } = await import("sharp");
    await sharp({ create: { width: 10_000, height: 6_000, channels: 3, background: "#fff" } }).png().toFile(huge);
    await expect(inspect(huge, "png")).rejects.toThrow(/50 megapixels/);
  });
});

describe("databases from the invite-only days", () => {
  test("revoked people stay blocked, people who never had an invite can come in", () => {
    const path = join(dir, "old.sqlite");
    const old = new Database(path, { create: true });
    old.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, telegram_id INTEGER UNIQUE, name TEXT NOT NULL, allowed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE invites (code TEXT PRIMARY KEY, created_by INTEGER NOT NULL, created_at INTEGER NOT NULL, used_by INTEGER, used_at INTEGER);
      INSERT INTO users VALUES (1, 10, 'Friend', 1, 1000), (2, 20, 'Revoked', 0, 2000), (3, 30, 'Never invited', 0, 3000);
      INSERT INTO invites VALUES ('inva', 1, 0, 1, 0), ('invb', 1, 0, 2, 0), ('invc', 1, 0, NULL, NULL);
    `);
    old.close();
    const store = new Store(path);
    expect(store.isNew).toBe(false);
    expect(store.createdAt().getTime()).toBe(1000);
    expect([10, 20, 30].map((id) => store.userByTelegramId(id)?.blocked)).toEqual([0, 1, 0]);
    expect(store.upsertTelegramUser(40, "New").blocked).toBe(0);
    store.setBlocked(2, false);
    store.close();
    // Opening it again must not block an unblocked user a second time.
    const again = new Store(path);
    expect(again.userByTelegramId(20)?.blocked).toBe(0);
    again.close();
  });

  test("a brand new database is recognised, reopening it is not new", () => {
    const path = join(dir, "new.sqlite");
    const first = new Store(path);
    expect(first.isNew).toBe(true);
    const created = first.createdAt().getTime();
    first.close();
    const second = new Store(path);
    expect(second.isNew).toBe(false);
    expect(second.createdAt().getTime()).toBe(created);
    second.close();
  });
});
