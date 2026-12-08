package migrate

import "testing"

// skipHeapBoundUnderRace skips a test that asserts a live-heap bound. The race detector instruments every allocation and
// inflates heap use well past the limits these tests measure, so under -race the number says nothing about the code. The
// same tests still run, with the same limits, in the normal (non-race) build.
func skipHeapBoundUnderRace(t *testing.T) {
	t.Helper()
	if raceEnabled {
		t.Skip("heap bounds are not meaningful under the race detector")
	}
}
