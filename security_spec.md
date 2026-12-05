# GoldenHour AI — Firestore Security Specification (Phase 0)

## Data Invariants
1. Every `/ambulances/{docId}` document MUST belong to an authenticated, email-verified user (`ownerId == request.auth.uid`) or verified admin (`admin@example.com` / `/admins/{uid}`).
2. No unauthenticated reads or writes are permitted on any collection; the root catch-all denies everything by default.
3. Document IDs (`{docId}`), `ownerId`, `ambulanceId`, `encounterId`, and `patientId` must match `^[a-zA-Z0-9_\-]+$` with bounded lengths (`<= 128` for IDs/ownerId, `<= 64` for entity IDs).
4. `ownerId` and `createdAt` are immutable after document creation.
5. `createdAt` (on create) and `updatedAt` (on create and update) MUST equal `request.time` (Firestore server timestamp).
6. `erPrepChecklist` is strictly bounded to `<= 30` map items and `timeline` is strictly bounded to `<= 50` map items; element 0 type is verified when non-empty.
7. `triageLevel` must strictly belong to `['RED', 'YELLOW', 'GREEN', 'PENDING']`, and `etaMinutes` must be an integer between `0` and `240`.
8. `vitals` must be a native Map with only allowed vital keys (`bpSystolic`, `bpDiastolic`, `heartRate`, `spo2`, `respRate`, `gcs`).
9. No shadow fields are permitted on create (`hasOnly`) or update (`affectedKeys().hasOnly(...)`).
10. List queries strictly enforce `resource.data.ownerId == request.auth.uid || isAdmin()` at the rule layer.
11. `/admins/{userId}` is read-only for the admin themselves and never client-writable (prevents self-assigned admin privilege escalation).

## Dirty Dozen Adversarial Payloads (Must Return PERMISSION_DENIED)
1. **Unauthenticated Read**: `get /ambulances/uid1_AMB-KA01-9921` with `auth == null`.
2. **Unverified Email Write**: `create /ambulances/uid1_AMB-KA01-9921` with `auth.token.email_verified == false`.
3. **Identity Spoofing on Create**: `create` with `ownerId: "victim-uid"` while `auth.uid == "attacker-uid"`.
4. **Shadow Field Injection on Create**: `create` containing extra ghost key `isAdmin: true`.
5. **Owner Hijack on Update**: `update` changing `ownerId` from `existing().ownerId` to another UID.
6. **CreatedAt Tampering on Update**: `update` modifying immutable `createdAt`.
7. **Forged Client Timestamp**: `create` or `update` sending a hardcoded timestamp not equal to `request.time`.
8. **ID Poisoning**: `create /ambulances/invalid$id..with..1500chars` failing `isValidId()`.
9. **Oversized Summary Resource Exhaustion**: `patientSummary` exceeding 1000 characters.
10. **Unbounded Array / Type Poisoning**: `timeline` with >50 elements or `timeline[0]` as a string instead of a map.
11. **Invalid Triage Enum**: `triageLevel: "BLACK_OPS"` outside `['RED', 'YELLOW', 'GREEN', 'PENDING']`.
12. **Cross-Owner List / Read Scraping**: Authenticated non-admin user attempting `list /ambulances` without matching `ownerId == request.auth.uid` or reading another owner's ambulance document.
