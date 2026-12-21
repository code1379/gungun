package main

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"strings"
	"syscall"
	"testing"
)

func TestRejectVirtualDevice(t *testing.T) {
	for _, name := range []string{"utun4", "lo0", "bridge0", "en999999", ""} {
		if _, err := device(name); err == nil {
			t.Fatalf("accepted %s", name)
		}
	}
	if scope("tcp4", 0, nil) == nil || scope("unknown", 1, nil) == nil {
		t.Fatal("accepted unscoped dial")
	}
}

// Read back the kernel setting before connect. No packets are sent.
func TestSocketScope(t *testing.T) {
	nic, err := net.InterfaceByName("lo0")
	if err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct {
		network                  string
		family, kind, level, opt int
	}{
		{"tcp4", syscall.AF_INET, syscall.SOCK_STREAM, syscall.IPPROTO_IP, syscall.IP_BOUND_IF},
		{"tcp6", syscall.AF_INET6, syscall.SOCK_STREAM, syscall.IPPROTO_IPV6, syscall.IPV6_BOUND_IF},
		{"udp4", syscall.AF_INET, syscall.SOCK_DGRAM, syscall.IPPROTO_IP, syscall.IP_BOUND_IF},
		{"udp6", syscall.AF_INET6, syscall.SOCK_DGRAM, syscall.IPPROTO_IPV6, syscall.IPV6_BOUND_IF},
	} {
		t.Run(tt.network, func(t *testing.T) {
			fd, err := syscall.Socket(tt.family, tt.kind, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer syscall.Close(fd)
			if err := scope(tt.network, nic.Index, rawFD(fd)); err != nil {
				t.Fatal(err)
			}
			index, err := syscall.GetsockoptInt(fd, tt.level, tt.opt)
			if err != nil || index != nic.Index {
				t.Fatalf("scope %d err %v", index, err)
			}
			if scope(tt.network, 999999, rawFD(fd)) == nil {
				t.Fatal("ignored binding failure")
			}
		})
	}
}

type rawFD int

func (fd rawFD) Control(f func(uintptr)) error { f(uintptr(fd)); return nil }
func (rawFD) Read(func(uintptr) bool) error    { panic("unexpected read") }
func (rawFD) Write(func(uintptr) bool) error   { panic("unexpected write") }

func TestNoProxyOrDNSFallback(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	d := dialer(&net.Interface{Index: 1}, false)
	if _, err := d.Resolver.Dial(context.Background(), "udp", "127.0.0.1:53"); err == nil {
		t.Fatal("unexpected DNS fallback")
	}
	// A fake dialer stops before connect and captures the intended destination.
	var dest string
	d.Control = func(_ string, address string, _ syscall.RawConn) error { dest = address; return fmt.Errorf("offline") }
	request(d.DialContext, &job{Mode: "download", URL: "https://example.invalid/file", Addresses: []string{"192.0.2.5"}}, 0)
	if dest != "192.0.2.5:443" {
		t.Fatal(dest)
	}
}

func TestDirectRequests(t *testing.T) {
	// Test all HTTP modes with no listening ports or external network.
	dial := func(_ context.Context, _, address string) (net.Conn, error) {
		if address != "127.0.0.1:8080" {
			return nil, fmt.Errorf("unexpected destination %s", address)
		}
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			r, err := http.ReadRequest(bufio.NewReader(server))
			if err != nil {
				return
			}
			switch r.URL.Path {
			case "/ws":
				if r.Host != "edge.example.com" {
					return
				}
				sum := sha1.Sum([]byte(r.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
				fmt.Fprintf(server, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: %s\r\n\r\n", base64.StdEncoding.EncodeToString(sum[:]))
			case "/redirect":
				fmt.Fprint(server, "HTTP/1.1 302 Found\r\nLocation: /file\r\nContent-Length: 0\r\n\r\n")
			default:
				fmt.Fprint(server, "HTTP/1.1 200 OK\r\nContent-Length: 65536\r\n\r\n", strings.Repeat("x", 65536))
			}
		}()
		return client, nil
	}
	const base = "http://127.0.0.1:8080"
	j := job{Mode: "ws", Profiles: []profile{{Host: "edge.example.com", Port: 8080, Path: "/ws"}}, Addresses: []string{"127.0.0.1"}}
	if request(dial, &j, 0).Received != 1 {
		t.Fatal("upgrade failed")
	}
	j.Profiles[0].Host = "wrong.example.com"
	if request(dial, &j, 0).Received != 0 {
		t.Fatal("invalid upgrade accepted")
	}
	if request(dial, &job{Mode: "source", URL: base + "/redirect"}, 0).Status != 302 {
		t.Fatal("redirect followed")
	}
	if request(dial, &job{Mode: "preflight", URL: base + "/file"}, 0).Received != 65536 {
		t.Fatal("preflight failed")
	}
	if request(dial, &job{Mode: "download", URL: "http://example.invalid:8080/file", Seconds: 1, Addresses: j.Addresses}, 0).Speed <= 0 {
		t.Fatal("direct download failed")
	}
}

func TestStageConcurrency(t *testing.T) {
	for mode, want := range map[string]int{"latency": 200, "ws": 24, "download": 1, "preflight": 1, "source": 1} {
		if got := workerLimit(mode); got != want {
			t.Errorf("%s: got %d workers, want %d", mode, got, want)
		}
	}
}

func TestUrManagement(t *testing.T) {
	for _, op := range []string{"subscription/balance", "proxies", "provider-locations", "find-providers2", "auth-client", "remove-client"} {
		j := job{Operation: op, Key: "test", URL: "https://invalid.test/"}
		path := "/network/" + op
		if op == "subscription/balance" {
			path = "/" + op
		}
		method := "GET"
		if op == "find-providers2" || op == "auth-client" || op == "remove-client" {
			j.Payload = []byte("{}")
			method = "POST"
		}
		req, err := urRequest(j)
		if err != nil || req.Method != method || req.URL.String() != "https://api.bringyour.com"+path || req.Header.Get("Authorization") != "Bearer test" {
			t.Fatal(op, err)
		}
	}
	if _, err := urRequest(job{Operation: "../invalid"}); err == nil {
		t.Fatal("accepted arbitrary endpoint")
	}
	if _, err := urRequest(job{Operation: "auth-client"}); err == nil {
		t.Fatal("missing payload")
	}
}
