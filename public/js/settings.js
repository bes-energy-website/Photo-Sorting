// User settings, persisted in localStorage.

const KEY = "photo-organizer.settings.v1";

function yearsAgoISO(years) {
  const d = new Date();
  d.setFullYear(d.getFullYear() - years);
  return d.toISOString().slice(0, 10);
}

export function defaults() {
  return {
    // Date range – default: the last 5 years up to today.
    fromDate: yearsAgoISO(5),
    toDate: "", // empty = today
    // "What do you want to make?" – chosen on the plan screen after sorting.
    makePosts: true,
    makeStories: false,
    makeReels: false,
    postsPerMonth: 5, // feed posts, exported as 4:5 and 1:1
    storiesPerMonth: 3, // 9:16 stories
    reelsPerMonth: 1, // reels per month, each built from `reelFrames` photos
    reelFrames: 6,
    // Which photos to use (needs the face scan): with me / no people / other people only
    useMe: true,
    useNoPeople: true,
    useOthers: false,
    rememberMe: false,
    includeUnsorted: true,

    // Captions
    tone: "warm, natural and concise",
    language: "English",
    hashtagCount: 8,
    alwaysHashtags: "",
    emoji: true,
    accountNote: "",

    // Free filters (advanced)
    minWidth: 1080,
    blurThreshold: 120, // Laplacian variance of the sharpest image region (640 px analysis size)
    darkMean: 40, // mean luminance 0-255 below which a photo may be "too dark"
    brightMean: 215, // mean luminance above which a photo may be "overexposed"
    dupDistance: 10, // max Hamming distance (of 64 bits) between perceptual hashes for near-duplicates
    requireCameraExif: true,

    // Worker access
    accessCode: "",
  };
}

export function loadSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "{}");
    const s = { ...defaults(), ...raw };
    s.postsPerMonth = clampInt(s.postsPerMonth, 0, 30);
    s.storiesPerMonth = clampInt(s.storiesPerMonth, 0, 30);
    s.reelsPerMonth = clampInt(s.reelsPerMonth, 0, 5);
    s.reelFrames = clampInt(s.reelFrames, 3, 10);
    return s;
  } catch {
    return defaults();
  }
}

function clampInt(v, lo, hi) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo;
}

export function saveSettings(s) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* private mode */
  }
}

/** Per-month counts actually used for selection (0 when a format is not wanted). */
export function effectiveCounts(s) {
  return {
    posts: s.makePosts ? s.postsPerMonth : 0,
    stories: s.makeStories ? s.storiesPerMonth : 0,
    reels: s.makeReels ? s.reelsPerMonth : 0,
    reelFrames: s.reelFrames,
  };
}

/** Inclusive date range as Date objects (local time). */
export function dateRange(s) {
  const from = s.fromDate ? new Date(`${s.fromDate}T00:00:00`) : new Date(0);
  const to = s.toDate ? new Date(`${s.toDate}T23:59:59.999`) : new Date();
  return { from, to };
}

export function setYearsBack(s, years) {
  s.fromDate = yearsAgoISO(years);
  s.toDate = "";
  return s;
}
