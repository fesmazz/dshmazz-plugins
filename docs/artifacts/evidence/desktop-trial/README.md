# Desktop trial: the programs (WP-50)

Results and what they mean: [desktop-trial.md](../desktop-trial.md). The [workflow](../../../../.github/workflows/desktop-trial.yml) runs these files on a throw-away machine of GitHub, only after a push to the branch `proof/desktop`.

**Do not run `setup.sh` on a computer that you keep.** It makes users, a sudo rule and folders.

| File | What it does |
|---|---|
| `setup.sh` | Installs the screen without a monitor (Xvfb), the driver (version and SHA-256 fixed), two users and the one sudo rule |
| `desk-enter.sh` | Way 1: another user, no network, own process numbers and own `/tmp`, by one command without arguments |
| `desk-box.sh`, `Containerfile` | Way 2: a container without root rights (podman) |
| `desk-session.sh` | The desktop in both ways: Xvfb, window manager, the two test apps, the driver |
| `app/gtk_app.py`, `electron/` | The test apps. They write every input that reaches them into a file |
| `app/inside.py` | Tries from inside what must be closed. The same program run by the user of DSH is the control |
| `rights.sh` | Tries what the user of DSH must not be allowed |
| `trial.mjs`, `picture.mjs` | Starts a real DSH with its Cua provider, calls the tools as an agent does, and compares with what the apps saw. No model takes part |
| `fake-driver.mjs` | A stand-in to try `trial.mjs` without a desktop. It proves nothing about the driver |
| `dsh-*/`, `electron/package-lock.json` | Exact versions |

Lines of the output: `CASE | way | what | pass or FAIL | detail`, `NOTE` for a figure without a judgement, `SUMMARY` at the end of each way (`user` or `box`).
