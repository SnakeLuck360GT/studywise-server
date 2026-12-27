import path from "node:path";

const dataDir = path.resolve(process.env.DATA_DIR || "data");

export const config = {
  port: Number(process.env.PORT || 3005),
  // 0.0.0.0 in Docker; on a server behind Caddy, only this machine.
  host: process.env.HOST || "127.0.0.1",
  dataDir,
  // Behind a proxy (Caddy, nginx, Traefik) the visitor's address is in
  // X-Forwarded-For. Set TRUST_PROXY=0 when nothing is in front, so it can't be faked.
  trustProxy: process.env.TRUST_PROXY !== "0",
  // Published weeks, one .studyweek file each. Only the app downloads them,
  // through the API, so Caddy never serves this folder.
  weeksDir: path.join(dataDir, "weeks"),
  // Accounts, keys and the summary of every published week.
  dbFile: path.resolve(process.env.DB_FILE || path.join(dataDir, "db.json")),
  // The site, e.g. https://courses.example.com
  publicUrl: process.env.PUBLIC_URL?.replace(/\/$/, ""),
  sessionMs: 30 * 24 * 60 * 60 * 1000,
  // A week with its slides and transcripts. Caddy has the same limit.
  maxUploadBytes: Number(process.env.MAX_UPLOAD_MB || 300) * 1000 * 1000,
  // Per person, per day.
  uploadsPerDay: Number(process.env.UPLOADS_PER_DAY || 60),
  // New accounts per address per day.
  signupsPerDay: Number(process.env.SIGNUPS_PER_DAY || 5),
  maxKeysPerUser: 10,
  // Slides and planned weeks people upload for a requested week (lib/requests.js), a folder per request.
  requestsDir: path.join(dataDir, "requests"),
  // Each file someone uploads for a request, and all of one request's files together.
  maxRequestFileBytes: Number(process.env.MAX_REQUEST_FILE_MB || 100) * 1000 * 1000,
  maxRequestBytes: Number(process.env.MAX_REQUEST_MB || 400) * 1000 * 1000,
  // Temporary uploads from a phone to a computer (lib/drops.js), a folder each, deleted within a day.
  dropsDir: path.join(dataDir, "drops"),
  // The lasting codes on printed handouts: a question's name each, never anything sent.
  printsDir: path.join(dataDir, "prints"),
  // How long a computer can go quiet before a phone is told it isn't there.
  awayMs: Number(process.env.DROP_AWAY_MS || 50_000),
  // Per address, per day.
  dropsPerDay: Number(process.env.DROPS_PER_DAY || 300),
  // Cloud sync and backup: each account's library, files and snapshots (lib/cloud.js).
  cloudDir: path.join(dataDir, "cloud"),
  // Room per account unless an admin gives someone more or less.
  cloudQuotaBytes: Number(process.env.CLOUD_QUOTA_GB || 5) * 1000 * 1000 * 1000,
  // Profile pictures for the app's leaderboards, one per account (named after it).
  // Whole-course end-of-course tests people share (lib/courseTests.js), one JSON file each.
  testsDir: path.join(dataDir, "tests"),
  maxTestsBytes: 8 * 1000 * 1000,
  avatarsDir: path.join(dataDir, "avatars"),
  maxAvatarBytes: Number(process.env.MAX_AVATAR_MB || 5) * 1000 * 1000,
  // Custom banners, the same way (the app sends a 1200 × 400 JPEG, usually under 250 KB).
  bannersDir: path.join(dataDir, "banners"),
  maxBannerBytes: Number(process.env.MAX_BANNER_MB || 2) * 1000 * 1000,
};
