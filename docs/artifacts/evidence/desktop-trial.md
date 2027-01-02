# Desktop trial (WP-50)

**State on 2027-01-02: run on GitHub's Ubuntu 24.04 machines with DSH 0.2.2-rc.5 and 0.4.0-rc.2. By the measure of the [plan](../plan.md) it is a "go", for both ways of keeping the desktop apart. Not run on the owner's server.** The owner decides (OD-8).

[Last run](https://github.com/fesmazz/dshmazz-plugins/actions/runs/53303460292) at `e00ad5f`; programs in [desktop-trial/](desktop-trial/). In both versions and both ways 37 cases pass and none fails; 8 more about the rights of the DSH user pass too. A real DSH with its own experimental Cua provider called the tools as an agent does. **No model took part.** An input counts only if the test app itself wrote down that it came.

## What was used

| Part | What |
|---|---|
| Driver | Cua Driver 0.28.0, the version that DSH's provider names, from the [project's releases](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.28.0), file `cua-driver-rs-0.28.0-linux-x86_64-binary.tar.gz`, SHA-256 `120cd7f4…48226` (whole in [setup.sh](desktop-trial/setup.sh)). It is the sum that GitHub lists for the file. There is no signed proof of how it was built, and the project's own installer checks no sum. Telemetry is on by default; here it was off |
| Screen | Xvfb, 1280 by 800, Openbox, accessibility service (AT-SPI) |
| Apps | One GTK 3 app, one Electron 45.8.3 app, both written for the trial |
| Way 1, **user** | A second user without network, with own process numbers and own `/tmp`. The DSH user may run one command as root, without arguments, which drops to that user |
| Way 2, **box** | A podman 4.9.3 container without root rights and without network, started by the DSH user |

## The questions

| Question | Answer |
|---|---|
| Does the driver work without a screen (V10)? | **Yes**, twice in a row in each way and version: window found, picture shows the app, tree holds button and field, click arrives, text arrives, clean stop |
| Is the DSH home closed from inside? | **Yes**, both ways: listing, reading and writing fail. The same program run by the DSH user succeeds |
| What else is closed? | DSH's port, the internet by number and by name, the tools' folder, other users' processes, the container service, `sudo` |
| Does the DSH user get wider rights? | Way 1: **one command as root**, no argument, not writable. Every other command, and a shell as the desktop user, is refused. Way 2: none |
| Is anything left after DSH stops? | No. All processes were gone in under 0.4 s |
| Can stop end a call that runs (V14)? | **No, not by cancelling.** DSH's call ended after 2 s, but the 8 s drag went on to its end: 116 more moves reached the app, and the next call, one that only reads, waited 6.2 s. **Ending the desktop does work**: gone in under 0.3 s in the middle of a drag, and no further move. That needs the relay in [desk-session.sh](desktop-trial/desk-session.sh); without it the driver first finished its call (7.4 s) |
| Does DSH own the driver? | The driver, or podman for way 2, is a child of DSH and ends with it |

Which way an input arrives:

| | Element, background | Point, background | Element, foreground | Point, foreground |
|---|---|---|---|---|
| Click, GTK and Electron | yes | yes | yes | yes |
| Text, GTK | yes | refused | yes | yes |
| Text, Electron | refused | refused | yes | yes |

Each refusal was said plainly. No tool reported an input as done that did not come.

## The two ways compared

| | User | Box |
|---|---|---|
| Set-up by an administrator | User, sudo rule, script, AppArmor entry for the app | Podman |
| Root | One fixed script runs as root before it drops its rights | None |
| Chromium's own sandbox in Electron | **Runs**, with an AppArmor entry for this one program | Does not run; Electron needed `--no-sandbox` |
| Start until the tools are there | 2 to 5 s | 15 to 16 s, of which 6 s wait for Electron's failed first try |
| Trouble here | None after the entry | Podman could not build the image by itself on this machine: `cp -p` fails with "Invalid argument", with two kinds of storage. The machine's Docker built it |

## What this means for W5

- **CT-7 cannot be met by denying calls alone.** Stop must end the desktop. The lease also has to know that a cancelled call may still run.
- **The agent has a command line inside the desktop.** `launch_app` started a program of the agent's choice. So the separate user or container is the only wall; a list of tools is not one. The guard should leave out `launch_app` with a free command, `install_ffmpeg`, `page`, the browser and the recording tools, and name the rest one by one. The provider brings 60 tools.
- The driver's tools change with its version. Fix the version and the sum; do not use the project's installer.
- The start script and everything that it starts must belong to root and not be writable by the DSH user.

## Not measured

- The owner's server. **If DSH runs in a container there, neither way works as it stands:** it has no `sudo` to the machine and, as a rule, no podman inside.
- A real model. Apps other than the two, and apps that need the network. Wayland. Debian. ARM.
- A hostile app that tries to break out: kernel flaws, the X server, the driver itself. What is listed above are the plain ways.
- DSH killed hard, memory, a run of hours, two Sessions at once (WP-52).
