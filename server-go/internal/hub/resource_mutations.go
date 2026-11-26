package hub

import (
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"regexp"
	"strings"
)

var unsafeFilename = regexp.MustCompile(`[^a-zA-Z0-9._-]`)

func (h *handler) addAttachment(w http.ResponseWriter, r *http.Request, a actor) error {
	var payload struct {
		Filename string `json:"filename"`
		MimeType string `json:"mimeType"`
		Data     string `json:"dataBase64"`
	}
	if !readJSON(w, r, h.bodyLimit, &payload) {
		return nil
	}
	if payload.Filename == "" || payload.Data == "" {
		writeJSON(w, 400, map[string]any{"error": "invalid_input", "message": "filename e dataBase64 obrigatórios"})
		return nil
	}
	data, err := base64.RawStdEncoding.DecodeString(strings.TrimRight(strings.Map(func(r rune) rune {
		switch r {
		case ' ', '\r', '\n', '\t':
			return -1
		case '-':
			return '+'
		case '_':
			return '/'
		}
		return r
	}, payload.Data), "="))
	if err != nil {
		writeJSON(w, 400, map[string]any{"error": "invalid_input"})
		return nil
	}
	if int64(len(data)) > h.maxAttachmentBytes {
		writeJSON(w, 413, map[string]any{"error": "payload_too_large"})
		return nil
	}
	name := unsafeFilename.ReplaceAllString(payload.Filename, "_")
	name = name[:min(100, len(name))]
	if payload.MimeType == "" {
		payload.MimeType = "application/octet-stream"
	}
	hash := sha256.Sum256(data)
	item := attachment{ID: newID("att_", 12), NoteID: r.PathValue("id"), Filename: name, MimeType: payload.MimeType,
		SizeBytes: int64(len(data)), SHA256: hex.EncodeToString(hash[:]), CreatedAt: timestamp()}
	ctx := r.Context()
	err = h.store.mutate(ctx, func(tx *sql.Tx) error {
		var notebookID string
		if err := tx.QueryRowContext(ctx, "SELECT notebook_id FROM notes WHERE id=? AND deleted_at IS NULL", item.NoteID).
			Scan(&notebookID); err != nil {
			return err
		}
		allow, err := writable(ctx, tx, a, item.NoteID, notebookID)
		if err != nil {
			return err
		}
		if !allow {
			return errForbidden
		}
		path := item.ID + "--" + name
		if _, err := tx.ExecContext(ctx, `INSERT INTO note_attachments(id,note_id,filename,mime_type,size_bytes,sha256,storage_path,created_at)
			VALUES(?,?,?,?,?,?,?,?)`, item.ID, item.NoteID, item.Filename, item.MimeType, item.SizeBytes, item.SHA256, path, item.CreatedAt); err != nil {
			return err
		}
		return enqueueFile(ctx, tx, "attachments", path, "", data)
	})
	if errors.Is(err, errForbidden) {
		writeJSON(w, 403, map[string]any{"error": "forbidden"})
		return nil
	}
	if err == nil {
		writeJSON(w, 201, map[string]any{"attachment": item})
	}
	return err
}

func (h *handler) createShare(w http.ResponseWriter, r *http.Request, a actor) error {
	if a.Role != "owner" {
		writeJSON(w, 403, map[string]any{"error": "forbidden"})
		return nil
	}
	var item share
	if !readJSON(w, r, h.bodyLimit, &item) {
		return nil
	}
	if (item.ResourceType != "note" && item.ResourceType != "notebook") || item.ResourceID == "" ||
		item.FriendDeviceID == "" || (item.Permission != "read" && item.Permission != "write") {
		writeJSON(w, 400, map[string]any{"error": "invalid_input"})
		return nil
	}
	item.ID, item.CreatedAt, item.RevokedAt = newID("shr_", 12), timestamp(), nil
	ctx := r.Context()
	err := h.store.mutate(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO shares(id,resource_type,resource_id,friend_device_id,permission,created_at,expires_at)
			VALUES(?,?,?,?,?,?,?)`, item.ID, item.ResourceType, item.ResourceID, item.FriendDeviceID, item.Permission, item.CreatedAt, item.ExpiresAt); err != nil {
			return err
		}
		column := "id"
		if item.ResourceType == "notebook" {
			column = "notebook_id"
		}
		noteIDs, err := collect(ctx, tx, scanString, "SELECT id FROM notes WHERE "+column+"=? AND deleted_at IS NULL", item.ResourceID)
		if err != nil {
			return err
		}
		for _, id := range noteIDs {
			seq, err := nextSeq(ctx, tx)
			if err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, "UPDATE notes SET seq=? WHERE id=?", seq, id); err != nil {
				return err
			}
		}
		return nil
	})
	if err == nil {
		h.events.publish(event{Kind: "share.updated", Timestamp: item.CreatedAt, Audience: item.FriendDeviceID, Data: item})
		writeJSON(w, 201, map[string]any{"share": item})
	}
	return err
}

func (h *handler) revokeShare(w http.ResponseWriter, r *http.Request, a actor) error {
	if a.Role != "owner" {
		writeJSON(w, 403, map[string]any{"error": "forbidden"})
		return nil
	}
	ctx := r.Context()
	var audience string
	err := h.store.mutate(ctx, func(tx *sql.Tx) error {
		return tx.QueryRowContext(ctx, "UPDATE shares SET revoked_at=? WHERE id=? AND revoked_at IS NULL RETURNING friend_device_id",
			timestamp(), r.PathValue("id")).Scan(&audience)
	})
	if err == nil {
		h.events.publish(event{Kind: "share.updated", Timestamp: timestamp(), Audience: audience})
		writeJSON(w, 200, map[string]any{"ok": true})
	}
	return err
}
