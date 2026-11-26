package hub

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var adminHost = regexp.MustCompile(`(?i)^(localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$`)

func localAdmin(r *http.Request) bool {
	remote, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	if remote != "127.0.0.1" && remote != "::1" && remote != "::ffff:127.0.0.1" {
		return false
	}
	if r.Header.Get("X-Forwarded-For") != "" || !adminHost.MatchString(r.Host) {
		return false
	}
	origin := r.Header.Get("Origin")
	return origin == "" || origin == "http://"+r.Host || origin == "https://"+r.Host
}

func (h *handler) requireAdmin(next func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !localAdmin(r) && h.requestActor(r).Role != "owner" {
			writeJSON(w, 403, map[string]any{"error": "forbidden", "message": "Rotas administrativas aceitam apenas localhost (127.0.0.1) ou aparelho owner"})
			return
		}
		h.writeError(w, next(w, r))
	}
}

type importedNote struct {
	patch    notePatch
	notebook string
	source   string
}

func parseFrontmatter(raw string) importedNote {
	parsed := importedNote{patch: notePatch{Body: &raw}, source: "manual"}
	if !strings.HasPrefix(raw, "---\n") && !strings.HasPrefix(raw, "---\r\n") {
		return parsed
	}
	relative := strings.Index(raw[3:], "\n---")
	if relative < 0 {
		return parsed
	}
	end := relative + 3
	start := strings.IndexByte(raw[end+1:], '\n')
	body := ""
	if start >= 0 {
		body = strings.TrimPrefix(raw[end+start+2:], "\r\n")
		if body == raw[end+start+2:] {
			body = strings.TrimPrefix(body, "\n")
		}
	}
	parsed.patch.Body = &body
	for _, line := range strings.Split(raw[4:max(4, end)], "\n") {
		key, text, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		text = strings.TrimSpace(text)
		decoded := text
		if strings.HasPrefix(text, `"`) && strings.HasSuffix(text, `"`) {
			if err := json.Unmarshal([]byte(text), &decoded); err != nil {
				decoded = strings.Trim(text, `"`)
			}
		}
		switch strings.TrimSpace(key) {
		case "id":
			parsed.patch.ID = decoded
		case "title":
			parsed.patch.Title = &decoded
		case "notebook":
			parsed.notebook = decoded
		case "color":
			parsed.patch.Color = &decoded
		case "source":
			parsed.source = decoded
		case "pinned":
			boolean := text == "true"
			parsed.patch.Pinned = &boolean
		case "archived":
			boolean := text == "true"
			parsed.patch.Archived = &boolean
		case "tags":
			if strings.HasPrefix(text, "[") && strings.HasSuffix(text, "]") {
				if err := json.Unmarshal([]byte(text), &parsed.patch.Tags); err != nil {
					parsed.patch.Tags = nil
					for _, tag := range strings.Split(text[1:len(text)-1], ",") {
						if normalized := normalizeTag(strings.Trim(strings.TrimSpace(tag), "\"'")); normalized != "" {
							parsed.patch.Tags = append(parsed.patch.Tags, normalized)
						}
					}
				}
			}
		}
	}
	return parsed
}

func (h *handler) reindex(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	root, err := os.OpenRoot(filepath.Join(h.store.dataDir, "vault"))
	if err != nil {
		return err
	}
	defer root.Close()
	owner := actor{ID: "local_admin", Role: "owner", Name: "Vault Reindex"}
	imported, updated := 0, 0
	err = h.store.mutate(ctx, func(tx *sql.Tx) error {
		return fs.WalkDir(root.FS(), ".", func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if path != "." && strings.HasPrefix(d.Name(), ".") {
				if d.IsDir() {
					return fs.SkipDir
				}
				return nil
			}
			if d.IsDir() || !d.Type().IsRegular() || !strings.HasSuffix(path, ".md") {
				return nil
			}
			bytes, err := root.ReadFile(path)
			if err != nil {
				return err
			}
			item := parseFrontmatter(string(bytes))
			if item.notebook == "" {
				item.notebook = "caixa-de-entrada"
				if first, _, hasDir := strings.Cut(path, "/"); hasDir {
					item.notebook = first
				}
			}
			nb, err := getNotebook(ctx, tx, item.notebook)
			if errors.Is(err, sql.ErrNoRows) {
				nb, err = insertNotebook(ctx, tx, item.notebook, "book", "stone")
			}
			if err != nil {
				return err
			}
			if item.patch.ID == "" {
				// Markdown without an explicit ID needs a stable identity across
				// repeated imports and restarts, while keeping the source file.
				hash := sha256.Sum256([]byte(path))
				item.patch.ID = "import_" + hex.EncodeToString(hash[:16])
			}
			prior, err := scanNote(tx.QueryRowContext(ctx, "SELECT "+noteColumns+" FROM notes n WHERE n.id=?", item.patch.ID))
			if errors.Is(err, sql.ErrNoRows) {
				if item.patch.Title == nil {
					title := strings.TrimSuffix(path, ".md")
					item.patch.Title = &title
				}
				// Keep the original user-authored file when importing.
				_, err := createNote(ctx, tx, owner, nb, item.patch, item.source, nil)
				if err == nil {
					imported++
				}
				return err
			}
			if err != nil {
				return err
			}
			if prior.Body == *item.patch.Body && prior.Title == value(item.patch.Title, prior.Title) {
				return nil
			}
			item.patch.NotebookID = &nb.ID
			res, err := applyNote(ctx, tx, owner, prior.ID, item.patch, false, false)
			if err == nil && res.Status == "applied" {
				updated++
			}
			return err
		})
	})
	if err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"ok": true, "imported": imported, "updated": updated})
	return nil
}
