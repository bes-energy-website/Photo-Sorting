# Photo Organizer

A mobile-friendly web app that finds the Instagram-worthy photos from the last 5 years, sorts them by **Year > Month**, finds the photos **you** are in, then (once you say what you want to make) builds **Posts, Stories and Reels**, edits them to Instagram sizes and writes a caption for each. Nothing is ever posted to Instagram.

- **Live at:** https://photo-sorting.afsana-mahmud-bes.workers.dev (free Cloudflare address, no custom domain)
- **One Cloudflare Worker** (`photo-sorting`) serves the static site (`public/`) and the API (`/api/*`, code in `worker/`). It is deployed automatically from GitHub on every push to `main`.
- **Login:** the app's own plain email + password sign-in (no third-party login page), accounts in Cloudflare D1, same approach as operations.waysos.com.
- **Storage:** sorted photos and captions can be saved to Cloudflare R2 (**My library**), in a private folder per login.
- **Secrets:** only in Cloudflare (never in code).

---

## How it works

| Step | Where it runs | What happens |
|---|---|---|
| 1. Import | Browser | Google Photos (Picker API), iPhone/device photos (file picker), or Google Takeout zips |
| 2. Dates | Browser | EXIF date taken → Takeout JSON / Google `createTime` → file date → **Unsorted** |
| 3. Range | Browser | Keeps the last 5 years (adjustable). Groups by Year > Month |
| 4. Free filters | Browser (Web Workers) | Removes screenshots, images saved from other apps, too dark/overexposed, blurry, under 1080 px wide, duplicates and near-duplicates (perceptual hash, sharpest kept) |
| 5. People (optional) | Browser only | On-device face matching groups repeated faces; you tap "That's me" (or upload a selfie). Each photo becomes *with me / other people / no people* |
| 6. Plan | You | **"What do you want to make?"**: Posts / Stories / Reels with a count per month, and which people categories to use. Nothing is built before you confirm |
| 7. AI scoring | Worker → Claude | Only for photos in your chosen categories. Scores 1-10 and flags receipts, documents, screenshots and private images. Each photo is scored once (cached in the browser and in Workers KV) |
| 8. Selection | Browser | Best photos become posts; stories and reels are filled from the best remaining photos, with vertical shots preferred for 9:16 |
| 9. Edit | Browser | Smart crop (centred on faces or detail) to 4:5 + 1:1 (posts) and 9:16 (stories/reel frames), plus the same light colour correction on every photo |
| 10. Captions | Worker → Claude | For everything, one year, one month, or one photo/reel (regenerate any time). Editable |
| 11. Download / save | Browser → R2 | Zip (any browser, incl. iPhone), straight into a folder (desktop Chrome/Edge), or **Save to my library** in Cloudflare |

### Download layout

```
2024/
  07 - July/
    Posts/    2024-07-04_IMG_1234_4x5.jpg, 2024-07-04_IMG_1234_1x1.jpg, 2024-07-04_IMG_1234.txt
    Stories/  2024-07-15_IMG_1290_9x16.jpg, 2024-07-15_IMG_1290.txt
    Reels/
      Reel 1/ 01_..._9x16.jpg, 02_..._9x16.jpg, ..., caption.txt
Unsorted/ ...
captions.csv     (index of every file, caption, hashtags, AI score and date)
```

Reels are exported as numbered 1080 × 1920 frames plus one caption. Load the frames into Instagram's reel editor. The app does not render an MP4.

### Privacy

- Photos are analysed in the browser. Only small previews (512 px) of photos in your chosen categories go to **your** Worker and the Claude API, for scoring and captions.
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
  js/imaging/           core.js (blur, exposure, pHash, crop, colour), analyzer.js + analyze-worker.js
  js/faces.js           on-device face detection, clustering and matching
  js/pipeline.js        dates → filters → scoring → posts/stories/reels → captions
  js/library.js         My library (R2): save, browse, download, delete
  js/review.js, download.js, app.js
  vendor/               exifr, zip.js, heic2any, face-api + models (see THIRD_PARTY_LICENSES.md)
worker/
  src/index.js          API: Claude scoring/captions, Google Photos relay, library (R2)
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

Using it: tap **Connect & pick photos** and sign in. The second tap (**Pick photos**) opens Google's picker. Choose up to 500 photos per pick and press **Done** before the time shown in the app (Google closes the picker after a time limit, and a late Done shows "Couldn't add photos"). Tap again to add more; for a whole library use Takeout. Picked photos are downloaded at 2560 px, which is enough for every Instagram size, and kept in the browser's storage so export still works after Google's links expire (about 60 minutes). **Clear all** removes them.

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
- **Plan screen** (after sorting): Posts / Stories / Reels per month, photos per reel, and which people categories to use.
- **Captions:** tone, language, hashtags per post, hashtags always added, optional account description, emoji on/off.
- **Advanced filters:** minimum width (default 1080), blur threshold, dark/overexposed limits, near-duplicate distance, camera-data rule.
- **Access code:** needed only if you set `APP_ACCESS_CODE` on the Worker.

## Known limits and things to check on first real run

- **Filter thresholds are starting values.** Blur (120) and exposure limits were tested on generated images, not your library. If good photos land in "Blurry", lower the blur threshold in Settings > Advanced. Nothing is deleted: filtered photos can be swapped back in from the review screen ("Show photos removed by filters").
- **iPhone file picker:** iOS hands over converted JPEG copies. If a copy has lost its EXIF date, the file date is the moment of selection, so the app treats it as unknown and puts the photo in **Unsorted** instead of the wrong month. If an entire source has no camera data at all, the "saved from another app" rule switches itself off for that source.
- **HEIC** files picked on desktop Chrome or Edge are converted in the browser (slower). Safari reads them natively.
- **Face matching** loads about 12 MB of models once. It needs faces at least about 40 px tall in a 1280 px image, so tiny background faces are ignored. Very different looks (sunglasses, masks) may form a separate group; tap every group that is you. Speed depends on the device's GPU. In testing without GPU acceleration it took about 2 s per photo; devices with a GPU should be faster, but this hasn't been measured on a phone yet.
- **Large libraries:** everything stays in the browser tab. Up to a few thousand photos per run is comfortable on a phone; use a desktop for very large Takeout archives.
- **AI cost:** scoring uses one Claude request per 6 photos, and only for photos in the categories you choose. Captions use one request per 4 photos or per reel.
- Only signed-in users can reach the site or the API, so nobody else can spend your Claude credit.
