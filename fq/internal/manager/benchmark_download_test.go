package manager

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
)

func TestMeasureBenchmarkDownloadUsesParallelRanges(t *testing.T) {
	payload := bytes.Repeat([]byte("x"), 800000)
	var rangeRequests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.TrimPrefix(r.Header.Get("Range"), "bytes="), "-")
		if len(parts) != 2 {
			http.Error(w, "missing range", http.StatusRequestedRangeNotSatisfiable)
			return
		}
		rangeRequests.Add(1)
		start, startErr := strconv.Atoi(parts[0])
		end, endErr := strconv.Atoi(parts[1])
		if startErr != nil || endErr != nil || start < 0 || end < start || end >= len(payload) {
			http.Error(w, "invalid range", http.StatusRequestedRangeNotSatisfiable)
			return
		}
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(payload)))
		w.Header().Set("Content-Length", strconv.Itoa(end-start+1))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(payload[start : end+1])
	}))
	defer server.Close()

	average, peak, err := measureBenchmarkDownload(context.Background(), server.Client(), server.URL, int64(len(payload)))
	if err != nil { t.Fatal(err) }
	if average <= 0 || peak != average { t.Fatalf("unexpected speeds: average=%f peak=%f", average, peak) }
	// One 0-0 preflight plus eight parallel byte ranges.
	if got := rangeRequests.Load(); got != 9 { t.Fatalf("range requests = %d, want 9", got) }
}

func TestMeasureBenchmarkDownloadFallsBackWithoutRangeSupport(t *testing.T) {
	payload := bytes.Repeat([]byte("y"), 1000000)
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		_, _ = w.Write(payload)
	}))
	defer server.Close()

	average, peak, err := measureBenchmarkDownload(context.Background(), server.Client(), server.URL, int64(len(payload)))
	if err != nil { t.Fatal(err) }
	if average <= 0 || peak != average { t.Fatalf("unexpected speeds: average=%f peak=%f", average, peak) }
	if got := requests.Load(); got != 2 { t.Fatalf("requests = %d, want preflight + fallback", got) }
}
