<div align="center">

<img src="build/icon.png" width="96" alt="FolderMap logo" />

# FolderMap

**A live, visual map of any project's folder structure.**

See how your codebase is organised, as a tree or a mind map, and watch files appear, change and disappear in real time.

![Windows](https://img.shields.io/badge/platform-Windows-0078D6)
![Electron](https://img.shields.io/badge/built%20with-Electron-47848F)
![License](https://img.shields.io/badge/license-MIT-green)

[العربية](#بالعربي)

</div>

![Tree view with live changes](docs/screenshots/tree-live.png)

## Features

- **Two views.** A classic tree (like VS Code's explorer) and a pan-and-zoom **mind map**, laid out **left → right** or **top → bottom**.
- **Live updates.** New files get a green *new* badge, edited files an orange *modified* badge, and deleted files turn red for a few seconds before they vanish. Badges fade after a configurable time.
- **Since last time.** When you reopen a project, the activity panel lists everything that was added, changed or deleted since you last had it open.
- **1,200+ file icons.** Every language, framework and file type gets its proper icon (Material Icon Theme).
- **Open anything.** Double-click opens a file in its default app (videos in your video player, images in your photo viewer, code in your editor). Right-click to open it with VS Code, Notepad++, VLC, any app you add, or Windows' *Open with…* dialog.
- **Clone from GitHub.** Paste a public repository link, choose where to put it, and FolderMap clones it and draws its structure straight away, with an optional fast (shallow) clone.
- **File management.** New file, new folder, rename, delete to the Recycle Bin, copy paths, open a terminal here.
- **Git aware.** See each file's status (M / U / A / D) and the current branch.
- **Preview panel.** Code (with line numbers), images, video, audio and PDF, plus per-folder stats by file type.
- **Search, keyboard shortcuts and a collapsible side panel** so the map gets the whole screen.
- **Lightweight.** Only visible rows are rendered, changes are batched, and heavy folders like `node_modules` and `.git` are not watched.

| Left → right | Top → bottom |
|---|---|
| ![Horizontal map](docs/screenshots/map-horizontal.png) | ![Vertical map](docs/screenshots/map-vertical.png) |

| Activity log | Clone from GitHub |
|---|---|
| ![Activity](docs/screenshots/activity.png) | ![Clone](docs/screenshots/clone.png) |

## Installation

### Option 1: Installer (recommended)

1. Go to the [Releases](../../releases) page and download `FolderMap-Setup-x.x.x.exe`.
2. Run it and pick an install folder.
3. Launch **FolderMap** from the desktop or Start menu shortcut.

The installer also adds **"Open with FolderMap"** to the Explorer right-click menu (on folders, inside folders and on drives). Uninstalling removes it.

> Windows may show a SmartScreen warning because the app isn't code-signed. Click **More info → Run anyway**.

### Option 2: Portable

Download `FolderMap-Portable-x.x.x.exe` from [Releases](../../releases) and run it. Nothing gets installed.

### Option 3: Run from source

Requirements: [Node.js](https://nodejs.org) 18+ and [Git](https://git-scm.com) (Git is needed for the clone feature and git status).

```bash
git clone https://github.com/<your-username>/foldermap.git
cd foldermap
npm install
npm start
```

Open a project directly:

```bash
npm start -- "C:\path\to\project"
```

### Build the installer yourself

```bash
npm run dist
```

The installer and portable `.exe` are written to `dist/`.

## Usage

- **Open a project:** click **Open folder**, drag a folder onto the window, or right-click a folder in Explorer → **Open with FolderMap**.
- **Clone a repository:** click **GitHub ⤓**, paste the link, choose a location.
- **Double-click** a file to open it; **right-click** for more options.

### Keyboard shortcuts

| Action | Shortcut |
|---|---|
| Open folder | `Ctrl+O` |
| Clone from GitHub | `Ctrl+Shift+O` |
| Search | `Ctrl+F` |
| Toggle side panel | `Ctrl+B` |
| Details of selected item | `Space` |
| Tree / Map view | `Ctrl+1` / `Ctrl+2` |
| Map direction (→ / ↓) | `Ctrl+L` |
| Expand all / Collapse all | `Ctrl+E` / `Ctrl+Shift+E` |
| Open file / Open in VS Code | `Enter` / `Ctrl+Enter` |
| Rename / Delete | `F2` / `Delete` |
| New file / New folder | `Ctrl+N` / `Ctrl+Shift+N` |
| Copy full / relative path | `Ctrl+C` / `Ctrl+Shift+C` |
| Fit / zoom the map | `Ctrl+0` / `Ctrl+=` / `Ctrl+-` |
| Refresh | `F5` |
| Full screen | `F11` |
| All shortcuts | `F1` |

## Tech stack

- [Electron](https://www.electronjs.org/): desktop app shell
- [chokidar](https://github.com/paulmillr/chokidar): file system watching
- [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme): file and folder icons
- Plain JavaScript, HTML and CSS: no framework, no bundler

## License

[MIT](LICENSE)

---

## بالعربي

<div dir="rtl">

**FolderMap** برنامج بيرسم هيكلية أي مشروع كشجرة أو كخريطة (mind map)، وبيفرجيك لحظة بلحظة أي ملف بينضاف أو بيتعدّل أو بينحذف.

### التثبيت

1. روح على صفحة [Releases](../../releases) ونزّل `FolderMap-Setup-x.x.x.exe`.
2. شغّله واختار مكان التثبيت.
3. افتح **FolderMap** من سطح المكتب أو من قائمة ابدأ.

المثبّت بيضيف كمان **«Open with FolderMap»** لقائمة كليك يمين بمستكشف الملفات.

إذا ويندوز طلّعلك تحذير SmartScreen، اكبس **More info** وبعدين **Run anyway**.

**بدون تثبيت:** نزّل `FolderMap-Portable-x.x.x.exe` وشغّله دغري.

**من الكود:** لازم يكون عندك Node.js وGit، وبعدين:

</div>

```bash
git clone https://github.com/<your-username>/foldermap.git
cd foldermap
npm install
npm start
```

<div dir="rtl">

### أهم الميزات

- عرض شجرة، وخريطة من اليسار لليمين أو من فوق لتحت
- علامات «جديد / تعدّل / انحذف» لايف، وسجل «شو تغيّر من آخر مرة»
- أكتر من 1200 أيقونة لكل لغات البرمجة وأنواع الملفات
- دبل كليك بيفتح الملف ببرنامجه الافتراضي، وكليك يمين بيفتحه بأي برنامج بدك إياه
- استنساخ أي مستودع public من GitHub ورسمه دغري
- ملف ومجلد جديد، إعادة تسمية، حذف، حالة git، معاينة، بحث، واختصارات كاملة (`F1`)

</div>
