package hub

import (
	"context"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/text/unicode/norm"
)

type note struct {
	ID              string       `json:"id"`
	Slug            string       `json:"slug"`
	Title           string       `json:"title"`
	Body            string       `json:"body"`
	NotebookID      string       `json:"notebookId"`
	Pinned          bool         `json:"pinned"`
	Archived        bool         `json:"archived"`
	Color           string       `json:"color"`
	Source          string       `json:"source"`
	FilePath        string       `json:"filePath"`
	Version         int64        `json:"version"`
	Seq             int64        `json:"seq"`
	CreatedAt       string       `json:"createdAt"`
	UpdatedAt       string       `json:"updatedAt"`
	DeletedAt       *string      `json:"deletedAt"`
	UpdatedByDevice *string      `json:"updatedByDevice"`
	ConflictOf      *string      `json:"conflictOf"`
	Tags            []string     `json:"tags"`
	Links           []link       `json:"links"`
	Tasks           []task       `json:"tasks"`
	Attachments     []attachment `json:"attachments"`
	Backlinks       *[]backlink  `json:"backlinks,omitempty"`
}

type link struct {
	TargetTitle  string  `json:"targetTitle"`
	TargetNoteID *string `json:"targetNoteId"`
}

type backlink struct {
	SourceNoteID string `json:"sourceNoteId"`
	SourceTitle  string `json:"sourceTitle"`
	Excerpt      string `json:"excerpt"`
}

type task struct {
	ID         string  `json:"id"`
	NoteID     string  `json:"noteId"`
	NoteTitle  string  `json:"noteTitle"`
	NotebookID string  `json:"notebookId"`
	LineIndex  int64   `json:"lineIndex"`
	Text       string  `json:"text"`
	Completed  bool    `json:"completed"`
	DueDate    *string `json:"dueDate"`
	Priority   string  `json:"priority"`
}

type attachment struct {
	ID        string `json:"id"`
	NoteID    string `json:"noteId"`
	Filename  string `json:"filename"`
	MimeType  string `json:"mimeType"`
	SizeBytes int64  `json:"sizeBytes"`
	SHA256    string `json:"sha256"`
	CreatedAt string `json:"createdAt"`
}

const noteColumns = `n.id, n.slug, n.title, n.body, n.notebook_id, n.pinned,
	n.archived, n.color, n.source, n.file_path, n.version, n.seq, n.created_at, n.updated_at,
	n.deleted_at, n.updated_by_device, n.conflict_of`

func scanNote(row scanner) (note, error) {
	var n note
	err := row.Scan(&n.ID, &n.Slug, &n.Title, &n.Body, &n.NotebookID, &n.Pinned, &n.Archived,
		&n.Color, &n.Source, &n.FilePath, &n.Version, &n.Seq, &n.CreatedAt, &n.UpdatedAt,
		&n.DeletedAt, &n.UpdatedByDevice, &n.ConflictOf)
	return n, err
}

func scanTask(row scanner) (task, error) {
	var t task
	err := row.Scan(&t.ID, &t.NoteID, &t.NoteTitle, &t.NotebookID, &t.LineIndex, &t.Text,
		&t.Completed, &t.DueDate, &t.Priority)
	return t, err
}

func hydrate(ctx context.Context, db queryable, a actor, n *note, includeBacklinks bool) error {
	var err error
	n.Tags, err = collect(ctx, db, scanString, "SELECT tag FROM note_tags WHERE note_id = ? ORDER BY tag ASC", n.ID)
	if err != nil {
		return err
	}
	visible, args := visibility(a, "target")
	n.Links, err = collect(ctx, db, func(row scanner) (link, error) {
		var l link
		err := row.Scan(&l.TargetTitle, &l.TargetNoteID)
		return l, err
	}, `SELECT l.target_title, CASE WHEN target.id IS NULL OR `+visible+`
		THEN l.target_note_id ELSE NULL END FROM note_links l LEFT JOIN notes target ON target.id=l.target_note_id
		WHERE l.source_note_id=?`, append(args, n.ID)...)
	if err != nil {
		return err
	}
	n.Tasks, err = collect(ctx, db, scanTask, `SELECT id, note_id, ?, ?, line_index, text, completed, due_date, priority
		FROM note_tasks WHERE note_id=? ORDER BY line_index ASC`, n.Title, n.NotebookID, n.ID)
	if err != nil {
		return err
	}
	n.Attachments, err = collect(ctx, db, func(row scanner) (attachment, error) {
		var a attachment
		err := row.Scan(&a.ID, &a.NoteID, &a.Filename, &a.MimeType, &a.SizeBytes, &a.SHA256, &a.CreatedAt)
		return a, err
	}, `SELECT id, note_id, filename, mime_type, size_bytes, sha256, created_at
		FROM note_attachments WHERE note_id=? ORDER BY created_at DESC`, n.ID)
	if err != nil || !includeBacklinks {
		return err
	}

	visible, args = visibility(a, "n")
	items, err := collect(ctx, db, func(row scanner) (backlink, error) {
		var b backlink
		err := row.Scan(&b.SourceNoteID, &b.SourceTitle, &b.Excerpt)
		b.Excerpt = strings.Join(strings.Fields(prefix(b.Excerpt, 140)), " ")
		return b, err
	}, `SELECT n.id, n.title, n.body FROM note_links l
		JOIN notes n ON n.id=l.source_note_id
		WHERE (l.target_note_id=? OR l.target_slug=?) AND n.deleted_at IS NULL AND n.id!=? AND `+visible+
		" ORDER BY n.updated_at DESC", append([]any{n.ID, n.Slug, n.ID}, args...)...)
	n.Backlinks = &items
	return err
}

func scanString(row scanner) (string, error) {
	var value string
	err := row.Scan(&value)
	return value, err
}

var invalidTag = regexp.MustCompile("[^a-z0-9/_-]+")
var combiningMarks = regexp.MustCompile("[\u0300-\u036f]")

func normalizeTag(tag string) string {
	tag = strings.TrimLeft(strings.TrimSpace(tag), "#")
	tag = combiningMarks.ReplaceAllString(norm.NFD.String(tag), "")
	return strings.Trim(invalidTag.ReplaceAllString(strings.ToLower(tag), "-"), "-")
}

func (h *handler) listNotes(w http.ResponseWriter, r *http.Request, a actor) error {
	ctx := r.Context()
	visible, args := visibility(a, "n")
	where := []string{"n.deleted_at IS NULL", visible}
	q := r.URL.Query()
	if id := q.Get("notebookId"); id != "" {
		where = append(where, "n.notebook_id=?")
		args = append(args, id)
	}
	if archived := q.Get("archived"); archived == "true" || archived == "false" {
		where = append(where, "n.archived=?")
		args = append(args, archived == "true")
	}
	if q.Get("pinned") == "true" {
		where = append(where, "n.pinned=1")
	}
	if tag := q.Get("tag"); tag != "" {
		where = append(where, "EXISTS (SELECT 1 FROM note_tags t WHERE t.note_id=n.id AND t.tag=?)")
		args = append(args, normalizeTag(tag))
	}
	notes, err := collect(ctx, h.store.db, scanNote, "SELECT "+noteColumns+" FROM notes n WHERE "+
		strings.Join(where, " AND ")+" ORDER BY n.pinned DESC, n.updated_at DESC", args...)
	if err != nil {
		return err
	}
	for i := range notes {
		if err := hydrate(ctx, h.store.db, a, &notes[i], false); err != nil {
			return err
		}
	}
	seq, err := h.store.currentSeq(ctx)
	if err == nil {
		writeJSON(w, 200, map[string]any{"notes": notes, "seq": seq})
	}
	return err
}

func (h *handler) getNote(w http.ResponseWriter, r *http.Request, a actor) error {
	ctx := r.Context()
	visible, args := visibility(a, "n")
	n, err := scanNote(h.store.db.QueryRowContext(ctx,
		"SELECT "+noteColumns+" FROM notes n WHERE n.id=? AND n.deleted_at IS NULL AND "+visible,
		append([]any{r.PathValue("id")}, args...)...))
	if err != nil {
		return err
	}
	if err := hydrate(ctx, h.store.db, a, &n, true); err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"note": n})
	return nil
}

func (h *handler) changes(w http.ResponseWriter, r *http.Request, a actor) error {
	ctx := r.Context()
	q := r.URL.Query()
	since, e1 := optionalInt(q.Get("since"), 0)
	limit, e2 := optionalInt(q.Get("limit"), 200)
	if e1 != nil || e2 != nil || since < 0 || since > 9007199254740991 || limit < 1 || limit > 500 {
		writeJSON(w, 400, map[string]any{"error": "invalid_cursor", "message": "Informe um cursor e limite válidos."})
		return nil
	}
	visible, args := visibility(a, "n")
	type delta struct {
		note
		Allowed bool
	}
	rows, err := collect(ctx, h.store.db, func(row scanner) (delta, error) {
		var d delta
		n, err := scanNote(extendedScanner{row, []any{&d.Allowed}})
		d.note = n
		return d, err
	}, "SELECT "+noteColumns+", ("+visible+") FROM notes n WHERE n.seq > ? ORDER BY n.seq ASC LIMIT ?",
		append(args, since, limit+1)...)
	if err != nil {
		return err
	}
	hasMore := int64(len(rows)) > limit
	if hasMore {
		rows = rows[:limit]
	}
	cursor := since
	if len(rows) == 0 {
		seq, err := h.store.currentSeq(ctx)
		if err != nil {
			return err
		}
		cursor = max(since, seq)
	}
	changes := make([]note, 0, len(rows))
	for _, row := range rows {
		cursor = row.Seq
		if row.Allowed {
			if err := hydrate(ctx, h.store.db, a, &row.note, false); err != nil {
				return err
			}
			changes = append(changes, row.note)
		}
	}
	notebooks, err := h.store.listNotebooks(ctx, a)
	if err != nil {
		return err
	}
	result := map[string]any{"cursor": cursor, "hasMore": hasMore, "changes": changes, "notebooks": notebooks}
	if a.Role == "friend" {
		ids, err := collect(ctx, h.store.db, scanString,
			"SELECT n.id FROM notes n WHERE n.deleted_at IS NULL AND "+visible, args...)
		if err != nil {
			return err
		}
		result["visibleNoteIds"] = ids
	}
	writeJSON(w, 200, result)
	return nil
}

// extendedScanner preserves the shared notes column order, including in delta
// pagination which checks permission after slicing the global sequence.
type extendedScanner struct {
	scanner
	tail []any
}

func (s extendedScanner) Scan(dest ...any) error {
	return s.scanner.Scan(append(dest, s.tail...)...)
}

func optionalInt(raw string, fallback int64) (int64, error) {
	if raw == "" {
		return fallback, nil
	}
	return strconv.ParseInt(raw, 10, 64)
}
