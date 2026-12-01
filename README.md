# WatchPair

WatchPair lets people watch synchronized video in persistent, invite-only rooms. The native Windows and Linux app plays each participant’s own copy and supports local files, folder and torrent downloads, and encrypted file sharing. Rooms have a shared episode queue and watched history, and can follow new episodes from a selected release group.

## Download

Get the Windows x64 or Linux x64 package from [GitHub Releases](https://github.com/Etaselia/watchpair/releases/latest). Extract the complete archive and launch `watchpair.exe` on Windows or `./AppRun` on Linux. Use a room invite to join. You can install the extracted app and enable updates under **Settings → Application and updates**.

WatchPair 2 supports Windows 10/11 and targets Ubuntu 24.04 or newer on Linux.

## Develop or self-host

- [Desktop build, room setup, and testing](v2/README.md)
- [Coordinator and encrypted relay deployment](v2/deploy/README.md)
- [Signed updates and corresponding source](v2/DISTRIBUTION.md)
- [Contribution guide](CONTRIBUTING.md)

The browser and Electron Companion generation is archived in [WatchPair 0.14.0](https://github.com/Etaselia/watchpair/tree/v0.14.0). WatchPair 2 uses a separate room database and desktop profile. Existing media can be scanned or added again.

The application source is [MIT licensed](LICENSE). Distributed desktop archives include the licenses and corresponding source for their bundled dependencies.
