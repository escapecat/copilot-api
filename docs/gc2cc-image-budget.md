# gc2cc historical-image request budget

The maintained `gc2cc/stable` line tracks reviewed upstream releases (currently
`v2.10.1`). Builds have their own `-gc2cc.N` version and versioned GitHub
release tarballs with SHA-256 digests; the release workflow never replaces
existing assets or publishes into the upstream npm namespace. This policy does
not assert that GitHub has enabled server-side release immutability.

Starting with `2.10.1-gc2cc.3`, packages bundle all direct and transitive runtime
dependencies after testing the installed consumer lock. Publication then installs
the actual tarball globally with an empty private cache, offline mode, and an
unreachable registry, and compares every installed runtime node against the lock.
Platform-specific packages, native binaries and install lifecycles require manual
review rather than being silently published as portable. The tarball SHA-256
therefore covers the delivered runtime dependency bytes, not just version ranges.

Revision `.2` included a shrinkwrap but did not bundle dependencies; actual npm10
global consumption demonstrated dependency drift despite the publisher's npm-ci
test. It does not provide the `.3` delivery guarantee. Previously published `.1`
and `.2` assets are never replaced.

Publication has separate validation/build and publish jobs. Before any release
write, the exact tested tgz, digest and source/version/original-run manifest are
saved in an immutable Actions artifact retained for seven days (64MiB bound).
Same-version reconciliation may retry only the sole failed publish job of an
original successful build, once after recording a durable recovery intent.
Existing assets are downloaded and checked against the original bytes; only
missing assets may be uploaded. Unknown/mismatched assets or missing/expired
receipts require an owner, never a rebuild or overwrite of the same version.
Complete legacy `.3` publication is read-only recognized by its successful
source run and matching downloaded assets; incomplete legacy publication has
no recoverable tested bundle and is held for investigation.

## Incident and contract

On 2026-09-10 the Mori-UX native session retained 50 user images. One new
screenshot raised that to 51. Copilot returned HTTP 400 for exceeding 50 images;
later text-only requests failed with the same retained images. The session had
14 compactions; the last replacement history still contained 44 user images.
Compaction and per-image byte-size placeholders therefore do not enforce the
image-count boundary. The model catalog's `max_prompt_images=1` also disagrees
with the observed accepted requests and is not used as this route's count limit.

The Copilot Responses service applies one deterministic, copy-on-write budget
before HTTP or WebSocket forwarding. It counts message images (including URL
and file-ID inputs) and custom/function tool-result images. Above 50, only the
oldest image blocks preceding the most recent user message become explicit
text omission markers. All current-turn inputs and tool results, original text,
item/call identities, encrypted context, and caller-owned history remain intact.
No image bytes or session files are deleted. Logging records only the omitted
count. This is not a general limit imposed on other providers or model routes.

If the current turn itself exceeds the limit, or no user boundary can be
established, the request fails locally with a specific 400 before opening an
upstream transport; it does not silently remove fresh evidence or retry execution.
Opaque server-side history and unsupported tool-output shapes cannot be rewritten
safely and remain outside this projection. Older images needed again must be
explicitly reattached; the model is told not to infer omitted image contents.

Tests protect 0/49/50/51 boundaries, text-only follow-up, current-turn overflow,
tool pairing, file IDs, non-mutation, deterministic replay, and the actual HTTP
request body. A new versioned package is required for each deployed change.
