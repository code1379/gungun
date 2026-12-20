package manager

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

func caddyTLSHosts(s State) []string {
	var hosts []string
	for _, v := range s.Services {
		if v.Protocol == "vless-ws" {
			hosts = append(hosts, v.Domain)
		}
	}
	for _, w := range s.Websites {
		if w.Access != "argo" {
			hosts = append(hosts, w.Domain)
		}
	}
	return hosts
}

func originTLSHosts(s State) []string {
	hosts := caddyTLSHosts(s)
	for _, v := range s.Services {
		switch v.Protocol {
		case "hysteria2", "tuic", "anytls":
			hosts = append(hosts, v.Domain)
		}
	}
	return hosts
}

func (m *Manager) CSR(domain string, extra []string) (M, error) {
	if !validDomain.MatchString(domain) {
		return nil, errors.New("invalid certificate domain")
	}
	state, e := m.Load()
	if e != nil {
		return nil, e
	}
	extra = append(originTLSHosts(state), extra...)
	keyPath := filepath.Join(m.Root, "key.pem")
	var key *ecdsa.PrivateKey
	b, e := os.ReadFile(keyPath)
	if e == nil {
		block, _ := pem.Decode(b)
		if block == nil {
			return nil, errors.New("invalid existing key")
		}
		k, e := x509.ParsePKCS8PrivateKey(block.Bytes)
		if e != nil {
			return nil, e
		}
		var ok bool
		key, ok = k.(*ecdsa.PrivateKey)
		if !ok {
			return nil, errors.New("expected ECDSA key")
		}
	} else if os.IsNotExist(e) {
		key, e = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if e != nil {
			return nil, e
		}
		der, e := x509.MarshalPKCS8PrivateKey(key)
		if e != nil {
			return nil, e
		}
		if e = AtomicWrite(keyPath, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0600); e != nil {
			return nil, e
		}
	} else {
		return nil, e
	}
	names := []string{domain, "*." + domain}
	seen := map[string]bool{domain: true, "*." + domain: true}
	for _, name := range extra {
		// The generated base and wildcard SANs may also occur in extra.
		if seen[name] {
			continue
		}
		if !validDomain.MatchString(name) {
			return nil, errors.New("invalid additional domain")
		}
		// *.domain 已经覆盖恰好一层子域，避免 Let's Encrypt 收到冗余 SAN。
		suffix := "." + domain
		label := strings.TrimSuffix(name, suffix)
		coveredByWildcard := strings.HasSuffix(name, suffix) && label != "" && !strings.Contains(label, ".")
		if coveredByWildcard {
			continue
		}
		seen[name] = true
		names = append(names, name)
	}
	csr, e := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{Subject: pkix.Name{CommonName: "*." + domain}, DNSNames: names}, key)
	if e != nil {
		return nil, e
	}
	return M{"csr": string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: csr}))}, nil
}
func (m *Manager) checkCertificate(cert []byte, hosts []string) (*x509.Certificate, error) {
	key, err := os.ReadFile(filepath.Join(m.Root, "key.pem"))
	if err != nil {
		return nil, err
	}
	pair, err := tls.X509KeyPair(cert, key)
	if err != nil {
		return nil, fmt.Errorf("invalid origin certificate/key pair: %w", err)
	}
	leaf, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil {
		return nil, err
	}
	now := time.Now()
	if now.Before(leaf.NotBefore) || leaf.NotAfter.Before(now.Add(time.Hour)) {
		return nil, errors.New("origin certificate not yet valid, expired or expires too soon")
	}
	for _, host := range hosts {
		if err := leaf.VerifyHostname(host); err != nil {
			return nil, fmt.Errorf("origin certificate missing SAN for %s: %w", host, err)
		}
	}
	return leaf, nil
}

func (m *Manager) checkInstalledCertificate(s State) error {
	hosts := originTLSHosts(s)
	if len(hosts) == 0 {
		return nil
	}
	cert, err := os.ReadFile(filepath.Join(m.Root, "cert.pem"))
	if err != nil {
		return err
	}
	_, err = m.checkCertificate(cert, hosts)
	return err
}

func (m *Manager) InstallCertificate(cert string, pending ...string) (M, error) {
	s, e := m.Load()
	if e != nil {
		return nil, e
	}
	if e = s.Normalize(); e != nil {
		return nil, fmt.Errorf("normalize remote state before certificate install: %w", e)
	}
	domain := s.Namespace + "." + s.ZoneName
	hosts := append(originTLSHosts(s), pending...)
	parsed, e := m.checkCertificate([]byte(cert), append(hosts, domain))
	if e != nil {
		return nil, e
	}
	if !slices.Contains(parsed.DNSNames, "*."+domain) {
		return nil, fmt.Errorf("origin certificate missing wildcard SAN for *.%s", domain)
	}
	backup, e := m.Backup()
	if e != nil {
		return nil, e
	}
	if e = AtomicWrite(filepath.Join(m.Root, "cert.pem"), []byte(cert), 0600); e != nil {
		return nil, e
	}
	s.Certificate = &Certificate{NotAfter: parsed.NotAfter.UTC().Format(time.RFC3339), Domain: domain, Domains: parsed.DNSNames}
	if e = m.writeNormalizedState(&s); e == nil {
		e = m.precheck(s, m.Root)
	}
	if e == nil {
		e = m.restart(s)
	}
	if e == nil {
		e = m.Verify(s)
	}
	if e != nil {
		rollback := m.restoreAndReconcile(backup)
		return nil, errors.Join(e, rollback)
	}
	return M{"ok": true, "notAfter": s.Certificate.NotAfter, "backupId": backup}, nil
}
