# World Oyster – Google Photos picker

Chrome extension (Manifest V3) for picking photos in Google Photos to use in the
World Oyster slideshow.

## Install (unpacked)

1. Open `chrome://extensions` and turn on **Developer mode**.
2. **Load unpacked** → choose the `extension/` folder.
3. Pin the extension. After editing the code, press the reload icon on its card
   and refresh the Google Photos tab.

## Use

- Open <https://photos.google.com> while signed in. The toolbar button is only
  enabled there, after the page shows you're signed in.
- Every photo tile gets the World Oyster logo in its top-right corner, with a "+"
  badge. Click it to add the photo (an orange ring spins around the logo while its
  details load, then the badge turns into an orange tick; click again to remove).
  **Shift+click** adds (or removes) every photo between the last tile you clicked and
  this one, in the order the current view shows them (library, album or search
  results), even if the first one has scrolled far away, as long as Google has loaded
  the photos in between. Like Google's own Shift+click, a range across a part you
  scrolled past too fast (so Google never loaded it) falls back to just the clicked photo.
- Only photos can be selected: video tiles get no logo, and a range skips videos.
  (`page-hook.js` reads the lists Google Photos loads for its grids, where videos carry
  extra video info; a video that slips through is dropped once its details show a
  video file.)
- When a single photo is open, the World Oyster logo sits in Google's viewer
  toolbar, left of Share / Zoom / Info, with a small "+" badge: click it to add the
  photo. An orange ring spins around the logo while it's being added, and the badge
  turns into an orange tick once it's added (click again to remove).
- The selection is saved in `chrome.storage.local` as you go (one `sel:<photoId>`
  key per photo), so you can close the tab and continue later.
- Clicking the toolbar button opens a side panel on the right, for that tab only:
  other tabs don't show it, and it comes back when you return to the tab. Each tab
  you click the button in gets its own panel. It shows your
  selection as a masonry grid (newest first; hover a tile for its place, date and
  a trash bin to remove it; click the photo for a larger preview, where
  ←/→ step through the selection, D or the trash bin removes it, Esc closes),
  lets you switch the picker off, and **Export** everything as one zip (see below).

## Export

**Export** in the side panel downloads one zip, `world-oyster-export-YYYY-MM-DD-HHMMSS.zip`:

```
photos.csv             sha,url,date_local,place,latitude,longitude
photo/<sha>.webp       longest side 2048 px   (Google resize: base + "=s2048-rw")
thumbnail/<sha>.webp   longest side 400 px    (base + "=s400-rw")
icon/<sha>.webp        96×96, centre-cropped from the 400 px thumbnail, WebP quality 0.8
```

The side panel builds the zip; the Google Photos tab downloads the images of photos
picked there, because only pages on photos.google.com can fetch Google's images. Keep
both open until the zip downloads. The zip is uncompressed (WebP is already compressed), and the
format limits it to 4 GB, about 8,000 photos.

## Import

**Import** (left of Export) opens a project zip: `photos.csv` plus `photo/`,
`thumbnail/` and `icon/<sha>.webp`, the same layout Export writes (the files may also
sit in one folder inside the zip). Every row is checked first (columns, link, `sha`,
date, coordinates, and all three files present); if anything is wrong nothing changes
and the first problems are listed. Importing replaces the current selection (you're
asked first if there is one).

Nothing is fetched from Google: tiles show the zip's thumbnails, kept in the extension's
IndexedDB. `/u/N/` is dropped from links; coordinates are kept as written. The viewer
shows imported photos from the zip's `photo/` (read one at a time, nothing is copied);
if the zip can't be read (moved, or Chrome needs permission again after the panel was
reopened) it shows the thumbnail with a button to allow access or pick the zip.

**Export** then writes a fresh zip with every selected photo: imported ones are copied
byte for byte from the imported zip, photos picked in Google Photos are downloaded. If the
side panel was closed since the import, Chrome may ask to allow access to the zip again,
or you're asked to pick it again.

## Behaviour details

Things the extension does on its own that are easy to miss.

**Picking in Google Photos**

- Location, when a photo has no GPS: Google's own location, then Google's place name
  looked up on OpenStreetMap, then the nearest located photo taken the same day. A
  missing or country-only place name ("United States") becomes the nearest GeoNames town.
- Details load in the background, three photos at a time, only for the account the tab
  is signed into. Photos still loading aren't shown in the side panel, so each tile
  appears once, already in date order.
- A video that slips through is dropped once its details show a video file name.
- Shift+click ranges skip videos and photos already selected; if the range can't be
  worked out, only the clicked photo is selected.
- Selections made in several tabs never overwrite each other (one stored record per photo).
- The toolbar button only works on signed-in Google Photos tabs. Its badge counts the
  selection and turns red when a photo has no location.

**Side panel**

- The grid's columns follow the panel's width; the scroll position survives updates.
- The viewer stays in sync with the selection: photos added or removed while it's open
  update the counter and the ←/→ arrows, and it closes if the photo shown is removed.
- Larger images are sized to the screen's pixel density (800–2048 px). The last 12 are
  kept in memory and the photos either side are loaded ahead, so ←/→ is instant.
- Removing a photo in the viewer moves on to the next one (the one → shows), and closes
  the viewer when none is left.
- The sort button (newest first / oldest first, by date taken) applies to the grid and the
  viewer, is shared by all panels, and is remembered when the panel is reopened.
- Clear all needs a second click within 3 seconds. It also clears the last export's notes,
  unless an export is running.
- "Retry N failed" appears only when some photos' details couldn't be loaded.

**Export**

- Two photos download at a time; the zip is still written oldest first.
- If the exporting side panel or Google Photos tab goes away, the other panels show
  "Export stopped" after 60 seconds without progress.
- Photos still loading or whose details failed are skipped and counted, not a reason to stop.

**Import**

- The zip may hold everything inside one folder, and may be compressed (zips made by
  other tools).
- Thumbnails of photos no longer in the selection are deleted from the extension's
  storage about 10 minutes after they stop being used.
- Open side panels pass the imported zip to each other, so every tab's panel can show
  full-size photos without asking. A new import or Clear all in one panel makes the
  others drop the old zip.

## CSV columns

`photos.csv` columns:

`sha,url,date_local,place,latitude,longitude`

When a photo is selected, the extension stores a record right away and then
fills in its details with Google Photos' photo-details RPC (`fDcn4b`, called from
`page-rpc.js` in the page's own JS context):

| field | source |
|---|---|
| `sha` | SHA-256 hex of `https://photos.google.com/photo/<id>` (no `/u/N/`) |
| `url` | `https://photos.google.com/photo/<id>` |
| `date_local` | taken-at UTC time + the timezone offset Google stores for the photo |
| `place` | Google's place name for the photo; if Google has no name, or only a region/country ("California, USA"), the nearest town from GeoNames (offline) |
| `latitude`/`longitude` | camera GPS; otherwise Google's location; otherwise Google's place name looked up on OpenStreetMap; otherwise the location (and place) of the nearest-in-time photo with a location taken the same local day |

The same-day photos come from your whole library (Google Photos' `lcxiM`
library-by-date RPC), not just your selection. Photos with no location even then
get a red **No location** label on their tile, in the
floating bar and in the side panel, and their location fields are left empty in the export.

## Geolocation services

- **Place name → coordinates: [Nominatim](https://nominatim.org) (OpenStreetMap).**
  Free, no key, at most one request a second. Requests are queued, spaced 1.1 s
  apart and cached. It tries the full name, then its first and last parts
  ("Karantar, Manakamana, Gandaki Province, Nepal" → "Karantar, Nepal").
  Coordinates are rounded to 5 decimals.
- **Coordinates → place name: [GeoNames](https://www.geonames.org), offline.**
  `extension/data/places.tsv` lists every town of 1,000+ people (cities1000) with
  labels formatted like world-oyster's place names: "Town, ST, United States" in the US,
  "Town, Province, Country" elsewhere. The nearest town is used however far away it
  is. It's used when Google has no place name, or a name that is only a region
  and/or country ("United States", "California, USA", "Gandaki Province, Nepal").
  A region name that is also a town within 50 km of the photo ("Delhi, India")
  is kept. The file also lists region and country names (incl. short forms like
  "USA") so the extension can recognise such names.
  Rebuild it from a fresh
  [GeoNames dump](https://download.geonames.org/export/dump/) (`cities1000.zip`
  unzipped, `admin1CodesASCII.txt`, `countryInfo.txt`) with:

  ```
  python3 tools/build_places.py /path/to/geonames
  ```

  GeoNames data is CC BY 4.0; the side panel credits it.

Details can only be fetched from a Google Photos tab signed in to the account
that owns the photo (`/u/N/`). Pending photos fill in once you open that account.
