package hub

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/google/uuid"
)

const fileQueueSchema = `CREATE TABLE IF NOT EXISTS go_file_queue (
	id INTEGER PRIMARY KEY,
	root TEXT NOT NULL CHECK (root IN ('vault','attachments')),
	path TEXT NOT NULL,
	previous_path TEXT NOT NULL DEFAULT '',
	content BLOB
)`

type fileChange struct {
	ID       int64
	Root     string
	Path     string
	Previous string
	Content  []byte
	Remove   bool
}

func enqueueFile(ctx context.Context, tx *sql.Tx, root, path, previous string, content []byte) error {
	_, err := tx.ExecContext(ctx, "INSERT INTO go_file_queue(root,path,previous_path,content) VALUES(?,?,?,?)",
		root, path, previous, content)
	return err
}

func (s *store) drainFiles(ctx context.Context) error {
	queue, err := collect(ctx, s.db, func(row scanner) (fileChange, error) {
		var change fileChange
		err := row.Scan(&change.ID, &change.Root, &change.Path, &change.Previous, &change.Content, &change.Remove)
		return change, err
	}, "SELECT id,root,path,previous_path,content,content IS NULL FROM go_file_queue ORDER BY id")
	if err != nil {
		return err
	}
	for _, change := range queue {
		if err := s.applyFile(change); err != nil {
			return fmt.Errorf("publish %s file: %w", change.Root, err)
		}
		if _, err := s.db.ExecContext(ctx, "DELETE FROM go_file_queue WHERE id=?", change.ID); err != nil {
			return err
		}
	}
	return nil
}

func (s *store) applyFile(change fileChange) error {
	root, err := os.OpenRoot(filepath.Join(s.dataDir, change.Root))
	if err != nil {
		return err
	}
	defer root.Close()
	remove := func(path string) error {
		err := root.Remove(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if change.Remove {
		return remove(change.Path)
	}
	if err := root.MkdirAll(filepath.Dir(change.Path), 0o755); err != nil {
		return err
	}
	temporary := filepath.Join(filepath.Dir(change.Path), ".nota-write-"+uuid.NewString())
	file, err := root.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return err
	}
	defer root.Remove(temporary)
	_, writeErr := file.Write(change.Content)
	syncErr := file.Sync()
	closeErr := file.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		return err
	}
	if err := root.Rename(temporary, change.Path); err != nil {
		return err
	}
	if change.Previous != "" && change.Previous != change.Path {
		return remove(change.Previous)
	}
	return nil
}
