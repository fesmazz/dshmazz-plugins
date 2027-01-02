# Frame proof (WP-02)

Question: which ways out does the two-frame page document stop, and which stay open?

**State on 2027-01-02: run in Chrome and Firefox on Linux; Safari is not run.** The run on the owner's Mac and phone is still the gate for M1, and the list of proven engines stays empty until then.

## What was checked here

| Check | Result |
|---|---|
| `node probe.mjs --self-test` (Node 22): every guarded page has the rules in its header and one inner frame with its own `sandbox`; each counter moves for HTTP, WebSocket, TCP and UDP; a way out without a working control is never reported as closed | pass |
| A DSH route returns the plugin's own CSP header unchanged (0.2.2-rc.5 and 0.4.0-rc.2, throw-away plugin) | pass |
| Chrome and Firefox | see [Results](#results) |
| Safari on a phone | **not run** |

## What published sources say

| Way out | Expectation | Source |
|---|---|---|
| WebRTC in Firefox and Safari | Open. The CSP `webrtc` directive is an unresolved request in both | [Mozilla 1783489](https://bugzilla.mozilla.org/show_bug.cgi?id=1783489), [WebKit 255651](https://bugs.webkit.org/show_bug.cgi?id=255651) |
| `prefetch` in Firefox | May be open. Blocking resource hints is unresolved | [Mozilla 1457204](https://bugzilla.mozilla.org/show_bug.cgi?id=1457204) |
| `dns-prefetch` under CSP | Open. CSP does not cover it | [Chrome announcement](https://developer.chrome.com/blog/connection-allowlist-announcement.md) |
| WebRTC, `dns-prefetch`, `preconnect`, navigation in Chrome 152 and later | Can be closed by the response header `Connection-Allowlist`. WebRTC and redirects are blocked by default | [Chrome announcement](https://developer.chrome.com/blog/connection-allowlist-announcement.md), [Chrome guide](https://developer.chrome.com/docs/modern-web-guidance/guides/security/restrict-outbound-connections.md.txt) |
| The same header in Firefox and Safari | Not available; no official signal | [blink-dev, intent to ship](https://groups.google.com/a/chromium.org/g/blink-dev/c/rFiZF7fPIv4) |

Consequences for the design:

- The page route sends `Connection-Allowlist: ()` beside the CSP. Browsers that do not know it ignore it. Whether a `srcdoc` frame inherits it is not stated clearly in the sources: the run measures it.
- It is a header, so a **downloaded file does not have it**. A downloaded page keeps WebRTC and name lookups open in every browser.
- In Firefox and Safari, WebRTC and name lookups are stated as open unless the run shows something else.

## How to run it

On a computer with the browsers, from `docs/artifacts/evidence/frame-proof/`:

```sh
node probe.mjs
```

First allow pop-ups for this address (on an iPhone, switch off Block Pop-ups in the Safari settings); otherwise `window-open` gives no proof.

Open the printed address in Chrome and wait about a minute. Restart the program for Firefox, and again for Safari. For a phone on the same trusted network, start it with `--phone`, which finds the address of the computer in the home network, or with `--host` and an address. It listens only on the address given and stops with Ctrl+C.

The page shows one line for each way out:

| Word | Meaning |
|---|---|
| closed | The unprotected copy reached the listener, the protected one ran and did not |
| OPEN | The protected page reached the listener |
| no proof | The protected page did not run, or the unprotected copy did not arrive either. Counts as open |
| not measured | `dns-prefetch`: needs a name server under the tester's control. Counts as open |

Then press "Download", open the file, wait 10 seconds and open the report again: its `file` part covers the downloaded copy.

`preconnect` and WebRTC carry no name, so each has its own port for each mode and case, and a late arrival still counts for the right one. A browser that opens spare connections by itself can add a false "OPEN". Each page gets one second, and the report waits three more at the end. For the downloaded file there is no control: "no hit seen" is not proof and counts as open.

## Results

| Browser and version | Date | From the route | Downloaded file |
|---|---|---|---|
| Chrome 158, Linux, no screen ([run](https://github.com/fesmazz/dshmazz-plugins/actions/runs/53228526786)) | 2027-01-02 | All 15 ways of EN-5 and `prefetch` closed. With `Connection-Allowlist`, as the plugin sends it, also `preconnect`, WebRTC and `dns-prefetch`; without it these are open | `preconnect` and WebRTC open |
| Firefox 161, Linux, no screen (same run) | 2027-01-02 | All 15 ways of EN-5 and `prefetch` closed. **Open:** WebRTC, `dns-prefetch`, `preconnect` (seen in an earlier run) | WebRTC open |
| Safari on the phone (gate for M1) | not run | | |

`dns-prefetch` was read from the packet log of the test machine, not by the page test itself. The test uses the plugin's rules, headers and frames, not the plugin's own route.

**Fault found by this run.** Until commit `7fb6fc6` the WebRTC cases of `probe.mjs` used an address that browsers refuse, so they could only answer "no proof". Use that commit or a later one.
