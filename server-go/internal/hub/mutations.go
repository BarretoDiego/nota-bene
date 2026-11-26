package hub

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

var errForbidden = errors.New("forbidden")

type notePatch struct {
	ID          string   `json:"id"`
	Title       *string  `json:"title"`
	Body        *string  `json:"body"`
	NotebookID  *string  `json:"notebookId"`
	Color       *string  `json:"color"`
	Pinned      *bool    `json:"pinned"`
	Archived    *bool    `json:"archived"`
	Tags        []string `json:"tags"`
	BaseVersion *int64   `json:"baseVersion"`
}

type mutationResult struct {
	NoteID       string `json:"noteId"`
	Status       string `json:"status"`
	Note         *note  `json:"note,omitempty"`
	ConflictCopy *note  `json:"conflictCopy,omitempty"`
	Reason       string `json:"reason,omitempty"`
}

func value[T any](ptr *T, fallback T) T {
	if ptr != nil {
		return *ptr
	}
	return fallback
}

func newID(prefix string, length int) string {
	return prefix + strings.ReplaceAll(uuid.NewString(), "-", "")[:length]
}

func (s *store) mutate(ctx context.Context, action func(*sql.Tx) error) error {
	s.mutations.Lock()
	defer s.mutations.Unlock()
	if err := s.drainFiles(ctx); err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := action(tx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	// If response delivery is interrupted, the committed file changes still
	// belong to the database. Retry the on-disk queue on startup or next write.
	flush, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	return s.drainFiles(flush)
}

func getNotebook(ctx context.Context, tx *sql.Tx, id string) (notebook, error) {
	return scanNotebook(tx.QueryRowContext(ctx, `SELECT id,slug,name,icon,color,created_at,updated_at,deleted_at
		FROM notebooks WHERE (id=? OR slug=?) AND deleted_at IS NULL`, id, id))
}

func writable(ctx context.Context, tx *sql.Tx, a actor, noteID, notebookID string) (bool, error) {
	if a.Role == "owner" {
		return true, nil
	}
	var ok bool
	err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM shares s WHERE `+visibleShare+`
		AND s.permission='write' AND ((s.resource_type='note' AND s.resource_id=?) OR
		(s.resource_type='notebook' AND s.resource_id=?)))`, a.ID, timestamp(), noteID, notebookID).Scan(&ok)
	return ok, err
}

func nextSeq(ctx context.Context, tx *sql.Tx) (int64, error) {
	var seq int64
	err := tx.QueryRowContext(ctx, "UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='seq' RETURNING CAST(value AS INTEGER)").Scan(&seq)
	return seq, err
}

func createNote(ctx context.Context, tx *sql.Tx, a actor, nb notebook, patch notePatch, source string, conflictOf *string) (note, error) {
	if allow, err := writable(ctx, tx, a, "", nb.ID); err != nil || !allow {
		if err == nil {
			err = errForbidden
		}
		return note{}, err
	}
	id := patch.ID
	if id == "" {
		id = newID("note_", 14)
	}
	now := timestamp()
	deviceID := a.ID
	n := note{ID: id, Title: cleanTitle(value(patch.Title, "")), Body: value(patch.Body, ""), NotebookID: nb.ID,
		Color: value(patch.Color, "default"), Pinned: value(patch.Pinned, false), Archived: value(patch.Archived, false),
		Version: 1, Source: source, CreatedAt: now, UpdatedAt: now, UpdatedByDevice: &deviceID, ConflictOf: conflictOf}
	n.Slug = slugify(n.Title)
	n.FilePath = relativeNotePath(nb, n)
	var err error
	if n.Seq, err = nextSeq(ctx, tx); err != nil {
		return note{}, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO notes
		(id,slug,title,body,notebook_id,pinned,archived,color,source,file_path,version,seq,created_at,updated_at,updated_by_device,conflict_of)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, n.ID, n.Slug, n.Title, n.Body, n.NotebookID, n.Pinned, n.Archived, n.Color, n.Source,
		n.FilePath, n.Version, n.Seq, n.CreatedAt, n.UpdatedAt, deviceID, n.ConflictOf); err != nil {
		return note{}, err
	}
	err = indexAndQueue(ctx, tx, nb, n, patch.Tags, "")
	return n, err
}

func cleanTitle(title string) string {
	if title = strings.TrimSpace(title); title == "" {
		return "Sem título"
	}
	return title
}

func indexAndQueue(ctx context.Context, tx *sql.Tx, nb notebook, n note, tags []string, previous string) error {
	m := extractMarkdown(n.Body, tags, time.Now())
	for _, table := range []string{"notes_fts", "note_tags", "note_tasks", "note_links"} {
		column := "note_id"
		if table == "note_links" {
			column = "source_note_id"
		}
		if _, err := tx.ExecContext(ctx, "DELETE FROM "+table+" WHERE "+column+"=?", n.ID); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO notes_fts(note_id,title,body,tags) VALUES(?,?,?,?)",
		n.ID, n.Title, n.Body, strings.Join(m.Tags, " ")); err != nil {
		return err
	}
	for _, tag := range m.Tags {
		if _, err := tx.ExecContext(ctx, "INSERT INTO note_tags(note_id,tag) VALUES(?,?)", n.ID, tag); err != nil {
			return err
		}
	}
	for _, title := range m.Links {
		slug := slugify(title)
		if _, err := tx.ExecContext(ctx, `INSERT OR REPLACE INTO note_links(source_note_id,target_title,target_slug,target_note_id)
			VALUES(?,?,?,(SELECT id FROM notes WHERE deleted_at IS NULL AND (slug=? OR lower(title)=lower(?)) LIMIT 1))`,
			n.ID, title, slug, slug, title); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, "UPDATE note_links SET target_note_id=? WHERE target_slug=? OR lower(target_title)=lower(?)",
		n.ID, n.Slug, n.Title); err != nil {
		return err
	}
	for _, t := range m.Tasks {
		if _, err := tx.ExecContext(ctx, `INSERT INTO note_tasks(id,note_id,line_index,text,completed,due_date,priority)
			VALUES(?,?,?,?,?,?,?)`, fmt.Sprintf("%s:%d", n.ID, t.LineIndex), n.ID, t.LineIndex, t.Text, t.Completed, t.DueDate, t.Priority); err != nil {
			return err
		}
	}
	return enqueueFile(ctx, tx, "vault", n.FilePath, previous, []byte(serializeNote(nb, n, m)))
}

func applyNote(ctx context.Context, tx *sql.Tx, a actor, id string, patch notePatch, deleting bool, sync bool) (mutationResult, error) {
	result := mutationResult{NoteID: id, Status: "not_found"}
	n, err := scanNote(tx.QueryRowContext(ctx, "SELECT "+noteColumns+" FROM notes n WHERE n.id=?", id))
	if errors.Is(err, sql.ErrNoRows) {
		if !sync || value(patch.BaseVersion, -1) != 0 {
			return result, nil
		}
		result.Status = "applied"
		if deleting {
			return result, nil
		}
		nb, err := getNotebook(ctx, tx, value(patch.NotebookID, "nb_inbox"))
		if errors.Is(err, sql.ErrNoRows) {
			result.Status = "not_found"
			return result, nil
		}
		if err != nil {
			return result, err
		}
		patch.ID = id
		n, err := createNote(ctx, tx, a, nb, patch, "manual", nil)
		if errors.Is(err, errForbidden) {
			result.Status = "forbidden"
			return result, nil
		}
		if err != nil {
			return result, err
		}
		result.Note = &n
		return result, hydrate(ctx, tx, a, &n, true)
	}
	if err != nil {
		return result, err
	}
	allow, err := writable(ctx, tx, a, n.ID, n.NotebookID)
	if err != nil {
		return result, err
	}
	if !allow {
		result.Status = "forbidden"
		return result, nil
	}
	if deleting {
		return deleteNote(ctx, tx, a, n, patch.BaseVersion)
	}
	nb, err := getNotebook(ctx, tx, value(patch.NotebookID, n.NotebookID))
	if errors.Is(err, sql.ErrNoRows) {
		return result, nil
	}
	if err != nil {
		return result, err
	}
	if nb.ID != n.NotebookID {
		allow, err := writable(ctx, tx, a, "", nb.ID)
		if err != nil {
			return result, err
		}
		if !allow {
			result.Status = "forbidden"
			return result, nil
		}
	}
	if n.DeletedAt != nil && patch.BaseVersion == nil {
		return result, nil
	}
	if patch.Tags == nil {
		patch.Tags, err = collect(ctx, tx, scanString, "SELECT tag FROM note_tags WHERE note_id=? ORDER BY tag", n.ID)
		if err != nil {
			return result, err
		}
	}
	if n.DeletedAt != nil || (patch.BaseVersion != nil && *patch.BaseVersion != n.Version) {
		return conflictNote(ctx, tx, a, nb, n, patch)
	}
	previous := n.FilePath
	n.Title = cleanTitle(value(patch.Title, n.Title))
	n.Body = value(patch.Body, n.Body)
	n.NotebookID = nb.ID
	n.Pinned = value(patch.Pinned, n.Pinned)
	n.Archived = value(patch.Archived, n.Archived)
	n.Color = value(patch.Color, n.Color)
	n.Slug = slugify(n.Title)
	n.FilePath = relativeNotePath(nb, n)
	n.Version++
	n.UpdatedAt = timestamp()
	n.UpdatedByDevice = &a.ID
	if n.Seq, err = nextSeq(ctx, tx); err != nil {
		return result, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE notes SET slug=?,title=?,body=?,notebook_id=?,pinned=?,archived=?,color=?,
		file_path=?,version=?,seq=?,updated_at=?,updated_by_device=? WHERE id=?`,
		n.Slug, n.Title, n.Body, n.NotebookID, n.Pinned, n.Archived, n.Color, n.FilePath, n.Version, n.Seq, n.UpdatedAt, a.ID, n.ID); err != nil {
		return result, err
	}
	if err := indexAndQueue(ctx, tx, nb, n, patch.Tags, previous); err != nil {
		return result, err
	}
	result.Status = "applied"
	result.Note = &n
	return result, hydrate(ctx, tx, a, &n, true)
}

func deleteNote(ctx context.Context, tx *sql.Tx, a actor, n note, base *int64) (mutationResult, error) {
	result := mutationResult{NoteID: n.ID, Status: "applied", Note: &n}
	if base != nil && *base != n.Version {
		result.Status = "conflict"
		result.Reason = "version_mismatch_on_delete"
		return result, hydrate(ctx, tx, a, &n, false)
	}
	seq, err := nextSeq(ctx, tx)
	if err != nil {
		return result, err
	}
	now := timestamp()
	n.UpdatedAt, n.DeletedAt, n.UpdatedByDevice = now, &now, &a.ID
	n.Version++
	n.Seq = seq
	if _, err := tx.ExecContext(ctx, "UPDATE notes SET deleted_at=?,version=?,seq=?,updated_at=?,updated_by_device=? WHERE id=?",
		now, n.Version, seq, now, a.ID, n.ID); err != nil {
		return result, err
	}
	for _, cmd := range []string{"DELETE FROM notes_fts WHERE note_id=?", "DELETE FROM note_tasks WHERE note_id=?",
		"DELETE FROM note_links WHERE source_note_id=?", "UPDATE note_links SET target_note_id=NULL WHERE target_note_id=?"} {
		if _, err := tx.ExecContext(ctx, cmd, n.ID); err != nil {
			return result, err
		}
	}
	if err := enqueueFile(ctx, tx, "vault", n.FilePath, "", nil); err != nil {
		return result, err
	}
	return result, hydrate(ctx, tx, a, &n, false)
}

func conflictNote(ctx context.Context, tx *sql.Tx, a actor, nb notebook, original note, patch notePatch) (mutationResult, error) {
	result := mutationResult{NoteID: original.ID, Status: "conflict", Note: &original, Reason: "base_version_mismatch_preserved_copy"}
	title := strings.TrimSpace(value(patch.Title, original.Title)) + " (Conflito — " + a.Name + ")"
	body := value(patch.Body, original.Body)
	color := "rose"
	copy, err := createNote(ctx, tx, actor{ID: a.ID, Role: "owner"}, nb,
		notePatch{Title: &title, Body: &body, Color: &color, Tags: append(patch.Tags, "conflito")}, "conflict-copy", &original.ID)
	if err != nil {
		return result, err
	}
	if a.Role != "owner" {
		visible, args := visibility(a, "n")
		var hasRead bool
		if err := tx.QueryRowContext(ctx, "SELECT ("+visible+") FROM notes n WHERE n.id=?", append(args, copy.ID)...).Scan(&hasRead); err != nil {
			return result, err
		}
		if !hasRead {
			var expires *string
			if err := tx.QueryRowContext(ctx, `SELECT CASE WHEN count(*)=count(expires_at) THEN max(expires_at) END
				FROM shares s WHERE `+visibleShare+` AND s.resource_type='note' AND s.resource_id=? AND s.permission='write'`,
				a.ID, timestamp(), original.ID).Scan(&expires); err != nil {
				return result, err
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO shares(id,resource_type,resource_id,friend_device_id,permission,created_at,expires_at)
				VALUES(?,'note',?,?,'write',?,?)`, newID("shr_", 12), copy.ID, a.ID, timestamp(), expires); err != nil {
				return result, err
			}
			if copy.Seq, err = nextSeq(ctx, tx); err != nil {
				return result, err
			}
			if _, err := tx.ExecContext(ctx, "UPDATE notes SET seq=? WHERE id=?", copy.Seq, copy.ID); err != nil {
				return result, err
			}
		}
	}
	if err := hydrate(ctx, tx, a, &original, true); err != nil {
		return result, err
	}
	result.ConflictCopy = &copy
	return result, hydrate(ctx, tx, a, &copy, true)
}

func readJSON(w http.ResponseWriter, r *http.Request, limit int64, into any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	decoder := json.NewDecoder(r.Body)
	err := decoder.Decode(into)
	if errors.Is(err, io.EOF) {
		return true
	}
	if err == nil {
		var trailing json.RawMessage
		if err = decoder.Decode(&trailing); errors.Is(err, io.EOF) {
			return true
		}
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		writeJSON(w, 413, map[string]any{"error": "body_too_large"})
		return false
	}
	writeJSON(w, 400, map[string]any{"error": "invalid_input"})
	return false
}

func (h *handler) createNote(w http.ResponseWriter, r *http.Request, a actor) error {
	var patch notePatch
	if !readJSON(w, r, h.bodyLimit, &patch) {
		return nil
	}
	ctx := r.Context()
	var n note
	err := h.store.mutate(ctx, func(tx *sql.Tx) error {
		nb, err := getNotebook(ctx, tx, value(patch.NotebookID, "nb_inbox"))
		if errors.Is(err, sql.ErrNoRows) {
			nb, err = getNotebook(ctx, tx, "nb_inbox")
		}
		if err != nil {
			return err
		}
		n, err = createNote(ctx, tx, a, nb, patch, "manual", nil)
		if err != nil {
			return err
		}
		return hydrate(ctx, tx, a, &n, true)
	})
	if errors.Is(err, errForbidden) {
		writeJSON(w, 403, map[string]any{"error": "forbidden"})
		return nil
	}
	if err != nil {
		return err
	}
	h.events.publish(noteEvent("note.upserted", &n, n))
	writeJSON(w, 201, map[string]any{"note": n})
	return nil
}

func (h *handler) changeNote(w http.ResponseWriter, r *http.Request, a actor) error {
	var patch notePatch
	deleting := r.Method == http.MethodDelete
	if deleting {
		if version := r.URL.Query().Get("baseVersion"); version != "" {
			base, err := strconv.ParseInt(version, 10, 64)
			if err != nil {
				base = -1
			}
			patch.BaseVersion = &base
		}
	} else if !readJSON(w, r, h.bodyLimit, &patch) {
		return nil
	}
	ctx := r.Context()
	var res mutationResult
	if err := h.store.mutate(ctx, func(tx *sql.Tx) error {
		var err error
		res, err = applyNote(ctx, tx, a, r.PathValue("id"), patch, deleting, false)
		return err
	}); err != nil {
		return err
	}
	h.announceMutation(res, false)
	switch res.Status {
	case "not_found":
		return sql.ErrNoRows
	case "forbidden":
		writeJSON(w, 403, map[string]any{"error": "forbidden"})
	case "conflict":
		body := map[string]any{"error": "conflict", "note": res.Note}
		if res.ConflictCopy != nil {
			body["message"] = "Conflito detectado — cópia preservada sem perda de dados"
			body["conflictCopy"] = res.ConflictCopy
		}
		writeJSON(w, 409, body)
	case "applied":
		if deleting {
			writeJSON(w, 200, map[string]any{"ok": true, "seq": res.Note.Seq})
		} else {
			writeJSON(w, 200, map[string]any{"note": res.Note})
		}
	}
	return nil
}

type syncMutation struct {
	notePatch
	Op        string  `json:"op"`
	NoteID    string  `json:"noteId"`
	ReceiptID *string `json:"id"`
}

func (h *handler) push(w http.ResponseWriter, r *http.Request, a actor) error {
	var payload struct {
		Mutations []*syncMutation `json:"mutations"`
	}
	if !readJSON(w, r, h.bodyLimit, &payload) {
		return nil
	}
	valid := payload.Mutations != nil && len(payload.Mutations) <= 200
	for _, m := range payload.Mutations {
		if m == nil || (m.Op != "upsert" && m.Op != "delete") || m.NoteID == "" || (m.ReceiptID != nil && (*m.ReceiptID == "" || len(*m.ReceiptID) > 128)) ||
			m.BaseVersion == nil || *m.BaseVersion < 0 || *m.BaseVersion > 9007199254740991 {
			valid = false
			break
		}
	}
	if !valid {
		writeJSON(w, 400, map[string]any{"error": "invalid_input", "message": "Envie até 200 mutações válidas com baseVersion"})
		return nil
	}
	ctx := r.Context()
	results := make([]mutationResult, 0, len(payload.Mutations))
	var seq int64
	err := h.store.mutate(ctx, func(tx *sql.Tx) error {
		for _, m := range payload.Mutations {
			res, err := applySync(ctx, tx, a, *m)
			if err != nil {
				return err
			}
			results = append(results, res)
		}
		return tx.QueryRowContext(ctx, "SELECT CAST(value AS INTEGER) FROM meta WHERE key='seq'").Scan(&seq)
	})
	if err != nil {
		return err
	}
	for _, result := range results {
		h.announceMutation(result, true)
	}
	writeJSON(w, 200, map[string]any{"cursor": seq, "results": results})
	return nil
}

func applySync(ctx context.Context, tx *sql.Tx, a actor, m syncMutation) (mutationResult, error) {
	receiptID := value(m.ReceiptID, "")
	if receiptID != "" {
		var encoded string
		err := tx.QueryRowContext(ctx, "SELECT result FROM sync_receipts WHERE device_id=? AND mutation_id=?", a.ID, receiptID).Scan(&encoded)
		switch {
		case err == nil:
			var res mutationResult
			if err := json.Unmarshal([]byte(encoded), &res); err != nil {
				return res, err
			}
			if a.Role != "owner" {
				for _, n := range []*note{res.Note, res.ConflictCopy} {
					if n == nil {
						continue
					}
					visible, args := visibility(a, "n")
					var allowed bool
					if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM notes n WHERE "+visible+" AND n.id=?)",
						append(args, n.ID)...).Scan(&allowed); err != nil {
						return res, err
					}
					if !allowed {
						return mutationResult{NoteID: m.NoteID, Status: "forbidden"}, nil
					}
				}
			}
			return res, nil
		case !errors.Is(err, sql.ErrNoRows):
			return mutationResult{}, err
		}
	}
	res, err := applyNote(ctx, tx, a, m.NoteID, m.notePatch, m.Op == "delete", true)
	if err != nil || receiptID == "" || (res.Status != "applied" && res.Status != "conflict") {
		return res, err
	}
	encoded, err := json.Marshal(res)
	if err != nil {
		return res, err
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO sync_receipts(device_id,mutation_id,result) VALUES(?,?,?)", a.ID, receiptID, string(encoded))
	return res, err
}

func (h *handler) createNotebook(w http.ResponseWriter, r *http.Request, a actor) error {
	if a.Role != "owner" {
		writeJSON(w, 403, map[string]any{"error": "forbidden", "message": "Apenas o dono pode criar cadernos"})
		return nil
	}
	var payload struct {
		Name  string  `json:"name"`
		Icon  *string `json:"icon"`
		Color *string `json:"color"`
	}
	if !readJSON(w, r, h.bodyLimit, &payload) {
		return nil
	}
	name := strings.TrimSpace(payload.Name)
	if name == "" {
		writeJSON(w, 400, map[string]any{"error": "invalid_input", "message": "Nome do caderno obrigatório"})
		return nil
	}
	var nb notebook
	ctx := r.Context()
	if err := h.store.mutate(ctx, func(tx *sql.Tx) error {
		var err error
		nb, err = insertNotebook(ctx, tx, name, value(payload.Icon, "book"), value(payload.Color, "stone"))
		return err
	}); err != nil {
		return err
	}
	h.events.publish(event{Kind: "notebook.updated", NotebookID: nb.ID, Timestamp: timestamp(), Data: nb})
	writeJSON(w, 201, map[string]any{"notebook": nb})
	return nil
}

func (h *handler) toggleTask(w http.ResponseWriter, r *http.Request, a actor) error {
	var payload struct {
		LineIndex *int  `json:"lineIndex"`
		Completed *bool `json:"completed"`
	}
	if !readJSON(w, r, h.bodyLimit, &payload) {
		return nil
	}
	if payload.LineIndex == nil {
		writeJSON(w, 400, map[string]any{"error": "invalid_input", "message": "lineIndex obrigatório"})
		return nil
	}
	ctx := r.Context()
	var n note
	err := h.store.mutate(ctx, func(tx *sql.Tx) error {
		var err error
		n, err = scanNote(tx.QueryRowContext(ctx, "SELECT "+noteColumns+" FROM notes n WHERE n.id=? AND n.deleted_at IS NULL", r.PathValue("id")))
		if err != nil {
			return err
		}
		ok, err := writable(ctx, tx, a, n.ID, n.NotebookID)
		if err != nil {
			return err
		}
		if !ok {
			return errForbidden
		}
		body := toggleLine(n.Body, *payload.LineIndex, payload.Completed)
		if body == n.Body {
			return hydrate(ctx, tx, a, &n, true)
		}
		res, err := applyNote(ctx, tx, a, n.ID, notePatch{Body: &body}, false, false)
		if err != nil {
			return err
		}
		if res.Note == nil {
			return sql.ErrNoRows
		}
		n = *res.Note
		return nil
	})
	if errors.Is(err, errForbidden) {
		writeJSON(w, 403, map[string]any{"error": "forbidden"})
		return nil
	}
	if err == nil {
		h.events.publish(noteEvent("task.toggled", &n, n))
		writeJSON(w, 200, map[string]any{"note": n})
	}
	return err
}

func insertNotebook(ctx context.Context, tx *sql.Tx, name, icon, color string) (notebook, error) {
	base := slugify(name)
	now := timestamp()
	nb := notebook{ID: newID("nb_", 12), Slug: base, Name: name, Icon: icon, Color: color,
		CreatedAt: now, UpdatedAt: now}
	for i := 2; ; i++ {
		var used bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM notebooks WHERE slug=?)", nb.Slug).Scan(&used); err != nil {
			return nb, err
		}
		if !used {
			break
		}
		nb.Slug = base + "-" + strconv.Itoa(i)
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO notebooks(id,slug,name,icon,color,created_at,updated_at)
			VALUES(?,?,?,?,?,?,?)`, nb.ID, nb.Slug, nb.Name, nb.Icon, nb.Color, nb.CreatedAt, nb.UpdatedAt)
	return nb, err
}
