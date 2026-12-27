# studywise-server

The course marketplace for [Studywise Courses](https://github.com/SnakeLuck360GT/studywise-courses). People publish weeks they've generated in the app (topics, notes, questions, flashcards, and the slides and transcripts behind them), and others browse them and add them to their own courses without spending tokens generating them again.

- **Courses belong to nobody.** Everyone's weeks for the same course go in it, whatever they called it: names match on their module code when both have one ("Software Engineering 1 (COMP23311)" and "Software Engineering 1" are one course; COMP23311 and CS1001 never are), otherwise on the title without the code, brackets, punctuation or case, and failing that a week made from the same slides as a published week joins that week's course. The course keeps the name with the code (`lib/courses.js`). Each week belongs to whoever published it: only they (or the site owner) can take it down, and publishing your own week with the same name again replaces yours, not anyone else's.
- **Browse** courses in the app, open one to see its weeks, and expand a week to see its topics and sections. Each week shows which model and effort planned it and wrote its topics.
- **Add a week** to one of your courses, or to a new one.
- **Publish** a week from its ⋯ menu in the app. Publishing the same week again replaces it.
- **"Someone has already made this"**: when you add a week, and before the app plans one, it sends the server the course name, the week's label and a fingerprint of the week's material (a MinHash of its text and a sha256 of each file, never the files themselves). A published week matches if it was made from the same slides, or if it's the same week number of what looks like the same course (same module code, or titles that mostly share their words; different numbers like "Software Engineering 1" and "2" never match). The app shows it and asks whether to use it instead.

## Accounts and keys

People make an account on the site, then make an API key on their account page (`/account`). In Studywise they open **Settings → Marketplace** and paste the site's address and the key. Every API call from the app sends the key. Keys are stored as hashes and shown once. Each person can have up to 10, and deleting one stops it working straight away.

## Terms of use

The terms are at `/terms` (`public/terms.html`), versioned by `TERMS_VERSION` in `lib/terms.js`. **They're off until an admin switches them on** (Admin → Settings → Terms of use): until then nobody is asked, sign-up has no tick box, there's no footer link, and nothing is locked.

Switched on, signing up needs them ticked (`acceptTerms: true`), and an account that hasn't accepted the current version (admins too) is sent to `/terms` on the site, while every API call from the app answers `403 {error, terms: {version, url}}` until they accept, on the site or in the app (`POST /api/terms`; the app shows them itself). Only reading and accepting them, `/api/me`, `/api/app/me`, logging out, the password and API keys work before that. Each acceptance is kept on the account (version, time, IP, site or app; shown on the person's admin page) and in the activity log.

When the terms change in a way people should agree to again, edit `public/terms.html` and bump `TERMS_VERSION` to the same date.

## Only Studywise weeks

Uploads are checked before anything is stored (`lib/studyweek.js`):

- It has to be a zip holding `week.json` from Studywise Courses (`app: "studywise-courses"`, `kind: "week"`), with at least one written topic.
- The zip may hold `week.json` and the files `week.json` lists, and nothing else. No extra entries and no paths with `..`.
- Every file must be a kind the app takes (PDF, Word, PowerPoint, text, Markdown, subtitles, web pages, RTF, CSV, PNG/JPG/WebP/GIF), and its bytes must match that kind: a `.pdf` has to start like a PDF, a `.txt` has to be text, and so on.
- Size limits: 300 MB per upload (`MAX_UPLOAD_MB`), and the unpacked size is checked before anything is unpacked.

Weeks are only ever downloaded by the app, as attachments, so an uploaded HTML page is never shown in a browser.

## Self-hosting with Docker

```sh
git clone https://github.com/SnakeLuck360GT/studywise-server.git
cd studywise-server
PUBLIC_URL=https://courses.example.com docker compose up -d
docker compose exec studywise-server node manage.js add-user yourname --owner
```

That prints your password. The server listens on `127.0.0.1:3005`. Put something that does HTTPS in front of it (Caddy, nginx, Traefik, a Cloudflare tunnel). With Caddy, this is all it takes:

```
courses.example.com {
	request_body {
		max_size 310MB
	}
	reverse_proxy 127.0.0.1:3005
}
```

Everything it keeps (accounts, keys, published weeks) is in the `studywise-data` volume, mounted at `/data`.

| Setting | Default | |
|---|---|---|
| `PUBLIC_URL` | | The address people open. With `https://`, logins use secure cookies. |
| `MAX_UPLOAD_MB` | 300 | Largest week that can be published. |
| `UPLOADS_PER_DAY` | 60 | Weeks one person can publish in a day. |
| `MAX_AVATAR_MB` | 5 | Largest profile picture (the app's leaderboards). |
| `MAX_BANNER_MB` | 2 | Largest custom banner (the app's leaderboards). |
| `SIGNUPS_PER_DAY` | 5 | New accounts from one address in a day. |
| `TRUST_PROXY` | 1 | Read the visitor's address from `X-Forwarded-For`. Set to `0` if nothing is in front of the server, so it can't be faked. |

## On an Ubuntu server without Docker

`deploy/setup.sh` installs Node and Caddy, runs the server with systemd on port 3005, and gets the HTTPS certificate. It can share a server with other sites: it writes `/etc/caddy/sites/studywise-server.caddy`, and `/etc/caddy/Caddyfile` imports every file there.

```sh
rsync -az --delete --exclude node_modules --exclude data ./ ubuntu@SERVER:studywise-server/
ssh ubuntu@SERVER 'cd studywise-server && sudo DOMAIN=courses.example.com ADMIN=yourname bash deploy/setup.sh'
```

To update later, rsync again and rerun the script without `ADMIN`.

- Logs: `journalctl -u studywise-server -f`
- Settings: `/etc/studywise-server.env`
- Data: `/var/lib/studywise-server`

## Cloud sync and backup

Studywise can keep each account's whole library here (courses, decks, notes, progress, and the files courses are made from), and every device syncs through it: computers and phones, from anywhere. Turn it on in the app under Settings → Devices (it uses the marketplace's address and key). The API is `/api/cloud/*` (push and pull changed rows, files, status), in `lib/cloud.js`: one SQLite file per account in `data/cloud/<name>/`, holding the latest version of every row (the later change wins, as on the devices), plus its files. Each account gets 5 GB (`CLOUD_QUOTA_GB`), which admins can change per person. Once a day, every account that changed gets a snapshot, kept 14 days; admins can restore one from the admin page, and every device follows on its next sync.

## Leaderboard

`/leaderboard` ranks everyone with an account by time studied, cards reviewed, streak, topics done, questions answered, flashcards, weeks shared and downloads, this week or all time. Study stats come from people's cloud-synced libraries. Only logged-in people can see it, and anyone can take themselves off it on their account page.

## Managing it

Admins (owners) get an **Admin** link at the top of the site. The admin page shows everyone, every course and week, and what they take up on disk (and how full the disk is), with tools to make or remove admins, reset passwords, log people out, rename or delete courses, see each course with its weeks underneath, download or take down weeks, and clear out leftover files. It only works when logged in on the site, never with an API key.

The admin page also has:

- **Trends**: people active, sign-ups, weeks published, weeks added by others and storage, day by day over 30 or 90 days (recorded from when it was added).
- **Reports**: weeks people report from the app (wrong, someone else's work, spam, offensive, other), with Take the week down or Dismiss.
- **Activity**: everything that happens (sign-ups, logins, publishing, downloads, take-downs, reports, and every admin action), filterable by kind and person.
- **Settings**: who can make an account (anyone, invite only with codes or links you make, or nobody), and an announcement shown on every page and in the app.
- **A page per person**: their study stats, cloud copy and backups, API keys (revoke one), published weeks, reports by and about them, and their activity; suspend them (they're logged out and their keys stop working, nothing is deleted), reset their password, make them an admin or delete them, and take down an uploaded profile picture or banner (`DELETE /api/admin/users/:name/avatar` or `/banner`).

Activity, daily totals and reports are kept in `data/server.sqlite` (`lib/events.js`).

Make someone an admin with `make-owner <name>` below.

From SSH (`sudo studywise-server-admin …`) or Docker (`docker compose exec studywise-server node manage.js …`):

- `add-user <name> [--owner]`: make an account and print its password
- `make-owner <name>` / `remove-owner <name>`: make an account an admin, or take it away
- `reset-password <name>`: print a new password and log them out everywhere
- `delete-user <name>`: remove an account, its keys and everything it published
- `list`: accounts
- `weeks`: every published week
- `delete-week <id>`: take a week down

The owner's account page also lists every published week, with a button to take each one down.

## Running locally

```sh
npm install
npm test
DATA_DIR=./data node server.js          # http://127.0.0.1:3005
DATA_DIR=./data node manage.js add-user me --owner
```

In Studywise, `http://localhost:3005` works as the marketplace address. Anywhere else it has to be `https://`.

## The API

Everything except `/api/stats`, `/api/signup`, `/api/login` and `GET /api/terms` needs a session (the site) or `Authorization: Bearer swm_…` (the app), and, when the terms are switched on, the current version accepted (otherwise `403` with `terms` in the body).

| | |
|---|---|
| `GET /api/terms` | `{version, url, required, accepted}`: the terms' current version, whether they're switched on, and whether you're clear (`false` only when they're on and you haven't accepted; `null` when not logged in) |
| `POST /api/terms` | `{accept: true, version}`: accept them (`409` if `version` isn't the current one) |
| `GET /api/courses?q=&sort=recent\|popular` | Courses, with their weeks counted and the models used |
| `GET /api/courses/:id` | A course and its weeks: topics, sections, levels, models, files, and end-of-course tests (`tests` kept with the course, each week's `courseTests`), and worksheets listed apart from them (`worksheets` on both) |
| `PUT /api/courses/:id/tests` | `{tests}`: replaces all your whole-course end-of-course tests, cram papers and worksheets on the course (`[]` takes them down); you need a week in it |
| `GET /api/courses/:id/tests/:testId` | One whole-course test, with its questions |
| `DELETE /api/courses/:id/tests/:testId` | Take one down (its author or an admin) |
| `POST /api/weeks[?replace=id]` | Publish a `.studyweek` (body `application/zip`). `409 {mergedInto}` when your copy was merged into another week: merge into that one instead |
| `POST /api/weeks/merge?ids=a,b,…` | Replace those weeks (copies of the same week, same course) with one merged `.studyweek`, for everyone. Refused unless it has at least as many topics, written topics and flashcards as each, and all their files. One id adds more to an already merged week |
| `GET /api/weeks/:id/file` | Download one (`X-Updated-At` says which version) |
| `DELETE /api/weeks/:id` | Take one down (its author, whoever merged it, or the owner) |
| `GET /api/mine` | Weeks you've published |
| `POST /api/similar` | `{v, sig, hashes, course, module, week}`: published weeks made from the same material, or the same week of a similar course |
| `GET /api/app/me` | Whose key this is |
| `POST /api/app/profile` | `{xp, level, weeks: {"2026-W49": xp}, avatar, banner, nameStyle, pet, visible}`: the app's level and experience for the profile leaderboards |
| `GET /api/app/leaderboard` | The profile leaderboards: `all` (by experience), `weekly` (experience this ISO week, UTC), and `lastWeek.winners`, whose app then gives them bonus coins |
| `POST /api/app/avatar` | Your profile picture for the leaderboards (body `image/png`, `image/jpeg`, `image/webp` or `image/gif`, up to `MAX_AVATAR_MB`, default 5). It's shown when the app reports `avatar: "upload"` |
| `DELETE /api/app/avatar` | Remove it |
| `GET /api/app/avatars/:name` | Someone's picture, if you can see them on the leaderboards (`picture` in the leaderboard is its version) |
| `POST /api/app/banner` | Your own banner for the leaderboards (body `image/png`, `image/jpeg`, `image/webp` or `image/gif`, up to `MAX_BANNER_MB`, default 2). It's shown when the app reports `banner: "upload"` |
| `DELETE /api/app/banner` | Remove it |
| `GET /api/app/banners/:name` | Someone's banner, if you can see them on the leaderboards (`bannerPicture` in the leaderboard and player profile is its version) |
| `GET /api/app/players/:name` | Someone's profile, opened from the leaderboard: their look and level, and the stats summary their app sent with `/api/app/profile` (`stats`: counts, achievements, pets found, the last 12 weeks). Only for people you can see on the leaderboards |
| `GET /api/requests[?courseId=]` | Weeks people have asked for: open ones (most votes first), then ones done in the last 30 days |
| `POST /api/requests` | `{number, courseId \| course: {name, module, level}}` asks for a week (1–12, not reading week 6), `{kind: "write", weekId}` for the rest of a published week. Asking for one already asked for is a vote. `409` when it's on the marketplace already |
| `POST /api/requests/:id/vote` | `{on}` |
| `POST /api/requests/:id/files?name=` | Upload a slide, transcript or reading (body `application/octet-stream`, the kinds a week can hold, 100 MB each, 400 MB a week) |
| `POST /api/requests/:id/plan` | A week planned in Studywise with nothing written (body `application/zip`; whoever asked) |
| `GET /api/requests/:id/files/:fileId`, `GET /api/requests/:id/plan` | Download them, to make the week |
| `GET /api/requests/mine` | Requests you asked or voted for; the app adds done ones to your library after a cloud sync |
| `GET /api/tasks/today` | Today's task: one request handed to you (at most one a day, UTC), the most wanted one with material that nobody else is making and that you didn't ask for |
| `POST /api/tasks/:id/start\|skip\|done` | `done` with `{weekId}` (the week you published for it) once it's on the marketplace |
| `POST /api/tasks/settings` | `{on}`: whether you're given tasks |

Keys (`/api/keys`) and passwords can only be changed from the site.

### Merged weeks

When several people publish the same week of a course, the app can merge their copies into one week (it matches topics and sections and takes out repeats; nothing is generated or summarised) and send it to `/api/weeks/merge`. The merged week lists everyone whose copy is in it (`authors`, shown as the week's authors), keeps the earliest date and adds up the downloads; the copies are deleted, and `mergedInto` remembers where each went. Anyone can merge, because a merge can only add: the server checks the counts and file hashes above. Publishing a merged-away copy again, or replacing a merged week with a plain publish, gets `409 {mergedInto}`, and the app merges the new copy in instead of starting another.
