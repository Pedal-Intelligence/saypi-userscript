# Trying a Pi call in iPhone Safari

The Safari target runs only on Pi. It can reach the Say, Pi service and
account hosts. It has no universal dictation script, desktop context menu,
offscreen document or identity permission. The three desktop store packages
and their submission commands are separate.

## Build for Simulator

On a Mac with Xcode and an installed iOS simulator runtime, use the same
Node 22, npm 10 and Python 3.11 setup as the [desktop build](release/README.md).
The wrapper uses the Xcode command line tools `safari-web-extension-packager`
and `xcodeproj setting set`. This was tested with Xcode 27.2 and iOS 26.1.
The project's minimum iOS version is 17.6. That version still needs a device
or simulator pass of its own.

From a clean checkout with dependencies installed, choose a new output directory.

```sh
npm run build:safari
python3 scripts/safari-simulator.py --build-number 1 --output /private/tmp/saypi-ios-check
xcrun simctl list devices available
xcrun simctl install "$SIMULATOR_UDID" "/private/tmp/saypi-ios-check/Say, Pi.app"
xcrun simctl launch "$SIMULATOR_UDID" ai.saypi.ios
```

Set `SIMULATOR_UDID` to the identifier of your booted test device before
installing. The build number is local to this example. The script generates an
unsigned app, compares the embedded web resources with the public build and writes
`verified.json`. Check the app and extension IDs and the file count there.
This check verifies packaging only. A simulator app cannot go to TestFlight.

## Check the experience

In Settings, open Apps → Safari → Extensions and enable Say, Pi. Allow Pi
and the listed Say, Pi service domains. Recheck these choices after reinstalling.
Open Pi in Safari, finish Pi's own welcome steps, then start a call on an empty
draft with Pi’s voice. Check that the first reply plays without touching the
screen, that you can interrupt a later reply, and that hanging up releases
the microphone. Start again after returning from another app. Also try a
draft and a cancelled start.

Try a second turn on the live guest page. Pi can replace its audio element
after a message is sent. Safari may then buffer the entire reply silently
until you touch the page. When Safari refuses playback during a call,
Say, Pi can play the same Pi voice URL through a player prepared at pickup.
Check that a tap on blank space after the reply doesn't repeat it, that
Read Aloud still works, and that ending a call during buffering stays silent.

Keep synthetic microphone and local-server fixtures in a separate test app.
A recorded reply tests playback timing, while a live conversation is needed
to verify the service, Pi's current player and real microphone behavior.
Never distribute an instrumented build.

## Private TestFlight builds

The [standing beta grant](../AGENTS.md#private-beta-delivery) lets coding agents
deliver a new build when device testing needs it, without per-build approval.

1. **Check the audience before starting a cloud build or uploading.** In App
   Store Connect, compare the internal group's actual members with the approved
   audience. Check all groups that receive builds automatically from that source
   and any workflow distribution steps. For build 102, ordinary Xcode uploads
   would also have reached Family and Friends. Use the existing manual Xcode
   Cloud workflow for internal TestFlight testing only, with automatic distribution
   off. Recheck each time. If access is unclear or too broad, stop before upload
   and report it. Leave other groups and workflows unchanged.
2. **Verify the input.** Use the reviewed revision, public Safari build and tested
   iPhone project. Check the simulator results, app and extension IDs, signing
   team, signatures and embedded resources against the verified local archive.
   Record the source commit and the exact private build snapshot. Use the existing
   trusted signing tools and keep credentials private.
3. **Deliver and confirm.** Match the cloud run to the snapshot and check the
   version and Apple-assigned build number after processing. Recheck membership
   before assigning the build to the approved group. Verify the build's groups
   and individual testers, then confirm the group shows that exact build in
   Testing. Invite totals alone cannot identify recipients. Report any mismatch
   immediately. Record what to test and distinguish availability in TestFlight
   from installation on a phone.
