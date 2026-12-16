import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { runIsolatedTestFile } from "../tests/isolatedTestFile";

const ISOLATION_FLAG = "YTZERO_IMGCACHE_CLEANUP_TEST_ISOLATED";
if (process.env[ISOLATION_FLAG] !== "1") {
  test("image cache cleanup suite runs in an isolated application runtime", async () => {
    await runIsolatedTestFile("src/imgcacheCleanup.test.ts", ISOLATION_FLAG);
  });
} else {
  const root = mkdtempSync(resolve(tmpdir(), "ytzero-imgcache-cleanup-"));
  process.env.DB_PATH = resolve(root, "db", "cache.db");
  process.env.IMG_CACHE_DIR = resolve(root, "images");
  mkdirSync(process.env.IMG_CACHE_DIR, { recursive: true });
  const { db } = await import("./db");
  const { database } = await import("./database");
  const { cleanupImageCache } = await import("./imgcache");
  afterAll(async () => { await database.close(); db.close(); rmSync(root, { recursive: true, force: true }); });

  test("removes only unused images that are not library artwork", async () => {
    const now = Date.now(), old = now - 91 * 86_400_000;
    db.prepare("INSERT INTO channels(channel_id,title,url) VALUES('UCimg','Img','')").run();
    db.prepare("INSERT INTO videos(video_id,channel_id,title) VALUES('libraryvid1','UCimg','Kept')").run();
    const add = (name: string, url: string, at: number) => {
      const path = resolve(root, "images", name);
      writeFileSync(path, "image");
      db.prepare("INSERT INTO image_cache(url,path,fetched_at,last_try_at) VALUES(?,?,?,?)").run(url, path, at, at);
      return path;
    };
    const library = add("library", "https://i.ytimg.com/vi/libraryvid1/hqdefault.jpg", old);
    const recent = add("recent", "https://yt3.ggpht.com/recent", now);
    const search = add("search", "https://i.ytimg.com/vi/searchonly1/hqdefault.jpg", old);
    const avatar = add("avatar", "https://yt3.ggpht.com/old", old);
    expect(await cleanupImageCache(now)).toBe(2);
    expect([library, recent, search, avatar].map((path) => existsSync(path))).toEqual([true, true, false, false]);
    expect(db.prepare("SELECT count(*) AS n FROM image_cache").get()).toEqual({ n: 2 });
  });
}
