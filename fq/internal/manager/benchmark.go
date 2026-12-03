package manager

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type BenchRequest struct {
	Config         map[string]any `json:"config"`
	LatencyURL     string         `json:"latencyUrl"`
	DownloadURL    string         `json:"downloadUrl"`
	DownloadBytes  int64          `json:"downloadBytes"`
	TimeoutMS      int            `json:"timeoutMs"`
	SpeedTimeoutMS int            `json:"speedTimeoutMs"`
	Speed          bool           `json:"speed"`
}

func benchmarkDownloadSingle(ctx context.Context, client *http.Client, rawURL string, maxBytes int64) (float64, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil { return 0, err }
	request.Header.Set("Range", fmt.Sprintf("bytes=0-%d", maxBytes-1))
	started := time.Now()
	response, err := client.Do(request)
	if err != nil { return 0, err }
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK && response.StatusCode != http.StatusPartialContent {
		return 0, fmt.Errorf("download HTTP %d", response.StatusCode)
	}
	count, err := io.Copy(io.Discard, io.LimitReader(response.Body, maxBytes))
	if err != nil { return 0, err }
	elapsed := time.Since(started).Seconds()
	if count < 100000 || elapsed <= 0 { return 0, fmt.Errorf("download too small: %d", count) }
	return float64(count) / elapsed / 1000000, nil
}

// measureBenchmarkDownload validates byte-range support before opening up to
// eight independent HTTP connections. It falls back to one capped stream when
// the static-file host does not support Range requests.
func measureBenchmarkDownload(ctx context.Context, client *http.Client, rawURL string, maxBytes int64) (averageMBps, peakMBps float64, err error) {
	probe, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil { return 0, 0, err }
	probe.Header.Set("Range", "bytes=0-0")
	probeResponse, err := client.Do(probe)
	if err != nil { return 0, 0, err }
	rangeSupported := probeResponse.StatusCode == http.StatusPartialContent
	if rangeSupported {
		read, readErr := io.CopyN(io.Discard, probeResponse.Body, 1)
		rangeSupported = read == 1 && readErr == nil
	}
	_ = probeResponse.Body.Close()
	if !rangeSupported {
		averageMBps, err = benchmarkDownloadSingle(ctx, client, rawURL, maxBytes)
		return averageMBps, averageMBps, err
	}

	connections := int(maxBytes / 100000)
	if connections > 8 { connections = 8 }
	if connections < 1 { connections = 1 }
	downloadCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	var wait sync.WaitGroup
	var mu sync.Mutex
	var transferred int64
	var firstErr error
	fail := func(cause error) {
		mu.Lock()
		if firstErr == nil {
			firstErr = cause
			cancel()
		}
		mu.Unlock()
	}
	started := time.Now()
	for index := 0; index < connections; index++ {
		startByte := int64(index) * maxBytes / int64(connections)
		endByte := int64(index+1) * maxBytes / int64(connections) - 1
		expected := endByte - startByte + 1
		wait.Add(1)
		go func(startByte, endByte, expected int64) {
			defer wait.Done()
			request, requestErr := http.NewRequestWithContext(downloadCtx, http.MethodGet, rawURL, nil)
			if requestErr != nil { fail(requestErr); return }
			request.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", startByte, endByte))
			response, requestErr := client.Do(request)
			if requestErr != nil { fail(requestErr); return }
			if response.StatusCode != http.StatusPartialContent {
				_ = response.Body.Close()
				fail(fmt.Errorf("range download HTTP %d", response.StatusCode))
				return
			}
			count, copyErr := io.Copy(io.Discard, io.LimitReader(response.Body, expected))
			_ = response.Body.Close()
			if copyErr != nil { fail(copyErr); return }
			if count != expected {
				fail(fmt.Errorf("range download incomplete: got %d bytes, want %d", count, expected))
				return
			}
			mu.Lock()
			transferred += count
			mu.Unlock()
		}(startByte, endByte, expected)
	}
	wait.Wait()
	if firstErr != nil { return 0, 0, firstErr }
	elapsed := time.Since(started).Seconds()
	if transferred < 100000 || elapsed <= 0 { return 0, 0, fmt.Errorf("download too small: %d", transferred) }
	averageMBps = float64(transferred) / elapsed / 1000000
	// The existing peak field is retained for result compatibility; the
	// parallel static-file test reports aggregate average throughput.
	return averageMBps, averageMBps, nil
}

type limitedLog struct {
	mu   sync.Mutex
	data string
}

func (l *limitedLog) Write(b []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.data += string(b)
	if len(l.data) > 12000 {
		l.data = l.data[len(l.data)-12000:]
	}
	return len(b), nil
}
func (l *limitedLog) String() string { l.mu.Lock(); defer l.mu.Unlock(); return l.data }

func (m *Manager) Benchmark(r BenchRequest) (measurement M, runErr error) {
	if r.TimeoutMS < 3000 || r.TimeoutMS > 120000 || r.DownloadBytes < 100000 || r.DownloadBytes > 100000000 {
		return nil, fmt.Errorf("invalid benchmark limits")
	}
	for _, raw := range []string{r.LatencyURL, r.DownloadURL} {
		u, e := url.Parse(raw)
		if e != nil || u.Hostname() == "" || (u.Scheme != "https" && u.Scheme != "http") {
			return nil, fmt.Errorf("invalid test URL")
		}
	}
	listener, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		return nil, e
	}
	port := listener.Addr().(*net.TCPAddr).Port
	defer listener.Close()
	r.Config["inbounds"] = []any{M{"type": "mixed", "tag": "gungun-benchmark", "listen": "127.0.0.1", "listen_port": port}}
	readiness, e := newCoreReadiness(r.Config)
	if e != nil {
		return nil, e
	}
	defer readiness.Close()
	dir, e := os.MkdirTemp("", "fq-bench-")
	if e != nil {
		return nil, e
	}
	defer os.RemoveAll(dir)
	b, e := json.Marshal(r.Config)
	if e != nil {
		return nil, e
	}
	path := filepath.Join(dir, "config.json")
	if e = os.WriteFile(path, b, 0600); e != nil {
		return nil, e
	}
	speedTimeout := r.SpeedTimeoutMS
	if speedTimeout < 10000 || speedTimeout > 300000 {
		speedTimeout = 120000
	}
	totalTimeout := r.TimeoutMS*2 + 10000
	if r.Speed {
		totalTimeout += speedTimeout
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(totalTimeout)*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(m.Bin, "sing-box"), "run", "--disable-color", "-D", dir, "-c", path)
	coreLog := &limitedLog{}
	cmd.Stdout = coreLog
	cmd.Stderr = coreLog
	_ = listener.Close()
	if e = cmd.Start(); e != nil {
		return nil, e
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		if runErr != nil && coreLog.String() != "" {
			runErr = fmt.Errorf("%w; core log: %s", runErr, coreLog.String())
		}
	}()
	endpoint := fmt.Sprintf("127.0.0.1:%d", port)
	if e = readiness.Wait(ctx); e != nil {
		return nil, e
	}
	proxy, _ := url.Parse("socks5://" + endpoint)
	transport := &http.Transport{
		Proxy:               http.ProxyURL(proxy),
		ForceAttemptHTTP2:   false,
		MaxConnsPerHost:     8,
		MaxIdleConns:        16,
		MaxIdleConnsPerHost: 8,
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: time.Duration(r.TimeoutMS) * time.Millisecond, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) > 5 {
			return fmt.Errorf("redirect limit")
		}
		return nil
	}}
	// Match v2rayN: warm the connection with two sequential requests, separated
	// by 100 ms, and report the faster successful response.
	latencySamples := make([]float64, 0, 2)
	for attempt := 0; attempt < 2; attempt++ {
		start := time.Now()
		res, requestErr := client.Get(r.LatencyURL)
		if requestErr != nil {
			return nil, requestErr
		}
		if res.StatusCode < 200 || res.StatusCode >= 400 {
			body, _ := io.ReadAll(io.LimitReader(res.Body, 2048))
			res.Body.Close()
			return nil, fmt.Errorf("latency HTTP %d: %s", res.StatusCode, strings.TrimSpace(string(body)))
		}
		_, requestErr = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<20))
		res.Body.Close()
		if requestErr != nil {
			return nil, requestErr
		}
		latencySamples = append(latencySamples, float64(time.Since(start).Microseconds())/1000)
		if attempt == 0 {
			time.Sleep(100 * time.Millisecond)
		}
	}
	latencyMs := latencySamples[0]
	if latencySamples[1] < latencyMs {
		latencyMs = latencySamples[1]
	}
	result := M{
		"latencyMs": latencyMs,
		"speedMBps": nil,
		"speedAvgMBps": nil,
		"speedPeakMBps": nil,
		"error": nil,
	}
	if r.Speed {
		downloadClient := &http.Client{
			Transport: transport,
			Timeout: time.Duration(speedTimeout) * time.Millisecond,
			CheckRedirect: client.CheckRedirect,
		}
		downloadCtx, downloadCancel := context.WithTimeout(ctx, time.Duration(speedTimeout)*time.Millisecond)
		average, peak, downloadErr := measureBenchmarkDownload(downloadCtx, downloadClient, r.DownloadURL, r.DownloadBytes)
		downloadCancel()
		if downloadErr != nil {
			return nil, downloadErr
		}
		result["speedMBps"] = average
		result["speedAvgMBps"] = average
		result["speedPeakMBps"] = peak
	}
	return result, nil
}
func (m *Manager) Warp(action string) (M, error) {
	if action == "install" {
		if _, e := exec.LookPath("apt-get"); e != nil {
			return nil, fmt.Errorf("WARP auto-install requires Debian/Ubuntu apt")
		}
		script := `set -eu
. /etc/os-release
case "$VERSION_CODENAME" in bookworm|trixie|bullseye|jammy|noble) ;; *) echo 'Unsupported WARP apt distribution' >&2; exit 1;; esac
apt-get update
apt-get install -y curl gnupg ca-certificates
curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg | gpg --yes --dearmor -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
printf 'deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ %s main\n' "$VERSION_CODENAME" > /etc/apt/sources.list.d/cloudflare-client.list
apt-get update
apt-get install -y cloudflare-warp
`
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		if _, e := m.Run(ctx, "sh", "-c", script); e != nil {
			return nil, e
		}
		if _, e := m.Command("warp-cli", "--accept-tos", "registration", "show"); e != nil {
			if _, e = m.Command("warp-cli", "--accept-tos", "registration", "new"); e != nil {
				return nil, e
			}
		}
		for _, args := range [][]string{{"mode", "proxy"}, {"proxy", "port", "40000"}, {"connect"}} {
			if _, e := m.Command("warp-cli", append([]string{"--accept-tos"}, args...)...); e != nil {
				return nil, e
			}
		}
	} else if action == "connect" || action == "disconnect" {
		if _, e := m.Command("warp-cli", "--accept-tos", action); e != nil {
			return nil, e
		}
	} else if action != "status" {
		return nil, fmt.Errorf("invalid WARP action")
	}
	out, e := m.Command("warp-cli", "--accept-tos", "status")
	return M{"status": strings.TrimSpace(string(out))}, e
}
