package hub

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/barretodiego/caderno/server-go/internal/pairing"
)

type Config struct {
	OllamaEmbedModel   string
	OllamaChatModel    string
	ServerName         string
	PublicURLs         []string
	LanFingerprint     string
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
		OllamaEmbedModel:   env("OLLAMA_EMBED_MODEL", "nomic-embed-text"),
		OllamaChatModel:    env("OLLAMA_CHAT_MODEL", "llama3.2:3b"),
		ServerName:         env("CADERNO_SERVER_NAME", "Caderno Hub"),
		PublicURLs:         splitURLs(os.Getenv("CADERNO_PUBLIC_URLS")),
		LanFingerprint:     strings.TrimSpace(os.Getenv("CADERNO_LAN_FINGERPRINT")),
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
	pairing            *pairing.Server
	done               <-chan struct{}
	events             eventBus
	maxAttachmentBytes int64
	store              *store
	devicesFile        string
	semantic           *semanticEngine
	bodyLimit          int64
}

func New(ctx context.Context, config Config) (http.Handler, func() error, error) {
	s, err := openStore(ctx, config.DataDir)
	if err != nil {
		return nil, nil, err
	}
	devicesFile := filepath.Join(s.dataDir, "devices.json")
	pair, err := pairing.NewServer(pairing.ServerOptions{DevicesFile: devicesFile})
	if err != nil {
		s.db.Close()
		return nil, nil, err
	}
	if len(config.PublicURLs) == 0 {
		config.PublicURLs = discoverMesh(ctx)
	}
	app := &handler{pairing: pair, done: ctx.Done(), events: eventBus{listeners: make(map[*subscription]struct{})}, store: s, devicesFile: devicesFile, semantic: &semanticEngine{store: s, client: &http.Client{}, config: config}, bodyLimit: config.BodyLimit, maxAttachmentBytes: config.MaxAttachmentBytes}
	start := time.Now()
	mux := http.NewServeMux()
	mux.HandleFunc("/", staticWeb(config.WebDistDir))
	app.setupPairing(mux, config)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		available := app.semantic.health(r.Context())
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
	mux.HandleFunc("POST /v1/ai/ask", app.auth(app.ask))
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
	device := h.pairing.AuthenticateToken(token)
	if device == nil {
		return actor{}
	}
	return actor{ID: device.ID, Role: string(device.Role), Name: device.Name, User: device.User}
}

func splitURLs(raw string) []string {
	out := []string{}
	for _, part := range strings.Split(raw, ",") {
		if cleaned := strings.TrimSpace(part); cleaned != "" {
			out = append(out, cleaned)
		}
	}
	return out
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(payload); err != nil {
		log.Printf("Nota Bene JSON response: %v", err)
	}
}
