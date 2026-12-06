# Vault Map

Vault Map is a 3D map of all your Obsidian vaults at once. Each vault's notes settle into named sections, sections sit on group islands, and the links between them show as streams you can fly through. Click a section to zoom in, click a note to read it in a side panel, and open it in Obsidian from there.

It runs on your own computer. A small server reads your vault folders, and you open the map in your browser at `http://127.0.0.1:4620`. Nothing is sent anywhere, and nothing is written to your vaults.

![The demo vaults in Vault Map: Work sections on the left, Research on the right, a Personal journal above, with streams where sections link](docs/screenshot.png)

## What it does

- **One map for many vaults.** Every vault in your Obsidian folder, placed on one of four islands: Work, Research, Personal and Ungrouped.
- **Sections.** Notes are grouped by how they link, and each group gets a name. You can name sections yourself in the settings.
- **A private group.** Personal starts switched off. While it's off, its note titles, links and search results never reach the page.
- **Lenses.** Forgotten (notes left alone longest, the less connected first), Recent, Type (color by the `type:` field in your frontmatter), Bridges (notes that connect different sections) and Crossings (Work and Research sections that share tags or note names).
- **Tensions.** If your vaults keep a `contradictions` folder, the Tensions button lists those notes. The button hides if there are none.
- **A live sidebar.** Your folders, read from disk as they are, and updated when files change.
- **Two looks.** Star atlas (dark) and Plate (light).
- **New vaults.** Add a vault to your Obsidian folder and a notice asks which group it belongs in.

## Try it with the demo

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
npm install
npm run demo
```

This writes a made-up set of vaults to `demo/`, builds the map, and serves it at `http://127.0.0.1:4621`. One vault, Inbox, is left ungrouped so you can try placing it.

## Use it with your vaults

```bash
cp config.example.json vault-map.config.json
```

Edit `vault-map.config.json`: set `root` to the folder that holds your vaults, and list the vaults you want in a group. Then:

```bash
npm run bake
npm start
```

Open `http://127.0.0.1:4620`. Run `npm run bake` again, or press **Rebuild map** in the sidebar, whenever you want the sections redrawn. New and deleted notes are picked up on their own while the server runs.

A folder counts as a vault if it has a `.obsidian` folder inside. A vault you don't list lands in Ungrouped, switched off, until you place it from the sidebar.

## Settings

Every setting is optional.

| Setting | What it does | Default |
| --- | --- | --- |
| `root` | The folder that holds your vaults. `~/` is your home folder. | `~/Documents/Obsidian` |
| `port` | Where the server listens. | `4620` |
| `vaults` | Each vault's `group` (`Work`, `Research`, `Personal`), its `roots` (the folders with notes, `.` for the whole vault) and `skip` (folders inside to leave out). | A vault's `wiki` folder if it has one, otherwise the whole vault, in Ungrouped |
| `ignoreVaults` | Vault folders to leave off the map. | none |
| `skipFolders` | Folder names left out everywhere. | `raw`, `node_modules` |
| `skipFiles` | File names left out everywhere, such as index pages that link to everything. | `index.md`, `log.md`, `readme.md` and a few more |
| `smallTypes`, `smallFolders` | Notes counted as small, which the Small notes switch hides. | `claim`, `recommendation` / `claims`, `recommendations` |
| `tensionsFolder` | The folder name Tensions reads. | `contradictions` |
| `ignoreTags` | Tags too general to count as a shared theme for Crossings. | none |
| `sectionNames` | Your own section names: `[{ "name": "Pricing", "anchors": ["Retainer", "Discount"] }]`. A section that holds one of the anchor notes takes the name. | the section's most connected note |
| `dataDir` | Where the built map is kept. | `~/Library/Application Support/Vault Map` on a Mac, `~/.local/share/vault-map` elsewhere |

## Privacy

- The server listens on `127.0.0.1` only, so nothing else on your network can reach it.
- The page is not allowed to load anything from outside, and note images are not shown.
- Every request for titles says which vaults are switched on, and the server answers only for those.
- Personal sections are named from vault and folder names, never from note titles.
- The built map (`map.json`, `index.json`) stays in `dataDir` on your computer.

## Mac app

There's an optional Mac wrapper: a window with the map in it that starts and stops the server for you.

```bash
npm run app               # builds mac/Vault Map.app
npm run app -- --install  # also copies it to /Applications
```

It needs Xcode's command line tools (`xcode-select --install`). The app includes its own copy of Node and reads `vault-map.config.json` as it was when you built it, so rebuild after changing settings. In the app, use `~/` or full paths in `root`, not relative ones. The app is signed only for your own Mac, so it isn't meant to be passed around.

## Limits

- Built and used on macOS. Linux should work. Windows isn't supported yet, because paths are handled with forward slashes.
- Tested with about 23,000 notes across eight vaults. A full bake took about 16 seconds on a Mac mini.
- The four groups are fixed. You choose which vault goes where, but you can't rename the groups yet.
- Links are read from `[[wikilinks]]`. Markdown links (`[text](note.md)`) aren't counted.

## License

MIT. See [LICENSE](LICENSE).

This is shared as is. We built it for our own vaults and use it every day, but we can't promise fixes, new features or replies to issues. You're welcome to fork it and make it your own.

Made by [GOODGLYPH](https://goodglyph.com).
