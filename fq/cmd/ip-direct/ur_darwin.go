package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

// Only accept named operations. Credentials arrive via stdin and must never
// follow a redirect or be attached to an optimizer URL.
func urRequest(j job) (*http.Request, error) {
	path := "network/" + j.Operation
	method := "GET"
	switch j.Operation {
	case "subscription/balance":
		path = j.Operation
	case "proxies", "provider-locations":
	case "find-providers2", "auth-client", "remove-client":
		method = "POST"
	default:
		return nil, errors.New("未知 ur.io 操作")
	}
	if (method == "POST") != (len(j.Payload) > 0) {
		return nil, errors.New("ur.io 参数错误")
	}
	req, err := http.NewRequest(method, "https://api.bringyour.com/"+path, strings.NewReader(string(j.Payload)))
	if err != nil {
		return nil, err
	}
	if j.Key != "" {
		req.Header.Set("Authorization", "Bearer "+j.Key)
	}
	req.Header.Set("Content-Type", "application/json")
	return req, nil
}

func urDirect(j job, dial dialFunc) error {
	req, err := urRequest(j)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 29*time.Second)
	defer cancel()
	tr := &http.Transport{DialContext: dial, DisableKeepAlives: true}
	resp, err := tr.RoundTrip(req.WithContext(ctx))
	if err != nil {
		return errors.New("ur.io 物理网卡直连失败，请检查 DNS 和网络连接")
	}
	defer resp.Body.Close()
	const limit = 8 << 20
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || len(data) > limit {
		return errors.New("ur.io 响应过大或不完整")
	}
	return json.NewEncoder(os.Stdout).Encode(output{Status: resp.StatusCode, Body: string(data), RetryAfter: resp.Header.Get("Retry-After")})
}
