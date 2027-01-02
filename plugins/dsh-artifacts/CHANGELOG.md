# Changelog

All notable changes to `@fesmazz/dsh-artifacts`.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

First version, 0.1.0, in development. No browser engine has passed the frame proof yet, so no page is shown; source and download work. How to use it: [docs/artifacts.md](../../docs/artifacts.md). Plan and specifications: [docs/artifacts](../../docs/artifacts/README.md).

### Added

- **User guide, acceptance and live check.** The guide explains set-up, every setting and error code, what stays open and how to remove the plugin. The acceptance list names a test for each requirement and threat, and says which have none. `scripts/measure.js` measures size and speed.
- **Browser tests, in a DSH profile of their own.** Linux only and off by default. `setup/tests-profile.patch.yml` makes the profile: no shell, file or web tool, Sessions and storage apart from the usual DSH. New settings `browser.allowedPorts`, `browser.allowedHosts`, `browser.testFolder` and `browser.executable`; a wrong entry is left out with a note and never opens more.
- **Guard.** Registered first at every start. In the test profile only `artifact`, `skill`, questions to the user and 22 browser tools may run, for every caller, without file names, paths and other addresses than `http` and `https`, and only for a Session in the test folder. In every other profile the tools of the browser provider are denied.
- **Start script of the browser.** It keeps the sandbox of Chromium, drops the flags that loosen it, sends all traffic to the filter of the plugin and refuses when its DSH process is gone. Each start checks the browser once, in a process group of its own that ends with it, and says why it cannot be used: no sandbox, a missing library, too slow, or a refusal of the script itself.
- **Tool `artifact` in the test profile.** `preview` gives an artifact of the own folder to the test browser. `report` keeps the result of a test as an artifact with steps, evidence, console errors and pictures; a step that passed needs evidence, and an agent cannot change a report afterwards. The skill `test-web-app` says how to test.
- **Tab.** It shows the state of the browser part with the next step, what a test may open, and the last addresses that were refused.
- **Page errors, host half.** A page reports uncaught errors, rejected promises, `console.error` and blocked loads to the document around it, with the lines of the source. At most 1,000 messages for each view, each at most 2,048 characters. The outer document passes them on only from the page's own frame and only to a page of the same address.
- **Page errors, in the tab.** The tab counts the errors of the open page. "Review errors" shows the exact text, marked as data of the page, and "Add to message" puts it into the message box, or "Copy" copies it when the box is not free. The plugin sends nothing. Hidden characters, look-alike marks and chat-role words in the text are made harmless.
- **Compare.** Two versions are compared by the lines of their source, with a few equal lines around each change. The tab says when only the line ends differ. Above 20,000 lines or 2 MiB together, both texts are shown without marks.
- **Libraries.** An artifact can name a library of the shelf, which is put into the page without any request. The first one is Chart.js 4.6.4 (MIT), with its licence texts. A file whose SHA-256 is not the one of the manifest is never used.
- **Images.** An artifact can take PNG, JPEG, WebP and GIF files of the workspace, each at most 5 MiB, and refer to them as `asset:<name>`. Links, paths that leave the workspace and files of another type are refused. The bytes are copied into the version, and page and images together have the limit of one version. An update can replace an image but not remove one. A page reports the names of images that it does not have.
- **Skill `write-artifact`.** Advice for the agent: what works in a page without network, charts, images, narrow screens, and how to repair errors.
- **Package.** Bundle files, checks of the documents and of the code (only named files may use the file system or open a port, and none may start a program).
- **Contracts.** Settings with their ranges, error codes, the shape of a stored artifact, and stand-ins of the DSH services of 0.2.2-rc.5 and 0.4.0-rc.2 for tests. The browser and computer parts are off by default.
- **Store.** Artifacts and their versions as private files in the DSH data folder: create, update on a base version, restore, delete, read and list. A stop in the middle of a write leaves the old version or no artifact. Two DSH processes share one write lock, and a write or cleanup that was suspended and lost it can neither overwrite nor remove a version of the other one. A full store refuses and deletes nothing.
- **Tool `artifact`.** An agent creates, updates, reads and lists the artifacts of its own workspace, and sees no others. An update names its base version and gives exact replacements, the whole page or a title. Text that it reads back is marked as data, also in the value that a program gets. A new title with hidden characters is refused. When another plugin already has a tool of that name, this part stays off and says so.
- **Page document.** A page stands in an inner frame without network, storage or the login of DSH, below a line that it cannot cover. Route and download give the same bytes, and no other site can frame the route.
- **Routes.** Status, change number, list, versions, page, source, download, restore and delete, behind the login of DSH. Restore and delete also need an `Origin` header of DSH itself.
