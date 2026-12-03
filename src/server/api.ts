import { join } from "node:path";
import { JobResult, PairRequest } from "../shared/protocol.ts";
import { LOCAL_BUILDS, PLATFORMS, latestReleaseDownload } from "../shared/release.ts";
import type { Config } from "./config.ts";
import { type JobQueue, itemParams, outputPath, previewExtension, toJob } from "./jobs.ts";
import { makePrintCard } from "./media.ts";
import { logError } from "./log.ts";
import { type DeviceRow, type Store, randomId } from "./store.ts";

export interface ApiDeps {
  config: Pick<Config, "host" | "port" | "vrchatContact" | "distDir">;
  store: Store;
  queue: JobQueue;
}

const MAX_WAIT_SECONDS = 30;
const MAX_PREVIEW_BYTES = 10 * 1024 * 1024;

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

function error(status: number, message: string): Response {
  return json({ error: message }, status);
}

const PAIR_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pair companion</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222;background:#fafafa}
@media (prefers-color-scheme: dark){body{color:#eee;background:#151515}}</style></head>
<body><h1>Almost there</h1><p>This is a pairing link for the VRChat upload companion.
Copy the link from Telegram and paste it into the companion app when it asks for it.</p></body></html>`;

export function startApi(deps: ApiDeps) {
  const { config, store, queue } = deps;
  // Lets anyone tell from outside whether two answers came from the same process and database.
  const instance = randomId().slice(0, 6);
  const startedAt = Date.now();

  const authenticate = (req: Request): DeviceRow | null => {
    const header = req.headers.get("authorization") ?? "";
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    return match?.[1] ? store.deviceByToken(match[1]) : null;
  };

  const ownedItem = (device: DeviceRow, id: string) => {
    const item = store.item(id);
    return item && item.user_id === device.user_id ? item : null;
  };

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    // Long polls hold requests for up to 30s.
    idleTimeout: 60,
    routes: {
      "/health": () =>
        new Response("ok", {
          headers: {
            "cache-control": "no-store",
            "x-instance": instance,
            "x-uptime-seconds": String(Math.round((Date.now() - startedAt) / 1000)),
            "x-database-created": store.createdAt().toISOString(),
          },
        }),

      "/pair/:code": () => new Response(PAIR_PAGE, { headers: { "content-type": "text/html; charset=utf-8" } }),

      "/api/pair": {
        // No attempt limit: behind a reverse proxy everyone shares one address, so a stranger could lock
        // out all pairing. Guessing is hopeless anyway: 10 random characters, single use, 10 minutes.
        POST: async (req) => {
          const body = PairRequest.safeParse(await req.json().catch(() => null));
          if (!body.success) return error(400, "Invalid pairing request");
          const userId = store.consumePairCode(body.data.code);
          const user = userId === null ? null : store.userById(userId);
          if (!user || user.blocked) {
            return error(404, "Pairing code is invalid or expired, ask the bot for a new one with /pair");
          }
          const token = store.createDevice(user.id, body.data.deviceName);
          return json({ token, userName: user.name, contact: config.vrchatContact });
        },
      },

      "/api/me": {
        GET: (req) => {
          const device = authenticate(req);
          if (!device) return error(401, "Unknown device, pair again");
          const user = store.userById(device.user_id);
          if (!user || user.blocked) return error(403, "You can't use this bot");
          return json({ userName: user.name, deviceName: device.name, queued: store.queuedCount(user.id) });
        },
      },

      "/api/jobs/next": {
        GET: async (req) => {
          const device = authenticate(req);
          if (!device) return error(401, "Unknown device, pair again");
          if (store.userById(device.user_id)?.blocked !== 0) return error(403, "You can't use this bot");
          const wait = Number(new URL(req.url).searchParams.get("wait") ?? "0");
          const waitMs = Math.max(0, Math.min(MAX_WAIT_SECONDS, Number.isFinite(wait) ? wait : 0)) * 1000;
          const item = await queue.next(device.user_id, waitMs, req.signal);
          if (!item) return new Response(null, { status: 204 });
          return json({ job: toJob(item) });
        },
      },

      "/api/jobs/:id/file": {
        GET: async (req) => {
          const device = authenticate(req);
          if (!device) return error(401, "Unknown device, pair again");
          const item = ownedItem(device, req.params.id);
          if (!item || item.status !== "uploading") return error(404, "No such job");
          if (item.kind !== "print") {
            return new Response(Bun.file(outputPath(item)), { headers: { "content-type": "image/png" } });
          }
          // VRChat shows a print image as the whole card, so the companion uploads the finished card.
          // The VRChat name comes from companions since 0.2.3; older ones get the Telegram name.
          const params = itemParams(item);
          const author = new URL(req.url).searchParams.get("author")?.slice(0, 64) || store.userById(item.user_id)?.name || "";
          const card = join(item.dir, "card.png");
          await makePrintCard(outputPath(item), card, {
            note: params.note,
            author,
            date: params.takenAt ? new Date(params.takenAt) : new Date(item.taken_at),
          });
          return new Response(Bun.file(card), { headers: { "content-type": "image/png" } });
        },
      },

      "/api/jobs/:id/preview": {
        POST: async (req) => {
          const device = authenticate(req);
          if (!device) return error(401, "Unknown device, pair again");
          const item = ownedItem(device, req.params.id);
          if (!item || item.status !== "uploading") return error(404, "No such job");
          const declared = Number(req.headers.get("content-length") ?? "0");
          if (declared > MAX_PREVIEW_BYTES) return error(413, "Preview too large");
          const bytes = new Uint8Array(await req.arrayBuffer());
          if (bytes.length === 0 || bytes.length > MAX_PREVIEW_BYTES) return error(413, "Preview too large");
          const ext = previewExtension(bytes);
          if (!ext) return error(415, "Preview must be PNG, JPEG or WebP");
          await Bun.write(join(item.dir, `oldest-preview.${ext}`), bytes);
          return json({ ok: true });
        },
      },

      "/api/jobs/:id/result": {
        POST: async (req) => {
          const device = authenticate(req);
          if (!device) return error(401, "Unknown device, pair again");
          const item = ownedItem(device, req.params.id);
          if (!item || item.status !== "uploading") return error(404, "No such job");
          const body = JobResult.safeParse(await req.json().catch(() => null));
          if (!body.success) return error(400, "Invalid result");
          queue.finish(item, body.data);
          return json({ ok: true });
        },
      },

      "/download/:platform": async (req) => {
        const platform = PLATFORMS.find((p) => p === req.params.platform);
        if (!platform) return error(404, "Unknown platform");
        const name = LOCAL_BUILDS[platform];
        const file = Bun.file(join(config.distDir, name));
        // Without a local build, send people to the latest GitHub release: the same files the updater installs.
        if (!(await file.exists())) return Response.redirect(latestReleaseDownload(platform), 302);
        return new Response(file, {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": `attachment; filename="${name}"`,
          },
        });
      },
    },
    fetch: () => error(404, "Not found"),
    error: (err) => {
      logError("API error:", err);
      return error(500, "Internal error");
    },
  });

  return server;
}
