# Content map

The public WordPress pages and rendered contact FAQ supplied the text. No private WordPress content or old plugin code was migrated.

| Route | Implementation |
| --- | --- |
| `/` | Camp introduction, social and donation links, three entry points, FAQ, and one 2027 registration status notice. |
| `/skydiving/` | Published requirements and FAQ. `#general-requirements` is a stable target. FAQ answers start open. |
| `/fireflies/` | Published observation ride information and practical requirements. Confirm staging location and days before the 2027 season. |
| `/camping/` | Published Camping FAQ, open by default. The obsolete registration status and application link are omitted. |
| `/contact/` | Existing FAQ and separate interest link, followed by a deliberately disabled contact preview. |
| `/rules/` | Published rules preserved. |
| `/privacy/` | Adapts the original policy for the static preview: site scope, cookies and hosting logs, external services, and privacy requests. Omits WordPress features that are no longer present. |
| `/cookie-policy/`, `/privacy-tools/` | Compatibility links to Privacy Policy; omit obsolete WordPress controls and policy boilerplate. |
| `/updates/` | Removed; expected 404. |

## Design and assets

- The old WordPress theme and logo are not used. The browser favicon uses the supplied Burning Sky emblem, cropped to its visible bounds and exported as transparent 32px and 64px PNGs.
- `docs/assets/images/{parachute,plane,tent}.svg` are new navigation illustrations made for this site. `docs/assets/images/burning-sky-banner.jpg` is the 1000 × 556 skydiver photo used as the live WordPress homepage banner. The photographer confirmed ownership and requested its reuse here. Optional metadata was removed without re-encoding the photo. See [RIGHTS.md](RIGHTS.md) for reuse terms.
- The homepage is the source of current registration status: not yet open for 2027. Historical location, fee, and rules wording is preserved for seasonal review. The original Skydiving FAQ and Rules differ on landing guidance; have the camp approve a correction before launch.

## Copy needed before publication

- Preserve the camp’s published wording outside the Privacy Policy. If another section would benefit from new text, flag it for the camp rather than drafting filler. Keep the homepage subtitle exactly “A Burning Man Camp of Skydivers”.
- Before launch, update the Privacy Policy to reflect the actual static host and its logging, contact and bot-protection providers, storage and retention (including legacy submissions), and a working privacy request route. Do not restore boilerplate about WordPress comments, user accounts, or uploads.
- Before launch: reconcile the location references in the Home FAQ (2026), Contact FAQ (2025), and Fireflies ride instructions. Confirm current ride logistics and resolve the landing-guidance discrepancy above. Leave all other page copy unchanged unless the camp provides edits.
