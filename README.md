# Photo Organizer

A mobile-friendly web app that sorts a large photo backlog for Instagram (theme: **Bright Travel Diary**), on the device: quality check, classify, score 0-100, build a balanced profile grid in **batches of 9** (3 carousels of 3), crop to **4:5**, apply **one** locked filter, and download in posting order with a `theme.json` for the editor (Muse). It does **not** write captions and never posts to Instagram.

- **Live at:** https://photo-sorting.afsana-mahmud-bes.workers.dev (free Cloudflare address, no custom domain)
- **One Cloudflare Worker** (`photo-sorting`) serves the static site (`public/`) and the API (`/api/*`, code in `worker/`). It is deployed automatically from GitHub on every push to `main`.
- **Login:** the app's own plain email + password sign-in (no third-party login page), accounts in Cloudflare D1, same approach as operations.waysos.com.
- **Storage:** edited photos can be saved to Cloudflare R2 (**My library**), in a private folder per login. This is the only time photos leave the device, and only when you press that button.
- **Secrets:** only in Cloudflare (never in code).

---

## How it works

| Step | Where it runs | What happens |
|---|---|---|
| 1. Upload | Browser | Drag and drop (photos, folders, Takeout zips), multi-select from the phone, Google Photos (Picker API) or Google Takeout zips |
| 2. Dates | Browser | EXIF date taken → Takeout JSON / Google `createTime` → file date → **Unsorted**. GPS from EXIF or Takeout JSON; favourites (♥) from Takeout JSON |
| 3. Quality check | Browser (Web Workers) | Removes screenshots, images saved from other apps, very dark / overexposed, blurry, under 1080 px wide, exact duplicates and bursts (perceptual hash; the sharpest of each burst is kept) |
| 4. People | Browser only | On-device face matching; tap "That's me" so portraits of you are told apart from other people. If you skip it, faces are still found and every clear face photo counts as yours |
| 5. Classify | Browser | Portrait of her · Portrait with friends · Wide landscape · Action · Close-up / detail · Sunset / silhouette (rules on faces, sky/colour statistics, subject size and depth of field; see `js/sorter.js`). Can be changed per photo in the crop dialog |
| 6. Score 0-100 | Browser | Sharpness 25 · face/subject in focus 20 · exposure 15 · theme fit 15 · resolution 10 · favourite 10 · uniqueness 5 |
| 7. Grid | Browser | Batches of 9; each row is a carousel of 3 with one portrait of her, one wide landscape, one close-up or action (the order rotates per row). Diversity pass: no two neighbours (left/right, above/below, previous post) share blue sky, beach, dark forest, silhouette, sunset, dark or grey, and no near-identical frames. Shown as a 3-column 3:4 grid: drag (or tap two photos) to swap, move to the next batch, remove, ♥ favourite, re-sort. Manual placements are kept |
| 8. Trips | Browser | Second view: photos grouped by trip (new trip after 36 h without photos or a > 150 km GPS jump), with the country from GPS (offline: Bangladesh / Canada / USA, otherwise coordinates). Build the grid from one trip at a time |
| 9. Crop | Browser | 4:5 (1080 × 1350). Smart crop keeps faces with hair, shoulders and an estimate of the body down to the feet; photos without people centre on the subject. If heads, a group or a full body cannot fit, a blur border is used instead (white border also available). Crop check dialog: drag the 4:5 box, size slider, 3:4 safe-zone lines |
| 10. Edit (same code for preview and download) | Browser | **Step 1** scene: Indoor / Outdoor daylight / Outdoor sunset / Night (sunset only with a gold sky, outdoors, and a camera time of 16:00-21:59; indoor is never sunset; any person makes the photo a portrait; unsure → "Outdoor", no sunset handling). **Step 2** normalise: white balance to neutral daylight (skin, sky, foliage and strongly coloured objects are not used to judge it; kept off on a confident sunset), exposure so the face reaches 140/255 (or the scene 128/255) without clipping, shadows up to +25, highlights up to -18 (-36 when the camera clipped), local shadow lift for faces in shadow and silhouettes. **Step 3** the locked **Bright Travel Diary** recipe (Temp +4, Exposure +0.20, Contrast +10, Highlights −18, Shadows +25, Whites +10, Vibrance +15, Saturation +5, Clarity +8) with skin protection, blue control and neon-green control. **Step 4** crop 4:5 / 9:16. Each tile shows its edit report; Before/After toggle, per-photo Before/After slider in the photo dialog, strength 70-100 % |
| 10b. Check | Browser | Before download every photo is rendered and checked: edit applied, face at least 95/255, no blown highlights (> 4 % of the frame at white), not mostly black. Any failure blocks the download and lists the photo and the reason |
| 11. Download / save | Browser → (R2 only if chosen) | Zip (any browser, incl. iPhone), straight into a folder (desktop Chrome/Edge), or **Save to my library**. Stories and reels (9:16) are still available per month |

### Download layout

```
Batch 01/
  Carousel 1/  01-2024-07-04_IMG_1234.jpg, 02-....jpg, 03-....jpg     (row 1 of the batch)
  Carousel 2/  01-..., 02-..., 03-...
  Carousel 3/  01-..., 02-..., 03-...
Batch 02/ ...
theme.json     recipe, filter strength, auto-adjust rules, and per photo: category, score, crop, adjustments used
```

All files are 1080 × 1350 JPEG (sRGB, quality 92). Originals are never changed. "By month" downloads use `Year / MM - Month / Posts · Stories · Reels` and also include `theme.json`. Reels are numbered 1080 × 1920 frames; the app does not render an MP4.

### Privacy

- Sorting, scoring, cropping and the filter all run in the browser. No photo or preview is sent to any server, unless you press **Save to my library**. (Google Photos picks are downloaded from Google through the Worker relay; nothing is stored.)
- Face matching runs entirely in the browser (face-api / TensorFlow.js). Face data is never sent anywhere. Your own face reference is kept on the device only if you tick **Settings > Remember my face**. **Forget my face** removes it.
- Google sign-in happens in the browser. The Worker relays the access token to Google and never stores it.

---

## Repository layout

```
wrangler.toml           Production Worker config: site + API, D1/R2/KV bindings
public/                 Static site (served by the Worker's ASSETS binding)
  index.html, config.js, _headers, css/, js/
  login/index.html      plain sign-in page
  js/sources/           gphotos.js (Picker API), files.js (iPhone/device), takeout.js (zip + JSON)
  js/imaging/           core.js (blur, exposure, pHash, colour stats, 4:5 smart crop, Bright Travel Diary filter), analyzer.js + analyze-worker.js
  js/sorter.js          classify, score 0-100, diversity, batches of 9 / carousels of 3, trips
  js/faces.js           on-device face detection, clustering and matching
  js/pipeline.js        dates → quality check → sort → grid (posts) + stories/reels; grid edits
  js/feed.js            on-screen 4:5 previews with the filter (Before/After, strength)
  js/library.js         My library (R2): save, browse, download, delete
  js/review.js, download.js, app.js
  vendor/               exifr, zip.js, heic2any, face-api + models (see THIRD_PARTY_LICENSES.md)
worker/
  src/index.js          API: Google Photos relay, library (R2); /api/score and /api/caption remain but the app no longer calls them
  src/access.js         sign-in: accounts, passwords, sessions (D1)
  wrangler.toml         local development only
```

---

## Cloudflare setup (current state)

| Item | Value | Where |
|---|---|---|
| Worker | `photo-sorting`, built from GitHub `bes-energy-website/Photo-Sorting`, root `/`, deploy command `npx wrangler deploy` | Workers & Pages > photo-sorting > Settings > Builds |
| Address | https://photo-sorting.afsana-mahmud-bes.workers.dev | Worker > Domains |
| Sign-in | App's own email + password at `/login/`; users and sessions in D1 database `photo-sorting` (binding `DB`) | D1 SQLite Database |
| Photo storage | R2 bucket `photo-sorting-library` (private), binding `LIBRARY`, files under `users/<email>/` | R2 Object Storage |
| Score cache | KV namespace `photo-sorting-score-cache`, binding `SCORE_CACHE` | Workers KV |
| Secrets | `SETUP_KEY` (Secret), `GOOGLE_CLIENT_ID` (Text), `ANTHROPIC_API_KEY` (Secret, optional) | Worker > Settings > Variables and Secrets |
| AI | Claude when `ANTHROPIC_API_KEY` is set; otherwise Cloudflare Workers AI (`@cf/meta/llama-4-scout-17b-16e-instruct`, binding `AI`, no key). Scores are cached per provider, so adding a Claude key later re-scores once with Claude | wrangler.toml `[ai]` |

**First account:** add the secret `SETUP_KEY` (any long phrase you keep private) to the Worker, open the site, and choose *Create your account* with that key. The first account is the admin.

**Forgot password:** *Forgot your password?* on the sign-in page, using the same `SETUP_KEY`.

**Add someone else:** Settings > Account > *Add a user* (admin only) with a temporary password; they pick their own at first sign-in. Each person gets their own private library folder.

**Security model:** every page except `/login/` and every `/api/*` call needs a signed-in session. Passwords are PBKDF2-SHA256 (100,000 rounds, per-user salt); sessions are random tokens in an HttpOnly, Secure, SameSite=Lax cookie, stored hashed, 30 days; 5 wrong passwords lock the account for 15 minutes; cross-site POSTs are rejected. Version preview URLs are switched off (`preview_urls = false`).

## Google Photos (Picker API) setup

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create (or select) a project.
2. **APIs & Services > Library**: search **Google Photos Picker API** and click **Enable**.
3. **Google Auth Platform** (OAuth consent screen):
   - **Branding:** app name, user support email, developer contact email.
   - **Audience:** User type **External**. Leave the publishing status as **Testing** and add your own Google account(s) under **Test users**. Only test users can sign in while the app is in Testing.
   - **Data access > Add or remove scopes:** add `https://www.googleapis.com/auth/photospicker.mediaitems.readonly`.
4. **Clients** (APIs & Services > Credentials) > **Create client** > **OAuth client ID**:
   - Application type: **Web application**
   - **Authorized JavaScript origins:** `https://photo-sorting.afsana-mahmud-bes.workers.dev` (and `http://localhost:8787` for local testing).
   - **Authorized redirect URIs:** none needed (the app uses the browser token pop-up).
5. Copy the **Client ID** (ends in `.apps.googleusercontent.com`) into the Worker: **Settings > Variables and Secrets > Add > Text**, name `GOOGLE_CLIENT_ID`. It takes effect immediately.
6. To let people other than your test users sign in, publish the app (**Audience > Publish app**). Google may require verification for the Photos scope before that.

Using it: tap **Connect & pick photos** and sign in. The second tap (**Pick photos**) opens Google's picker. Choose up to 2,000 photos per pick (Google's maximum) and press **Done** before the time shown in the app (Google closes the picker after a time limit, and a late Done shows "Couldn't add photos"). Tap again to add more; for a whole library use Takeout. Picked photos are downloaded at 2560 px, which is enough for every Instagram size, and kept in the browser's storage so export still works after Google's links expire (about 60 minutes). **Clear all** removes them.

## Google Takeout (bulk option)

1. Go to [takeout.google.com](https://takeout.google.com), click **Deselect all**, then select **Google Photos** only.
2. Choose `.zip`, and a 2 GB or 4 GB part size (larger parts can exhaust phone memory; desktop handles 50 GB).
3. When Google emails you, download the zip parts and select them all under **Google Takeout** in the app.

Dates come from each photo's JSON sidecar (`photoTakenTime`), including the newer `.supplemental-metadata.json` naming, truncated long names, `(1)` duplicates and `-edited` copies. Photos with no sidecar fall back to EXIF.

## Local development

```bash
cd worker
cp .dev.vars.example .dev.vars     # put ANTHROPIC_API_KEY and SETUP_KEY in .dev.vars (never commit it)
npx wrangler dev                    # site + API on http://localhost:8787 with a local database
```

---

## Settings

- **Date range:** last 1/3/5/10 years or custom from/to; include or skip undated (Unsorted) photos.
- **Plan screen** (after sorting): grid batches of 9, one trip or all, stories / reels per month, and which people categories to use.
- **Review screen:** Before/After and filter strength (70-100 %, remembered).
- **Advanced filters:** minimum width (default 1080), blur threshold, dark/overexposed limits, near-duplicate distance, camera-data rule.
- **Access code:** needed only if you set `APP_ACCESS_CODE` on the Worker.

## Known limits and things to check on first real run

- **Filter thresholds are starting values.** Blur (120) and exposure limits were tested on generated images, not your library. If good photos land in "Blurry", lower the blur threshold in Settings > Advanced. Nothing is deleted: filtered photos can be swapped back in from the review screen ("Show photos removed by filters").
- **iPhone file picker:** iOS hands over converted JPEG copies. If a copy has lost its EXIF date, the file date is the moment of selection, so the app treats it as unknown and puts the photo in **Unsorted** instead of the wrong month. If an entire source has no camera data at all, the "saved from another app" rule switches itself off for that source.
- **HEIC** files picked on desktop Chrome or Edge are converted in the browser (slower). Safari reads them natively.
- **Face matching** loads about 12 MB of models once. It needs faces at least about 40 px tall in a 1280 px image, so tiny background faces are ignored. Very different looks (sunglasses, masks) may form a separate group; tap every group that is you. Speed depends on the device's GPU. In testing without GPU acceleration it took about 2 s per photo; devices with a GPU should be faster, but this hasn't been measured on a phone yet.
- **Large libraries:** everything stays in the browser tab. Up to a few thousand photos per run is comfortable on a phone; use a desktop for very large Takeout archives.
- **Classification is rule-based** (no AI, nothing uploaded). Faces decide the portrait classes reliably; "action" (skydiving, motorbike, boat) is recognised from a small subject against open sky or water, so a motorbike on a road will usually be called a landscape. Fix any photo in the crop dialog (Category).
- **Feet and hands** are not detected; the crop estimates the body from face size (about 7 face-heights) and switches to a blur border when it would cut it. Check full-body shots in the crop dialog.
- **Favourites** come from Takeout (`favorited`) or the ♥ button. The Google Photos picker and iPhone file picker do not pass favourites, and Google Photos downloads have no GPS, so those photos are grouped into trips by date only.
- **Thresholds** (dark/bright, blue, sunset, theme fit 0.4, similarity) were tuned on generated test images and need checking on real photos.
- Only signed-in users can reach the site or the API.
