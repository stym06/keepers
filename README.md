# Keepers

A minimal, private photo & video sorter that runs entirely in your browser.
Open a folder of photos (JPG + Sony ARW) and videos (MP4), flip through them, ♥ the keepers, and export them to a new folder.

- **Gallery** – Google-Photos-style justified grid grouped by day (or by folder), virtualized so big folders stay fast. Thumbnail size slider.
- **Viewer** – Picasa-style dark lightbox. Go left/right with the arrow keys, a two-finger swipe or a drag. Includes a filmstrip, zoom to 100% with pan, a slideshow, an EXIF details panel and full screen.
- **RAW aware** – shows the full-size JPEG preview embedded in `.ARW` files. A `DSC1234.ARW` + `DSC1234.JPG` pair counts as **one** photo, and you choose at export time whether to copy both files, only the JPG or only the RAW.
- **Like** – `L` (or the ♥ button) adds a photo to **Sorted photos and videos**, and `Shift+L` likes it and moves to the next one. Each like has an Undo. Likes are stored in the browser's IndexedDB, so they're still there after a reload, and the app offers to reopen your last folder.
- **Friend lists** – add individual photos or a gallery selection to one or more named lists. Lists are saved in the browser, and you can export each friend’s selection to its own folder.
- **Export sorted** – copies the liked files into a folder you pick, optionally keeping the subfolder layout. It never overwrites a file and skips files already copied, so you can stop an export and run it again. It also writes a `sorted-photos-and-videos.json` manifest.
- **Safe** – originals are only read, never moved or changed. Nothing is uploaded.

## Run it

No build step and no dependencies.

```sh
npm start          # → http://localhost:5173
# or any static server, e.g.  python3 -m http.server
```

Use **Chrome, Edge, Arc or Brave**. Exporting relies on the [File System Access API](https://developer.mozilla.org/docs/Web/API/File_System_API). Safari and Firefox can open and browse a folder read-only, but can't export.
The app has to be served over `http://localhost` or `https://`; opening the file directly with `file://` doesn't work because module workers need a real origin.

## Keyboard

| Viewer | | Library | |
|---|---|---|---|
| `←` `→` | previous / next | click | open |
| `L` | like / unlike | `Shift`+click | select a range |
| `Shift`+`L` | like & next | `L` | like the selection |
| `Space` | next / play video | `⌘/Ctrl`+`A` | select all |
| `Z` | 100% / fit | `+` `−` | thumbnail size |
| `I` `S` `F` | details, slideshow, full screen | `/` | filter by name |
| `Esc` | back | `?` | all shortcuts |

## How it works

```
index.html
src/main.js            app state, sidebar, tray, likes, export dialog
src/ui/grid.js         justified + virtualized gallery
src/ui/viewer.js       lightbox: navigation, zoom/pan, filmstrip, slideshow
src/lib/scan.js        folder walk, RAW+JPG pairing
src/lib/exif.js        tiny TIFF/EXIF reader (JPEG + ARW preview locator)
src/lib/mp4.js         tiny MP4 `moov` reader (date, duration, rotation)
src/lib/worker.js      metadata + thumbnails off the main thread (OffscreenCanvas)
src/lib/media.js       worker pool, video frame grabs, thumbnail cache
src/lib/exporter.js    streaming copy with progress, skip/rename logic, manifest
src/lib/db.js          IndexedDB: likes, metadata & thumbnail caches
```

Indexing reads only a few hundred KB from the start of each file (plus the `moov` box for videos), and the results are cached. Thumbnails are cached in IndexedDB too, so a folder you've opened before loads almost instantly.

## Tests

```sh
npm test
```

The parser tests build their JPEG, ARW and MP4 fixtures in memory, so no real photos ever need to be committed. For manual testing, drop media into `samples/`, which is git-ignored.

## Deploy

`.github/workflows/pages.yml` runs the tests on pushes to `main` and pull requests. To enable deployment on pushes to `main`, choose **GitHub Actions** under **Settings → Pages → Source** and set the Actions repository variable `ENABLE_PAGES` to `true`. Since the site is static, any static host works.

## License

MIT
