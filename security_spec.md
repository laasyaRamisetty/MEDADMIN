# MEDADMIN AI — Firestore Security Specification

## 1. Data Invariants
1. **Identity Isolation**: Every user profile (`/users/{userId}`), operational hospital record (`patients`, `appointments`, `doctors`, `bills`, `medicines`, `labOrders`, `beds`, `staff`, `medicalRecords`, `auditLogs`), and AI chat session (`chatSessions/{sessionId}`) MUST carry an immutable `ownerId` matching `request.auth.uid` (unless verified Admin).
2. **Public Submission Containment**: Public visitors may create `/demoRequests/{requestId}` and `/contactEnquiries/{enquiryId}` only with strict schema validation, `status == 'new'`, `consentAccepted == true` (for demos), and server-generated `createdAt == request.time`. Only verified Admin (`email_verified == true`) may list, read, or update submissions.
3. **Self-Role Lock**: Users registering `/users/{userId}` cannot self-assign privileged roles (`super_admin`, `hospital_admin`, etc.); only `'patient'` is permitted on self-create unless the caller is the bootstrapped verified admin (`laasyaramisetty2008@gmail.com`).
4. **Master Gate Sync**: Every message in `/chatSessions/{sessionId}/messages/{messageId}` verifies the parent session exists and belongs to `request.auth.uid`.
5. **Immutable Timestamps & Keys**: `createdAt` and `ownerId` never change on update. Every update validates the incoming document via `isValid[Entity](incoming())` and checks `affectedKeys().hasOnly(...)`.
6. **Strict List Enforcement**: Zero blanket `allow list: if isSignedIn();` rules. Every `allow list` checks `resource.data.ownerId == request.auth.uid || isAdmin()`.

## 2. Adversarial Test Matrix ("Dirty Dozen")
1. Unauthenticated read of `/patients/{id}` -> DENIED
2. Authenticated non-owner reading another user's `/patients/{id}` -> DENIED
3. Self-create `/users/{uid}` with `role: "super_admin"` -> DENIED
4. Shadow update adding `isVerified: true` to `/patients/{id}` -> DENIED
5. Unverified admin email spoof (`email_verified: false`) reading `/demoRequests/{id}` -> DENIED
6. Oversized document ID (`> 128` chars) or invalid chars -> DENIED
7. Client-forged `createdAt` timestamp not equal to `request.time` -> DENIED
8. Cross-user write into `/chatSessions/{otherSessionId}/messages/{msgId}` -> DENIED
9. Public visitor listing `/demoRequests` -> DENIED
10. Modifying immutable `ownerId` on `/appointments/{id}` -> DENIED
11. Negative `stockQty` or oversized string on `/medicines/{id}` -> DENIED
12. Unbounded `requiredModules` array (`> 15` items) on `/demoRequests/{id}` -> DENIED
