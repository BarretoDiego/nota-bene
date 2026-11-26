package hub

import (
	"database/sql"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"
	"slices"
)

func (h *handler) listTags(w http.ResponseWriter, r *http.Request, a actor) error {
	visible, args := visibility(a, "n")
	type tag struct {
		Tag   string `json:"tag"`
		Count int    `json:"count"`
	}
	items, err := collect(r.Context(), h.store.db, func(row scanner) (tag, error) {
		var t tag
		err := row.Scan(&t.Tag, &t.Count)
		return t, err
	}, `SELECT tag, COUNT(*) FROM note_tags t JOIN notes n ON n.id=t.note_id
		WHERE n.deleted_at IS NULL AND n.archived=0 AND `+visible+" GROUP BY tag", args...)
	if err != nil {
		return err
	}
	collator := collate.New(language.Und)
	slices.SortFunc(items, func(a, b tag) int {
		if a.Count != b.Count {
			return b.Count - a.Count
		}
		return collator.CompareString(a.Tag, b.Tag)
	})
	writeJSON(w, 200, map[string]any{"tags": items})
	return nil
}

func (h *handler) listTasks(w http.ResponseWriter, r *http.Request, a actor) error {
	visible, args := visibility(a, "n")
	where := []string{"n.deleted_at IS NULL", "n.archived=0", visible}
	q := r.URL.Query()
	if completed := q.Get("completed"); completed == "true" || completed == "false" {
		where = append(where, "t.completed=?")
		args = append(args, completed == "true")
	}
	today := timestamp()[:10]
	switch q.Get("due") {
	case "today":
		where = append(where, "t.due_date=?")
		args = append(args, today)
	case "overdue":
		where = append(where, "t.due_date < ? AND t.completed=0")
		args = append(args, today)
	case "upcoming":
		where = append(where, "t.due_date>=?")
		args = append(args, today)
	}
	tasks, err := collect(r.Context(), h.store.db, scanTask, `SELECT t.id, t.note_id, n.title, n.notebook_id,
		t.line_index, t.text, t.completed, t.due_date, t.priority
		FROM note_tasks t JOIN notes n ON n.id=t.note_id WHERE `+strings.Join(where, " AND ")+
		" ORDER BY t.completed ASC, (t.due_date IS NULL) ASC, t.due_date ASC, t.line_index ASC", args...)
	if err == nil {
		writeJSON(w, 200, map[string]any{"tasks": tasks})
	}
	return err
}

func (h *handler) download(w http.ResponseWriter, r *http.Request, a actor) error {
	visible, args := visibility(a, "n")
	var filename, path string
	err := h.store.db.QueryRowContext(r.Context(), `SELECT a.filename, a.storage_path
		FROM note_attachments a JOIN notes n ON n.id=a.note_id
		WHERE a.id=? AND n.deleted_at IS NULL AND `+visible, append([]any{r.PathValue("id")}, args...)...).
		Scan(&filename, &path)
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(filepath.Join(filepath.Dir(h.devicesFile), "attachments"))
	if err != nil {
		return err
	}
	defer root.Close()
	f, err := root.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return sql.ErrNoRows
	}
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return sql.ErrNoRows
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+strings.ReplaceAll(url.QueryEscape(filename), "+", "%20"))
	w.WriteHeader(http.StatusOK)
	// Once headers are sent, an interrupted file transfer cannot be replaced by JSON.
	_, _ = io.Copy(w, f)
	return nil
}

type share struct {
	ID             string  `json:"id"`
	ResourceType   string  `json:"resourceType"`
	ResourceID     string  `json:"resourceId"`
	FriendDeviceID string  `json:"friendDeviceId"`
	Permission     string  `json:"permission"`
	CreatedAt      string  `json:"createdAt"`
	ExpiresAt      *string `json:"expiresAt"`
	RevokedAt      *string `json:"revokedAt"`
}

func (h *handler) listShares(w http.ResponseWriter, r *http.Request, a actor) error {
	if a.Role != "owner" {
		writeJSON(w, 403, map[string]any{"error": "forbidden"})
		return nil
	}
	items, err := collect(r.Context(), h.store.db, func(row scanner) (share, error) {
		var s share
		err := row.Scan(&s.ID, &s.ResourceType, &s.ResourceID, &s.FriendDeviceID,
			&s.Permission, &s.CreatedAt, &s.ExpiresAt, &s.RevokedAt)
		return s, err
	}, `SELECT id, resource_type, resource_id, friend_device_id, permission, created_at, expires_at, revoked_at
		FROM shares WHERE revoked_at IS NULL ORDER BY created_at DESC`)
	if err == nil {
		writeJSON(w, 200, map[string]any{"shares": items})
	}
	return err
}
