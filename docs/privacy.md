# Privacy

The repo and the site are public.

- **Bob** is named by first name only. No surname, address, street, or anything that locates his house.
- **Photos** are re-encoded in the browser before upload (at most 2000 px, 3600 px for panoramas). This
  drops all EXIF: no GPS location, no phone model or serial. The Worker refuses a JPEG that still has an
  EXIF segment.
- **Videos** are stored as uploaded, except that the Worker blanks any location string a phone wrote into
  the file header (QuickTime `©xyz` and Apple's `com.apple.quicktime.location.ISO6709`).
- **What's in the picture**: check backgrounds before publishing. Papers, screens, envelopes and mail on a
  desk can be readable at full size. Crop or retake those.
- **Model files** (3MF from Bambu Studio) can carry the slicer's metadata (designer name, MakerWorld profile,
  printer model). Fine to publish for our own designs; strip it first if Bob prefers.
- **Credentials**: the GitHub token and the editing password are Worker secrets (1Password, Keychain). Never in
  the repo, the site's code, or logs.

`scripts/privacy-check.sh` checks tracked files for location metadata in media and for coordinates, local
paths, private IPs, personal email addresses, phone numbers and tokens in text. GitHub Actions runs it on
every push and pull request (on `main`, only on the files the push changed).
