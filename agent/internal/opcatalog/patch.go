package opcatalog

import _ "embed"

// patchCheckScript is the hub's wrapHostExec(buildCheckScript(), { deadlineSec: 100, killSec: 5 }) (apps/hub-api
// src/server-ops/patch-script.ts), byte for byte: the read-only OS update check in the host's namespaces. The hub's test fails when its
// builder no longer makes exactly this file, so the two cannot drift apart.
//
//go:embed scripts/patch-check.sh
var patchCheckScript string
