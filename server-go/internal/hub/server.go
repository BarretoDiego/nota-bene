package hub

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	WebDistDir         string
	Port               string
	DataDir            string
	OllamaURL          string
	OllamaEnabled      bool
	OllamaTimeout      time.Duration
	BodyLimit          int64
	MaxAttachmentBytes int64
}

func ConfigFromEnv() Config {
	timeout, err := strconv.Atoi(env("OLLAMA_TIMEOUT_MS", "8000"))
	if err != nil || timeout <= 0 {
		timeout = 8000
	}
	maxMB, _ := strconv.ParseFloat(env("CADERNO_MAX_ATTACHMENT_MB", "25"), 64)
	enabled := strings.ToLower(env("OLLAMA_ENABLED", "true"))
	return Config{
		WebDistDir:         env("CADERNO_WEB_DIST_DIR", defaultWebDir()),
		MaxAttachmentBytes: int64(max(maxMB, 1) * 1024 * 1024),
		BodyLimit:          max(int64(max(maxMB, 1)*1.4*1024*1024), 16*1024*1024),
		Port:               env("CADERNO_PORT", "4530"),
		DataDir:            env("CADERNO_DATA_DIR", "./data"),
		OllamaURL:          strings.TrimRight(env("OLLAMA_URL", "http://127.0.0.1:11434"), "/"),
		OllamaEnabled:      enabled != "false" && enabled != "0",
		OllamaTimeout:      time.Duration(timeout) * time.Millisecond,
	}
}

func env(key, fallback string) string {
	if value, ok := os.LookupEnv(key); ok {
		return value
	}
	return fallback
}

type handler struct {
	done               <-chan struct{}
	events             eventBus
	maxAttachmentBytes int64
	store              *store
	devicesFile        string
	ollamaEnabled      bool
	bodyLimit          int64
}

func New(ctx context.Context, config Config) (http.Handler, func() error, error) {
	s, err := openStore(ctx, config.DataDir)
	if err != nil {
		return nil, nil, err
	}
	app := &handler{done: ctx.Done(), events: eventBus{listeners: make(map[chan event]actor)}, store: s, devicesFile: filepath.Join(config.DataDir, "devices.json"), ollamaEnabled: config.OllamaEnabled, bodyLimit: config.BodyLimit, maxAttachmentBytes: config.MaxAttachmentBytes}
	start := time.Now()
	client := &http.Client{Timeout: min(config.OllamaTimeout, 2500*time.Millisecond)}
	mux := http.NewServeMux()
	mux.HandleFunc("/", staticWeb(config.WebDistDir))
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		available := false
		if config.OllamaEnabled {
			req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, config.OllamaURL+"/api/tags", nil)
			if err == nil {
				res, err := client.Do(req)
				if err == nil {
					available = res.StatusCode >= 200 && res.StatusCode < 300
					res.Body.Close()
				}
			}
		}
		writeJSON(w, 200, map[string]any{"ok": true, "app": "caderno", "version": "0.1.0",
			"uptimeSec": int(time.Since(start).Round(time.Second) / time.Second), "ollamaAvailable": available})
	})
	mux.HandleFunc("GET /v1/notebooks", app.auth(func(w http.ResponseWriter, r *http.Request, a actor) error {
		notebooks, err := s.listNotebooks(r.Context(), a)
		if err == nil {
			writeJSON(w, 200, map[string]any{"notebooks": notebooks})
		}
		return err
	}))
	mux.HandleFunc("POST /v1/notebooks", app.auth(app.createNotebook))
	mux.HandleFunc("GET /v1/notes", app.auth(app.listNotes))
	mux.HandleFunc("GET /v1/notes/{id}", app.auth(app.getNote))
	mux.HandleFunc("POST /v1/notes", app.auth(app.createNote))
	mux.HandleFunc("PUT /v1/notes/{id}", app.auth(app.changeNote))
	mux.HandleFunc("DELETE /v1/notes/{id}", app.auth(app.changeNote))
	mux.HandleFunc("GET /v1/sync/changes", app.auth(app.changes))
	mux.HandleFunc("POST /v1/sync/push", app.auth(app.push))
	mux.HandleFunc("POST /v1/notes/{id}/tasks/toggle", app.auth(app.toggleTask))
	mux.HandleFunc("GET /v1/tags", app.auth(app.listTags))
	mux.HandleFunc("GET /v1/tasks", app.auth(app.listTasks))
	mux.HandleFunc("GET /v1/attachments/{id}", app.auth(app.download))
	mux.HandleFunc("GET /v1/shares", app.auth(app.listShares))
	mux.HandleFunc("POST /v1/shares", app.auth(app.createShare))
	mux.HandleFunc("DELETE /v1/shares/{id}", app.auth(app.revokeShare))
	mux.HandleFunc("POST /v1/notes/{id}/attachments", app.auth(app.addAttachment))
	mux.HandleFunc("GET /v1/search", app.auth(app.search))
	mux.HandleFunc("GET /v1/events", app.auth(app.subscribe))
	mux.HandleFunc("POST /v1/admin/reindex", app.requireAdmin(app.reindex))
	mux.HandleFunc("POST /v1/capture/voice", app.auth(func(w http.ResponseWriter, r *http.Request, a actor) error {
		return app.capture(w, r, a, true)
	}))
	mux.HandleFunc("POST /v1/capture/quick", app.auth(func(w http.ResponseWriter, r *http.Request, a actor) error {
		return app.capture(w, r, a, false)
	}))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/v1/") {
			w.Header().Set("Cache-Control", "no-store")
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Add("Vary", "Origin")
			if r.Method == http.MethodOptions {
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
				w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Pair-Secret")
				w.WriteHeader(http.StatusNoContent)
				return
			}
		}
		mux.ServeHTTP(w, r)
	}), s.db.Close, nil
}

func (h *handler) auth(next func(http.ResponseWriter, *http.Request, actor) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		a := h.requestActor(r)
		if a.Role == "" {
			writeJSON(w, 401, map[string]any{"error": "unauthorized", "message": "Token de aparelho ausente ou inválido"})
			return
		}
		h.writeError(w, next(w, r, a))
	}
}

func (h *handler) requestActor(r *http.Request) actor {
	header := r.Header.Get("Authorization")
	if len(header) >= 7 && strings.EqualFold(header[:7], "Bearer ") {
		return h.authenticate(strings.TrimSpace(header[7:]))
	}
	return actor{}
}

func (h *handler) writeError(w http.ResponseWriter, err error) {
	if err == nil {
		return
	}
	if errors.Is(err, sql.ErrNoRows) {
		writeJSON(w, 404, map[string]any{"error": "not_found"})
		return
	}
	log.Printf("Nota Bene request failed: %v", err)
	writeJSON(w, 500, map[string]any{"error": "internal_error"})
}

func (h *handler) authenticate(token string) actor {
	if len(token) < 32 {
		return actor{}
	}
	raw, err := os.ReadFile(h.devicesFile)
	if err != nil {
		return actor{}
	}
	var paired struct {
		Devices []struct {
			ID        string `json:"id"`
			Name      string `json:"name"`
			Role      string `json:"role"`
			TokenHash string `json:"tokenHash"`
		} `json:"devices"`
	}
	if json.Unmarshal(raw, &paired) != nil {
		return actor{}
	}
	hash := sha256.Sum256([]byte(token))
	for _, device := range paired.Devices {
		if device.ID == "" || (device.Role != "owner" && device.Role != "friend") {
			continue
		}
		expected, err := hex.DecodeString(device.TokenHash)
		if err == nil && subtle.ConstantTimeCompare(hash[:], expected) == 1 {
			return actor{ID: device.ID, Role: device.Role, Name: device.Name}
		}
	}
	return actor{}
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(payload); err != nil {
		log.Printf("Nota Bene JSON response: %v", err)
	}
}
