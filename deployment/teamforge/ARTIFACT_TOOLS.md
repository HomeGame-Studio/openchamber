# Channel artifact tools

## Ownership

`lib/artifact-tools.mjs` provisions Python libraries for files generated inside a
Teamforge channel. The runtime calls `provisionArtifactTools(sandbox)` on launch
and reopen. It returns `{ version, python }`, where `python` is
`/opt/teamforge/artifact-tools/teamforge-python`. Agents run this executable as `builder`:

```sh
/opt/teamforge/artifact-tools/teamforge-python /vercel/sandbox/build_report.py
```

The toolkit provides python-pptx (PPTX), python-docx (DOCX), openpyxl (XLSX),
ReportLab (PDF), and Pillow (PNG, JPEG, WebP, GIF, TIFF, BMP and ICO). Python's
standard library provides CSV, SVG/XML, text, JSON, HTML and ZIP. Scripts create
actual files under `/vercel/sandbox/outputs`, avoid overwriting existing files,
then reopen/validate the result before sharing an absolute workspace Markdown
link. The native file viewer provides Download; direct downloads use the
authenticated `/api/fs/raw` endpoint with `download=true`.

Native AI image generation is configured separately. Pillow draws, edits and
encodes images; it does not provide a generative image model. DOCX and XLSX are
importable files. Creating Google documents requires a separate authorized
Google integration. Downloadability does not imply native previews for every
format, spreadsheet formula calculation, or conversion between arbitrary Office
documents and PDF.

## Invariants

- The toolkit uses root-owned releases under `/opt/teamforge/artifact-tools`.
  The executable is a root-owned wrapper invoking `current/bin/python`. Global Python, existing
  agent processes, network transforms and repository dependencies are unchanged.
- Installation runs a fixed script as root, with isolated Python and a fresh,
  explicit child-process environment. Agent code never executes as root. Package
  imports and exact versions are checked as `builder` before publication.
- `artifact-tools.lock` pins every dependency and permitted wheel SHA256 from
  PyPI. Installation requires hashes, refuses source distributions, ignores pip
  configuration, and uses HTTPS PyPI. Supported hosts are Linux x86_64 with
  CPython 3.11–3.14 and venv/ensurepip available.
- A process-held lock serializes installation. Readiness follows validation;
  `current` changes atomically. Failed installs preserve the preceding release.
  Only marked, unpublished incomplete releases are removed on retry. Unrelated
  directories and executable files are refused, never overwritten.
- SDK errors and installer logs are not returned to clients. Failures return a
  503 with retry guidance and installation prerequisites. No credentials are
  read from the cloud environment or placed in files.

## Decisions

### Why a versioned venv instead of global pip

Each lock and installer revision gets its own release. An interrupted upgrade
cannot replace a working environment, and agents cannot modify shared tools.
Old releases stay available for an already-running Python process.

### Why wheels and recorded hashes instead of source builds

The cloud image has no compiler requirement, and installation uses the reviewed
wheel bytes. A dependency update must refresh its version and wheel hashes from
the version-specific `https://pypi.org/pypi/<package>/<version>/json` metadata and
pass the live format checks. No package's setup script runs during provisioning.

### Why a wrapper for the advertised executable

A Python symlink outside its venv loses the adjacent `pyvenv.cfg` lookup and
cannot import installed packages. The wrapper executes the path inside the venv.
It lives under `/opt/teamforge` because `/usr/local/bin` on the cloud image is
owned by the SDK's unprivileged user.

## Verification

```sh
node --test deployment/teamforge/test/artifact-tools.test.mjs
TEAMFORGE_ARTIFACT_PYTHON=/opt/teamforge/artifact-tools/teamforge-python node --test deployment/teamforge/test/artifact-tools.test.mjs
```

The first command covers publication, preservation on install/import failure,
idempotence, interrupted-install recovery, directory permissions and sanitized
errors. The optional environment variable enables the real format fixture when
an installed toolkit exists locally. In the cloud, run the fixture as builder:

```sh
/opt/teamforge/artifact-tools/teamforge-python -I artifact-tools-roundtrip.py /vercel/sandbox
```

The fixture reopens Office files, checks ZIP members/CRC, validates PDF xref/page
structure, decodes all raster images, parses SVG/CSV/JSON/HTML and rereads text.
It removes its unique temporary directory. `--keep` retains that directory only
for an operator's authenticated-download test; the caller then owns cleanup.
