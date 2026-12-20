package manager

import (
	"crypto/x509"
	"encoding/pem"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestOriginRenewalProtectsExistingArgo(t *testing.T) {
	m := fakeManager(t)
	makeCertificates(t, m.Root)
	s := legacyVlessWSState()
	argo := "argo-a7k2p.example.com"
	s.Services[2].Domain = argo
	if err := m.writeNormalizedState(&s); err != nil {
		t.Fatal(err)
	}
	csr, err := m.CSR("a7k2p.example.com", []string{"panel.example.com"})
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode([]byte(csr["csr"].(string)))
	req, err := x509.ParseCertificateRequest(block.Bytes)
	if err != nil || !slices.Contains(req.DNSNames, argo) || !slices.Contains(req.DNSNames, "panel.example.com") {
		t.Fatalf("CSR %v: %v", req, err)
	}
	path := filepath.Join(m.Root, "cert.pem")
	old, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = m.InstallCertificate(string(old)); err == nil || !strings.Contains(err.Error(), argo) {
		t.Fatalf("missing SAN accepted: %v", err)
	}
	if _, err = m.Apply(s); err == nil || !strings.Contains(err.Error(), argo) {
		t.Fatalf("unsafe apply: %v", err)
	}
	if err = m.initializeCaddyState(s); err == nil || !strings.Contains(err.Error(), argo) {
		t.Fatalf("unsafe restart: %v", err)
	}
	if current, err := os.ReadFile(path); err != nil || string(current) != string(old) {
		t.Fatal("live certificate changed")
	}
}

func TestOriginRejectsPendingHostAndWrongKey(t *testing.T) {
	m := fakeManager(t)
	makeCertificates(t, m.Root)
	s := fixture()
	if err := m.writeNormalizedState(&s); err != nil {
		t.Fatal(err)
	}
	cert, err := os.ReadFile(filepath.Join(m.Root, "cert.pem"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = m.InstallCertificate(string(cert), "panel.example.com"); err == nil || !strings.Contains(err.Error(), "panel.example.com") {
		t.Fatalf("pending hostname: %v", err)
	}
	makeCertificates(t, m.Root)
	if _, err = m.InstallCertificate(string(cert)); err == nil || !strings.Contains(err.Error(), "key pair") {
		t.Fatalf("key mismatch: %v", err)
	}
}

func TestOriginInstallRollbackPreservesCertificateAndKey(t *testing.T) {
	m := fakeManager(t)
	makeCertificates(t, m.Root)
	s := legacyVlessWSState()
	if err := m.writeNormalizedState(&s); err != nil {
		t.Fatal(err)
	}
	read := func(name string) string {
		data, err := os.ReadFile(filepath.Join(m.Root, name))
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	old, key := read("cert.pem"), read("key.pem")
	// Change the PEM bytes without changing the key so the failure happens
	// after the atomic rename, during post-restart verification.
	candidate := old + "\n"
	verified := false
	m.Verify = func(State) error {
		if read("cert.pem") == candidate {
			return errors.New("forced health failure")
		}
		verified = true
		return nil
	}
	if _, err := m.InstallCertificate(candidate); err == nil || !strings.Contains(err.Error(), "forced health failure") {
		t.Fatalf("unexpected result: %v", err)
	}
	if !verified || read("cert.pem") != old || read("key.pem") != key {
		t.Fatal("rollback failed to restore the prior pair")
	}
}

func TestWebsiteBindIPPreservesLoopback(t *testing.T) {
	s := fixture()
	s.WebsiteBindIP = "203.0.113.1"
	s.Websites = []Website{{Domain: "panel.example.com", Port: 443, Access: "direct"}, {Domain: "cpa.example.com", Port: 443, Access: "direct"}, {Domain: "other.example.com", Port: 8080, Access: "argo"}}
	http := CaddyConfig(s, t.TempDir())["apps"].(M)["http"].(M)
	servers := http["servers"].(M)
	if !slices.Equal(servers["port_443"].(M)["listen"].([]string), []string{"127.0.0.1:443", "203.0.113.1:443"}) || !slices.Equal(servers["port_8080"].(M)["listen"].([]string), []string{"127.0.0.1:8080"}) {
		t.Fatal("website listener pinning failed")
	}
	if http["grace_period"] != "5s" {
		t.Fatal("unbounded Caddy shutdown")
	}
	s.WebsiteBindIP = "0.0.0.0"
	if s.Normalize() == nil {
		t.Fatal("wildcard accepted as a pinned address")
	}
}
