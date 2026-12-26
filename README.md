# Mac Android Transfer

Copy photos, videos and any other files between a Mac and an Android phone over Wi-Fi, with no quality loss. No cable, no account and nothing to install on the phone. iPhones work too, through a QR code.

macOS Finder can't open Android storage, and Google's Android File Transfer app is discontinued. Mac Android Transfer is a small app that runs on your Mac: plain Node.js and HTML, no npm dependencies.

![Demo: files added on the Mac are downloaded on the phone after scanning a QR code, then files chosen on the phone are saved on the Mac](docs/demo.gif)

## Download for Mac

**[Download for Mac](https://github.com/anasaran05/mac-android-transfer/releases/latest/download/Mac-Android-Transfer-mac.zip)** (Apple silicon), or see [all releases](https://github.com/anasaran05/mac-android-transfer/releases). Unzip it and drag **Mac Android Transfer** into Applications. Open it and pick **Send** or **Receive**. No setup and no developer options:

- **Receive:** on the phone, tap Share → Quick Share → this Mac. Or scan the QR code with any phone (iPhone too) and pick files.
- **Send:** drop files on the window, scan the QR code with the phone and tap a file to download it.

### Opening it the first time

The app isn't notarized by Apple, so macOS blocks it once:

- **macOS 15 or newer:** open the app and close the warning. Go to **System Settings → Privacy & Security**, scroll down to **Security** and click **Open Anyway**.
- **macOS 14 or older:** right-click the app and choose **Open**.

Allow it on the local network when asked. If you'd rather not run a downloaded build, the source is here and you can build it yourself.

To build the app and the zip yourself: `./build-app.sh` (needs Xcode command line tools; output in `dist/`).

## The older adb browser

The app's window shows only Send and Receive. An earlier version could also browse the phone's folders over USB or Wi-Fi with adb. Its `server.ts` endpoints still work, but its screens are now only in git history. This section and the next three (Requirements, Setup, How it works) describe that version.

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

- The app window and the adb endpoints listen on `127.0.0.1` only.
- Two things listen on your local network while the app is open: the phone page (port 4601) and the Quick Share receiver. The phone page needs the secret key in the QR code, which changes every time the app starts. Quick Share transfers wait until you click **Accept**.
- The phone page uses plain HTTP, so use it on a Wi-Fi network you trust.
- The app window rejects requests whose `Host` or `Origin` isn't the app itself, which blocks other websites and DNS rebinding.
- For adb, only paths under `/sdcard` or `/storage` are allowed. Paths are normalised before the check, and every path is single-quoted for the phone's shell.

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
