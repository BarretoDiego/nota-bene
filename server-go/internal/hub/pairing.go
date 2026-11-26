package hub

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/barretodiego/caderno/server-go/internal/pairing"
	qrcode "github.com/skip2/go-qrcode"
)

var capabilities = []string{"notes-markdown", "sync-delta", "conflict-preservation", "realtime-sse", "backlinks-fts5",
	"tasks-checklists", "dita-voice-capture", "ollama-semantic-search", "friend-sharing"}

func (h *handler) setupPairing(mux *http.ServeMux, config Config) {
	claimLimit := pairing.NewSlidingWindowRateLimiter(pairing.DefaultClaimRateLimit, time.Minute, nil)
	pollLimit := pairing.NewSlidingWindowRateLimiter(pairing.DefaultPollRateLimit, time.Minute, nil)
	mux.HandleFunc("GET /.well-known/suite-service.json", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{
			"suite": "selfstream", "schemaVersion": 1, "app": "nota-bene", "displayName": "Nota Bene", "version": "0.1.0",
			"pairing":      map[string]any{"version": 2, "scheme": "caderno://pair", "claimPath": "/v1/pair/claim"},
			"capabilities": capabilities, "healthPath": "/healthz", "license": "AGPL-3.0-or-later", "minClientVersion": "0.1.0",
			"links": map[string]any{"repository": "https://github.com/BarretoDiego/caderno"},
		})
	})
	mux.HandleFunc("POST /v1/pair/claim", func(w http.ResponseWriter, r *http.Request) {
		if !claimLimit.Allow(clientIP(r)) {
			writeJSON(w, 429, map[string]any{"error": "rate_limited", "message": "Muitas tentativas de pareamento"})
			return
		}
		var payload pairing.ClaimInput
		if !readJSON(w, r, h.bodyLimit, &payload) {
			return
		}
		result, err := h.pairing.Claim(payload)
		if !h.writePairError(w, err) {
			writeJSON(w, 202, result)
		}
	})
	mux.HandleFunc("GET /v1/pair/claim/{id}", func(w http.ResponseWriter, r *http.Request) {
		if !pollLimit.Allow(clientIP(r)) {
			writeJSON(w, 429, map[string]any{"error": "rate_limited", "message": "Limite de consultas excedido"})
			return
		}
		result, err := h.pairing.Poll(r.PathValue("id"), r.Header.Get("X-Pair-Secret"))
		if !h.writePairError(w, err) {
			writeJSON(w, 200, result)
		}
	})
	mux.HandleFunc("POST /v1/pair/claim/{id}/ack", func(w http.ResponseWriter, r *http.Request) {
		err := h.pairing.Ack(r.PathValue("id"), r.Header.Get("X-Pair-Secret"))
		if !h.writePairError(w, err) {
			writeJSON(w, 200, map[string]any{"ok": true})
		}
	})
	mux.HandleFunc("GET /v1/pair", h.auth(func(w http.ResponseWriter, r *http.Request, a actor) error {
		result := map[string]any{"name": config.ServerName, "app": "caderno", "version": "0.1.0",
			"deviceId": a.ID, "deviceName": a.Name, "role": a.Role, "capabilities": capabilities}
		if a.User != nil {
			result["user"] = a.User
		}
		writeJSON(w, 200, result)
		return nil
	}))
	mux.HandleFunc("POST /v1/admin/pair/secret", h.requireAdmin(func(w http.ResponseWriter, r *http.Request) error {
		var payload struct {
			URLs []string `json:"urls"`
			Name *string  `json:"name"`
			FP   *string  `json:"fp"`
		}
		if !readJSON(w, r, h.bodyLimit, &payload) {
			return nil
		}
		created, err := h.pairing.CreateSecret()
		if h.writePairError(w, err) {
			return nil
		}
		urls := payload.URLs
		if len(urls) == 0 {
			urls = config.PublicURLs
		}
		originName := strings.TrimSpace(value(payload.Name, config.ServerName))
		if originName == "" {
			originName = "Caderno Hub"
		}
		uri, qrData := makeInvitation(originName, created.Secret, urls, value(payload.FP, config.LanFingerprint))
		writeJSON(w, 200, map[string]any{"secret": created.Secret, "expiresAt": created.ExpiresAt,
			"expiresInSec": created.ExpiresInSec, "uri": uri, "qrDataUrl": qrData})
		return nil
	}))
	mux.HandleFunc("GET /v1/admin/pair/pending", h.requireAdmin(func(w http.ResponseWriter, r *http.Request) error {
		writeJSON(w, 200, map[string]any{"pending": h.pairing.Pending()})
		return nil
	}))
	mux.HandleFunc("POST /v1/admin/pair/approve/{id}", h.requireAdmin(func(w http.ResponseWriter, r *http.Request) error {
		var payload pairing.ApproveOptions
		if !readJSON(w, r, h.bodyLimit, &payload) {
			return nil
		}
		d, err := h.pairing.Approve(r.PathValue("id"), payload)
		if !h.writePairError(w, err) {
			writeJSON(w, 200, map[string]any{"ok": true, "device": d})
		}
		return nil
	}))
	mux.HandleFunc("POST /v1/admin/pair/deny/{id}", h.requireAdmin(func(w http.ResponseWriter, r *http.Request) error {
		err := h.pairing.Deny(r.PathValue("id"))
		if !h.writePairError(w, err) {
			writeJSON(w, 200, map[string]any{"ok": true})
		}
		return nil
	}))
	mux.HandleFunc("GET /v1/admin/devices", h.requireAdmin(func(w http.ResponseWriter, r *http.Request) error {
		writeJSON(w, 200, map[string]any{"devices": h.pairing.Devices()})
		return nil
	}))
	mux.HandleFunc("DELETE /v1/admin/devices/{id}", h.requireAdmin(func(w http.ResponseWriter, r *http.Request) error {
		id := r.PathValue("id")
		removed, err := h.pairing.Revoke(id)
		if h.writePairError(w, err) {
			return nil
		}
		if !removed {
			writeJSON(w, 404, map[string]any{"error": "not_found"})
			return nil
		}
		h.events.disconnect(id)
		writeJSON(w, 200, map[string]any{"ok": true})
		return nil
	}))
	mux.HandleFunc("POST /v1/admin/bootstrap-local", func(w http.ResponseWriter, r *http.Request) {
		if !localAdmin(r) {
			writeJSON(w, 403, map[string]any{"error": "forbidden", "message": "Apenas disponível em 127.0.0.1"})
			return
		}
		var payload struct {
			Name     *string `json:"device"`
			Platform *string `json:"platform"`
		}
		if !readJSON(w, r, h.bodyLimit, &payload) {
			return
		}
		d, token, err := h.pairing.IssueLocalDevice(value(payload.Name, "Navegador Local"), value(payload.Platform, "web"))
		if !h.writePairError(w, err) {
			writeJSON(w, 200, map[string]any{"ok": true, "token": token, "device": d})
		}
	})
}

func (h *handler) writePairError(w http.ResponseWriter, err error) bool {
	if err == nil {
		return false
	}
	var pairingErr *pairing.Error
	if errors.As(err, &pairingErr) {
		if pairingErr.Status >= 500 {
			h.writeError(w, err)
			return true
		}
		writeJSON(w, pairingErr.Status, map[string]any{"error": pairingErr.Code, "message": pairingErr.Message})
		return true
	}
	h.writeError(w, err)
	return true
}

func makeInvitation(name, secret string, urls []string, fp string) (*string, *string) {
	origins := make([]string, 0, len(urls))
	for _, raw := range urls {
		if raw == "" {
			continue
		}
		u, err := url.Parse(strings.TrimSpace(raw))
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
			(u.Path != "" && u.Path != "/") {
			return nil, nil
		}
		host := strings.ToLower(u.Host)
		if u.Port() == "443" {
			host = strings.TrimSuffix(host, ":443")
		}
		origins = append(origins, "https://"+host)
	}
	if len(origins) == 0 {
		return nil, nil
	}
	uri, err := pairing.BuildPairingURI(pairing.QRPayload{Scheme: "caderno", Name: name, Pair: secret, URLs: origins, FP: fp})
	if err != nil {
		return nil, nil
	}
	png, err := qrcode.Encode(uri, qrcode.Medium, 280)
	if err != nil {
		return nil, nil
	}
	qr := "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)
	return &uri, &qr
}

func clientIP(r *http.Request) string {
	remote, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		remote = r.RemoteAddr
	}
	if remote == "127.0.0.1" || remote == "::1" || remote == "::ffff:127.0.0.1" {
		hops := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
		for i := len(hops) - 1; i >= 0; i-- {
			if hop := strings.TrimSpace(hops[i]); hop != "" {
				return hop
			}
		}
	}
	return remote
}

var dnsName = regexp.MustCompile(`^[a-z0-9-]+(?:\.[a-z0-9-]+)+$`)

func meshOrigin(raw []byte) string {
	var status struct {
		BackendState   string
		MagicDNSSuffix string
		CurrentTailnet struct {
			MagicDNSSuffix  string
			MagicDNSEnabled *bool
		}
		Self struct {
			DNSName  string
			HostName string
		}
	}
	if json.Unmarshal(raw, &status) != nil || status.BackendState != "Running" || !value(status.CurrentTailnet.MagicDNSEnabled, true) {
		return ""
	}
	suffix := status.CurrentTailnet.MagicDNSSuffix
	if suffix == "" {
		suffix = status.MagicDNSSuffix
	}
	suffix = strings.Trim(strings.ToLower(suffix), ".")
	if suffix == "" {
		return ""
	}
	name := status.Self.DNSName
	if name == "" {
		name = status.Self.HostName + "." + suffix
	}
	name = strings.TrimSuffix(strings.ToLower(name), ".")
	if !strings.HasSuffix(name, "."+suffix) || !dnsName.MatchString(name) {
		return ""
	}
	return "https://" + name + ":8530"
}

func discoverMesh(ctx context.Context) []string {
	ctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	raw, err := exec.CommandContext(ctx, "tailscale", "status", "--json").Output()
	if err != nil {
		return nil
	}
	if route := meshOrigin(raw); route != "" {
		return []string{route}
	}
	return nil
}
