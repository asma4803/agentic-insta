# Content planner roadmap

This roadmap comes from the technical review of the planner written on 2026-12-06 ([Instagram Content Planner — Technical Review](https://claude.ai/artifact/LyCzk3doa3RYGk6xuDmyTF)). The review found that the planning agent's rules hold but its plans are weak, and that most of the weakness comes from its inputs:

- Photos were forced into 4 fixed themes. 28 of 34 photos, flowers included, were tagged `quiet-morning`.
- Neither the planner nor the caption writer could see a photo.
- Nothing from rejected or edited items was fed back into later plans.
- A small model ran every step.
- One failed caption call threw away the whole plan.

The rule for ordering the work: **make the inputs truthful before making the agent smarter.** The approval step stays in place throughout. The agent can gain autonomy in what it proposes, never in what it publishes.

The review made 16 recommendations, which are numbered below as in the review. They fall into phases, and each phase ends with a check you can run. Phase 3 was added after the review (see below); it is not one of the 16.

| Phase | Theme | Recommendations | Exit check | Status |
|---|---|---|---|---|
| 1 | Foundations | 7, 8, 13, 5 | A plan survives a 429 or a timeout; every run is logged; tests pass | Done (`cead41f`) |
| 2 | Truthful inputs | 1, 2, 3, 9 | Flower photos form a series; captions match their photos | Done (`9e498c5`) |
| 3 | Your own material | A, B (added) | HEIC photos in `content/inbox/` and your `topics.md` feed a plan, with no extra steps | Done (`12b6f37`) |
| 4 | Judgement | 4, 6, 10, 12 | Under 30% of items rejected across 3 plans (baseline: 62%, 8 of 13) | Implemented; exit check needs 3 real plans |
| 5 | Measure | 11, 14, 15, 16 | The next plan cites posted results against your median | Not started |

---

## Phase 1: Foundations (done)

The aim is to make runs reliable and visible, so that later changes can be measured and trusted.

### 7. Reliability of a plan run
- **Problem:** captions were written one by one with no error handling, and model calls had no retry. One 429 or timeout on the 5th caption lost the whole plan.
- **Change:** retry 408, 429, 5xx, timeouts and network errors up to 3 times, with backoff and jitter, honouring `Retry-After`. Each item's copy is written on its own. If one fails, the item is saved with the issue "Copy could not be written … Use Regenerate copy", and the plan is kept.
- **Where:** `lib/ai/provider.ts` (retry loop in `chatCompletion`), `lib/workflows/createPlan.ts` (`writeCopyForItems`).

### 8. Save every run
- **Problem:** after a page reload there was no record of prompts, tool results, tokens or timings, so bad plans could not be debugged.
- **Change:** the `agent_runs` and `run_calls` tables store every plan, ingest, retag and copy run, with each model and tool call and its request and response. The **Run history** panel shows them. Runs still marked running after an hour are closed as failed, and request and response bodies are cleared after 30 days.
- **Where:** `lib/runs/store.ts`, `app/api/runs/`, `components/RunsPanel.tsx`.

### 13. Tests
- **Change:** Vitest with a scripted fake provider that replays tool-call conversations. The tests cover planner rules, slots across time zones, copy checks, hashtag policy, retries, the run log and the library. CI runs the typecheck and the tests.
- **Where:** `tests/`, `.github/workflows/ci.yml`.

### 5. A stronger model for planning
- **Change:** each job (vision, text, planner, caption) has its own model, base URL, API key, auth scheme and timeout settings, with fallbacks between jobs. The planner now runs on the in-house gemma4 model (Gemma 4 31B, served by vLLM behind HTTP Basic auth).
- **Result:** with gemma4, a 1-week plan took 4 turns with no refusals, and a 4-week plan placed 12 posts in about 2 minutes.

**Exit check:** passed. A plan run survives retried errors, every run appears in Run history, and all tests pass.

---

## Phase 2: Truthful inputs (done)

The aim is to give the agent inputs that describe your photos and your voice. This phase fixes the main cause of the poor plans.

### 1. Open tags and photo series
- **Problem:** themes were a fixed list of 4, and near-identical frames shot seconds apart were treated as unrelated photos.
- **Change:**
  - Page themes are now soft labels. A photo gets 0 to 2 of them and is never forced into one.
  - The vision model also gives free tags (subject, setting, light, colour) and a 1–10 strength score.
  - Capture time comes from EXIF or from the file name.
  - Photos taken up to 15 minutes apart, or near-identical photos that have no capture time, are grouped into a series.
  - **Retag library** fills in older photos in time-boxed batches.
  - A theme mismatch between a photo and its topic is a note to the planner, not a refusal.
- **Where:** `lib/library/exif.ts`, `lib/library/series.ts`, `lib/skills/tagImage.ts`, `lib/workflows/ingestLibrary.ts`, `app/api/library/retag/`.

### 2. Note → topic
- **Problem:** your note ("Harsinghar flowers which grows outside my house") produced captions about mornings and coffee, because no topic could hold that subject.
- **Change:** the planner has a `propose_topic` tool and can propose up to 3 topics per plan. A proposed topic is a draft used only in that plan. You can **Keep** it for later plans or **Discard** it.
- **Where:** `lib/planner/topics.ts`, `app/api/topics/`, `components/TopicSuggestions.tsx`.

### 3. Captions that sound like you
- **Problem:** the caption writer never saw the photo or any caption you had written, so captions were generic and sometimes wrong (a ☕ on a flower photo).
- **Change:** each caption call gets up to 4 of the post's photos at 512 px, plus up to 6 of your best-performing captions from the last year as examples of your voice. If the model rejects images, copy falls back to the photo descriptions. `CAPTION_*` settings choose the model.
- **Where:** `lib/planner/captions.ts`, `lib/planner/voice.ts`.

### 9. Context up front, tools for queries
- **Problem:** the agent spent its first 4 turns calling read tools in a fixed order, and the full photo list was sent again on every later turn.
- **Change:** the first message is a briefing with the profile, free slots, topics, and photos grouped by series with their tags and strength. The tools are kept for narrower queries, such as photos with a given tag or from one series.
- **Where:** `briefing()` in `lib/planner/agent.ts`.

**Exit check:** passed on a copy of the live database.
- The Harsinghar photos formed an 11-photo series.
- The planner proposed "Harsinghar by the door".
- The captions describe white petals by the door, with no coffee.

**Open issues found by the check:**
- A reel mixed photos from 2 series.
- A carousel used 7 photos, although the prompt suggests 3 to 6.
- NVIDIA vision tagging is slow (about 25 s a photo) and failed on 4 of 16 photos. gemma4 handles images in about 10 s, so `VISION_*` could point to it.

---

## Phase 3: Your own material (done)

The aim is to let the planner work from the material you actually have: photos straight from the phone in HEIC, and one Markdown document describing your topics. Judgement (Phase 4) needs 3 real plans made from real photos, so this phase comes first.

Everything stays local. Photos go into one folder, `content/inbox/`, and ingest runs as it does now. There is no upload screen, no deployment and no login; see [Out of scope for now](#out-of-scope-for-now).

### A. HEIC photos
- **Problem:** most of your photos are HEIC. Ingest rejects them by name (`UNSUPPORTED` in `lib/workflows/ingestLibrary.ts`). The installed `sharp` cannot read them either: its prebuilt package can decode AVIF but has no HEVC decoder.
- **Change:** HEIC is converted to **JPEG** during ingest. Instagram publishing accepts only JPEG, and most browsers cannot show HEIC. The pipeline already writes JPEG at 1440 px. WebP has no benefit here.
- **Where in the pipeline:** at the first step of the existing normalisation, before the crop and resize. HEIC is recognised by the file's first bytes, not its name. Then:
  1. Read the capture time from the HEIC's EXIF. The current reader understands only JPEG-style EXIF, so it needs a HEIC branch, or a small library such as `exifr`.
  2. Decode with a WebAssembly build of libheif (`heic-decode`), which needs no system libraries.
  3. Hand the raw pixels to `sharp` for the existing crop, resize and JPEG steps.

  This way the photo goes through one lossy encode, not HEIC → JPEG → JPEG. The original HEIC is kept in `content/inbox/processed/`, as other originals are.
- **Quality and metadata:**
  - libheif already applies the rotation stored in the file, so the EXIF rotation step must not rotate the photo a second time.
  - iPhone photos are in Display P3. Check that colours do not come out flat if the colour profile is lost, by comparing with a JPEG exported from the phone.
  - GPS is still removed; only the capture time is kept.
- **Size and speed:**
  - Originals are about 2–3 MB, and processed JPEGs about 0.3–0.6 MB.
  - Decoding a 12 MP photo takes about 1–3 s and around 150 MB of memory. Photos are processed one at a time, and vision tagging (10–25 s a photo) is still the slow step.
- **Tests:** HEIC fixtures that check:
  - the output has the right size and orientation, including a rotated photo;
  - the capture time is read;
  - the output has no GPS;
  - a corrupt file goes to `rejected/` with a reason;
  - a HEIC copy of a JPEG already in the library is caught as a duplicate;
  - a JPEG still goes through the old path unchanged.

### B. Topics from one Markdown document
- **Problem:** topics had to be written as separate files in a fixed format. You would rather write one free-form document about what you want to post.
- **Change:**
  - You keep one Markdown file, `content/library/topics.md`, written however you like. Headings help but are not required.
  - The agent reads this file by itself. There is no import button or review step: the file is yours, so its topics are used as written.
  - Each time a plan starts, the agent checks whether the file has changed since it last read it. If it has, its first step is one model call that extracts the topics: title, theme, idea, moods, hooks, things to avoid, and **facts**, such as "the Harsinghar grows outside my house". Facts are what make captions specific.
  - The extracted topics are saved in the existing `topics` table with the source "document". Then planning goes on as usual. The extraction step is logged in that plan's run history.
  - If the file has not changed, nothing is extracted and the saved topics are used.
  - The per-topic files in `content/library/topics/` are no longer read.
  - **Your lines are the captions** (added 2026-12-22). Lines in the file are kept only if they appear word for word, up to 20 per topic. A caption opens with one unused line exactly as written, plus at most one short sentence from the model. Lines already used on Instagram, in approved or posted items, or earlier in the same plan are not offered again.
  - The read quotes every line back, so it gets a 10-minute time limit; the other calls keep theirs.
- **When the file changes:**
  - A topic's id comes from its title, so editing a topic updates it in place instead of creating a duplicate.
  - A topic that is no longer in the file stops being offered to the planner.
  - Plan items that already use it keep it.
- **Topics the planner proposes** (Phase 2) still appear with **Keep** and **Discard**, because the agent wrote them, not you. To make one permanent, you can also add it to `topics.md`.
- **If the file is missing or unreadable:**
  - If the extraction fails, the plan uses the topics saved from the last good read and says so in its notes.
  - With no file and no saved topics, the planner can work only from topics it proposes.
- **Why not the alternatives:**
  - A strict template parser would defeat the point of a free-form document.
  - Sending the whole file to the planner on every turn costs tokens each time, gives topics no stable ids, and does not give the caption writer the right part.
- **Tests:**
  - A scripted extraction produces the expected topics.
  - An unchanged file makes no model call.
  - An edited file updates topics in place and drops a topic that was removed.
  - A failed extraction keeps the last good topics.

**Exit check:**
- Put 10 HEIC photos from your phone in `content/inbox/` and write `content/library/topics.md`.
- After **Ingest**, the photos are tagged, the right way up, and grouped into series.
- **Make a plan** reads the topics from the file by itself, uses the photos, and writes captions that use the file's facts.

---

## Phase 4: Judgement (implemented)

The aim is to let the agent judge photos and plans, and learn from your decisions.

### 4. Let the planner see the photos
- **Problem:** the agent judges whether a photo can stand alone from a 10–30-word description, so it cannot pick the best frame of a series or order a carousel.
- **Change:** add a `view_photos(ids)` tool that returns 384–512 px thumbnails, at most 6 per call. If the model cannot take images in tool results, run a vision "curator" call for each series that ranks the frames and marks a hero shot.

### 6. Feedback memory
- **Problem:** rejected items and edited captions are never read again, so the next plan repeats the same mistakes.
- **Change:**
  - Add a one-tap reason when you reject an item: wrong photo, wrong topic, caption off, bad time, or other with free text.
  - Keep both the original and the edited caption.
  - Store both in an `item_feedback` table.
  - Every 5–10 feedback rows, a model call rewrites `preferences.md`, which you can read and edit. The planner and the caption writer read it, and a `get_feedback` tool gives the details.

### 10. A critic pass
- **Problem:** `finish` checks only rules (counts, spacing, back-to-back themes). Nothing judges whether the plan is good.
- **Change:** after `finish`, a `reviewPlan()` call scores the plan against the page identity and your preferences with a short rubric. Below a threshold, its notes go back to the agent for one round of fixes. The score is logged as a metric.

### 12. Revise the plan by instruction
- **Problem:** the only choices are a whole new plan or editing items one at a time.
- **Change:** add a "Revise plan" box, for example "swap Wednesday for the flower carousel". It restarts the agent with the current items loaded, plus a `remove_item` tool, through `POST /api/plans/[id]/revise`. Approved items are kept. Add a 3-column feed preview of the plan above your recent posts.

**Exit check:** fewer than 30% of items rejected across 3 plans.

**What was built:**
- `view_photos` sends thumbnails in the next user message, since the model takes images there and not in tool results. Older images are replaced by text to keep the request small, and a refusal (400, 413, 415, 422) swaps all images for descriptions. The per-series curator call was not needed.
- The `item_feedback` table, reject reasons in the item card, `content/library/preferences.md` with a learned section the model rewrites every 5 feedback rows, and the `get_feedback` tool.
- `reviewPlan()` in `lib/planner/critic.ts`: a score from 1 to 10 with up to 4 notes; below 7, one round of fixes. It does not run on a revision, where it changed items the photographer had asked to keep.
- `POST /api/plans/[id]/revise` and a "Revise this plan" box. The 3-column feed preview is not built yet.

---

## Phase 5: Measure

The aim is to close the loop: plan, post, measure, then plan again.

### 11. Engagement and timing
- **Problem:** the only metric is median likes plus comments, which drifts with follower count. Saves and reach are missing, and times come from 2 fixed windows a day.
- **Change:**
  - Add the `instagram_manage_insights` permission and read media insights during sync.
  - Normalise engagement by the follower count at the time of each post.
  - Generate candidate slots from your best-performing hours, falling back to the windows.
  - Store a `performance` value on each posted item and compare it with the account median.

### 14. Video for reels
- **Problem:** ingest ignores video files, so a "reel" can only be a photo slideshow.
- **Change:** accept MP4 and MOV files. Extract 3 to 5 key frames with `ffmpeg` and tag them like photos, using a `media_type` column on `images`, so that the planner can plan real reels. Publishing reels stays out of scope.

### 15. Rules on manual reschedule
- **Problem:** moving an item by hand can put 2 feed posts on one day, which the agent itself is never allowed to do.
- **Change:** move the day and spacing checks into a shared `lib/planner/rules.ts`. Warn, without blocking, when you reschedule an item.

### 16. Legacy publishing code
- **Problem:** `lib/posts/*`, `app/api/posts/*`, `lib/instagram/publish.ts` and `data/posts.json` come from the earlier draft flow. There are now two data models for "a post".
- **Change:** move `normalizeHashtags` into `lib/planner/` and delete the rest. Alternatively, when publishing comes back, rewrite it to publish an approved plan item.

**Exit check:** the next plan cites the results of posted items against your median.

---

## Things to remove as the agent gets stronger

These came from the review's notes on over-engineering:
- **Small-model scaffolding:** JSON-repair calls, nudges, "photos left" hints, `finishWarned`, and `MAX_TURNS = 32`. Remove them once the stronger planner model proves it does not need them, instead of adding more.
- **The consecutive-day check in `finish`:** `addItem` already refuses back-to-back days, so this check almost never fires.
- **The confidence field:** it is always "medium" until insights exist (Phase 5). Hide it until then.

Keep the two hashes per photo and both Instagram sync matching modes. Instagram keeps your original framing, so both are needed.

## Out of scope for now

Decided on 2026-12-22: the app runs locally only.
- **Deployment (Render):** Render's normal filesystem is wiped on every deploy, and that would take the SQLite database with it, not only the photos. Deploying later would need a persistent disk, or object storage plus a hosted database.
- **An upload screen:** photos go into `content/inbox/`.
- **A login:** a login is only needed once the app can be reached from the internet.

Revisit these together if the app is ever deployed.
