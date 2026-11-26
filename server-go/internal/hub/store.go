package hub

import (
	"context"
	"database/sql"
	_ "embed"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"github.com/barretodiego/caderno/server-go/internal/pairing"
)

//go:embed schema.sql
var schema string

type store struct {
	db        *sql.DB
	dataDir   string
	mutations sync.Mutex
}

func openStore(ctx context.Context, dataDir string) (*store, error) {
	path, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, err
	}
	for _, dir := range []string{path, filepath.Join(path, "vault"), filepath.Join(path, "attachments")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, err
		}
	}
	query := url.Values{"_pragma": {"busy_timeout(5000)", "foreign_keys(1)"}, "_txlock": {"immediate"}}
	dsn := url.URL{Scheme: "file", Path: filepath.Join(path, "caderno.db"), RawQuery: query.Encode()}
	db, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(8)
	if err := initialize(ctx, db); err != nil {
		db.Close()
		return nil, fmt.Errorf("initialize caderno.db: %w", err)
	}
	s := &store{db: db, dataDir: path}
	if err := s.drainFiles(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func initialize(ctx context.Context, db *sql.DB) error {
	if _, err := db.ExecContext(ctx, "PRAGMA journal_mode = WAL"); err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, schema+fileQueueSchema); err != nil {
		return err
	}
	now := timestamp()
	defaults := [][5]string{
		{"nb_inbox", "caixa-de-entrada", "Caixa de Entrada", "inbox", "amber"},
		{"nb_notes", "notas", "Notas", "file-text", "stone"},
		{"nb_projects", "projetos", "Projetos", "folder", "emerald"},
	}
	for _, nb := range defaults {
		if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO notebooks
			(id, slug, name, icon, color, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)`, nb[0], nb[1], nb[2], nb[3], nb[4], now, now); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func timestamp() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
}

type queryable interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

type scanner interface {
	Scan(...any) error
}

func collect[T any](ctx context.Context, db queryable, scan func(scanner) (T, error), query string, args ...any) ([]T, error) {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := make([]T, 0)
	for rows.Next() {
		item, err := scan(rows)
		if err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, rows.Err()
}

type actor struct {
	ID   string
	Role string
	Name string
	User *pairing.PairedUserInfo
}

const visibleShare = `s.friend_device_id = ? AND s.revoked_at IS NULL AND
	(s.expires_at IS NULL OR s.expires_at > ?)`

// visibility takes a fixed SQL alias supplied by the Go query, never user input.
func visibility(a actor, alias string) (string, []any) {
	if a.Role == "owner" {
		return "1=1", nil
	}
	return `EXISTS (SELECT 1 FROM shares s WHERE ` + visibleShare + ` AND (
		(s.resource_type = 'note' AND s.resource_id = ` + alias + `.id) OR
		(s.resource_type = 'notebook' AND s.resource_id = ` + alias + `.notebook_id)))`,
		[]any{a.ID, timestamp()}
}

type notebook struct {
	ID        string  `json:"id"`
	Slug      string  `json:"slug"`
	Name      string  `json:"name"`
	Icon      string  `json:"icon"`
	Color     string  `json:"color"`
	CreatedAt string  `json:"createdAt"`
	UpdatedAt string  `json:"updatedAt"`
	DeletedAt *string `json:"deletedAt"`
}

func scanNotebook(row scanner) (notebook, error) {
	var nb notebook
	err := row.Scan(&nb.ID, &nb.Slug, &nb.Name, &nb.Icon, &nb.Color, &nb.CreatedAt, &nb.UpdatedAt, &nb.DeletedAt)
	return nb, err
}

func (s *store) listNotebooks(ctx context.Context, a actor) ([]notebook, error) {
	query := `SELECT nb.id, nb.slug, nb.name, nb.icon, nb.color, nb.created_at, nb.updated_at, nb.deleted_at
		FROM notebooks nb WHERE nb.deleted_at IS NULL`
	var args []any
	if a.Role != "owner" {
		query += ` AND EXISTS (SELECT 1 FROM shares s LEFT JOIN notes n ON s.resource_type = 'note' AND s.resource_id = n.id
			WHERE ` + visibleShare + ` AND (
			(s.resource_type = 'notebook' AND nb.id = s.resource_id) OR nb.id = n.notebook_id))`
		args = []any{a.ID, timestamp()}
	}
	return collect(ctx, s.db, scanNotebook, query+" ORDER BY nb.created_at ASC", args...)
}

func (s *store) currentSeq(ctx context.Context) (int64, error) {
	var seq int64
	err := s.db.QueryRowContext(ctx, "SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'seq'").Scan(&seq)
	return seq, err
}
