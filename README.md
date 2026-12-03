# Phone Transfer

Copy photos, videos and any other files between a Mac and an Android phone over a USB cable, with thumbnails and no quality loss.

macOS Finder can't open Android storage, Google's Android File Transfer app is discontinued, and the alternatives are either one-way (Image Capture) or show a bare file list with no previews. Phone Transfer is a small local web app: one Node file, one HTML file, no npm dependencies.

![Phone Transfer showing a phone's Camera folder (demo photos)](docs/screenshot.png)

## What it does

- Shows the phone's folders as a Finder-style grid with real photo and video thumbnails, and a size slider.
- Shortcuts for Camera, Screenshots, Downloads, WhatsApp media, Movies and Documents.
- **Phone → Mac:** select files and click *Copy to Mac*. Files are copied byte-for-byte, keeping their original dates.
- **Mac → phone:** drag files from Finder onto the window. They appear in the phone's Gallery right away.
- Full-size photo preview and video playback, with seeking, straight from the phone.
- Never overwrites: if a file with the same name exists, it saves `name (1).ext`.
- Fixes "00:00" videos: fragmented MP4s (common from stock video sites) are repackaged losslessly before sending, so the phone's Gallery shows the right length. See [how](#the-0000-video-bug).

## Requirements

- macOS (it uses `sips` and `open`)
- Node.js 24.2 or newer (runs the `.ts` files directly)
- `adb` and `ffmpeg`: `brew install android-platform-tools ffmpeg`

## Setup

1. On the phone, turn on **USB debugging**: Settings → About phone → tap *Build number* 7 times, then Developer options → USB debugging. The app shows these steps, including where the setting sits on Xiaomi, Oppo and Realme phones.
2. Plug in the cable and tap **Allow** on the phone.
3. Start the app:

```sh
node server.ts          # or double-click "Phone Transfer.command"
```

It opens `http://127.0.0.1:4600`. Copied files go to `~/Downloads/From Phone`.

## How it works

| Piece | How |
|---|---|
| Listing folders | `adb shell stat -L -c '%F\|%s\|%Y\|%n' *` |
| Photo thumbnails | `adb pull`, then `sips -Z 600`, cached in `~/Library/Caches/phone-transfer` |
| Video thumbnails | `ffmpeg` reads the video through the app's own HTTP range endpoint, so only the bytes it needs cross the cable |
| Range requests | `adb exec-out dd ... iflag=skip_bytes,count_bytes`, which makes video seeking work |
| Phone → Mac | `adb pull -a` (keeps timestamps) |
| Mac → phone | browser upload → temp file → `adb push` → media scan broadcast |

### The 00:00 video bug

Videos from some stock sites are *fragmented* MP4s (`ftyp iso5/iso6` with an `mvex` box). Their `mvhd` header says `duration = 0`, and the real length is spread across the fragments. Desktop players work it out, but Android's media scanner stores 0, so the Gallery shows `00:00`. Before pushing, the app checks for `mvex` and runs `ffmpeg -c copy -movflags +faststart`. That rewrites the container only; the video and audio data stay bit-identical.

Also: `MEDIA_SCANNER_SCAN_FILE` with a `file:///sdcard/...` URI is silently ignored on some phones. It needs the real path, `/storage/emulated/0/...`.

## Security

- Listens on `127.0.0.1` only.
- Rejects requests whose `Host` or `Origin` isn't the app itself, which blocks other websites and DNS rebinding.
- Only paths under `/sdcard` or `/storage` are allowed. Paths are normalised before the check, and every path is single-quoted for the phone's shell.

## Tests

```sh
node test.ts
```

## Limits

- macOS only for now. Linux would need replacements for `sips` and `open`.
- Tested on one phone (Oppo CPH1937, Android 11). Reports from other phones are welcome.
- No delete, rename or folder upload yet.

## License

MIT
