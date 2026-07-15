# Move a File Across the Room

> A tiny web server for when cloud sync has given up and finding a cable sounds like work.

## Why does this exist?

I needed to transfer a MobileSheet library backup from my very old Amazon Fire Tablet to an iPad I inherited from my wife.

The Fire Tablet had become too old to connect to Dropbox or Google Drive. The sensible solution would probably have involved a USB Micro cable, but I was too lazy to find one.

So, naturally, I wrote a web server.

It runs on a computer in the local network. Open the page on the old device, upload the file, then open the same page on the new device and download it. A small amount of software has replaced several minutes of looking through a cable drawer. Progress.

## Run it

You need Node.js 18 or newer. There are no dependencies to install.

```sh
npm start
```

The server prints a URL such as:

```text
http://192.168.1.42:8080/
```

1. Open that URL on the device that has the file.
2. Choose the file and upload it.
3. Open the same URL on the device that needs the file.
4. Refresh the list and download it.
5. Stop the server with `Control-C` and return to not finding that cable.

All devices must be on the same local network. Uploaded files are stored in the local `uploads` directory.

## Security, or the approximate absence thereof

This is a quick hack built for a one-off transfer on a trusted home network. I am unsure about its security, and you should be too.

There is no authentication and no HTTPS. Anyone who can reach the server on your LAN can view, upload, and download files. Do not expose port 8080 to the internet, do not run this on an untrusted network, and stop the server when you are done.

The implementation does sanitize filenames, keeps uploads inside its own directory, streams files instead of loading them entirely into memory, and serves downloads as attachments. Those are sensible precautions, not a security audit.

Use at your own risk. If you need a dependable or internet-facing file-sharing service, this is very much not that.

## License

[MIT](LICENSE)
