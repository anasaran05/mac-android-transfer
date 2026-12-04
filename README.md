# Mac Android Transfer

Copy photos, videos and any other files between a Mac and an Android phone, over a USB cable or Wi-Fi, with thumbnails and no quality loss.

macOS Finder can't open Android storage, Google's Android File Transfer app is discontinued, and the alternatives are either one-way (Image Capture) or show a bare file list with no previews. Mac Android Transfer is a small local web app: one Node file, one HTML file, no npm dependencies.

![Mac Android Transfer showing a phone's Camera folder (demo photos)](docs/screenshot.png)

## Download for Mac

**[Download for Mac](https://github.com/anasaran05/mac-android-transfer/releases/latest/download/Mac-Android-Transfer-mac.zip)** (Apple silicon), or see [all releases](https://github.com/anasaran05/mac-android-transfer/releases). Unzip it, unzip it and drag **Mac Android Transfer** into Applications. Open it and pick **Send** or **Receive**. No setup and no developer options:

- **Receive:** on the phone, tap Share → Quick Share → this Mac. Or scan the QR code with any phone (iPhone too) and pick files.
- **Send:** drop files on the window, scan the QR code with the phone and tap a file to download it.

The first time, macOS may say the app is from an unidentified developer: right-click it and choose **Open**. Allow it on the local network when asked.

To build the app and the zip yourself: `./build-app.sh` (needs Xcode command line tools; output in `dist/`).

The adb browser described below still works from `server.ts` endpoints, but the app's window now shows only Send and Receive. The older full UI is in git history.

## What it does

- Shows the phone's folders as a Finder-style grid with real photo and video thumbnails, and a size slider.
- **USB or Wi-Fi:** use the cable, pair over Wi-Fi with a code (Android 11+, no cable at all), or connect by cable once and click *Go wireless*. The app reconnects over Wi-Fi by itself.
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
node server.ts          # or double-click "Mac Android Transfer.command"
```

It opens `http://127.0.0.1:4600`. Copied files go to `~/Downloads/From Phone`.

### Wi-Fi without a cable (Android 11+)

On the setup screen, choose **Wi-Fi (no cable)**. On the phone, turn on **Developer options → Wireless debugging**, tap it, and choose **Pair device with pairing code**. Type the IP address, port and 6-digit code into the app. After that, whenever Wireless debugging is on, the app finds the phone on the network by itself (`adb mdns services`) and connects.

### Going wireless from a cable

With the phone plugged in and on the same Wi-Fi as the Mac, click **Go wireless**. The app runs `adb tcpip 5555` and `adb connect <phone-ip>:5555`, then saves the address. Unplug the cable and keep working. When the cable isn't plugged in, the app tries the saved address every 10 seconds.

After the phone restarts, Wi-Fi mode turns off. Plug the cable in once and click *Go wireless* again.

Use Wi-Fi on a network you trust. adb over Wi-Fi still needs the Mac's key, which you approved on the phone, but the port is visible to everyone on that network.

**Why not Bluetooth?** adb doesn't run over Bluetooth, and Bluetooth file transfer manages about 0.2 MB/s, so a 100 MB video would take around 8 minutes. Wi-Fi is much faster and keeps every feature.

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
- Tested on one phone (Oppo CPH1937, Android 11), over USB and over Wi-Fi (pairing code). About 8–10 MB/s over Wi-Fi. Reports from other phones are welcome.
- No delete, rename or folder upload yet.

## Contributing

Issues and pull requests are welcome. Reports from phones other than the one it was tested on are especially useful: open an issue with the phone model, Android version, and whether you used USB or Wi-Fi.

## License

MIT
