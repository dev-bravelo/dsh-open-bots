# Media in the conversation: images and videos

**Status: phases 1 to 3 built** (2026-11-09): the Host part lists a turn's media and serves it with byte ranges ([`src/host/media.js`](../src/host/media.js)), and the interface draws the strip ([`client.js`](../client.js), `MediaStrip`). Since 0.2.8 (2026-11-25) the file route answers an open range to the end of the file, which is what lets a video longer than the first answer play to its end in the Desktop window ([why](#3-a-media-route-with-byte-ranges)). Still open: a trial on a real phone. Harness facts on this page come from reading the code of DeepSeek Harness **0.2.2-rc.1** on 2026-11-09 and from a trial on `dsh web` the same day (phase 0), unless a line says otherwise.

**Contents:** [Goal](#goal) · [What the Harness does today](#what-the-harness-does-today) · [Design](#design) · [Security](#security) · [Phases](#phases) · [Open points](#open-points)

## Goal

In any conversation, a bot's or an ordinary one, every image or video that the turn saved on the user's computer shows up in the chat, whatever the model:

- images in a gallery, with a large view on click;
- videos in a player that starts with one click.

The model only has to mention where the file is. Generating the media and downloading it from a provider stay with the tools that do that work; the plugin starts once the file is local.

## What the Harness does today

| Piece | What it does | Where it is |
|---|---|---|
| Markdown image in the chat | `![alt](<absolute path>)` renders inline, at the width of the chat, through the official `/api/file` route; a path with spaces works between `< >` (trial). The code accepts the Desktop too (`fileMediaUrl` takes `dsh-app://app/`), although the deliverables README still says it does not; not yet seen in the Desktop window. A relative path needs the session's workspace root | `dsh-client-ui-chat`, `fileMediaUrl` |
| Context menu of an inline image | `Copy image`, `Download`, `Show in folder`; no "copy path" (trial) | Official context menu |
| `/api/file` | Authenticated `GET`/`HEAD`, absolute paths only, capped at `attachments.imageLimits.maxImageBytes` (50 MiB by default since 0.2.2-rc.1), content type from the extension. It ignores `Range`: a ranged request gets `200` and the whole file (trial, with the browser cache off). Chromium still plays an MP4 from it, with the index at the start or at the end of the file (trial, 5 s clips) | `dsh-api-session-controller`, `serveFile` |
| Video | No player anywhere in the Harness. `video` appears only in MIME tables and in the HTML sanitizer. In the trial, `![video](<.mp4>)` showed `Image preview unavailable · video`; a Markdown link became a file link; the right Sidebar answered `Preview is not available for this file type yet.` with an `Open` button for the default app | All `dsh-client-ui-*` packages |
| `present` | Records delivered files; the Web shows each one as a file card (icon, name, description) with an "open in the app" button and no preview. Its context menu: `Open in sidebar`, `Open in floating panel`, `Show in folder`, `Open in default application` (off on `dsh web`), `Copy file path`, `Download` (trial) | `dsh-tool-present`, `dsh-client-ui-deliverables` |
| A path in plain text | Stays plain text, with no link (trial) | Chat Markdown |
| End of a turn | `conversation.chat.turnTail` is a `list` slot with `session` scope that receives `{ turn, seq, openFile }`. The changed-files card is one entry; a plugin can add its own without hiding it | `dsh-client-ui-chat`, `TurnTailNodeView` |
| Conversation events | `ctx.uiConversation.events.register` accepts Definitions that match session events (durable or transient) and build State per Context; official targets (goals, questions, deliverables) use it | `dsh-client-ui-conversation` README |
| Desktop bridge | Every `dsh-app://app/api/...` request is forwarded to the local Host server with its headers and a streamed body (`forwardWebRequest`), so plugin routes and `/api/file` work in the Desktop window. It withholds `content-length` from the answer, and the page's scheme is not HTTP: there, Chromium's media loader does not read `content-range` and takes the end of an answer for the end of the file (read in the Desktop's code and in Chromium's `resource_multi_buffer_data_provider.cc` on 2026-11-25; seen in the trial of that day) | Desktop `lib/main.js` |
| Phone access | A reverse proxy in front of the local server, such as the `dsh-mobile-access` plugin, forwards `Range` and `206` unchanged. Safari on iPhone is known to play `<video>` only from a server that answers byte ranges; this is browser behavior, not yet tried here (phase 2, on a real phone) | Read in that plugin's bridge |

The session events the media strip reads already exist (seen in the trial's session log):

| Event | Data the strip uses |
|---|---|
| `assistant/message` | `turn`, `step`, `message.content[]` with `{ type: 'text', text }` parts |
| `tool/call` | `turn`, `step`, `callId`, `name`, `arguments` (a JSON string) |
| `tool/result` | `turn`, `step`, `message.toolCallId`, `message.content[]` with text parts, `message.isError` |
| `deliverables/presented` | `turn`, `callId`, `files[]` with `path` (absolute) and `description` |

Why models fail today:

- **Images** show only when the model writes the exact Markdown with an absolute path. A relative path, a `file://` address, a path with spaces outside `< >`, or a path mentioned in plain text shows nothing. A file sent with `present` is a row, not a picture.
- **Videos** have no way to show at all.

## Design

### 1. Finding the media, with no help from the model

**The Host part owns detection.** It reads the session log of the conversation through the official history service (`sessionQuery.readSession`, as the Listen button does) and finds, per turn, the local media files the turn mentioned:

- in the bot's text: Markdown images and links, paths between `< >`, inside inline code or on their own;
- in the files the turn delivered with `present`;
- in tool results, such as a script that prints the paths it saved;
- in messages delivered into the conversation: from another bot (the plugin's own; also a brain task result in a conversation from before 0.3.0), and the Harness's subagent results (`subagent-settled`) and background job notices (`tool-jobs`, which carry the job's output).

The Client Definition only knows turn numbers and asks the Host part for one turn's media list; it never sends a path.

Rules for each reference:

- **Broken Markdown:** a bare Markdown target with spaces (`![foto](saida/foto copiada.png)`), which Markdown does not accept and the Harness shows as plain text, is still read when it ends in a media extension, and goes to the strip. Bare targets may hold balanced parentheses (`foto(1).png`).
- **Plain-text paths** start at a drive letter (`C:\`) or at `/`, and end at the first image or video extension followed by a boundary (space, end of line, closing punctuation). Closing punctuation such as `.`, `,`, `)` or `]` is stripped, so `cena final.mp4.` gives `cena final.mp4`.
- **Relative paths** are resolved against the working directory recorded for that turn (the `runtime-context` block of the log declares it in its `working-directory:current` section; the session's first folder otherwise), not the session's current one, so an old turn keeps pointing at the same file.
- **Kept or dropped:** a file is kept when it exists, is a regular file and is an image or video by its first bytes. Files the turn only read or listed are dropped: from tool results and job notices, only files delivered with `present` or written since the conversation began are kept, so a video a background job makes in one turn and reports in a later one still counts. At most 12 per turn; the rest go behind a "more" tile. At most 60 references are examined per turn, 8 at a time, so a long listing cannot exhaust open files; past that, the list says it was cut short (`truncated`). A path with percent escapes (`meu%20clipe.mp4`) is tried as written and decoded.

Nothing new reaches the model, so the feature costs no tokens and no prompt change.

### 2. The media strip at the end of the turn

An entry in `conversation.chat.turnTail`, drawn in every conversation, bot or not. This is the maintainer's choice (2026-11-09) and the one exception to [ordinary conversations do not change](architecture.md#1-overview): it adds no tool, prompt section or context, only this interface and its routes.

- **Images:** one large; two to four in a grid; more with a `+N` tile. Grid tiles use a light thumbnail made by the Harness's own image encoder (`readImageRequest`, as for the bot's photo), on request and not stored, if the encoder accepts a file that was not saved first ([open point](#open-points)); the single large tile and the large view use the original file through the media route. A click opens a large view with zoom, arrows, `Esc` and swipe on touch screens, plus "open in preview" (the official `openFile`), "open in the app" and "show in folder". It closes with a named `Fechar` button, `Esc`, a swipe down or a click on the dark backdrop (a click on the image zooms). It keeps clear of the window's own buttons: it starts below the Harness's official top clearance, `--dsh-frame-top-clearance` (the title bar strip on Windows, 48 px for the traffic lights on macOS, none on `dsh web`), and at the top in full screen, as the Harness's own popovers do. The title strip stays outside the view, so `Esc` closes it even after a click there.
- **Videos:** a card with the first frame and a large play button. One click plays it in place, with the native controls and full screen; short clips may loop. When the browser cannot play the format, the card offers "open in the app".
- **No duplicates:** an image the model embedded in a form the Harness renders stays where it is. The Host part decides this per image, from the real file size and the profile's configured `attachments.imageLimits.maxImageBytes`, and marks it "renders inline". The strip shows every other image, including embeds that cannot render (relative path, `file://`, over the cap), and every video.
- **Right click:** the official file context menu, the same one the delivery cards use (open in the Sidebar or a floating panel, show in folder, open in the default app, copy the file path, download), with `Copiar imagem` ("copy image") added on images. A video offers the path, since a web page cannot put a video file on the clipboard. On touch screens the menu should open with a long press; the tiles set `-webkit-touch-callout: none` so Safari's own image callout does not compete, and phase 2 tests it on a phone.
- **Look and feel:** only the theme's `--dsw-alias-*` tokens, container queries, 40 px touch targets on devices without hover, lazy loading, no autoplay, reduced motion respected. The visual design goes through the ultra-design skill before it is built.

### 3. A media route with byte ranges

`/api/open-bots/media?session=<id>&turn=<n>` (or `turns=<n,m,...>`, up to 200, reading the log once) gives the lists, and `/api/open-bots/media/file` serves the bytes, both on the official `/api` channel (`ctx.connection.fetch.register`). The file route:

- answers `Range` with `206 Partial Content`, which Safari on iPhone needs, and whole files with `200`;
- answers an open range (`bytes=N-`) to the end of the file, never with a shorter piece. Until 0.2.7 a long range got its first 8 MiB and the player was expected to ask for the next piece. Over HTTP Chromium does ask; in the Desktop window (see [the bridge](#what-the-harness-does-today)) it takes the end of that answer for the end of the file, so a video stopped at its first 8 MiB with a decode error;
- sends an answer longer than 1 MiB as a stream read one step (1 MiB) at a time, as the receiver asks for it. The file is opened and closed at each step, so a paused player or an idle cover keeps no file open and the folder can still be moved or removed. Each step checks the file is still the listed version: a file that changed or ended early fails the stream, it is never padded. The first step is read before answering, so a file that changed since the list still gets `404`;
- serves only files the Host part found in that conversation's session log (see [Finding the media](#1-finding-the-media-with-no-help-from-the-model)), by an opaque id, never a path sent by the Client;
- sets the content type from the file's first bytes and size limits per type;
- uses a versioned address (the id plus the file's size and its modification and change times in nanoseconds) with `private, max-age=31536000, immutable`, as `/api/file` does, so seeking or replaying a video does not fetch it again, and a changed file gets a new address;
- refuses SVG: an SVG can carry scripts, and one opened directly at the route would run on the app's origin. Raster images (PNG, JPEG, WebP, GIF, AVIF) and MP4/WebM/MOV videos only.

`/api/file` stays an option for images, but one route for both kinds keeps the rules in one place.

### 4. Guidance for the tools that make media

The skills and tools that generate media need one plain rule: after saving, mention the file's absolute path. Any model can follow it; the strip does the rest. In the maintainer's setup the rule lives in the Harness's global instructions (images as `![...](<absolute path>)`, videos as the absolute path in the text, since Markdown cannot play them), and the skills that make media (Siray, audiovisual, Comfy Cloud) point to the same form. Scripts that save files print their absolute paths, so the strip finds them in the tool result even when the answer does not repeat them.

## Security

- A file is shown only after the Host part confirms it exists, is a regular file and is an image or video by its bytes. Network paths, links and downloads are refused, as for the bot's photo ([security rule 8](architecture.md#8-security-rules)).
- The media route serves only files the Host part found in that conversation's session log, by opaque id, through the authenticated `/api` channel; there is no way to ask for a path. SVG is refused.
- Nothing is copied: the strip reads the user's file where it is, thumbnails are made on request and not stored, and a deleted file becomes a discreet "not found" card.

## Phases

Every phase ends with tests, a code review at the effort level of the working session (`/code-review xhigh` today) with its findings fixed, the evidence in `verification/` (git-ignored) and this page updated.

| Phase | What | Done when |
|---|---|---|
| 0 | Check in the running app, with no code: a Markdown image, a link to a video, a video through `/api/file`, on `dsh web` and on the Desktop; the phone case through a proxy that forwards ranges | **Done on 2026-11-09 on `dsh web`** (the rows marked "trial"). Still open: the Desktop window and the phone, which phase 2 tests with the strip itself |
| 1 | Media route with byte ranges, and the Host part's per-turn media list read from the session log | **Done on 2026-11-09.** 10 unit tests (path parsing, types with SVG and HEIC refused, ranges, the turn's references, the list, the file route, the routes on `/api`). On `dsh web` 0.2.2-rc.1 with the plugin installed: the list of an ordinary conversation's turn named its 3 files, the route answered 200 and 206 with the right `content-range`, and a `<video>` played from it |
| 2 | Video player and image gallery in the strip | **Built on 2026-11-09, seen on `dsh web` 0.2.2-rc.1** at desktop and phone width (375 px, 2×2 grid, no sideways scroll), light and dark: the gallery with `+2` for 5 images, the large view (counter, arrows, swipe, swipe down to close, `Esc`, `Z` to zoom and arrows to move, focus returned), one-click video with the native controls, and the official file menu on right click (`Copy file path`, `Copy image`, `Show in folder`, open in the preview or the app, download). **Desktop window, Windows** (the maintainer's trial, 2026-11-09): images and the one-click video work; the large view's close button sat under the window's own close button, so a click closed the Harness. Fixed the same day: the view starts below the official top clearance, the close button is named, a click on the backdrop closes (seen on `dsh web` with the Desktop markers set by hand: 40 px on Windows, 48 px on macOS, 0 in full screen; not seen in a macOS window). **Not yet seen:** a real phone |
| 3 | The three detection sources, no duplicates, and the guidance for media tools | **Done on 2026-11-09 on `dsh web` 0.2.2-rc.1**, with a text-only model (Nemotron 3.5 Lightning, NVIDIA): a video only printed by a command while the answer said "feito"; a path with a space in plain text; broken Markdown (a bare relative target with a space), which the trial first missed and the parser now reads; a file delivered with `present`, shown under the official delivery card; and a correct Markdown embed, drawn by the Harness and not repeated, also with a `\_` folder in the path. Guidance written in the global instructions and in the media skills |

**A long video in the Desktop window (0.2.8, 2026-11-25).** Trial outside the Harness: Electron 44.7.0 (Chromium 152, the Desktop's own version), a page loaded from a scheme of its own with the Desktop's privileges, a copy of the Desktop's forwarding rule (it withholds `content-length`) and the plugin's file route, playing a 20.1 s, 25.5 MB MP4 (H.264 and AAC, index at the start).

| Route code | Page from | Requests the player made | Played to |
|---|---|---|---|
| 0.2.7 | the scheme, as the Desktop | 1 (`bytes=0-`, answered with the first 8 MiB) | 6.59 s, then `PIPELINE_ERROR_DECODE` |
| 0.2.7 | `http://127.0.0.1` | 4, one per piece | the end |
| 0.2.8 | the scheme, as the Desktop | 1, answered to the end | the end |
| 0.2.8 | `http://127.0.0.1` | 1, answered to the end | the end |

With the 0.2.8 code, on the scheme and over HTTP alike, the same video also played to its end after a 40 s pause at 2 s, after a jump to 70% as soon as it began, and beside 15 covers nobody clicked (an ordinary request sent meanwhile was answered in 3 to 4 ms, and none of the 16 video requests was open at the end). The cover of a video nobody clicked read about 6 MiB of the file on the scheme (8 MiB with 0.2.7) and about 21 MiB over HTTP (64 MiB with 0.2.7). On the scheme, the request of a single cover was still open 45 s later, waiting, with no file open behind it; over HTTP the browser closes it by itself.

**In the Desktop application** (the maintainer's trial, 2026-11-25, Desktop 0.2.2-rc.1 on Windows, 0.2.8 installed and its 42 files compared to the source): videos no longer stop.

Not seen: a video of several gigabytes, and a phone.

## Open points

| Point | How it closes |
|---|---|
| Whether a Definition may read `assistant/message`, `tool/result` and `deliverables/presented` without claiming them, so the official cards keep working | Closed in phase 3: no Definition is used. The Host part reads the session log through `sessionQuery.readSession`, and in the trial the official delivery card and the inline Markdown image kept working beside the strip |
| The touch behavior of the official file menu (long press) on a real phone | A phone trial. The API was closed in phase 2: `ctx.contextMenus.open({ kind: 'file', value: { sessionId, path } }, { x, y })`, injected only when the screen has the service |
| What the end-of-turn slot hands over | Closed in phase 2: `turn` is the whole turn (`turn`, `start`, `end`, `steps`, `status`), not a number; the strip asks once the turn is no longer running |
| Whether `readImageRequest` makes a thumbnail from a file that was not saved with `saveImage` first | Before phase 2. If it does not, the grid uses the original file at a small display size, with `loading="lazy"` and `decoding="async"` |
| Whether the Desktop window carries the binary body and `206` of a plugin route as `dsh web` does | Closed on 2026-11-09 for images and short videos: they showed and played in the Desktop window on Windows. A video over 8 MiB stopped at that point (the maintainer's report, 2026-11-25): fixed in 0.2.8 and confirmed by the maintainer in the Desktop window the same day, see the trial below the phases |
| The first video frame without a native library | Phase 2: the browser draws it from the loaded video; otherwise a neutral poster |
