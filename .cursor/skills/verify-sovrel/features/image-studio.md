# Image Studio

Image Studio is the visible gallery and generation workspace. A user must be
able to identify the active entry and data source, configure an allowed image
provider, inspect real generated items, search or select them, and verify any
download against the stored bytes.

## Sub-features

- `studio-entry` opens the Activity Bar's Image Studio view.
- `studio-empty` distinguishes an authoritative empty gallery from loading and
  failure.
- `studio-settings` validates provider, endpoint, model, and secret handling
  without returning the secret.
- `studio-controls` makes source/category controls visibly actionable or
  disabled with a reason.
- `studio-generate` sends a bounded request through the declared provider.
- `studio-history` reopens and filters actual stored items.
- `studio-download` verifies one file or a batch archive by name, order, hash,
  progress, and partial-failure recovery.

## How to get to it (user POV)

- Choose the Image Studio icon in the Activity Bar.
- Use the in-view settings control to inspect or configure the image provider.
- Use the prompt form for a generation, then refresh or search the gallery.
- Open an item preview and use its download control, or select multiple items
  for a batch action.
- Reopen the same view and read the item metadata to confirm persistence.

## Driving it with verify-sovrel

Preconditions:

- `doctor --run-id <run-id>` passes on an empty isolated Gateway.
- For generation, use a loopback OpenAI-compatible or declared provider fixture
  with a fixed tiny PNG and no paid credentials.
- For gallery/download checks, seed only files created for this run.

- **Start and open the surface.** Run the helper `doctor`, launch Edge with the
  isolated login, and call the clickable Activity handle
  `[data-activity-id="image-studio"]`. Require `[data-view="image-studio"]`,
  the **Image Studio** heading, and the authoritative empty state on a fresh
  database.
- **Inspect settings.** Click `[data-image-studio-open-settings="true"]`, save a
  loopback fixture endpoint, and confirm the rendered value is masked. Then call
  `node .cursor/skills/verify-sovrel/scripts/sovrel-verify.mjs inspect get /api/image-studio/settings --run-id <run-id> --save image-studio-settings.json`.
  The receipt must not contain the fixture secret.
- **Generate controlled content.** Submit a unique prompt to the loopback
  provider. Record the exact receiver request, predicted output hash, returned
  item count, and UI receipt. Refresh and reopen the view; the item must persist
  with the same ID and metadata.
- **Drive gallery controls.** Search with the `imageStudio.gallery.searchLabel`
  control, clear the query, open one `[data-image-studio-item]` preview, and
  exercise selection/category controls. Every control must either produce its
  documented state or show a concrete disabled reason; inert cards fail.
- **Verify download bytes.** Compare the downloaded file or archive entries with
  the four generated PNG inputs by name, order, content type, byte length, and
  SHA-256. Simulate one missing item only at the provider/file boundary and
  require visible partial-failure reporting rather than a false complete archive.
- **Capture proof.** Save screenshots at 1920x1080, 1280x720, and a narrow
  viewport, the ARIA snapshot, receiver request, download hashes, and
  read-only `/api/image-studio/history` response under the evidence directory.
- **Report gaps separately.** A controlled provider is valid V4 evidence for
  Gateway and UI behavior, not proof of a real commercial provider. Installed-app
  and real-provider checks are V5.

## Gotchas

- A pretty placeholder, cached card, or generated demo record is not a real
  stored item. Check IDs, timestamps, source, and API persistence.
- Editing or reusing prompt parameters must not overwrite a prior item.
- The API key may be write-only. Evidence records configured/masked state and
  never the submitted secret.
- Do not use paid generation or personal keys for baseline verification.
- A download button click is not byte proof. Inspect the actual output names,
  ordering, length, and hashes.
