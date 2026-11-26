package hub

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/barretodiego/caderno/server-go/internal/pairing"
)

type event struct {
	Kind           string `json:"type"`
	Seq            int64  `json:"seq,omitempty"`
	NoteID         string `json:"noteId,omitempty"`
	NotebookID     string `json:"notebookId,omitempty"`
	ConflictCopyID string `json:"conflictCopyId,omitempty"`
	Timestamp      string `json:"timestamp"`
	Data           any    `json:"data,omitempty"`
	Audience       string `json:"-"`
}

type subscription struct {
	queue  chan event
	done   chan struct{}
	device actor
}

type eventBus struct {
	mu        sync.Mutex
	listeners map[*subscription]struct{}
}

func (b *eventBus) subscribe(a actor) (*subscription, func()) {
	client := &subscription{queue: make(chan event, 32), done: make(chan struct{}), device: a}
	b.mu.Lock()
	b.listeners[client] = struct{}{}
	b.mu.Unlock()
	return client, func() {
		b.mu.Lock()
		delete(b.listeners, client)
		b.mu.Unlock()
	}
}

func (b *eventBus) publish(e event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for client := range b.listeners {
		select {
		case client.queue <- e:
		default:
			// A reconnect gets a fresh delta rather than holding every writer.
			delete(b.listeners, client)
			close(client.done)
		}
	}
}

func (b *eventBus) disconnect(id string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for client := range b.listeners {
		if client.device.ID == id {
			delete(b.listeners, client)
			close(client.done)
		}
	}
}

func noteEvent(kind string, n *note, data any) event {
	return event{Kind: kind, Seq: n.Seq, NoteID: n.ID, NotebookID: n.NotebookID, Timestamp: n.UpdatedAt, Data: data}
}

func (h *handler) announceMutation(result mutationResult, includeDeleted bool) {
	if result.Note == nil {
		return
	}
	n := result.Note
	if result.ConflictCopy != nil {
		e := noteEvent("note.conflict", n, map[string]any{"note": n, "conflictCopy": result.ConflictCopy})
		e.Seq, e.Timestamp, e.ConflictCopyID = result.ConflictCopy.Seq, result.ConflictCopy.UpdatedAt, result.ConflictCopy.ID
		h.events.publish(e)
	} else if result.Status == "applied" {
		if n.DeletedAt == nil {
			h.events.publish(noteEvent("note.upserted", n, n))
		} else {
			e := noteEvent("note.deleted", n, nil)
			if includeDeleted {
				e.Data = n
			}
			h.events.publish(e)
		}
	}
}

func (h *handler) seesEvent(ctx context.Context, a actor, e event) bool {
	if a.Role == "owner" {
		return true
	}
	if e.Audience != "" {
		return e.Audience == a.ID
	}
	if e.NoteID == "" || e.NotebookID == "" {
		return false
	}
	clause, args := visibility(a, "n")
	var allowed bool
	err := h.store.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM notes n WHERE "+clause+" AND n.id=?)",
		append(args, e.NoteID)...).Scan(&allowed)
	return err == nil && allowed
}

func sendEvent(w http.ResponseWriter, controller *http.ResponseController, e event) error {
	// Bound slow receivers even if they stop draining their TCP buffer.
	_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
	defer controller.SetWriteDeadline(time.Time{})
	data, err := json.Marshal(e)
	if err != nil {
		return err
	}
	if e.Seq != 0 {
		if _, err = fmt.Fprintf(w, "id: %d\n", e.Seq); err != nil {
			return err
		}
	}
	if _, err = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", e.Kind, data); err != nil {
		return err
	}
	return controller.Flush()
}

func (h *handler) subscribe(w http.ResponseWriter, r *http.Request, a actor) error {
	single := r.URL.Query().Get("wait") == "1"
	client, release := h.events.subscribe(a)
	defer release()
	// Register first so a concurrent revocation always owns an open stream.
	if !slices.ContainsFunc(h.pairing.Devices(), func(device pairing.PairedDevice) bool { return device.ID == a.ID }) {
		writeJSON(w, 401, map[string]any{"error": "unauthorized", "message": "Token de aparelho ausente ou inválido"})
		return nil
	}
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	controller := http.NewResponseController(w)
	if single {
		if controller.Flush() != nil {
			return nil
		}
	} else if err := sendEvent(w, controller, event{Kind: "connected", Timestamp: timestamp(),
		Data: map[string]any{"deviceId": a.ID, "role": a.Role}}); err != nil {
		return nil
	}
	ping := time.NewTicker(25 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return nil
		case <-client.done:
			return nil
		case <-h.done:
			return nil
		case <-ping.C:
			if single {
				return nil
			}
			_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
			_, err := fmt.Fprint(w, ": ping\n\n")
			if err != nil || controller.Flush() != nil {
				return nil
			}
			_ = controller.SetWriteDeadline(time.Time{})
		case e := <-client.queue:
			select {
			case <-client.done:
				return nil
			default:
			}
			if !h.seesEvent(r.Context(), a, e) {
				continue
			}
			if a.Role == "friend" {
				e = event{Kind: e.Kind, Timestamp: e.Timestamp}
			}
			if sendEvent(w, controller, e) != nil || single {
				return nil
			}
		}
	}
}
