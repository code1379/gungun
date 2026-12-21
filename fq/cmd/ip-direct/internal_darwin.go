package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// This path is separate from ur.io and the scanner, which never accept a proxy.
func internalRequest(j job) error {
	req, err := http.NewRequest(j.Method, j.URL, strings.NewReader(j.Data))
	if err != nil || req.URL.User != nil || req.URL.Host == "" || (req.URL.Scheme != "https" && req.URL.Scheme != "http") {
		return errors.New("无效请求地址")
	}
	cf := j.Operation == "cloudflare"
	if cf {
		if req.URL.Scheme != "https" || req.URL.Host != "api.cloudflare.com" || !strings.HasPrefix(req.URL.Path, "/client/v4/") {
			return errors.New("无效的 Cloudflare API 地址")
		}
		req.Header.Set("X-Auth-Email", j.Email)
		req.Header.Set("X-Auth-Key", j.Key)
		req.Header.Set("Content-Type", "application/json")
	} else if j.Method != "GET" || j.Data != "" {
		return errors.New("只支持下载")
	}
	req.Header.Set("User-Agent", "Gungun")
	tr := &http.Transport{DisableKeepAlives: true}
	if j.ProxyPort != 0 {
		if j.ProxyPort < 1024 || j.ProxyPort > 65535 {
			return errors.New("无效本机端口")
		}
		tr.Proxy = http.ProxyURL(&url.URL{Scheme: "http", Host: "127.0.0.1:" + strconv.Itoa(j.ProxyPort)})
	} else {
		nic, err := device(j.Device)
		if err != nil {
			return err
		}
		tr.DialContext = dialer(nic, true).DialContext
	}
	timeout := 29 * time.Second
	if j.Operation == "archive" {
		timeout = 175 * time.Second
	}
	client := &http.Client{Transport: tr, Timeout: timeout, CheckRedirect: func(next *http.Request, via []*http.Request) error {
		if cf || len(via) >= 8 || next.URL.User != nil || (via[len(via)-1].URL.Scheme == "https" && next.URL.Scheme != "https") {
			return http.ErrUseLastResponse
		}
		return nil
	}}
	resp, err := client.Do(req)
	if err != nil {
		return errors.New("网络请求失败")
	}
	defer resp.Body.Close()
	limit := int64(8 << 20)
	if j.Operation == "gate" {
		limit = 16 << 20
	}
	if j.Operation == "archive" {
		limit = 96 << 20
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || int64(len(data)) > limit {
		return errors.New("响应过大或不完整")
	}
	return json.NewEncoder(os.Stdout).Encode(output{Status: resp.StatusCode, Bytes: data})
}
