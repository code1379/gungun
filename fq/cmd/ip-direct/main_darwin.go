// Scans and ur.io always scope TCP and DNS sockets before connect.
package main

import (
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type profile struct {
	Host, Path, SNI string
	Port            int
	TLS, Insecure   bool
}
type job struct {
	Method, Email, Data string
	ProxyPort           int
	Device, Mode, URL   string
	Operation, Key      string
	Payload             json.RawMessage
	Addresses           []string
	Profiles            []profile
	Seconds             int
}
type output struct {
	Bytes          []byte `json:",omitempty"`
	Index          int
	Received       int
	Latency, Speed float64
	Colo           string
	RetryAfter     string `json:",omitempty"`
	Status         int
	Size           int64
	Body           string
}

func fail(msg string) {
	fmt.Fprintln(os.Stderr, msg)
	os.Exit(1)
}

func device(name string) (*net.Interface, error) {
	if !regexp.MustCompile("^en[0-9]+$").MatchString(name) {
		return nil, errors.New("invalid device")
	}
	nic, err := net.InterfaceByName(name)
	if err != nil || nic.Flags&net.FlagUp == 0 || nic.Flags&(net.FlagLoopback|net.FlagPointToPoint) != 0 {
		return nil, errors.New("inactive device")
	}
	return nic, nil
}

func scope(network string, index int, raw syscall.RawConn) error {
	var level, opt int
	switch network {
	case "tcp4", "udp4":
		level, opt = syscall.IPPROTO_IP, syscall.IP_BOUND_IF
	case "tcp6", "udp6":
		level, opt = syscall.IPPROTO_IPV6, syscall.IPV6_BOUND_IF
	default:
		return errors.New("unknown socket family")
	}
	if index <= 0 {
		return errors.New("missing interface")
	}
	var bindErr error
	err := raw.Control(func(fd uintptr) {
		bindErr = syscall.SetsockoptInt(int(fd), level, opt, index)
	})
	if err != nil {
		return err
	}
	return bindErr
}

func dialer(nic *net.Interface, needsDNS bool) *net.Dialer {
	d := &net.Dialer{Timeout: 4 * time.Second, Control: func(network, _ string, raw syscall.RawConn) error {
		if err := scope(network, nic.Index, raw); err != nil {
			fail("无法绑定物理网卡，已停止直连请求")
		}
		return nil
	}}
	// Never consult the TUN's supplemental resolver, including for source lists.
	var dns string
	if needsDNS {
		data, _ := exec.Command("/usr/sbin/ipconfig", "getoption", nic.Name, "domain_name_server").Output()
		for _, s := range strings.Fields(strings.NewReplacer(",", " ", "{", " ", "}", " ").Replace(string(data))) {
			if ip, err := netip.ParseAddr(s); err == nil && ip.IsGlobalUnicast() && !ip.IsLoopback() {
				dns = net.JoinHostPort(s, "53")
				break
			}
		}
		if dns == "" {
			fail("未找到物理网卡的 DHCP DNS，已停止直连请求")
		}
	}
	d.Resolver = &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
		if dns == "" {
			return nil, errors.New("missing physical DNS")
		}
		return d.DialContext(ctx, network, dns)
	}}
	return d
}

func measure(d *net.Dialer, ip string) output {
	var out output
	for range 4 {
		start := time.Now()
		c, err := d.Dial("tcp", net.JoinHostPort(ip, "443"))
		if err != nil {
			continue
		}
		out.Latency += float64(time.Since(start)) / float64(time.Millisecond)
		out.Received++
		c.Close()
	}
	if out.Received > 0 {
		out.Latency /= float64(out.Received)
	}
	return out
}

type dialFunc func(context.Context, string, string) (net.Conn, error)

func request(dial dialFunc, j *job, i int) output {
	var out output
	target := j.URL
	var p profile
	var key string
	timeout := 15 * time.Second
	if j.Mode == "ws" {
		p = j.Profiles[i%len(j.Profiles)]
		scheme := "http"
		if p.TLS {
			scheme = "https"
		}
		if !strings.HasPrefix(p.Path, "/") {
			return out
		}
		target = scheme + "://" + net.JoinHostPort(j.Addresses[i/len(j.Profiles)], strconv.Itoa(p.Port)) + p.Path
		timeout = 4 * time.Second
		nonce := make([]byte, 16)
		rand.Read(nonce)
		key = base64.StdEncoding.EncodeToString(nonce)
	}
	req, err := http.NewRequest("GET", target, nil)
	if err != nil {
		return out
	}
	tr := &http.Transport{DialContext: dial, DisableKeepAlives: true, DisableCompression: true}
	req.Header.Set("User-Agent", "Gungun Cloudflare IP optimizer")
	req.Header.Set("Accept-Encoding", "identity")
	if j.Mode == "ws" {
		tr.TLSClientConfig = &tls.Config{ServerName: p.SNI, InsecureSkipVerify: p.Insecure}
		req.Host = p.Host
		req.Header.Set("Connection", "Upgrade")
		req.Header.Set("Upgrade", "websocket")
		req.Header.Set("Sec-WebSocket-Version", "13")
		req.Header.Set("Sec-WebSocket-Key", key)
	} else if j.Mode == "download" {
		tr.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
			port := req.URL.Port()
			if port == "" {
				port = "443"
			}
			return dial(ctx, network, net.JoinHostPort(j.Addresses[i], port))
		}
		timeout += time.Duration(j.Seconds) * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	// RoundTrip never follows redirects. No ProxyFromEnvironment or proxy fallback.
	resp, err := tr.RoundTrip(req.WithContext(ctx))
	if err != nil {
		return out
	}
	defer resp.Body.Close()
	out.Status = resp.StatusCode
	out.Size = resp.ContentLength
	out.Colo = resp.Header.Get("CF-Ray")
	if j.Mode == "ws" {
		sum := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		if resp.StatusCode == 101 && strings.EqualFold(resp.Header.Get("Upgrade"), "websocket") && resp.Header.Get("Sec-WebSocket-Accept") == base64.StdEncoding.EncodeToString(sum[:]) {
			out.Received = 1
		}
		return out
	}
	if out.Status != 200 {
		return out
	}
	switch j.Mode {
	case "source":
		b, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024+1))
		if err != nil || len(b) > 512*1024 {
			fail("候选 IP 清单读取失败或超过 512 KiB")
		}
		out.Body = string(b)
	case "preflight":
		n, _ := io.Copy(io.Discard, io.LimitReader(resp.Body, 65536))
		out.Received = int(n)
	case "download":
		start := time.Now()
		timer := time.AfterFunc(time.Duration(j.Seconds)*time.Second, cancel)
		n, err := io.Copy(io.Discard, resp.Body)
		timer.Stop()
		if n >= 16384 && (err == nil || errors.Is(ctx.Err(), context.Canceled)) {
			out.Speed = float64(n) / (1024 * 1024) / time.Since(start).Seconds()
		}
		_, out.Colo, _ = strings.Cut(out.Colo, "-")
	}
	return out
}

// Match the original CFST TCP and Gungun WS stages. Downloads stay serial.
func workerLimit(mode string) int {
	switch mode {
	case "latency":
		return 200
	case "ws":
		return 24
	default:
		return 1
	}
}

func main() {
	var j job
	if json.NewDecoder(os.Stdin).Decode(&j) != nil {
		fail("优选 IP 参数错误")
	}
	if j.Mode == "internal" {
		if err := internalRequest(j); err != nil {
			fail(err.Error())
		}
		return
	}
	nic, err := device(j.Device)
	if err != nil {
		fail("没有可用物理网卡，已停止直连请求")
	}
	if j.Mode == "ur" {
		if err := urDirect(j, dialer(nic, true).DialContext); err != nil {
			fail(err.Error())
		}
		return
	}
	metadata := j.Mode == "source" || j.Mode == "preflight"
	d := dialer(nic, metadata)
	n := len(j.Addresses)
	for _, ip := range j.Addresses {
		if _, err := netip.ParseAddr(ip); err != nil {
			fail("候选地址无效")
		}
	}
	switch j.Mode {
	case "source", "preflight":
		n = 1
	case "ws":
		n *= len(j.Profiles)
	case "download":
	case "latency":
		d.Timeout = time.Second
	default:
		fail("未知优选阶段")
	}
	workers := workerLimit(j.Mode)
	work := make(chan int)
	results := make(chan output)
	var wg sync.WaitGroup
	for range min(n, workers) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range work {
				var out output
				if j.Mode == "latency" {
					out = measure(d, j.Addresses[i])
				} else {
					out = request(d.DialContext, &j, i)
				}
				out.Index = i
				results <- out
			}
		}()
	}
	go func() {
		for i := range n {
			work <- i
		}
		close(work)
		wg.Wait()
		close(results)
	}()
	enc := json.NewEncoder(os.Stdout)
	for r := range results {
		if enc.Encode(r) != nil {
			return
		}
	}
}
