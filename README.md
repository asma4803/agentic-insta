# asmayy_captures content planner

An AI content planner for an Instagram photography page. It reviews what you have (your unused photos, your caption topics, your posting history), then proposes **what to post, when, and in which format** (single, carousel, story, or reel idea), with a caption and the reasoning for each post. You review every item. Nothing is published.

## Setup

```bash
npm install
cp .env.example .env.local
```

Edit `.env.local` with either NVIDIA (recommended free NIM models) or OpenAI:

```
# NVIDIA NIM (OpenAI-compatible). Preferred when NVIDIA_API_KEY is set.
NVIDIA_API_KEY=
NVIDIA_MODEL=nvidia/nemotron-3.5-bolt-e4b
NVIDIA_BASE_URL=https://integrate.api.nvidia.com/v1

# OpenAI fallback — used only if NVIDIA_API_KEY is unset.
OPENAI_API_KEY=
OPENAI_MODEL=gpt-4o-mini
OPENAI_BASE_URL=https://api.openai.com/v1
```

Optional per-job settings, when one model should not do everything. Each job can use another model, and even another OpenAI-compatible service:

```
VISION_MODEL=      # describing photos at ingest
TEXT_MODEL=        # JSON repair and other short text jobs
PLANNER_MODEL=     # the planning agent (needs tool calling; a stronger model plans better)
CAPTION_MODEL=     # writing copy; gets the post's photos, so a model that reads images writes better captions

# Optional: send a job to a different service. Set all three together.
PLANNER_BASE_URL=
PLANNER_API_KEY=
PLANNER_AUTH_SCHEME=   # "basic" for an endpoint behind a proxy that wants HTTP Basic auth (key = base64 of user:password); default "bearer"
PLANNER_TIMEOUT_MS=    # per request; default 120000 for the planner, 90000 for captions, 45000 for the other jobs
# TEXT_*, VISION_* and CAPTION_* take the same settings. PLANNER_MODEL_BASE_URL, PLANNER_MODEL_API_KEY and
# PLANNER_MODEL_AUTH_SCHEME are accepted as longer spellings.
```

Each setting falls back on its own: `PLANNER_*` to `TEXT_*`, `CAPTION_*` to `PLANNER_*` then `TEXT_*`, then to the provider default above. A small model is fine for tagging photos; the planner is where a larger tool-calling model pays off, and it makes only 15 to 25 calls per plan.

Rate limits (429), timeouts, network errors and 5xx responses are retried up to 3 times with backoff, following `Retry-After` when the service sends it.

Set **`NVIDIA_API_KEY`** or **`OPENAI_API_KEY`** (at least one). If both are set, **NVIDIA wins**. Model and base URL vars are optional. Use a **vision-capable** model (this app uploads a photo). `nvidia/nemotron-3.5-bolt-e4b` works on the public NIM endpoint. `meta/llama-3.2-11b-vision-instruct` is still listed, but calls to it often return 404 because that hosted model is not deployed for the key.

Publishing is optional. Leave the Instagram variables empty until you want to send an approved post:

```
IG_USER_ID=
IG_ACCESS_TOKEN=
PUBLIC_BASE_URL=
META_GRAPH_VERSION=v23.0
```

`META_GRAPH_VERSION` is optional and defaults to `v23.0`.

## Run

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Photo library

1. Put photos in `content/inbox/`: HEIC straight from the phone, or JPEG, PNG, WebP, AVIF or TIFF. Export camera RAW files as JPEG first.
2. Click **Ingest new photos**. For each photo the app:
   - skips it if the same photo is already in the library, either an identical file or a resized or recompressed copy (perceptual hash);
   - applies the EXIF rotation, crops it to Instagram's 4:5 to 1.91:1 range (keeping the most interesting area), caps the width at 1440px, and saves it as a JPEG with metadata, including GPS, removed;
   - reads the capture time from EXIF (or from a file name such as `20261016-093948.jpg`);
   - asks the vision model for a description, subjects, moods, free tags (subject, setting, light, colour), a 1–10 **strength** (how well the photo stands alone as a post), and up to two of the page's themes. Themes are soft labels: a photo that fits none gets none;
   - saves the result in `content/library/images/files/` and marks it **unused**;
   - regroups the library into **series**: photos taken up to 15 minutes apart (or near-identical, when there is no time) belong together, so the planner can treat them as one shoot.
3. Originals are never deleted. Each one moves to `content/inbox/processed/`, `duplicates/`, or `rejected/`. If an AI call fails, the photo stays in the inbox, so the next ingest tries it again.

Photos ingested before tags and series existed have none. Click **Retag library** to fill them in; it works in time-boxed batches and keeps going until every photo is tagged, then rebuilds the series. It reads capture times from the originals in `content/inbox/processed/` where it can.

Each photo has one status: **unused**, **in a draft** (locked by that draft), **posted**, or **rejected**. The agent only picks unused photos, and a photo cannot be in two drafts. **Discard** (or **Draft again** on an unapproved draft) releases the draft's photos, and publishing marks them as posted.

Library state is stored in `data/app.db` (SQLite, through Node's built-in `node:sqlite`). On first run it imports `content/library/images/manifest.json` and locks the photos used by the drafts already in `data/posts.json`. After that, the manifest is no longer read.

## Caption topics

Write what you want to post about in one Markdown file, `content/library/topics.md`, however you like. Headings help but are not required. For example:

```markdown
## Harsinghar
The Harsinghar (night jasmine) grows right outside my house. It flowers from October to December,
and by morning the white petals with orange stems are all over the steps.
Don't make it sound like a product.

## Old city lanes
Evening walks near the bazaar when the lamps come on. Never name the street or show faces clearly.
```

You do not import anything. When you make a plan, the agent's first step is to check the file. If it changed since the last plan, one model call (with the planner's model) turns it into topics: a title, the idea, facts such as "grows outside my house", lines you wrote that could open a caption, things to avoid, and a page theme and moods where they fit. The planner and the caption writer both see the facts. An unchanged file costs no model call. Editing a topic updates it in place; a topic you delete from the file is no longer planned. If the file cannot be read, the plan uses the topics from the last good read and says so in its notes. The step appears in the plan's run history as "Read topics.md".

**Your lines are the captions.** Lines you wrote under a topic are kept word for word (a line the model changed in any way is dropped). A caption for that topic opens with one of them exactly as written, in your words, spelling and language mix, and the model may add at most one short sentence after it. A line that already opens a caption on your Instagram, an approved or posted item, or another post in the same plan is not offered again. When a topic has no lines left, the model writes the caption itself. The file's own header can say which lines are already used: `topics.md` marks them `[v]`.

The planner can also **propose a topic** when your note or the photos point to something your topics don't cover (for example "these are the Harsinghar flowers outside my house"). A proposed topic is used only in the plan that made it, and is shown above the plan with the planner's reason. **Keep** it to offer it to every later plan, or **Discard** it.

## Planning

1. Choose the start date, the number of weeks (1 to 4), feed posts per week, the formats the planner may use, and a caption style. Optionally add a note, such as "keep the friendship photo for the weekend".
2. **Make a plan.** The planning agent starts with a briefing: the page profile, the free posting slots, your topics, and your unused photos grouped by series with their tags and strength. It can call tools for detail (for example, photos with a tag or from one series), propose a topic, place each post, and submit the plan.
   - It can only use your photos and topics. It has no tool that publishes anything.
   - Code enforces these rules, whatever the model says:
     - no photo is used twice;
     - only real, future slots in the page's time zone;
     - one feed post per day, and at most the weekly number per 7-day week;
     - no feed posts on back-to-back days while that week still has a free day that isn't next to one;
     - photo counts per format (single 1, carousel 2 to 10, story 1 to 3, reel 3 to 10);
     - a photo whose themes differ from its topic's is allowed, but noted in the result so the planner can reconsider.
   - Before accepting the plan, the check flags shortfalls and the same theme back to back. The agent must fix them or explain why it kept them.
   - It can **look at photos** with `view_photos` (up to 6 at a time, 512 px, at most 36 a plan), for example to pick the best frame of a series or order a carousel. If the model refuses images, the photos are swapped for their descriptions and the plan goes on.
   - A **reviewer** then scores the first full draft from 1 to 10 against the page and your preferences. Below 7, its notes go back to the planner for one round of fixes. The score is shown at the end of the plan's summary.
3. Copy is written for each item, with its photos attached (up to 4, downscaled) so the caption describes what is in them, and with up to six of your best-performing past captions as examples of your voice. Copy uses the `CAPTION_*` model settings (falling back to the planner's). If the model cannot take images, copy falls back to the photo descriptions. Copy suits the format: a caption, hashtags and alt text for feed posts; overlay lines for stories; and a caption, on-screen hook and slideshow notes for reels. Captions in the same plan are checked so that none repeat each other.
4. Review each item. You can approve it, reject it (its photos go back to the library), edit the caption, alt text, hashtags or time, regenerate the copy with a note, or **mark it as posted** after you post it yourself. Posted items become the history the next plan balances against.

A new plan replaces the current plan's proposed items. Approved and posted items are kept.

**Revise this plan** changes the current plan by instruction, for example "swap Friday for a carousel". The planner starts from the proposed items, removes and adds only what the instruction needs. An item with the same photos, format and topic keeps its caption, with your edits, even if it moved to another day. The reviewer does not run on a revision: you have said what to change, and items you did not mention stay as they are. Approved and posted items are not touched.

### What the planner learns from you

When you reject an item, pick a reason (wrong photo, wrong topic, caption off, bad time, or other) and optionally add a note. Rejections, approvals, caption and time edits, and regenerate notes are saved. After every 5 new ones, the next plan first rewrites the learned part of `content/library/preferences.md`, between the `<!-- learned -->` markers. Anything you write outside the markers is yours and is never changed. The planner and the caption writer read the whole file, and the planner can ask for the recent feedback in detail.

The plan's summary counts are written by code. The planner's own explanation is shown under it.

Posting times always come from `postingWindows` in `content/page/instagram.json`. Once Instagram is synced, every slot is labelled with your own history for its time of day and weekday, and the planner picks between slots using those numbers. Without a sync it has only the general windows. Either way, confidence is capped at "medium" until reach and saves are available. The plan's data notes say which case applies.

## Run history

Every plan, ingest and **Regenerate copy** is saved as a run in `data/app.db`, with each model call and tool step in it: purpose, model, status, duration, tokens, retries, and the full request and response (inline photos are replaced by their size). Open **Run history** at the bottom of the page and click a run to see its calls. Request and response bodies are cleared after 30 days; the summaries stay. `GET /api/runs` and `GET /api/runs/{id}` return the same data as JSON.

If one caption cannot be written during a plan, the plan is still saved: that item shows "Copy could not be written" and **Regenerate copy** fixes it.

## Tests

```bash
npm test          # Vitest: planner rules, provider retries, schedule and time zones, copy checks, run log
npm run typecheck
```

The tests use a scripted fake provider and a temporary database, so they make no network calls and never touch `data/app.db`. CI (`.github/workflows/ci.yml`) runs both on every pull request.

`npm install` currently needs `--legacy-peer-deps`, because `eslint-config-next@14` declares peers that conflict with `eslint@9`. For the same reason `npm run lint` does not run under Next 16 yet; upgrading `eslint-config-next` to the Next 16 version fixes both.

## Instagram page review

**Sync Instagram** (requires the connection below) reads every feed post and reel on the account:
- It stores the caption, date, format, and like and comment counts.
- It hashes each photo, or the cover of a video, and matches it against the library. The match uses dHash with a distance of at most 8, so resized and recompressed copies still match. Each library photo is compared both as it was cropped for the library and as its uncropped original, because Instagram often keeps the original framing (for example 3:4).
- A matched photo that was unused is marked posted, so no plan uses it again.
- A matched photo that is held by a plan item stays where it is and is listed as a conflict, so you can reject or edit that item. If it's released later, it becomes posted, not unused.
- Photos ingested later are matched against the last sync straight away.

The first sync downloads every photo, which takes about a minute for 300 posts. Later syncs only hash new posts and refresh the counts.

The review shows your cadence, your format mix, and median likes + comments by format, time of day and weekday over the last 180 days. Groups with fewer than 5 posts are faded and the planner is told they're too small to compare. Reach, saves and follower activity need the `instagram_manage_insights` permission; they are not read yet.

Matching compares whole images. A photo cropped very differently on Instagram than both its original and its library version may not match. The 8 sample photos from the original manifest have no original hash. If you see a photo you've already posted come up in a plan, reject it.

Page settings in `content/page/instagram.json` include `timezone` (an IANA zone, for example `Asia/Karachi`) and `postingWindows` (`weekday` and `weekend` lists of local `HH:MM` times).

## Publishing (not used yet)

The planner doesn't publish. The publishing code below (`/api/posts/*`, `lib/instagram/*`) is kept for a later phase that publishes approved items.

### Connect the Instagram account

The app keeps one account in environment variables and calls the **Facebook Graph API** (`graph.facebook.com`) with the Instagram professional account id. No Facebook Page is required.

1. Switch the Instagram account to **Creator** or **Business** and make it public.
2. Create a Meta app of type **Business** with the use case **Manage messaging & content on Instagram**. Leave the app in development mode. App Review is only needed for accounts you don't manage.
3. In **App roles → Roles → Instagram Testers**, add the account by its **Instagram username** (not a Facebook profile). Accept the invite on instagram.com under **Settings → Apps and websites → Tester invites**.
4. In **Use cases → Manage messaging & content on Instagram → Customize → Permissions and features**, grant:
   - `instagram_basic`, to read the profile and posts;
   - `instagram_manage_insights`, for reach, saves and follower activity;
   - `instagram_content_publish`, only for publishing.

   The planner doesn't need the messaging or comments permissions.
5. In **API setup with Unified login → Generate access tokens**, click **Add account**, then **Generate token**. The token starts with `EAA`. It works with `graph.facebook.com`, and `graph.instagram.com` rejects it.
6. Put the token in `IG_ACCESS_TOKEN` and the account id shown next to the account (it starts with `1784…`) in `IG_USER_ID`. Both go in `.env.local`, which git ignores. Never commit the token or share it.

The token from that page is a system-user token that does not expire. To check its validity and permissions, `META_APP_ID` and `META_APP_SECRET` (both in `.env.local`) can be used with Meta's `debug_token` endpoint. If you change the app's permissions, generate the token again.

Reading the account needs only `IG_USER_ID` and `IG_ACCESS_TOKEN`. Publishing also needs `PUBLIC_BASE_URL`: a public `https` origin serving this app, because Instagram downloads each image from `{PUBLIC_BASE_URL}/api/library/images/{id}`. Localhost is rejected, so for local development use an https tunnel that forwards to the server. `/api/instagram/status` reports what is ready and what is missing.

### Limits

- Images must be public HTTPS JPEG, at most 8 MB, with an aspect ratio from 4:5 to 1.91:1 and a width from 320 to 1440. This app does not crop. A bad ratio fails when you publish, and the error is shown on the draft.
- A carousel is 2 to 10 images. Instagram crops every image to the first image’s aspect ratio. The caption is on the post. Slide text is sent as alt text, not drawn on the photo.
- The caption plus hashtags can be at most 2,200 characters, with at most 30 hashtags.
- Publishing quota is a rolling 24-hour cap. Meta’s docs disagree between 50 and 100, so the app reads `quota_usage` and `quota_total` for the connected account. A carousel counts as one post.
- Media containers expire if they are left unpublished for about 24 hours. A failed post can be edited, approved again, and retried.
- Stories, Reels, product tags, and locations are not published.
- Page Publishing Authorization or two-factor rules on a linked Facebook Page can still block publishing. The failed state shows Instagram’s message.
