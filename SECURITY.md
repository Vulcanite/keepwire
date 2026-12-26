# Security

KeepWire is new and has had no independent security audit.

## Report a problem

Please do not open a public issue for a security problem. Open the **Security** tab of this repository and choose **Report a vulnerability**. Only the maintainer can read the report.

Say which version you used, what an attacker needs, and what they get. Steps to repeat it help most. Never include a real master password, Secret Key or backup.

One person maintains KeepWire in their free time, so an answer can take some days. Only the newest version gets fixes.

## What counts

The [threat model](README.md#threat-model-in-short) says what KeepWire should protect and what it cannot. [docs/SPEC.md](docs/SPEC.md) has the details. A way around something that they promise is a security problem.

These limits are known:

- The server's own web page can be changed by whoever controls the server. The extension avoids that.
- Someone who controls your unlocked computer can read everything.
- The server sees how many items there are, their sizes, and when they change.
