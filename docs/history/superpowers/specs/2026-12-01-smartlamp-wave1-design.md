# SmartLamp Wave 1 Design

## Goal

Deliver an unmerged, runnable SmartLamp v2.0 PC prototype on `chy-chy123/小弟`, honoring the frozen system/protocol document and working without camera or serial hardware.

## Architecture

- Complete engineering foundation first: remove the temporary handoff file, enable unittest/pytest discovery, update runtime/test dependencies, and make the project checker validate frozen docs, backend modules, frontend JS, Python syntax, and serial enumeration.
- Split backend concerns into configuration, protocol, PID simulation, device link, gesture vision, security, and a thread-safe state hub. `create_app()` wires these components; no legacy protocol/API aliases are retained.
- Use ESP32 HTTP first, USB serial second, and an explicitly reported `demo_mode` when neither is usable. The injectable-clock simulator advances every 200ms; API snapshots and SSE expose the same frozen JSON contract.
- Keep `templates/index.html` and `static/css/smartlamp.css` unchanged. Implement native ES6 interactions, SSE with polling fallback, dirty-form protection, gesture simulation, and a DPR-aware Canvas2D telemetry chart in `static/js/smartlamp.js`.
- Add focused protocol, simulation, gesture, config, and API tests. Verify unittest/pytest/check_project, then run a camera-disabled Flask server and capture actual HTTP/SSE probe output in `HANDOFF_WAVE1.md`.

## Failure handling and security

Validate inputs without clamping; log camera/device/network failures and reflect them in state. Config writes are atomic partial merges; secrets are only updated when explicitly supplied and are never included in public snapshots or API views.

## Scope and handoff

Update `WORKSPACE_MAP.md`, commit on the current branch only, and leave merging to the project owner. Handoff includes changed files, actual verification output, backend review items, and frontend refinement items.
