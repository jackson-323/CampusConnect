# Accommodation setup

## Firestore

The Accommodation module uses:

- `accommodations` for structured listings and moderation status.
- `savedAccommodations/{uid}/items` for each student's saved listing IDs.
- `viewingRequests` for requests visible to the requesting student, the listing owner, and authorized listing administrators.
- `accommodationReports` for reports and their review status.
- The existing `hostels` collection is still read and managed under its existing rules for backward compatibility. Old records are not deleted or migrated automatically.

The rules restrict listing reads to approved records, their owners, and users authorized to manage marketplace listings. Listing owners cannot set verification status. Changes to listing content return an approved listing to pending review. Administrator actions in this module use the existing `manageMarketplaceListings` permission.

Hostel listing access is granted through `hostelOwnerAssignments/{uid}`. The document must identify an existing UID-keyed Campus Connect profile and have `status: "active"`. Only the Platform Owner may create, suspend, restore, revoke, or remove assignments. There is no in-app owner-assignment screen; use a controlled, audited Firebase Console/Admin SDK workflow until one is implemented. Do not grant access by changing a student profile role.

`firestore.indexes.json` contains the compound indexes used by discovery, moderation, owner listings, requests, and reports. Creating indexes or deploying rules is a separate Firebase operation; this implementation does not deploy them.

## Cloudinary media uploads

Set these public Vite configuration values in the local `.env` file or the deployment environment:

```dotenv
VITE_CLOUDINARY_CLOUD_NAME=
VITE_CLOUDINARY_IMAGE_PRESET=
VITE_CLOUDINARY_VIDEO_PRESET=
```

No Cloudinary preset or credential is included in this repository. Uploads stay unavailable until the cloud name and both preset names are configured. Before setting them, create separate **unsigned upload presets** in the Cloudinary console with these restrictions:

- Scope each preset to a dedicated Accommodation folder; do not allow the caller to choose folders, public IDs, transformations, or notification URLs.
- For images, allow only WebP, JPEG, and PNG, cap each upload at 5 MB, and disable overwrite.
- For video, allow only MP4, WebM, and QuickTime, cap each upload at 50 MB, and disable overwrite.
- Do not add unrestricted eager transformations or other upload capabilities. Keep the image and video presets separate.
- Verify the saved preset settings in the Cloudinary console before configuring the public preset names in the Vite environment.

The browser sends only the file and preset name, performs matching format/size checks, compresses images, and checks video duration. Those browser checks are bypassable; in particular, the 30-second video limit is not enforceable by this client alone. Unsigned presets are public endpoints, so preset restrictions reduce exposure but do not prevent abuse or enforce per-user quotas. Treat uploads as not production-ready until the actual Cloudinary presets have been reviewed and tested. If anonymous uploads are not acceptable, do not configure unsigned presets; a trusted signing service and stronger server-side validation are required.

Never put a Cloudinary API secret or signing credential in a `VITE_` variable or browser code. The cloud name and unsigned preset names are public browser configuration, not secrets. This Spark-compatible app has no trusted server to sign uploads or delete remote assets. Firestore stores only delivery URLs and public IDs, never file bytes. Removing media from a listing removes its Firestore reference; it does not delete the Cloudinary asset.

## Walking routes

Walking directions use the OpenRouteService `foot-walking` API. Set a restricted, client-appropriate `VITE_ORS_API_KEY` locally, then restart Vite. Any `VITE_` value is included in the browser build; never put a private or unrestricted credential there. Restrict the key to the required API and monitor its use in the ORS account. Do not use a paid key or exceed the plan's current quota.

Routes are requested on demand and recalculated when the selected destination changes. A newer request cancels an older one. Successful results are cached in browser memory and local storage for seven days. The UI labels straight-line distance separately and only displays walking distance/time returned by the routing provider. Requests time out after 15 seconds; provider quota/rate-limit responses are reported, and no walking estimate is invented when routing is unavailable or no key is configured.

ORS quotas depend on the current account plan and can change. Check the current limits in the ORS account dashboard before use; they are not hard-coded as a project guarantee.

The map includes the Maseno University campus centre and Siriba Gate as destinations. Listings must be geocoded accurately by their owners; map markers and routes cannot compensate for incorrect coordinates.

## Legacy GIS and announcement data

The historical `472316e` application and rules show:

- GIS Data Hub was a navigation/UI entry, not a Firestore-backed module. It had no dedicated collection, collection rule, or custom index. The app's `hostels`, user/profile data, and map/geospatial utilities are shared or used by Accommodation and must be retained. The ArcGIS imagery tile layer is map presentation, not a GIS data collection.
- Announcements used the `/announcements/{announcementId}` collection. Signed-in users could read/list; creation, updates, and deletion were gated by the old `admin: true` custom claim. The former app queried/managed that same collection. The historical repository had no custom Firestore index manifest for it.
- The retired `managePlatformAnnouncements` string can remain in existing `adminAssignments.permissions` or audit history. It is not a separate collection. The current rules/tests support the Platform Owner removing it from an assignment; historical audit values are retained.

The current rules no longer grant access to `/announcements`; unmatched paths are denied. No production collection was inspected or deleted. Before any cleanup, an authorized maintainer must export and review `/announcements`, check retention requirements/references, and approve a separate migration. Delete only confirmed announcement documents, never shared profiles, hostels, messages, connections, or authentication records. No GIS-specific Firestore cleanup is identified by the historical code.

No production data was read, exported, modified, or deleted as part of this local implementation. GIS map/geospatial functionality remains available to Accommodation.

No deployment was performed. Review the rules, indexes, environment variables, and any production announcement data before separately approving a Firebase deployment.
