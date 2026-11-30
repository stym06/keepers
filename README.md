# Keepers

A local-first photo and video sorter for JPG, Sony ARW, and MP4. Browse your folders, like the keepers, and make friend lists to export separately. Keepers stores selections in your browser and copies files to a folder you choose.

![Keepers gallery with demo landscapes grouped by date](assets/screenshots/gallery.png)

![Keepers photo viewer showing an illustrated landscape and filmstrip](assets/screenshots/viewer.png)

Screenshots use synthetic demo images.

[Open Keepers](https://stym06.github.io/keepers/)

## Run locally

```sh
npm start
```

Open [localhost:5173](http://localhost:5173/) in Chrome or Edge for folder export. No dependencies or build step.

## Sort and export

- Open a folder and click a photo. Browse with the arrow keys or by dragging. Click the photo to zoom and drag to pan.
- Press **L** to like an item or **Shift+L** to like it and move to the next one. Use **Friend lists…** to add an item to a named list.
- Use **Export sorted** or **Export list…** to copy your selection. For paired ARW and JPG files, choose RAW, JPG, or both.

GitHub Pages serves the app. Keepers processes photos and videos on your device and saves likes and friend lists in your browser. Keepers sends none of that data to GitHub Pages. Exports copy files to a folder you choose.

Run `npm test` for the parser tests. GitHub Actions tests pushes to `main` and publishes the static app to GitHub Pages.

[MIT License](LICENSE)
