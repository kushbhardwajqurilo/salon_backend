# Deprecation Notice: `Branch.bufferMinutes`

## Status
**Deprecated (backward compatibility preserved)** — Do not remove without separate explicit authorization.

## Canonical Replacement
Active appointment scheduling and availability resolve turnaround buffers exclusively via `SettingsResolverService` → `resolveEffectiveAppointmentBuffer(...)` using this precedence:

1. `BranchSettings.appointmentOverrides.bufferMinutes` (explicit override; `0` is valid and preserved)
2. `OrganizationSettings.defaults.appointmentBufferMinutes` (inherited when branch override is `null`/`undefined`)
3. `SYSTEM_SETTING_DEFAULTS.appointments.bufferMinutes` (`0`)

The effective buffer is `Math.max(baseBuffer, maxServiceBuffer)` (never double-stacked).

## Remaining References
| Layer | File | Purpose |
| :--- | :--- | :--- |
| Schema | `backend/src/models/branches/branch.model.js` | Field declaration (compatibility) |
| Validation | `backend/src/validation/settings/settings.validation.js` | Accepts legacy `branch.bufferMinutes` |
| API Read/Write | `backend/src/services/settings/branchSettings.service.js` | Returns/persists legacy `branch.bufferMinutes` |
| Unused Populate | `backend/src/services/availability/staffAvailability.service.js` | Populates `bufferMinutes` (unused by scheduling) |
| Frontend Type | `frontend/src/features/settings/types/settings.types.ts` | Response DTO typing (unused by UI) |
| Migration | `backend/src/scripts/migrateAppointmentBuffers.js` | Dry-run-by-default backfill script |

## Migration Status
Hardened `migrateAppointmentBuffers.js` dry-run against `saloon_erp_test` on `2027-01-01` returned **0 eligible legacy records** (`matched=0, wouldUpdate=0, skippedExisting=0, skippedInvalid=0, failed=0`). No migration writes were required.

> **Important:** Zero migration candidates in `saloon_erp_test` does **not** prove external API consumers have stopped sending or reading `branch.bufferMinutes`.

## Removal Gates
Before removing `Branch.bufferMinutes` in a future phase:
1. Confirm no active scheduling calculation depends on the field (already true).
2. Confirm no supported frontend component reads or writes it (already true).
3. Audit external API consumers and integrations.
4. Agree on a deprecation window.
5. Add regression tests for field removal and canonical behavior.
6. Obtain explicit removal authorization.

## Rollback
Because this deprecation introduces zero runtime/schema/API behavior changes, rollback is a simple revert of the comment/documentation edits.
