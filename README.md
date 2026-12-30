# ![Logo](icon48.png) RE:new for Firefox

RE:new is a Firefox extension that adds bulk selection and relisting controls back to the Facebook Marketplace `Selling` page; since Meta is incompetent.

> **Important:** RE:new is an independent project and is not affiliated with, endorsed by, or supported by Meta or Facebook. It relies on Facebook Marketplace page structure and internal request formats, which can change without notice.

## Features

- Individual checkboxes on eligible listings in the **Your Listings**, **My Listings** and **Needs Attention** sections.
- Age badges on listings when a date is available.
- **Select All** and **Deselect All** controls.
- **Select listings older than** control with adjustable age threshold.
- Preserves listing details, pricing, photos, videos, supported shipping settings, and other supported Marketplace attributes.
- Light and dark UI themes designed to follow Facebook Marketplace settings.
- **Delete & Relist** for one flagged duplicate at a time.
- RE:new saves and verifies a **local backup** before deleting the original. If creation fails, you can download the backup as a ZIP and use **Retry Creation** when available.

## Using RE:new

<p align="center">
   <img src="UI.png" alt="User Interface" width="300">
</p>

1. Install or load RE:new in Firefox.
2. Sign in to Facebook normally.
3. Open Facebook Marketplace.
4. Navigate to **Selling** → **Your listings**.
5. Wait for RE:new to scan the active listings.
6. Select listings using one of the available methods:
   - Click the selector on an individual listing.
   - Click **Select All**.
   - Set an age threshold under **SELECT LISTINGS OLDER THAN** and click **Select**.
7. Click **Relist Selected**.
8. Review the titles and confirm. RE:new deletes each original and verifies its removal before creating its replacement. If creation fails, the original is not automatically restored.
9. Keep the Marketplace tab open while the operation is running.

### Relisting “Needs Attention” Items

Use the checkbox on an eligible **Needs Attention** card to include it in **Relist Selected**.

For Facebook’s warning “This looks like a duplicate so we didn’t post it. Delete it and try again.” choose **Delete & Relist** directly on the card. Check the title before confirming. This action processes only that card, even if you selected other listings. **Select All** and age-based selection skip flagged duplicates.

### Retry Skipped Listings

If a listing fails a check, video upload, or backup before RE:new sends its deletion request, RE:new skips that listing and continues with the others. For a batch with skipped listings, **Relisting Completed with Errors** shows the results in selection order. For a single skipped listing, **Relisting Stopped** offers the same retry option.

- Choose **Retry Failed** to review and confirm just the skipped listings. RE:new runs the checks again and leaves completed replacements alone.
- Choose **Reload Page** to refresh Selling and clear the selection. Press **Escape** to close the summary and keep eligible skipped listings selected.

Reloading preserves the saved backup and recovery checkpoint without repeating any listing action. RE:new never retries a skipped listing automatically.

### Relisting Failures

RE:new stops the batch if the seller session or lock changes, you leave the Selling page, Facebook requests a pause, or a shared check such as the inventory scan fails. An unresolved recovery record also blocks further relisting.

- **Save a Copy**: Close the stopped dialog and choose **Download Backup** in the RE:new panel. The ZIP contains `listing.txt`, `listing.json`, numbered photos in `photos/` and any saved video in `video/`. The files come from the saved backup. Downloading leaves the backup and retry state intact. Keep the ZIP private because it includes location coordinates and original media.
- **Unconfirmed Listing Creation**: Check Selling and Needs Attention first. Facebook may have created the replacement even if RE:new received no confirmation. If you find no replacement, select **Retry Creation** in **Relisting Stopped** or in the RE:new panel after refreshing Selling with the same seller account. RE:new scans every Selling page before uploading the saved media and again just before submitting the replacement.
- **Unconfirmed Listing Deletion**: Choose **Verify Removal** in the panel. This checks the original ID without deleting anything. If removal is confirmed, review the saved title and choose **Retry Creation** only if you find no existing replacement.
- **Replacement ID Recorded**: Choose **Verify Listing** to recheck the existing replacement without creating or deleting a listing. If Facebook assigned new photo IDs, RE:new compares the images in order with your saved photos. It also checks that the replacement is active and the original is absent.
- **Delete an Unneeded Backup**: Choose **Discard Backup**, review the original and replacement status, then choose **I Reviewed Marketplace**. This permanently erases the saved details and media and clears the alert. Choose **Cancel** to keep the backup. Starting another relist with an unresolved operation also opens this review.

Because RE:new depends on Facebook's internal Marketplace behavior, test a new release with a single listing before processing a large batch.

## Firefox Installation

RE:new is distributed directly from this repository as a Mozilla-signed Firefox `.xpi` package rather than through the Firefox Add-ons store.

Release builds are stored in:

```text
dist/
```

For example:

```text
dist/REnew-firefox-v1.0.0.xpi
```

### Install a Release Build

1. Download the latest `.xpi` file from the repository's `dist/` directory.
2. Open Firefox and navigate to `about:addons`.
3. Click the gear icon in the Add-ons Manager.
4. Select **Install Add-on From File…**
5. Select the downloaded RE:new `.xpi` file.
6. Confirm the installation when Firefox prompts you.
7. Open or refresh the Facebook Marketplace **Selling** page.  
   (If the UI does not appear, check that [permissions](#permissions) are enabled.)

The release `.xpi` is signed by Mozilla for unlisted distribution, so it can be installed persistently in a normal Firefox release without publishing RE:new in the Firefox Add-ons store.

Installed release builds remain installed after Firefox is restarted.

## Permissions

RE:new requests `tabs`, `scripting`, `storage`, and `cookies`.

RE:new uses the `cookies` permission to open tabs in the same Firefox container. It does not read or change cookie values.

Runtime host access is limited to:

```text
https://www.facebook.com/*
https://web.facebook.com/*
https://*.fbcdn.net/*
```

These permissions allow the extension to interact with Facebook Marketplace, preserve listing information during the refresh process, maintain local extension state, and work with Facebook-hosted media.

If the extension does not show up on the `Selling` page, check the extension's permissions in the Firefox `about:addons` section:

<p align="center">
   <img src="permissions.png" alt="Permissions" width="500">
</p>

## Privacy

RE:new does not send usage data to analytics services, telemetry collectors, Sentry, advertising systems, or other third-party reporting services.

The extension communicates only with Facebook and Facebook CDN hosts as required to perform Facebook Marketplace operations. This information is used only to provide the Marketplace relisting functionality and is not transmitted to an independent RE:new analytics, telemetry, or logging service.

As part of the relisting workflow, RE:new handles the following categories of data:

- **Authentication Information:** Facebook session and authentication data required to perform Marketplace requests, including the Facebook user ID and session tokens used for GraphQL and media operations.
- **Personally Identifying Information:** Facebook account and Marketplace identifiers, such as the Facebook user ID, Marketplace ID, and listing IDs associated with the user's account.
- **Location Information:** The latitude and longitude associated with a Marketplace listing so that the listing's existing location can be preserved when it is recreated. RE:new does not use the browser Geolocation API or independently track the device's physical location.
- **Website Content:** Marketplace listing data required to recreate a listing, including title, description, price, category, photos, videos, attributes, shipping information, and other listing fields provided by Facebook.
- **Website Activity:** Marketplace operations initiated through RE:new, including reading selected listings, removing original listings, creating replacement listings, and downloading or uploading listing media as required by the relisting process.

RE:new keeps session tokens and selected listing IDs in memory. It stores the following data locally in your Firefox profile.

- Firefox extension storage holds the toolbox’s expanded or collapsed state and a seller-specific recovery checkpoint, including the last stage and known listing IDs.
- IndexedDB holds the listing backup, including listing details, location, photos and any saved video. The backup excludes session tokens and signed media URLs.

If deletion may have started, the backup has no scheduled expiry. RE:new clears it after verified completion or confirmed discard. Removing the extension or clearing its storage can erase the backup. Downloaded ZIPs remain on your device until you delete them.

Diagnostic messages may be written to the browser developer console for troubleshooting. RE:new does not transmit those console messages to an external logging service.

## Compatibility

RE:new currently targets Firefox Manifest V3 and requires:

```text
Firefox 142 or newer
```

Facebook does not provide a stable public API for the relisting workflow used by this extension. Marketplace markup, GraphQL document IDs, media upload behavior, and request structures can change independently of RE:new.

## License

RE:new is licensed under the [Mozilla Public License 2.0](LICENSE).

See `LICENSE` for the complete license text.
